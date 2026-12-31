import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { BACKEND_DATA_PATH } from "../config/paths.js";
import { runAdb } from "./adb-command.js";
import { runWithAdbLock } from "./adb-lock.js";
const CONNECT_TYPE = "_adb-tls-connect._tcp";
const MAX_TARGETS = 16;
const SCAN_START = 32768;
const SCAN_END = 60999;
const SCAN_BATCH = 32;
const SCAN_DELAY = 1000;
const SCAN_CHUNK = 128;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function isPrivateIpv4(host) {
  if (net.isIP(host) !== 4) return false;
  const [a, b] = host.split(".").map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}
function validPort(port) {
  return Number.isInteger(port) && port > 1023 && port <= 65535 && port !== 5555;
}
function parseEndpoint(serial) {
  const match = /^(\d{1,3}(?:\.\d{1,3}){3}):(\d+)$/.exec(serial);
  if (!match || !isPrivateIpv4(match[1]) || !validPort(Number(match[2]))) return null;
  return { host: match[1], port: Number(match[2]) };
}
export function parseTlsMdnsServices(stdout, host) {
  const results = [];
  for (const line of String(stdout).split(/\r?\n/)) {
    const match = /^(.+?)\s+_adb-tls-connect\._tcp\.?\s+(\S+)$/.exec(line.trim());
    const legacy = /^(.+?)\._adb-tls-connect\._tcp\.?\s+(\S+)$/.exec(line.trim());
    const item = match ?? legacy;
    const endpoint = item && parseEndpoint(item[2]);
    if (endpoint && endpoint.host === host) results.push({ ...endpoint, serial: `${item[1]}.${CONNECT_TYPE}` });
  }
  return results;
}
function onlineSerials(stdout) {
  return new Set(String(stdout).split(/\r?\n/).map((line) => /^(.+?)\s+device(?:\s|$)/.exec(line)?.[1]).filter(Boolean));
}
// AOSP adb.h / adb.cpp: a wireless debugging server must respond to CNXN
// with STLS before authentication. The probe does not send any key or secret.
export function probeAdbTls(host, port, timeout = 600, dial = net.createConnection) {
  const payload = Buffer.from("host::\0");
  const packet = Buffer.alloc(24 + payload.length);
  packet.writeUInt32LE(0x4e584e43, 0); // CNXN
  packet.writeUInt32LE(0x01000001, 4);
  packet.writeUInt32LE(4096, 8);
  packet.writeUInt32LE(payload.length, 12);
  packet.writeUInt32LE(payload.reduce((sum, value) => sum + value, 0), 16);
  packet.writeUInt32LE((0x4e584e43 ^ 0xffffffff) >>> 0, 20);
  payload.copy(packet, 24);
  return new Promise((resolve) => {
    const socket = dial({ host, port });
    const header = Buffer.alloc(24);
    let received = 0;
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeout);
    socket.on("connect", () => socket.write(packet));
    socket.on("error", () => finish(false));
    socket.on("close", () => finish(false));
    socket.on("data", (chunk) => {
      const count = Math.min(chunk.length, 24 - received);
      chunk.copy(header, received, 0, count);
      received += count;
      if (received === 24) {
        const command = header.readUInt32LE(0);
        finish(command === 0x534c5453 && header.readUInt32LE(4) === 0x01000000
          && header.readUInt32LE(12) === 0 && header.readUInt32LE(20) === ((command ^ 0xffffffff) >>> 0));
      }
    });
  });
}
export async function readAndroidIdentity(adb, serial) {
  // Shell's Android ID is stable on this device/user; don't expose or save it.
  const { stdout } = await adb(["-s", serial, "shell", "settings", "get", "secure", "android_id"], { timeout: 5000 });
  const id = stdout.trim();
  if (!/^[a-f0-9]{1,16}$/i.test(id) || /^0+$/.test(id)) throw new Error("无法读取稳定设备身份，未登记自动重连。");
  return createHash("sha256").update(`android-id:${id.toLowerCase()}`).digest("hex");
}
function view(record) {
  const { fingerprint, ...safe } = record;
  return safe;
}
export function createAdbReconnectManager({
  file = path.join(BACKEND_DATA_PATH, "adb-auto-reconnect.json"),
  adb = runAdb, probe = probeAdbTls, now = Date.now, sleep = delay,
  lock = runWithAdbLock, log = (entry) => console.log("[adb-reconnect]", JSON.stringify(entry)),
} = {}) {
  const records = new Map();
  const runtime = new Map();
  let timer;
  let running = false;
  let stopping = false;
  let loadError = false;
  function emit(record, event, message, level = "info") {
    log({ category: "device", event: `adb-reconnect.${event}`, message, level,
      deviceSerial: `${record.host}:${record.port}`, actor: "local" });
  }
  function load() {
    try {
      const entries = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!Array.isArray(entries) || entries.length > MAX_TARGETS) throw new Error("invalid reconnect file");
      for (const r of entries) {
        if (!isPrivateIpv4(r.host) || !validPort(r.port) || !/^[a-f0-9]{64}$/.test(r.fingerprint)
          || typeof r.enabled !== "boolean" || typeof r.allowScan !== "boolean"
          || typeof r.lastSerial !== "string") throw new Error("invalid reconnect record");
      }
      for (const r of entries) records.set(r.host, r);
    } catch (error) {
      if (error.code !== "ENOENT") {
        loadError = true;
        log({ level: "error", category: "device", event: "adb-reconnect.store-error", message: "自动重连登记无法读取；功能已停止，未覆盖原文件。" });
      }
    }
  }
  function save() {
    if (loadError) throw new Error("自动重连登记文件异常，停止写入。");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify([...records.values()], null, 2), { mode: 0o600, flag: "wx" });
    try { fs.renameSync(tmp, file); } catch (error) { fs.unlinkSync(tmp); throw error; }
  }
  function update(host, next) {
    const old = records.get(host);
    if (next) records.set(host, next); else records.delete(host);
    try { save(); } catch (error) {
      if (old) records.set(host, old); else records.delete(host);
      throw error;
    }
  }
  function list() {
    if (loadError) throw new Error("自动重连登记文件异常；未覆盖原文件。");
    return [...records.values()].map((r) => ({ ...view(r), runtime: runtime.get(r.host) ?? null }));
  }
  function current(r, manual = false) { return !stopping && records.get(r.host) === r && (manual || r.enabled); }
  async function devices() { return onlineSerials((await adb(["devices", "-l"], { timeout: 5000 })).stdout); }
  async function discovered(host) {
    try { return parseTlsMdnsServices((await adb(["mdns", "services"], { timeout: 5000 })).stdout, host); }
    catch (error) {
      log({ level: "warn", category: "device", event: "adb-reconnect.mdns-error", message: "ADB mDNS 查询失败，后续尝试已知端口。" });
      return [];
    }
  }
  async function enroll({ host, port, confirmPaired, allowScan = false }) {
    if (loadError) throw new Error("自动重连登记文件异常。");
    if (!isPrivateIpv4(host) || !validPort(port) || confirmPaired !== true
      || typeof allowScan !== "boolean") throw new Error("需要有效私网 IPv4、非 5555 端口和明确的无线配对确认。");
    if (!records.has(host) && records.size >= MAX_TARGETS) throw new Error("自动重连登记数量已达上限。");
    const serial = `${host}:${port}`;
    return lock(async () => {
      const online = await devices();
      const match = online.has(serial) ? serial : (await discovered(host)).find((d) => d.port === port && online.has(d.serial))?.serial;
      if (!match) throw new Error("仅允许登记当前已连接的设备。");
      if (!await probe(host, port)) throw new Error("未验证到无线 ADB TLS 端口，未登记。");
      const fingerprint = await readAndroidIdentity(adb, match);
      const record = { host, port, fingerprint, enabled: true, allowScan, lastSerial: match, metadata: records.get(host)?.metadata };
      update(host, record);
      runtime.delete(host);
      emit(record, "enabled", allowScan ? "已启用自动重连及指定设备端口发现。" : "已启用自动重连；主动端口发现关闭。");
      return view(record);
    }, { lockKey: host });
  }
  function configure(host, action) {
    const r = records.get(host);
    if (!r) throw new Error("未登记该设备。");
    if (action === "forget") update(host, null);
    else if (action === "pause" || action === "resume") update(host, { ...r, enabled: action === "resume" });
    else throw new Error("未知操作。");
    runtime.delete(host);
    emit(r, action, action === "forget" ? "已移除自动重连登记。" : action === "pause" ? "已暂停自动重连。" : "已恢复自动重连。");
    return list();
  }
  function pauseForSerial(serial) {
    const endpoint = parseEndpoint(serial);
    const r = endpoint ? records.get(endpoint.host) : [...records.values()].find((r) => r.lastSerial === serial);
    if (r && (r.enabled || manualPending.has(r.host))) configure(r.host, "pause");
  }
  async function accept(r, serial, port, verifyOnline = true, manual = false) {
    if (!current(r, manual) || (verifyOnline && !(await devices()).has(serial))) return false;
    try {
      if (await readAndroidIdentity(adb, serial) !== r.fingerprint || !current(r, manual)) return false;
    } catch (error) {
      emit(r, "identity-error", "设备身份无法验证，本次不会接管。", "warn");
      return false;
    }
    if (port !== r.port || serial !== r.lastSerial) update(r.host, { ...r, port, lastSerial: serial });
    return true;
  }
  async function connect(r, port, manual = false) {
    if (!current(r, manual) || !validPort(port) || !await probe(r.host, port) || !current(r, manual)) return false;
    const serial = `${r.host}:${port}`;
    if ((await devices()).has(serial)) {
      const ok = await accept(r, serial, port, false, manual);
      if (!ok && current(r, manual)) configure(r.host, "pause");
      return ok;
    }
    // No implicit pairing, port fallback or auth changes: use the existing ADB server.
    try {
      await adb(["connect", serial], { timeout: 8000 });
      if (await accept(r, serial, port, true, manual)) return true;
      if (current(r, manual) && (await devices()).has(serial)) configure(r.host, "pause");
      emit(r, "rejected", "连接未获已有配对授权或设备身份不匹配。", "warn");
    } catch (error) {
      emit(r, "connect-failed", "无线 ADB TLS 连接失败，将退避重试。", "warn");
    }
    // Remove only a connection created by this attempt, not other devices.
    try { await adb(["disconnect", serial], { timeout: 5000 }); }
    catch (error) { emit(r, "cleanup-failed", "无法清理未验证连接。", "warn"); }
    return false;
  }
  // Keep an inventory of authenticated wireless TLS devices without opting in
  // to automatic reconnect or active discovery. Only the administrator's list
  // route calls this, and only an already-online device can be remembered.
  const seen = new Set();
  async function rememberOnline(list) {
    if (loadError || stopping) return;
    for (const d of list) {
      if (!d.connected || seen.has(d.serial)) continue;
      let endpoint = parseEndpoint(d.serial);
      if (!endpoint && d.serial.endsWith(`.${CONNECT_TYPE}`) && isPrivateIpv4(d.ipAddress)) {
        endpoint = (await discovered(d.ipAddress)).find((entry) => entry.serial === d.serial);
      }
      if (!endpoint) continue;
      const known = records.get(endpoint.host);
      if (known?.lastSerial === d.serial && known.port === endpoint.port && known.metadata) continue;
      if (!known && records.size >= MAX_TARGETS) continue;
      seen.add(d.serial);
      // Keep failed probes retryable; no auth changes and never scan.
      try {
        await lock(async () => {
          const known = records.get(endpoint.host);
          if (!known && records.size >= MAX_TARGETS) return;
          if (!(await devices()).has(d.serial) || !await probe(endpoint.host, endpoint.port)) return;
          const fingerprint = await readAndroidIdentity(adb, d.serial);
          if (known && known.fingerprint !== fingerprint) return;
          const metadata = Object.fromEntries(["displayName","model","manufacturer","product","device","androidVersion","sdkVersion"]
            .filter((key) => typeof d[key] === "string").map((key) => [key, d[key]]));
          update(endpoint.host, {host: endpoint.host, port: endpoint.port, fingerprint,
            enabled: known?.enabled ?? false, allowScan: known?.allowScan ?? false, lastSerial: d.serial, metadata});
        }, {lockKey: endpoint.host});
      } catch { /* inventory must not break the live device list */ }
      finally { seen.delete(d.serial); }
    }
  }
  const manualPending = new Set();
  async function reconnect(host) {
    if (loadError || stopping || !records.has(host)) throw new Error("未登记该设备。");
    if (manualPending.has(host)) throw new Error("设备正在重连。");
    manualPending.add(host);
    try {
      return await lock(async () => {
        const r = records.get(host);
        if (!r || stopping) throw new Error("未登记该设备。");
        const candidates = await discovered(host);
        const online = await devices();
        for (const {serial, port} of candidates) {
          if (online.has(serial)) {
            if (await accept(r, serial, port, false, true)) return { connected: true };
            if (current(r, true)) configure(host, "pause");
            throw new Error("设备身份不匹配，已暂停重连。");
          }
        }
        for (const port of [...new Set([...candidates.map(c => c.port),r.port])].slice(0,8)) {
          if (current(r, true) && await connect(r, port, true)) return { connected: true };
        }
        throw new Error("无线 ADB 重连失败，请检查手机无线调试和网络。");
      }, {lockKey: host});
    } finally { manualPending.delete(host); }
  }
  async function scan(r, state) {
    if (!r.allowScan) return false;
    const start = state.cursor ?? SCAN_START;
    const end = Math.min(SCAN_END + 1, start + SCAN_CHUNK);
    for (let offset = start; offset < end && current(r); offset += SCAN_BATCH) {
      const ports = Array.from({ length: Math.min(SCAN_BATCH, end - offset) }, (_, i) => offset + i);
      const hits = await Promise.all(ports.map(async (port) => await probe(r.host, port) ? port : null));
      for (const port of hits.filter(Boolean)) if (current(r) && await connect(r, port)) return true;
      await sleep(SCAN_DELAY);
    }
    state.cursor = end > SCAN_END ? SCAN_START : end;
    state.scanComplete = end > SCAN_END;
    emit(r, "scan", "已完成指定设备的限速无线调试端口发现批次。");
    return false;
  }
  async function attempt(r) {
    const state = runtime.get(r.host) ?? { failures: 0, nextAt: 0 };
    if (now() < state.nextAt) return;
    const direct = `${r.host}:${r.port}`;
    if ((await devices()).has(direct)) {
      if (await accept(r, direct, r.port, false)) runtime.set(r.host, { failures: 0, nextAt: now() + 30_000, online: true });
      else if (current(r)) { configure(r.host, "pause"); emit(r, "identity-mismatch", "当前地址设备身份未获验证；已暂停自动重连。", "warn"); }
      return;
    }
    const candidates = await discovered(r.host);
    const online = await devices();
    for (const { serial, port } of candidates) {
      if (!online.has(serial)) continue;
      if (await accept(r, serial, port, false)) {
        runtime.set(r.host, { failures: 0, nextAt: now() + 30_000, online: true });
        if (!state.online) emit(r, "connected", "已由 mDNS 恢复无线调试。");
      } else if (current(r)) { configure(r.host, "pause"); emit(r, "identity-mismatch", "mDNS 设备身份未获验证；已暂停自动重连。", "warn"); }
      return;
    }
    const ports = [...new Set([...candidates.map((c) => c.port), r.port])].slice(0, 8);
    let ok = false;
    for (const port of ports) if (current(r) && await connect(r, port)) { ok = true; break; }
    if (!ok && current(r)) ok = await scan(r, state);
    if (ok) {
      runtime.set(r.host, { failures: 0, nextAt: now() + 30_000, online: true });
      emit(r, "connected", "已恢复无线调试连接，并确认设备身份。");
    } else if (current(r)) {
      state.failures++;
      state.online = false;
      state.nextAt = now() + (r.allowScan ? (state.scanComplete ? 30 * 60_000 : 5000)
        : Math.min(300_000, 15_000 * 2 ** Math.min(state.failures - 1, 6)));
      runtime.set(r.host, state);
      if (!r.allowScan || state.scanComplete) emit(r, "waiting", "未找到已配对的 TLS 连接端口，已安排退避重试。", "warn");
    }
  }
  async function tick() {
    if (running || stopping || loadError) return;
    running = true;
    try {
      for (const record of records.values()) {
        if (!current(record)) continue;
        try { await lock(() => attempt(record), { lockKey: record.host }); }
        catch (error) {
          runtime.set(record.host, { failures: 1, nextAt: now() + 60_000, online: false });
          emit(record, "error", "自动重连遇到错误，等待下一次重试。", "warn");
        }
      }
    } finally { running = false; }
  }
  function start() {
    if (timer) return;
    stopping = false;
    timer = setInterval(() => void tick(), 5000);
    timer.unref();
    void tick();
  }
  function stop() { stopping = true; clearInterval(timer); timer = undefined; }
  load();
  return { galleryRecords: () => loadError ? [] : [...records.values()], enroll, configure, pauseForSerial, list, tick, start, stop, rememberOnline, reconnect };
}
let manager;
export function getAdbReconnectManager(options) {
  manager ??= createAdbReconnectManager(options);
  return manager;
}
