import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { test } from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createAdbReconnectManager, parseTlsMdnsServices, probeAdbTls } from "../src/services/adb-auto-reconnect.js";

const HOST = "192.168.12.34";
const PORT = 38125;
const ID = "1111222233334444";
const OTHER_ID = "5555666677778888";
const ep = (port) => `${HOST}:${port}`;
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adb-reconnect-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "targets.json");
  const calls = [];
  const logs = [];
  const probes = [];
  const state = { time: 0, online: new Map([[ep(PORT), ID]]), reachable: new Set([PORT]), mdns: "", connectedId: ID };
  const adb = async (args) => {
    calls.push(args);
    if (args[0] === "devices") return { stdout: [...state.online.keys()].map((s) => `${s}\tdevice\n`).join("") };
    if (args[0] === "mdns") return { stdout: state.mdns };
    if (args[0] === "-s") return { stdout: state.online.get(args[1]) ?? "null" };
    if (args[0] === "connect") {
      const port = Number(args[1].split(":")[1]);
      if (state.reachable.has(port)) state.online.set(args[1], state.connectedId);
      return { stdout: state.reachable.has(port) ? "connected" : "failed" };
    }
    if (args[0] === "disconnect") { state.online.delete(args[1]); return { stdout: "disconnected" }; }
    throw Error("Unexpected command");
  };
  const options = { file, adb, probe: async (host, port) => {
    assert.equal(host, HOST, "only authorized host");
    assert.notEqual(port, 5555);
    probes.push(port);
    return state.reachable.has(port);
  }, now: () => state.time, sleep: async () => {}, lock: (fn) => fn(), log: (event) => logs.push(event) };
  return { file, state, calls, logs, probes, options, manager: createAdbReconnectManager(options) };
}
const enroll = (manager, allowScan = false) => manager.enroll({ host: HOST, port: PORT, confirmPaired: true, allowScan });

test("mDNS parser accepts secure service only, scoped to authorized address, handles old and new format", () => {
  const lines = [
    "List of discovered mdns services",
    "a _adb-tls-connect._tcp 192.168.12.34:38126",
    "b._adb-tls-connect._tcp. 192.168.12.34:38127",
    "adb-with-space (2) _adb-tls-connect._tcp 192.168.12.34:38128",
    "other _adb-tls-connect._tcp 192.168.12.35:38129",
    "pair _adb-tls-pairing._tcp 192.168.12.34:38130",
    "old _adb._tcp 192.168.12.34:5555",
    "bad _adb-tls-connect._tcp 192.168.12.34:5555",
  ].join("\n");
  assert.deepEqual(parseTlsMdnsServices(lines, HOST).map((x) => x.port), [38126, 38127, 38128]);
});

test("rejects implicit enrollment, public IP, legacy port, unavailable device and non-TLS port", async (t) => {
  const f = fixture(t);
  await assert.rejects(f.manager.enroll({ host: HOST, port: PORT }), /确认/);
  await assert.rejects(f.manager.enroll({ host: "203.0.113.7", port: PORT, confirmPaired: true }), /私网/);
  await assert.rejects(f.manager.enroll({ host: HOST, port: 5555, confirmPaired: true }), /5555/);
  f.state.online.clear();
  await assert.rejects(enroll(f.manager), /当前已连接/);
  f.state.online.set(ep(PORT), ID);
  f.state.reachable.clear();
  await assert.rejects(enroll(f.manager), /TLS/);
  assert.equal(f.manager.list().length, 0);
  assert.equal(f.calls.find(([verb]) => verb === "connect"), undefined);
});

test("persist opt-in with hashed identity; restart recovers changed mDNS port before last port", async (t) => {
  const f = fixture(t);
  const record = await enroll(f.manager);
  assert.equal(record.allowScan, false);
  assert.equal(record.fingerprint, undefined);
  const saved = fs.readFileSync(f.file, "utf8");
  assert(!saved.includes(ID), "no raw identity");
  assert.equal(fs.statSync(f.file).mode & 0o777, 0o600);
  const fresh = createAdbReconnectManager(f.options);
  f.state.online.clear();
  f.state.reachable = new Set([PORT + 1]);
  f.state.mdns = `test-device\t_adb-tls-connect._tcp\t${ep(PORT + 1)}`;
  f.probes.length = 0;
  await fresh.tick();
  assert.deepEqual(f.probes, [PORT + 1]);
  assert(f.state.online.has(ep(PORT + 1)));
  assert.equal(fresh.list()[0].port, PORT + 1);
  assert(f.logs.some((l) => l.event === "adb-reconnect.connected"));
});

test("an already enrolled online device is not probed or reconnected; pause/forget persist", async (t) => {
  const f = fixture(t);
  await enroll(f.manager);
  f.probes.length = 0;
  await f.manager.tick();
  assert.equal(f.probes.length, 0);
  f.manager.pauseForSerial(ep(PORT));
  f.state.online.clear();
  f.state.time += 60000;
  const fresh = createAdbReconnectManager(f.options);
  await fresh.tick();
  assert.equal(f.probes.length, 0);
  assert.equal(fresh.list()[0].enabled, false);
  fresh.configure(HOST, "forget");
  assert.equal(createAdbReconnectManager(f.options).list().length, 0);
});

test("last-known port reconnect and exponential backoff; active discovery defaults off", async (t) => {
  const f = fixture(t);
  await enroll(f.manager);
  f.probes.length = 0;
  f.state.online.clear();
  f.state.reachable.clear();
  await f.manager.tick();
  assert.deepEqual(f.probes, [PORT]);
  await f.manager.tick();
  assert.deepEqual(f.probes, [PORT], "does not retry before backoff");
  f.state.time += 15000;
  f.state.reachable.add(PORT);
  await f.manager.tick();
  assert(f.state.online.has(ep(PORT)));
  assert.equal(f.manager.list()[0].runtime.online, true);
});

test("identity mismatch after reconnect removes only newly created connection and pauses", async (t) => {
  const f = fixture(t);
  await enroll(f.manager, true);
  f.state.online = new Map([["unauthorized-other-device:5555", OTHER_ID]]);
  f.state.connectedId = OTHER_ID;
  f.probes.length = 0;
  await f.manager.tick();
  assert.deepEqual(f.probes, [PORT]);
  assert.deepEqual(f.calls.filter(([verb]) => verb === "disconnect"), [["disconnect", ep(PORT)]]);
  assert(f.state.online.has("unauthorized-other-device:5555"));
  assert.equal(f.manager.list()[0].enabled, false);
});

test("explicitly opted-in fallback finds scoped high TLS port and stops after first batch", async (t) => {
  const f = fixture(t);
  await enroll(f.manager, true);
  f.state.online.clear();
  f.state.reachable = new Set([32772]);
  f.probes.length = 0;
  await f.manager.tick();
  assert(f.state.online.has(ep(32772)));
  assert.equal(f.manager.list()[0].port, 32772);
  assert(f.probes.length <= 34, "one 32-probe batch, known port and TLS validation");
  assert(f.probes.every((p) => p === PORT || (p >= 32768 && p < 32800)));
});

test("pause while fallback batch is active prevents subsequent batches and connection", async (t) => {
  const f = fixture(t);
  await enroll(f.manager, true);
  f.state.online.clear();
  f.state.reachable.clear();
  f.probes.length = 0;
  let manager;
  const options = { ...f.options, sleep: async () => manager.configure(HOST, "pause") };
  manager = createAdbReconnectManager(options);
  await manager.tick();
  assert.equal(f.probes.length, 33);
  assert.equal(manager.list()[0].enabled, false);
  assert(!f.calls.some(([verb]) => verb === "connect"));
});

test("malformed persisted configuration fails closed without overwriting file", async (t) => {
  const f = fixture(t);
  fs.writeFileSync(f.file, "invalid json");
  const fresh = createAdbReconnectManager(f.options);
  await fresh.tick();
  await assert.rejects(enroll(fresh), /登记文件异常/);
  assert.equal(fs.readFileSync(f.file, "utf8"), "invalid json");
  assert.equal(f.probes.length, 0);
});

test("probe accepts well-formed fragmented STLS response and rejects legacy AUTH", async (t) => {
  let response = 0x534c5453;
  const server = net.createServer((socket) => {
    socket.once("data", (packet) => {
      assert.equal(packet.readUInt32LE(0), 0x4e584e43, "CNXN");
      const header = Buffer.alloc(24);
      header.writeUInt32LE(response, 0);
      header.writeUInt32LE(0x01000000, 4);
      header.writeUInt32LE((response ^ 0xffffffff) >>> 0, 20);
      socket.write(header.subarray(0, 7));
      socket.write(header.subarray(7));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const port = server.address().port;
  assert.equal(await probeAdbTls("127.0.0.1", port), true);
  response = 0x48545541; // AUTH: legacy ADB, not TLS
  assert.equal(await probeAdbTls("127.0.0.1", port), false);
});

test("actual HTTP handler denies unauthenticated and viewer requests and accepts encrypted admin enrollment", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adb-reconnect-http-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = `
    import assert from "node:assert/strict";
    import { createApp } from "./backend/node/src/app.js";
    import { createShareToken } from "./backend/node/src/services/share-tokens.js";
    import { getAdbReconnectManager } from "./backend/node/src/services/adb-auto-reconnect.js";
    import { encryptPayload, decryptPayload, derivePasswordEnvelopeKey } from "./backend/node/src/utils/api-crypto.js";
    const host = "192.168.12.34", port = 38125;
    getAdbReconnectManager({
      adb: async (args) => {
        if (args[0] === "devices") return { stdout: host+":"+port+"\\tdevice" };
        if (args[0] === "-s") return { stdout: "1111222233334444" };
        if (args[0] === "mdns") return {stdout:""};
        assert.fail("unexpected ADB call");
      },
      probe: async () => true,
      lock: (fn) => fn(),
      log: () => {},
    });
    const app = createApp();
    await new Promise(resolve => app.listen(0,"127.0.0.1",resolve));
    const base = "http://127.0.0.1:"+app.address().port;
    async function post(url, body, cookie, key) {
      return fetch(base+url, {method:"POST", headers:{"Content-Type":"application/json",...(cookie ? {Cookie:cookie}: {})},
        body:JSON.stringify(key?encryptPayload(body,key):body)});
    }
    try {
      const url = "/api/devices/auto-reconnect";
      assert.equal((await post(url,{action:"status"})).status,401);
      const share = createShareToken({label:"test"});
      assert.equal((await post(url,{action:"status"},"cloud_phone_share="+share.token)).status,403);
      const reqKey=derivePasswordEnvelopeKey("admin","login-request-v1");
      const result=await post("/api/auth/change-password",{currentPassword:"admin",nextPassword:"ExampleTest123!"},null,reqKey);
      assert.equal(result.status,200);
      const auth=decryptPayload(await result.json(),derivePasswordEnvelopeKey("admin","login-response-v1"));
      const cookie=result.headers.get("set-cookie").split(";")[0];
      const body={action:"enable",host,port,confirmPaired:true,allowScan:false};
      assert.equal((await post(url,body,cookie)).status,400,"unencrypted request denied");
      const response=await post(url,body,cookie,auth.encryptionKey);
      assert.equal(response.status,200);
      assert.equal(decryptPayload(await response.json(),auth.encryptionKey).result.fingerprint,undefined);
      const status=await post(url,{action:"status"},cookie,auth.encryptionKey);
      assert.equal(decryptPayload(await status.json(),auth.encryptionKey).result[0].enabled,true);
      const pause=await post(url,{action:"pause",host},cookie,auth.encryptionKey);
      assert.equal(decryptPayload(await pause.json(),auth.encryptionKey).result[0].enabled,false);
      assert.equal((await post(url,{action:"reconnect",host},"cloud_phone_share="+share.token)).status,403);
      const reconnect=await post(url,{action:"reconnect",host},cookie,auth.encryptionKey);
      assert.equal(reconnect.status,200);
      assert.equal(decryptPayload(await reconnect.json(),auth.encryptionKey).result.connected,true);
    } finally { await new Promise(resolve => app.close(resolve)); }
  `;
  await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], {
    cwd: process.cwd(), env: { ...process.env, CLOUD_PHONE_DATA_DIR: dir }, timeout: 20000,
  });
});

test("admin inventory remembers online TLS without automatic reconnect; manual reconnect persists across restart", async (t) => {
  const f = fixture(t);
  await f.manager.rememberOnline([{connected:true,serial:ep(PORT),displayName:"Honor"}]);
  assert.equal(f.manager.list()[0].enabled,false);
  assert.equal(f.manager.list()[0].allowScan,false);
  assert.equal(f.manager.list()[0].metadata.displayName,"Honor");
  f.state.online.clear();
  const fresh = createAdbReconnectManager(f.options);
  f.probes.length=0;
  await fresh.tick();
  assert.deepEqual(f.probes,[]);
  assert.deepEqual(await fresh.reconnect(HOST),{connected:true});
  assert.deepEqual(f.probes,[PORT]);
  assert.equal(fresh.list()[0].enabled,false);
});
test("manual reconnect does not use scanning even when enabled, and rejects wrong identity", async (t) => {
  const f=fixture(t); await enroll(f.manager,true);
  f.state.online.clear(); f.state.connectedId=OTHER_ID;
  f.probes.length=0;
  await assert.rejects(f.manager.reconnect(HOST),/失败/);
  assert.deepEqual(f.probes,[PORT]);
  assert(!f.state.online.has(ep(PORT)));
  assert.equal(f.manager.list()[0].enabled,false);
});
test("manual reconnect uses changed mDNS port but never tries unregistered hosts", async (t) => {
  const f=fixture(t); await enroll(f.manager);
  f.state.online.clear();f.state.reachable=new Set([PORT+1]);
  f.state.mdns=`device _adb-tls-connect._tcp ${ep(PORT+1)}`;
  f.probes.length=0;
  await assert.rejects(f.manager.reconnect("192.168.12.35"),/未登记/);
  assert.deepEqual(await f.manager.reconnect(HOST),{connected:true});
  assert.deepEqual(f.probes,[PORT+1]);
  assert.equal(f.manager.list()[0].port,PORT+1);
});

test("offline cards survive disappearance and adopt a new verified transport while keeping gallery key", async () => {
  const {mergeRememberedDevices}=await import("../src/services/device-list-service.js");
  const r={host:HOST,port:PORT,lastSerial:ep(PORT),metadata:{displayName:"Honor"}};
  const offline=mergeRememberedDevices([], [r])[0];
  assert.equal(offline.connected,false);
  assert.equal(offline.displayName,"Honor");
  assert.equal(offline.reconnectHost,HOST);
  const updated={...r,port:PORT+1,lastSerial:ep(PORT+1)};
  const online=mergeRememberedDevices([{serial:ep(PORT+1),connected:true}], [updated]);
  assert.equal(online.length,1);
  assert.equal(online[0].galleryKey,offline.galleryKey);
  assert.equal(online[0].connected,true);
});
