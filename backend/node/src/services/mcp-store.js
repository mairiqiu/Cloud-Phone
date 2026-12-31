import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKEND_DATA_PATH } from "../config/paths.js";

export function validateMcpDevices(devices) {
  if (!Array.isArray(devices) || !devices.length || devices.length > 50 ||
      devices.some((id) => typeof id !== "string" || !/^[A-Za-z0-9_.:\[\]%-]{1,256}$/.test(id) || id.startsWith("-"))) {
    throw new Error("Select 1–50 exact Android serials");
  }
  return [...new Set(devices)];
}

export function createMcpStore(directory = BACKEND_DATA_PATH) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const filename = path.join(directory, "mcp.db");
  fs.closeSync(fs.openSync(filename, "a", 0o600));
  if (process.platform !== "win32") fs.chmodSync(filename, 0o600);
  const db = new DatabaseSync(filename);
  db.exec(`
    CREATE TABLE IF NOT EXISTS mcp_settings (id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL);
    INSERT OR IGNORE INTO mcp_settings VALUES (1, 0);
    CREATE TABLE IF NOT EXISTS mcp_keys (
      id TEXT PRIMARY KEY, hash TEXT UNIQUE NOT NULL, label TEXT NOT NULL,
      devices TEXT NOT NULL, control INTEGER NOT NULL, createdAt INTEGER NOT NULL,
      lastUsedAt INTEGER, identities TEXT NOT NULL DEFAULT '{}'
    );
    CREATE TABLE IF NOT EXISTS mcp_audit (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, time INTEGER NOT NULL, keyId TEXT NOT NULL,
      action TEXT NOT NULL, serial TEXT, outcome TEXT NOT NULL
    );
  `);
  if (!db.prepare("PRAGMA table_info(mcp_keys)").all().some(column => column.name === "identities")) {
    db.exec("ALTER TABLE mcp_keys ADD COLUMN identities TEXT NOT NULL DEFAULT '{}'");
  }
  const hash = (token) => crypto.createHash("sha256").update(token).digest("hex");
  const secret = () => "cp_mcp_" + crypto.randomBytes(32).toString("base64url");
  const publicKey = (row) => row ? {
    id: row.id, label: row.label, devices: JSON.parse(row.devices), control: Boolean(row.control),
    createdAt: row.createdAt, lastUsedAt: row.lastUsedAt,
  } : null;
  const enabled = () => Boolean(db.prepare("SELECT enabled FROM mcp_settings WHERE id=1").get().enabled);
  const keyById = (id) => db.prepare("SELECT * FROM mcp_keys WHERE id=?").get(id);
  const record = (keyId, action, serial, outcome) => {
    db.prepare("INSERT INTO mcp_audit(time,keyId,action,serial,outcome) VALUES(?,?,?,?,?)")
      .run(Date.now(), keyId, action, serial ?? null, outcome);
    db.exec("DELETE FROM mcp_audit WHERE seq <= (SELECT MAX(seq)-500 FROM mcp_audit)");
  };
  return {
    enabled,
    setEnabled(value) {
      if (typeof value !== "boolean") throw new Error("enabled must be a boolean");
      db.prepare("UPDATE mcp_settings SET enabled=? WHERE id=1").run(Number(value));
      record("admin", value ? "enable" : "disable", null, "ok");
    },
    list() {
      return db.prepare("SELECT * FROM mcp_keys ORDER BY createdAt DESC").all().map(publicKey);
    },
    audit() {
      return db.prepare("SELECT time,keyId,action,serial,outcome FROM mcp_audit ORDER BY seq DESC LIMIT 100").all();
    },
    create({ label, devices, control = false }, identities) {
      if (typeof label !== "string" || !label.trim() || label.length > 48) throw new Error("Name must be 1–48 characters");
      const serials = validateMcpDevices(devices);
      const binding = Object.fromEntries(serials.map(serial => [serial, identities?.[serial]]));
      if (serials.some(serial => !/^[a-f0-9]{64}$/.test(binding[serial] ?? ""))) {
        throw new Error("Unable to confirm selected Android device identity");
      }
      if (typeof control !== "boolean") throw new Error("control must be a boolean");
      if (db.prepare("SELECT COUNT(*) AS count FROM mcp_keys").get().count >= 100) throw new Error("Maximum 100 keys");
      const id = crypto.randomUUID(), token = secret();
      db.prepare("INSERT INTO mcp_keys(id,hash,label,devices,control,createdAt,lastUsedAt,identities) VALUES(?,?,?,?,?,?,NULL,?)")
        .run(id, hash(token), label.trim(), JSON.stringify(serials), Number(control), Date.now(), JSON.stringify(binding));
      record(id, "create", null, "ok");
      return { token, key: publicKey(keyById(id)) };
    },
    rotate(id) {
      const token = secret();
      if (!db.prepare("UPDATE mcp_keys SET hash=?, lastUsedAt=NULL WHERE id=?").run(hash(token), id).changes) return null;
      record(id, "rotate", null, "ok");
      return { token, key: publicKey(keyById(id)) };
    },
    revoke(id) {
      const revoked = Boolean(db.prepare("DELETE FROM mcp_keys WHERE id=?").run(id).changes);
      if (revoked) record(id, "revoke", null, "ok");
      return revoked;
    },
    authenticate(token) {
      if (!enabled() || typeof token !== "string" || !/^cp_mcp_[A-Za-z0-9_-]{43}$/.test(token)) return null;
      const row = db.prepare("SELECT * FROM mcp_keys WHERE hash=?").get(hash(token));
      if (!row) return null;
      db.prepare("UPDATE mcp_keys SET lastUsedAt=? WHERE id=?").run(Date.now(), row.id);
      return { ...publicKey(row), identities: JSON.parse(row.identities) };
    },
    record,
    close: () => db.close(),
  };
}
let store;
export function getMcpStore() { return store ??= createMcpStore(); }
