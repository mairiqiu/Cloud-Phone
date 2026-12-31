import http from "node:http";
import https from "node:https";

function buildUpgradeResponse(statusCode, statusMessage, headers) {
  const headerLines = Object.entries(headers ?? {})
    .map(([key, value]) => {
      if (value == null) {
        return "";
      }

      const normalized = Array.isArray(value) ? value.join(", ") : String(value);
      return `${key}: ${normalized}`;
    })
    .filter(Boolean);

  return `HTTP/1.1 ${statusCode} ${statusMessage}\r\n${headerLines.join("\r\n")}\r\n\r\n`;
}

function isLoopbackHost(hostname) {
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1" || hostname === "[::1]";
}

function proxyUpgradeRequest(clientReq, clientSocket, clientHead, backendOrigin, requestUrl, frontendHttps) {
  const backendUrl = new URL(backendOrigin);
  const isTls = backendUrl.protocol === "https:";
  const backendClient = isTls ? https : http;
  // 与 server.mjs 的 HTTP 反代保持同一套信任策略：环回后端接受自签证书。
  const insecure = process.env.BACKEND_TLS_INSECURE === "1" || isLoopbackHost(backendUrl.hostname);
  const proxyReq = backendClient.request({
    hostname: backendUrl.hostname,
    port: backendUrl.port || (isTls ? 443 : 80),
    path: `${requestUrl.pathname}${requestUrl.search}`,
    method: clientReq.method,
    ...(isTls ? { rejectUnauthorized: !insecure } : {}),
    headers: {
      ...clientReq.headers,
      host: backendUrl.host,
      // Overwrite a client-supplied header; only the actual frontend TLS state is trusted.
      "x-forwarded-proto": frontendHttps ? "https" : "http",
    },
  });

  const destroyBoth = () => {
    clientSocket.destroy();
    proxyReq.destroy();
  };

  proxyReq.on("error", destroyBoth);

  proxyReq.on("response", (proxyRes) => {
    if (requestUrl.pathname === "/api/adb-relay/ws") {
      // A denied authorization is an HTTP response, not an unexplained EOF.
      // Do not forward arbitrary backend headers or body over the upgrade.
      const code = proxyRes.statusCode ?? 502;
      proxyRes.resume();
      clientSocket.end(`HTTP/1.1 ${code} ${http.STATUS_CODES[code] ?? "Denied"}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      return;
    }
    proxyRes.resume();
    destroyBoth();
  });

  proxyReq.on("upgrade", (proxyRes, proxySocket, proxyHead) => {
    clientSocket.write(
      buildUpgradeResponse(proxyRes.statusCode ?? 101, proxyRes.statusMessage ?? "Switching Protocols", proxyRes.headers),
    );

    // Upgrade parsers may read bytes beyond HTTP headers. Return each
    // direction to its actual recipient, never echo backend frames upstream.
    if (proxyHead?.length) clientSocket.write(proxyHead);
    if (clientHead?.length) proxySocket.write(clientHead);

    proxySocket.pipe(clientSocket);
    clientSocket.pipe(proxySocket);

    proxySocket.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => proxySocket.destroy());
  });

  proxyReq.end();
}

/**
 * Forward browser WebSocket upgrades (/api/*) to the Node backend.
 * @param {import("node:http").Server | import("node:https").Server} server
 * @param {{ backendOrigin: string, frontendPort: number, frontendHttps?: boolean }} options
 */
export function attachApiWebSocketProxy(server, options) {
  const { backendOrigin, frontendPort, frontendHttps = false } = options;
  const pageScheme = frontendHttps ? "https" : "http";

  server.on("upgrade", (clientReq, clientSocket, clientHead) => {
    const requestUrl = new URL(clientReq.url ?? "/", `${pageScheme}://127.0.0.1:${frontendPort}`);

    if (!requestUrl.pathname.startsWith("/api/")) {
      clientSocket.destroy();
      return;
    }

    proxyUpgradeRequest(clientReq, clientSocket, clientHead, backendOrigin, requestUrl, frontendHttps);
  });
}
