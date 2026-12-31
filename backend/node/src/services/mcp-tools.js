import { createHash } from "node:crypto";
import { validateMcpDevices } from "./mcp-store.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { runAdb } from "./adb-command.js";
import { acquireControlLease, releaseControlLease, isControlEnforced } from "./device-control-lease.js";
import { runWithAdbLock } from "./adb-lock.js";

const serialSchema = z.string().min(1).max(256);
const coord = z.number().int().min(0).max(16384);
const textResult = (value) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
const failure = (message) => ({ isError: true, content: [{ type: "text", text: message }] });
const activeWrites = new Set();

async function onlineDevices(adb) {
  const { stdout } = await adb(["devices", "-l"], { timeout: 5000 });
  const result = new Map();
  for (const line of String(stdout).split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    const transport = parts.find(part => /^transport_id:[1-9]\d*$/.test(part))?.slice(13);
    if (parts[1] === "device" && transport) result.set(parts[0], transport);
  }
  return result;
}

async function identity(adb, transport) {
  const { stdout } = await adb(["-t", transport, "shell", "settings", "get", "secure", "android_id"], { timeout: 5000 });
  const id = String(stdout).trim();
  if (!/^[a-f0-9]{1,16}$/i.test(id) || /^0+$/.test(id)) throw new Error("Unable to confirm selected Android device identity");
  return createHash("sha256").update("android-id:" + id.toLowerCase()).digest("hex");
}

export async function collectMcpIdentities(devices, adb = runAdb) {
  const serials = validateMcpDevices(devices);
  const online = await onlineDevices(adb);
  const result = Object.create(null);
  try {
    for (const serial of serials) {
      const transport = online.get(serial);
      if (!transport) throw new Error("offline");
      result[serial] = await identity(adb, transport);
    }
  } catch {
    throw new Error("Unable to confirm selected Android device identity");
  }
  return result;
}

async function verifiedTransport(adb, serial, key, online) {
  const expected = key.identities?.[serial];
  if (!/^[a-f0-9]{64}$/.test(expected ?? "")) return null;
  const transport = (online ?? await onlineDevices(adb)).get(serial);
  if (!transport) return null;
  try { return await identity(adb, transport) === expected ? transport : null; }
  catch { return null; }
}

async function transportScreenshot(adb, transport) {
  const { stdout } = await adb(["-t", transport, "exec-out", "screencap", "-p"], { timeout: 15000, encoding: "buffer", maxBuffer: 8 * 1024 * 1024 });
  if (!Buffer.isBuffer(stdout) || !stdout.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) throw new Error("Invalid screenshot");
  return stdout;
}

export function buildMcpServer({ store, token, principal, adb = runAdb, screenshot = (transport) => transportScreenshot(adb, transport) }) {
  const server = new McpServer({ name: "Cloud-Phone", version: "1.0.0" });
  function checked(name, control, action) {
    return async (args) => {
      let serial = null, outcome = "denied";
      try {
        const key = store.authenticate(token);
        if (!key || key.id !== principal.id) return failure("Key revoked or MCP disabled");
        if (args.serial !== undefined) {
          if (!key.devices.includes(args.serial)) return failure("Device not authorized");
          serial = args.serial;
          if (!(await verifiedTransport(adb, serial, key))) return failure("Device identity changed, offline or unverified");
        }
        if (control && (!key.control || !isControlEnforced())) return failure("Control requires permission and strict control leases");
        // Revalidate after the asynchronous ADB device lookup.
        if (!store.authenticate(token)) return failure("Key revoked or MCP disabled");
        const result = await action(args, key);
        outcome = result.isError ? "denied" : "ok";
        return result;
      } catch {
        outcome = "error";
        return failure("Device operation failed or control is held by another session");
      } finally {
        store.record(principal.id, name, serial, outcome);
      }
    };
  }
  function register(name, description, inputSchema, control, fn) {
    server.registerTool(name, {
      description, inputSchema,
      annotations: { readOnlyHint: !control, destructiveHint: control, openWorldHint: true },
    }, checked(name, control, fn));
  }
  register("list_devices", "List authorized online Android devices", {}, false, async (_, key) =>
    {
      const online = await onlineDevices(adb);
      const result = [];
      for (const serial of key.devices) {
        if (await verifiedTransport(adb, serial, key, online)) result.push({ serial });
      }
      return store.authenticate(token) ? textResult(result) : failure("Key revoked or MCP disabled");
    });
  register("screenshot", "Read current authorized Android screen as PNG", { serial: serialSchema }, false, async ({ serial }, key) => {
    const transport = await verifiedTransport(adb, serial, key);
    if (!transport || !store.authenticate(token)) return failure("Device identity or key not verified");
    const image = await screenshot(transport);
    if (!store.authenticate(token)) return failure("Key revoked or MCP disabled");
    if (image.length > 8 * 1024 * 1024) throw new Error("Screenshot exceeds budget");
    return { content: [{ type: "image", data: image.toString("base64"), mimeType: "image/png" }] };
  });
  if (principal.control) {
    function input(name, description, schema, params) {
      register(name, description, { serial: serialSchema, ...schema }, true, async (args, key) => {
        const { serial } = args;
        if (activeWrites.has(serial)) return failure("Device operation already in progress");
        activeWrites.add(serial);
        const sessionKey = "mcp:" + key.id;
        let acquired = false;
        try {
          return await runWithAdbLock(async () => {
            const transport = await verifiedTransport(adb, serial, key);
            if (!transport || !store.authenticate(token) || !isControlEnforced()) return failure("Control or device identity not authorized");
            acquireControlLease(serial, sessionKey, { label: "MCP: " + key.label });
            acquired = true;
            await adb(["-t", transport, "shell", "input", ...params(args)], { timeout: 10000, maxBuffer: 65536 });
            return textResult({ success: true });
          }, { lockKey: serial });
        } finally {
          if (acquired) {
            try { releaseControlLease(serial, sessionKey); }
            catch { console.warn("[mcp] Control lease was no longer owned by MCP; left current owner intact"); }
          }
          activeWrites.delete(serial);
        }
      });
    }
    input("tap", "Tap a screen coordinate", { x: coord, y: coord }, ({ x, y }) => ["tap", String(x), String(y)]);
    input("swipe", "Swipe between screen coordinates", { x1: coord, y1: coord, x2: coord, y2: coord, duration_ms: z.number().int().min(50).max(2000) },
      ({ x1, y1, x2, y2, duration_ms }) => ["swipe", ...[x1, y1, x2, y2, duration_ms].map(String)]);
    input("press_key", "Press a navigation key", { key: z.enum(["BACK", "HOME", "APP_SWITCH", "ENTER", "WAKEUP"]) }, ({ key }) => ["keyevent", "KEYCODE_" + key]);
    input("type_ascii", "Enter safe ASCII letters, digits, spaces and basic punctuation", { text: z.string().regex(/^[A-Za-z0-9 .,_@+:-]{1,200}$/) },
      ({ text }) => ["text", text.replaceAll(" ", "%s")]);
  }
  return server;
}
