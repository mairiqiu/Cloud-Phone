import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createMcpStore } from "../src/services/mcp-store.js";
import { buildMcpServer, collectMcpIdentities } from "../src/services/mcp-tools.js";
import { handleMcpRequest } from "../src/routes/mcp-routes.js";
import { acquireControlLease, releaseControlLease } from "../src/services/device-control-lease.js";

test("MCP persistence, actual SDK HTTP client, permissions and rotation", async () => {
  const directory = mkdtempSync(join(tmpdir(), "cloud-phone-mcp-"));
  let store = createMcpStore(directory);
  let commands = [];
  let screenshots = [];
  let androidId = "1111222233334444";
  let transportId = 7;
  const adb = async (args) => {
    if (args[0] === "devices") return { stdout: "List of devices attached\nallowed\tdevice transport_id:" + transportId + "\nprivate\tdevice transport_id:8\n" };
    if (args[3] === "settings") return { stdout: androidId };
    if (args[2] === "exec-out") { screenshots.push(args); return { stdout: Buffer.from([137,80,78,71,13,10,26,10,0]) }; }
    commands.push(args);
    return { stdout: "" };
  };
  const server = http.createServer((req, res) => handleMcpRequest(req, res, {
    store, build: opts => buildMcpServer({ ...opts, adb }),
  }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = new URL("http://127.0.0.1:" + server.address().port + "/api/mcp");
  const identities = await collectMcpIdentities(["allowed"], adb);
  assert.throws(() => store.create({ label: "Unbound", devices: ["allowed"] }), /Unable to confirm/);
  const key = store.create({ label: "Reader", devices: ["allowed"] }, identities);
  const oldEnv = process.env.CLOUD_PHONE_CONTROL_ENFORCE;
  const clients = [];
  async function connect(token) {
    const client = new Client({ name: "test", version: "1" });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: "Bearer " + token, "x-forwarded-proto": "https" } },
    }));
    return client;
  }
  async function status(token, opts = {}) {
    const headers = { "x-forwarded-proto": "https", Authorization: "Bearer " + token, ...opts };
    return (await fetch(url, { headers })).status;
  }
  try {
    assert.equal(await status(key.token), 503);
    assert.equal(readFileSync(join(directory, "mcp.db")).includes(key.token), false);
    assert.equal(readFileSync(join(directory, "mcp.db")).includes(androidId), false);
    assert.equal(JSON.stringify(store.list()).includes(identities.allowed), false);
    store.setEnabled(true);
    assert.equal(await status("invalid"), 401);
    assert.equal(await status(key.token, { "x-forwarded-proto": "http" }), 403);
    assert.equal(await status(key.token, { origin: "https://attacker.invalid" }), 403);
    assert.equal(await status(key.token), 405);
    const reader = await connect(key.token);
    assert.deepEqual((await reader.listTools()).tools.map(t => t.name), ["list_devices", "screenshot"]);
    const listed = await reader.callTool({ name: "list_devices", arguments: {} });
    assert.equal(listed.content[0].text, '[{"serial":"allowed"}]');
    const denied = await reader.callTool({ name: "screenshot", arguments: { serial: "private" } });
    assert.equal(denied.isError, true);
    const shot = await reader.callTool({ name: "screenshot", arguments: { serial: "allowed" } });
    assert.equal(shot.content[0].type, "image");
    assert.deepEqual(screenshots, [["-t","7","exec-out","screencap","-p"]]);
    // The same network serial can appear with a different physical Android ID.
    androidId = "5555666677778888";
    transportId = 9;
    assert.equal((await reader.listTools()).tools.length, 2);
    assert.equal((await reader.callTool({ name: "screenshot", arguments: { serial: "allowed" } })).isError, true);
    assert.equal((await reader.callTool({ name: "list_devices", arguments: {} })).content[0].text, "[]");
    assert.equal(screenshots.length,1);
    androidId = "1111222233334444";
    transportId = 10;
    assert.equal((await reader.callTool({ name: "screenshot", arguments: { serial: "allowed" } })).isError, undefined);
    assert.deepEqual(screenshots[1], ["-t","10","exec-out","screencap","-p"]);
    const controller = store.create({ label: "Control", devices: ["allowed"], control: true }, identities);
    const writer = await connect(controller.token);
    const tap = () => writer.callTool({ name: "tap", arguments: { serial: "allowed", x: 10, y: 20 } });
    delete process.env.CLOUD_PHONE_CONTROL_ENFORCE;
    assert.equal((await tap()).isError, true);
    process.env.CLOUD_PHONE_CONTROL_ENFORCE = "1";
    acquireControlLease("allowed", "human", { label: "human" });
    assert.equal((await tap()).isError, true);
    assert.equal(commands.length, 0);
    releaseControlLease("allowed", "human");
    androidId = "5555666677778888";
    assert.equal((await tap()).isError, true);
    assert.equal(commands.length,0);
    androidId = "1111222233334444";
    assert.notEqual((await tap()).isError, true);
    assert.deepEqual(commands, [["-t", "10", "shell", "input", "tap", "10", "20"]]);
    const input = await writer.callTool({ name: "type_ascii", arguments: { serial: "allowed", text: "SENSITIVE text" } });
    assert.notEqual(input.isError, true);
    assert.equal(JSON.stringify(store.audit()).includes("SENSITIVE"), false);
    assert.equal(JSON.stringify(store.audit()).includes("private"), false);
    const rotated = store.rotate(key.key.id);
    assert.equal(await status(key.token), 401);
    assert.equal(await status(rotated.token), 405);
    store.close(); store = createMcpStore(directory);
    assert.equal(await status(rotated.token), 405);
    assert.equal(store.revoke(key.key.id), true);
    assert.equal(await status(rotated.token), 401);
    store.setEnabled(false);
    assert.equal(await status(controller.token), 503);
  } finally {
    if (oldEnv === undefined) delete process.env.CLOUD_PHONE_CONTROL_ENFORCE;
    else process.env.CLOUD_PHONE_CONTROL_ENFORCE = oldEnv;
    await Promise.all(clients.map(c => c.close()));
    server.close(); server.closeAllConnections();
    store.close(); rmSync(directory, { recursive: true, force: true });
  }
});

test("actual application gate: viewer and bearer cannot manage MCP, administrator uses encrypted requests", { skip: process.platform === "win32" ? "POSIX fake ADB executable" : false }, async () => {
  const { execFileSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const directory = mkdtempSync(join(tmpdir(), "cloud-phone-mcp-auth-"));
  const fakeAdb = join(directory, "adb");
  writeFileSync(fakeAdb, '#!/bin/sh\nif [ "$1" = "devices" ]; then printf "mock\\tdevice transport_id:8\\n"; else printf "1111222233334444\\n"; fi\n', { mode: 0o700 });
  try {
    execFileSync(process.execPath, ["--input-type=module", "-e", `
      import assert from "node:assert/strict";
      import { once } from "node:events";
      import { createApp } from "./backend/node/src/app.js";
      import { createShareToken } from "./backend/node/src/services/share-tokens.js";
      import { changePassword } from "./backend/node/src/services/auth-service.js";
      import { encryptPayload, decryptPayload } from "./backend/node/src/utils/api-crypto.js";
      const app = createApp();
      app.listen(0, "127.0.0.1");
      await once(app, "listening");
      const base = "http://127.0.0.1:" + app.address().port;
      const session = (await changePassword("admin","test-only-password")).session;
      const share = createShareToken({label:"viewer"}).token;
      const admin = { Cookie: "cloud_phone_session=" + session.token, "Content-Type": "application/json" };
      const api = "/api/mcp-admin";
      const request = (path, method, body, headers = admin) => fetch(base+path, {
        method, headers, ...(body===undefined ? {} : { body:JSON.stringify(encryptPayload(body,session.encryptionKey)) })
      });
      try {
        assert.equal((await request(api,"GET",undefined,{})).status,401);
        assert.equal((await request(api,"GET",undefined,{Cookie:"cloud_phone_share="+share})).status,403);
        assert.equal((await request(api+"/settings","POST",{enabled:true},{Cookie:"cloud_phone_share="+share})).status,403);
        assert.equal((await request(api+"/settings","POST",{enabled:true})).status,200);
        const created = await request(api+"/keys","POST",{label:"test",devices:["mock"]});
        assert.equal(created.status,201);
        const { token, key } = decryptPayload(await created.json(),session.encryptionKey);
        assert.ok(token.startsWith("cp_mcp_"));
        assert.equal((await request(api,"GET",undefined,{Authorization:"Bearer "+token})).status,401);
        const listing = decryptPayload(await (await request(api,"GET")).json(),session.encryptionKey);
        assert.equal(listing.enabled,true);
        assert.equal(listing.keys[0].id,key.id);
        assert.equal(JSON.stringify(listing).includes(token),false);
        const status = await fetch(base+"/api/mcp",{headers:{Authorization:"Bearer "+token,"x-forwarded-proto":"https"}});
        assert.equal(status.status,405);
        assert.equal((await request(api+"/keys/"+key.id+"/rotate","POST",{})).status,400);
        const rotated = await request(api+"/keys/"+key.id+"/rotate","POST",{confirm:true});
        assert.equal(rotated.status,200);
        const replacement = decryptPayload(await rotated.json(),session.encryptionKey).token;
        assert.notEqual(replacement,token);
        assert.equal((await fetch(base+"/api/mcp",{headers:{Authorization:"Bearer "+token,"x-forwarded-proto":"https"}})).status,401);
        assert.equal((await fetch(base+"/api/mcp",{headers:{Authorization:"Bearer "+replacement,"x-forwarded-proto":"https"}})).status,405);
        assert.equal((await request(api+"/keys/"+key.id,"DELETE")).status,200);
        assert.equal((await fetch(base+"/api/mcp",{headers:{Authorization:"Bearer "+token,"x-forwarded-proto":"https"}})).status,401);
      } finally { await new Promise(resolve => app.close(resolve)); }
    `], { cwd: fileURLToPath(new URL("../../../", import.meta.url)), env: { ...process.env, CLOUD_PHONE_DATA_DIR: directory, CLOUD_PHONE_ADB_PATH: fakeAdb }, stdio: "pipe" });
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("existing MCP database migrates without silently granting device identity", () => {
  const directory = mkdtempSync(join(tmpdir(), "cloud-phone-mcp-old-"));
  try {
    const db = new DatabaseSync(join(directory, "mcp.db"));
    db.exec("CREATE TABLE mcp_keys (id TEXT PRIMARY KEY, hash TEXT UNIQUE NOT NULL, label TEXT NOT NULL, devices TEXT NOT NULL, control INTEGER NOT NULL, createdAt INTEGER NOT NULL, lastUsedAt INTEGER)");
    const token = "cp_mcp_" + "a".repeat(43);
    db.prepare("INSERT INTO mcp_keys VALUES (?,?,?,?,?,?,NULL)").run("legacy", createHash("sha256").update(token).digest("hex"), "Old", '["allowed"]', 1, Date.now());
    db.close();
    const store = createMcpStore(directory);
    try {
      store.setEnabled(true);
      assert.deepEqual(store.authenticate(token).identities, {});
      assert.equal(store.list()[0].identities, undefined);
      assert.equal(store.list()[0].devices[0], "allowed");
      const rotated = store.rotate("legacy");
      assert.deepEqual(store.authenticate(rotated.token).identities, {});
      assert.equal(store.authenticate(token), null);
    } finally { store.close(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
