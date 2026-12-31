import net from "node:net";
import { createHash } from "node:crypto";
import { requireApiSession } from "../middleware/api-auth.js";
import { onSessionRevoked } from "./session-store.js";
import { assertControlPermission } from "./device-control-lease.js";
import { appendStoredLog } from "./local-persistence-logs.js";
import { isSecureRequest } from "../utils/request-https.js";

export function isTrustedRelayHttps(req) {
  return !!req.socket?.encrypted || (
    ["127.0.0.1","::1","::ffff:127.0.0.1"].includes(req.socket?.remoteAddress) && isSecureRequest(req)
  );
}

const MAX_FRAME = 64 * 1024;
const MAX_QUEUE = 512 * 1024;
const GRANT_TTL = 30 * 60 * 1000;
const MAX_CONNECTIONS = 8;
const MAX_TOTAL = 32;
const MAX_GRANTS = 16;
const MAX_COMMAND = 4096;
const VIRTUAL_TRANSPORT = 1;

function packet(value) {
  const body = Buffer.from(value);
  if (body.length > 65535) throw new Error("ADB response too large");
  return Buffer.concat([Buffer.from(body.length.toString(16).padStart(4, "0")), body]);
}
function ok(value) { return Buffer.concat([Buffer.from("OKAY"), packet(value)]); }
function fail(message) { return Buffer.concat([Buffer.from("FAIL"), packet(message)]); }

// One reader owns each upstream stream; any buffered bytes after OKAY are
// delivered unchanged (important for sync and shell binary output).
function socketReader(socket) {
  const stream = socket[Symbol.asyncIterator]();
  let pending = Buffer.alloc(0);
  async function read(length) {
    while (pending.length < length) {
      const next = await stream.next();
      if (next.done) throw new Error("ADB response ended");
      pending = Buffer.concat([pending, next.value]);
    }
    const result = pending.subarray(0, length);
    pending = pending.subarray(length);
    return result;
  }
  return {
    async request(command) {
      socket.write(packet(command));
      if ((await read(4)).toString() !== "OKAY") throw new Error("ADB rejected request");
    },
    async string() {
      const header = (await read(4)).toString();
      if (!/^[0-9a-f]{4}$/i.test(header)) throw new Error("Invalid ADB response");
      return (await read(parseInt(header, 16))).toString();
    },
    async *chunks() {
      if (pending.length) yield pending;
      pending = Buffer.alloc(0);
      for (;;) {
        const next = await stream.next();
        if (next.done) return;
        yield next.value;
      }
    },
  };
}

function defaultConnect() { return net.createConnection({ host: "127.0.0.1", port: 5037 }); }
function audit(serial, event, reason) {
  try { appendStoredLog({category:"adb-relay",event,message:event,deviceSerial:serial,details:{reason}}); }
  catch { console.warn("[adb-relay] audit persistence failed"); }
}
function validSerial(serial) {
  return typeof serial === "string" && /^[\x21-\x7e]{1,256}$/.test(serial) && !serial.includes("\\");
}
function parseDeviceList(text, serial) {
  const matches = text.trim().split("\n").map(line => line.trim().split(/\s+/))
    .filter(parts => parts[0] === serial && parts[1] === "device");
  if (matches.length !== 1) throw new Error("Exact device is not connected");
  const id = matches[0].find(part => /^transport_id:[1-9][0-9]*$/.test(part))?.split(":")[1];
  if (!id || !Number.isSafeInteger(Number(id))) throw new Error("Device transport cannot be pinned");
  return id;
}

export function createAdbRelay({
  connect = defaultConnect,
  session = requireApiSession,
  control = assertControlPermission,
  log = audit,
  now = Date.now,
  ttl = GRANT_TTL,
  maxConnections = MAX_CONNECTIONS,
} = {}) {
  const grants = new Map();
  const enabling = new Map();
  let total = 0;
  const active = new Set();
  function open(sockets) {
    const socket = connect();
    sockets.add(socket);
    // Every handshake/probe is bounded. Raw streaming has grant TTL and a
    // separate idle timer on its WS; never kill or restart the upstream.
    socket.setTimeout(5000, () => socket.destroy(new Error("ADB request timeout")));
    const deadline = setTimeout(() => socket.destroy(new Error("ADB handshake deadline")), 7000);
    deadline.unref();
    socket.clearRelayHandshakeDeadline = () => clearTimeout(deadline);
    socket.once("close",socket.clearRelayHandshakeDeadline);
    socket.on("error", () => { /* reader/consumer handles failure without logging payload */ });
    socket.once("close", () => sockets.delete(socket));
    return socket;
  }
  async function query(sockets, command) {
    const socket = open(sockets);
    try {
      const reader = socketReader(socket);
      await reader.request(command);
      return await reader.string();
    } finally { socket.destroy(); }
  }
  async function identity(sockets, id) {
    const socket = open(sockets);
    try {
      const reader = socketReader(socket);
      await reader.request(`host:transport-id:${id}`);
      await reader.request("shell:settings get secure android_id");
      let data = Buffer.alloc(0);
      for await (const chunk of reader.chunks()) {
        data = Buffer.concat([data, chunk]);
        if (data.length > 128) throw new Error("Invalid device identity");
      }
      const value = data.toString().trim();
      if (!/^[a-f0-9]{1,16}$/i.test(value) || /^0+$/.test(value)) throw new Error("Invalid device identity");
      return createHash("sha256").update(`android-id:${value.toLowerCase()}`).digest("hex");
    } finally { socket.destroy(); }
  }
  async function verify(sockets, serial, expected) {
    const transport = parseDeviceList(await query(sockets, "host:devices-l"), serial);
    if (expected && expected.transport !== transport) throw new Error("Device transport changed");
    const fingerprint = await identity(sockets, transport);
    if (expected && expected.fingerprint !== fingerprint) throw new Error("Device identity changed");
    if (parseDeviceList(await query(sockets, "host:devices-l"), serial) !== transport) throw new Error("Device transport changed");
    return { transport, fingerprint };
  }
  function disable(serial, reason = "disabled") {
    const pending = enabling.get(serial);
    if (pending) {
      enabling.delete(serial);
      for (const socket of pending.sockets) socket.destroy();
    }
    const grant = grants.get(serial);
    if (!grant) return;
    grants.delete(serial);
    clearTimeout(grant.timer);
    for (const stream of [...grant.streams]) stream.close(reason);
    log(serial, "relay.disabled", reason);
  }
  function current(serial) {
    const grant = grants.get(serial);
    if (grant && grant.expiresAt <= now()) {
      disable(serial, "expired");
      return null;
    }
    return grant ?? null;
  }
  async function authorized(grant, token) {
    if (current(grant.serial) !== grant) return false;
    if (!await session(grant.owner)) { disable(grant.serial, "session_revoked"); return false; }
    if (!await session(token)) return false;
    try { control(grant.serial, grant.owner, { action:"adb_relay" }); }
    catch { disable(grant.serial, "control_lease_lost"); return false; }
    return current(grant.serial) === grant;
  }
  function status(serial) {
    const grant = current(serial);
    return {success:true,enabled:!!grant,expiresAt:grant?.expiresAt ?? null,deviceSerial:serial,
      activeConnections:grant?.streams.size ?? 0,maxConnections};
  }
  async function enable(serial, owner) {
    if (!validSerial(serial) || !await session(owner)) throw new Error("Admin session and valid device required");
    control(serial, owner, {action:"adb_relay"});
    if (enabling.has(serial)) throw new Error("Relay authorization already pending");
    if (new Set([...grants.keys(),...enabling.keys(),serial]).size > MAX_GRANTS) throw new Error("Too many enabled devices");
    const sockets = new Set();
    const pending = {owner,sockets};
    enabling.set(serial,pending);
    try {
      const verified = await verify(sockets, serial);
      if (!await session(owner) || enabling.get(serial) !== pending) throw new Error("Authorization was cancelled");
      control(serial, owner, {action:"adb_relay"});
      enabling.delete(serial);
      disable(serial, "renewed");
      const grant = {serial,owner,...verified,expiresAt:now()+ttl,streams:new Set()};
      grant.timer = setTimeout(() => { if (grants.get(serial) === grant) disable(serial, "expired"); }, ttl);
      grant.timer.unref();
      grants.set(serial, grant);
      log(serial,"relay.enabled","admin");
      return status(serial);
    } finally {
      if (enabling.get(serial) === pending) enabling.delete(serial);
      for (const socket of sockets) socket.destroy();
    }
  }
  function revoke(token) {
    for (const [serial,pending] of enabling) if (!token || pending.owner === token) disable(serial,"session_revoked");
    for (const g of grants.values()) if (!token || g.owner === token) disable(g.serial,"session_revoked");
    for (const stream of active) if (!token || stream.token === token) stream.close("session_revoked");
  }

  async function admit(serial, token) {
    const grant = current(serial);
    if (!grant || !await authorized(grant, token)) return {code:403};
    if (grant.streams.size >= maxConnections || total >= MAX_TOTAL) return {code:429};
    // Reserve before asynchronous WS handling to enforce concurrent limits.
    const slot = {token,close: () => release(),released:false};
    function release() {
      if (slot.released) return;
      slot.released = true;
      grant.streams.delete(slot);
      active.delete(slot);
      total--;
    }
    grant.streams.add(slot);
    active.add(slot);
    total++;
    return {grant,slot,release};
  }
  function handle(ws, admission) {
    const {grant,slot,release} = admission;
    const {serial} = grant;
    const sockets = new Set();
    let closed = false, queue = Promise.resolve(), queued = 0, pending = Buffer.alloc(0);
    let state = "host", upstream = null, idleTimer, verificationFailed = false;
    function close(reason, graceful = false) {
      if (closed) return;
      closed = true;
      clearTimeout(idleTimer);
      clearInterval(watch);
      for (const socket of sockets) socket.destroy();
      release();
      log(serial,"relay.closed",reason);
      if (graceful) ws.close(1000);
      else ws.terminate();
    }
    slot.close = close;
    const watch = setInterval(() => {
      authorized(grant,slot.token).then(allowed => { if (!allowed) close("permission_revoked"); })
        .catch(() => close("permission_check_failed"));
    }, 1000);
    watch.unref();
    function touch() {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => close("idle_timeout"), 120000);
      idleTimer.unref();
    }
    function send(bytes) {
      return new Promise((resolve,reject) => {
        if (closed || ws.readyState !== 1) return reject(new Error("relay closed"));
        ws.send(bytes,{binary:true},error => error ? reject(error) : resolve());
      });
    }
    async function reject(message) { await send(fail(message)); close("command_refused", true); }
    async function assertActive() {
      if (closed || !await authorized(grant,slot.token) || closed) throw new Error("Relay authorization expired");
    }
    async function verifyCurrent() {
      try { await verify(sockets,serial,grant); }
      catch { verificationFailed = true; throw new Error("Device identity or transport changed"); }
    }
    async function service(command) {
      if (!/^(?:shell(?:,v2(?:,raw|,pty)?|,raw|,pty)?:|exec:)/.test(command) && command !== "sync:") {
        return reject("ADB service not permitted");
      }
      await assertActive();
      upstream = open(sockets);
      const reader = socketReader(upstream);
      await reader.request(`host:transport-id:${grant.transport}`);
      // Verify *after* pinning this socket and before issuing the device
      // command. An upstream server restart closes the selected socket;
      // a reused IP or newly assigned transport cannot silently replace it.
      await verifyCurrent();
      await assertActive();
      await reader.request(command);
      await assertActive();
      upstream.setTimeout(0); upstream.clearRelayHandshakeDeadline();
      await send(Buffer.from("OKAY"));
      state = "raw";
      (async () => {
        try {
          for await (const chunk of reader.chunks()) {
            touch();
            for (let offset=0;offset<chunk.length;offset+=MAX_FRAME) {
              await assertActive();
              await send(chunk.subarray(offset,offset+MAX_FRAME));
            }
          }
          close("upstream_eof",true);
        } catch { close("upstream_closed"); }
      })();
    }
    async function host(command) {
      if (command === "host:version") {
        const value = await query(sockets,"host:version");
        if (!/^[0-9a-f]{4}$/i.test(value)) throw new Error("Invalid server version");
        await assertActive(); await send(ok(value)); return close("query_complete",true);
      }
      if (["host:devices","host:devices-l","host:get-state",`host-serial:${serial}:get-state`].includes(command)) {
        await verifyCurrent(); await assertActive();
        const value = command === "host:devices" ? `${serial}\tdevice\n` :
          command === "host:devices-l" ? `${serial}\tdevice transport_id:${VIRTUAL_TRANSPORT}\n` : "device";
        await send(ok(value)); return close("query_complete",true);
      }
      // Advertise only baseline services: no forwarding, modern sync extensions
      // or transport management commands are promised by this virtual server.
      if (["host:host-features","host:features",`host-serial:${serial}:features`,`host-transport-id:${VIRTUAL_TRANSPORT}:features`].includes(command)) {
        await send(ok("")); return close("query_complete",true);
      }
      const transport = ["host:transport-any",`host:transport:${serial}`,`host:transport-id:${VIRTUAL_TRANSPORT}`].includes(command);
      const tport = ["host:tport:any",`host:tport:serial:${serial}`,`host:tport:transport-id:${VIRTUAL_TRANSPORT}`].includes(command);
      if (!transport && !tport) return reject("ADB host command or device not permitted");
      await verifyCurrent(); await assertActive();
      state = "selected";
      const selected = Buffer.alloc(tport?12:4);
      selected.write("OKAY");
      if (tport) selected.writeBigUInt64LE(BigInt(VIRTUAL_TRANSPORT),4);
      await send(selected);
    }
    async function consume(bytes) {
      await assertActive();
      if (state === "raw") {
        await new Promise((resolve,reject) => upstream.write(bytes,error=>error?reject(error):resolve()));
        return;
      }
      pending = Buffer.concat([pending,bytes]);
      while (!closed && state !== "raw" && pending.length >= 4) {
        const header = pending.subarray(0,4).toString();
        if (!/^[0-9a-f]{4}$/i.test(header)) return reject("Invalid ADB request");
        const length = parseInt(header,16);
        if (!length || length > MAX_COMMAND) return reject("Invalid ADB request length");
        if (pending.length < length+4) return;
        const body = pending.subarray(4,length+4); pending = pending.subarray(length+4);
        const command = body.toString();
        if (command.includes("\0") || !Buffer.from(command).equals(body)) return reject("Invalid ADB request");
        await (state === "host" ? host(command) : service(command));
      }
      if (!closed && state === "raw" && pending.length) {
        const bytes = pending; pending = Buffer.alloc(0);
        await consume(bytes);
      }
    }
    ws.on("message",(data,binary) => {
      if (!binary || !Buffer.isBuffer(data) || data.length > MAX_FRAME || queued+data.length > MAX_QUEUE) return close("invalid_frame_or_queue");
      touch(); queued += data.length;
      queue = queue.then(() => consume(data)).catch(async () => {
        if (!closed && state !== "raw") {
          try { await send(fail("ADB relay request failed or device changed")); } catch { /* already closed */ }
          close("upstream_failure",true);
          if (verificationFailed && current(serial) === grant) disable(serial,"identity_unverified");
        } else close("upstream_failure");
      }).finally(() => { queued -= data.length; });
    });
    ws.on("close",()=>close("client_closed"));
    ws.on("error",()=>close("client_error"));
    if (slot.released || current(serial) !== grant) return close("permission_revoked");
    touch();
    log(serial,"relay.opened","admin");
  }
  return {status,enable,disable,admit,handle,revoke,enabledSerials:()=>[...grants.keys()].filter(serial=>current(serial))};
}
export const adbRelay = createAdbRelay();
onSessionRevoked(token => adbRelay.revoke(token));
