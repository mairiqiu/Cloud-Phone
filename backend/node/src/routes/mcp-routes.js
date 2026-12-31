import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { getMcpStore } from "../services/mcp-store.js";
import { buildMcpServer, collectMcpIdentities } from "../services/mcp-tools.js";
import { isControlEnforced } from "../services/device-control-lease.js";
import { readJsonBody, sendJson } from "../utils/http.js";
import { readProtectedJsonBody, sendProtectedJson } from "../utils/protected-http.js";
import { isSecureRequest } from "../utils/request-https.js";
import { serverConfig } from "../config/env.js";

function rpcError(res, status, message, headers = {}) {
  sendJson(res, status, { jsonrpc: "2.0", error: { code: -32000, message }, id: null }, headers);
}

export async function handleMcpRequest(req, res, { store = getMcpStore(), build = buildMcpServer } = {}) {
  res.setHeader("Cache-Control", "no-store");
  // Native MCP clients need no Origin header. Browser origins must be explicitly configured, not '*'.
  const origin = req.headers.origin;
  if (origin && ![serverConfig.frontendOrigin, ...(serverConfig.corsAllowOrigins ?? [])].filter(o => o !== "*").includes(origin)) {
    return rpcError(res, 403, "Origin is not allowed");
  }
  if (!req.socket.encrypted && (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress) || !isSecureRequest(req))) return rpcError(res, 403, "HTTPS is required");
  if (!store.enabled()) return rpcError(res, 503, "Remote MCP is disabled");
  if (req.url?.includes("?")) return rpcError(res, 400, "Query parameters are not accepted");
  const bearer = /^Bearer (\S+)$/i.exec(String(req.headers.authorization ?? ""))?.[1];
  const principal = store.authenticate(bearer);
  if (!principal) return rpcError(res, 401, "A valid MCP Bearer key is required", { "WWW-Authenticate": 'Bearer realm="Cloud-Phone MCP"' });
  if (req.method !== "POST") {
    return rpcError(res, 405, "Only POST is supported in stateless mode", { Allow: "POST" });
  }
  if (!/^application\/json(?:\s*;|$)/i.test(String(req.headers["content-type"] ?? ""))) return rpcError(res, 415, "JSON is required");
  let body;
  try { body = await readJsonBody(req, { maxBytes: 65536 }); }
  catch { if (!res.destroyed) rpcError(res, 400, "Invalid or oversized MCP message"); return; }
  // Stateless transport: a fresh SDK server per request, no server-side MCP session.
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  const server = build({ store, token: bearer, principal });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch {
    if (!res.headersSent) rpcError(res, 500, "MCP request failed");
    else if (!res.writableEnded) res.end();
  } finally {
    await server.close();
  }
}

export async function handleMcpAdminRoute(req, res, method, pathname, store = getMcpStore()) {
  if (!/^\/api\/mcp-admin(?:\/|$)/.test(pathname)) return false;
  res.setHeader("Cache-Control", "no-store");
  const send = (status, body) => sendProtectedJson(res, status, body);
  try {
    if (method === "GET" && pathname === "/api/mcp-admin") {
      send(200, { success: true, enabled: store.enabled(), keys: store.list(), audit: store.audit(), controlAvailable: isControlEnforced() });
    } else if (method === "POST" && pathname === "/api/mcp-admin/settings") {
      const { enabled } = await readProtectedJsonBody(req, res);
      store.setEnabled(enabled);
      send(200, { success: true, enabled });
    } else if (method === "POST" && pathname === "/api/mcp-admin/keys") {
      const body = await readProtectedJsonBody(req, res);
      if (body.control && !isControlEnforced()) throw new Error("Enable CLOUD_PHONE_CONTROL_ENFORCE=1 before issuing control keys");
      const identities = await collectMcpIdentities(body.devices);
      send(201, { success: true, ...store.create(body, identities) });
    } else {
      const match = pathname.match(/^\/api\/mcp-admin\/keys\/([a-f0-9-]{36})(\/rotate)?$/);
      if (!match) send(404, { success: false, message: "Unknown MCP management endpoint" });
      else if (method === "POST" && match[2]) {
        // An encrypted request is required for rotation, even though no parameters are needed.
        const { confirm } = await readProtectedJsonBody(req, res);
        if (confirm !== true) throw new Error("Confirm key rotation");
        const result = store.rotate(match[1]);
        send(result ? 200 : 404, result ? { success: true, ...result } : { success: false, message: "Key not found" });
      } else if (method === "DELETE" && !match[2]) {
        const revoked = store.revoke(match[1]);
        send(revoked ? 200 : 404, { success: revoked, message: revoked ? undefined : "Key not found" });
      } else send(405, { success: false, message: "Method not allowed" });
    }
  } catch (error) {
    // Do not include database or credential details in error responses.
    const message = error instanceof Error && /^(Name must|Select 1|control must|enabled must|Maximum 100|Enable CLOUD_PHONE|Confirm key rotation|Unable to confirm selected Android device identity)/.test(error.message)
      ? error.message : "MCP management request failed";
    send(400, { success: false, message });
  }
  return true;
}
