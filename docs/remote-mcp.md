# Remote MCP / 远程 MCP

Cloud-Phone includes an opt-in Android MCP endpoint, with no separate service or public ADB port. See [remote ADB](remote-adb.md) if you need the **full trusted native ADB CLI** instead.

## 管理后台

1. Open Cloud-Phone over trusted HTTPS and sign in as administrator.
2. Open **MCP** in the sidebar (narrow screens: use the top-left navigation drawer).
3. Enable remote MCP if needed. The switch defaults to off and is persisted.
4. Name a key and select the exact online Android devices it may access. The server verifies their Android ID and binds its SHA-256 hash; it does not preserve or expose the raw ID. Default is read-only; control also requires strict control leases configured by the operator.
5. Copy the generated key or client JSON, then hide the key. It is shown only once. Existing keys survive backend restart; rotate to replace a key or revoke to delete it. Disable the service to immediately reject new requests without destroying keys.
6. Keep the key in your agent's secret store. Never use it in URLs, logs, screenshots, Git or a public chat. The key is not a Cloud-Phone administrator password; only an authenticated administrator can manage keys.

The database stores a SHA-256 hash of a cryptographically random 256-bit secret and metadata, not the secret. Audit records keep timestamp, key identifier, action, authorized serial and outcome, not text typed into the device or screenshots; the latest 500 actions are retained.

## Client connection

Copy the URL from the MCP management page, e.g. `https://cloud-phone.example.org/api/mcp`. It uses official MCP Streamable HTTP (stateless POST + JSON responses) and separate Bearer authentication. It is not SSE-only or the ADB device protocol.

A typical client configuration (format varies by client):

```json
{
  "mcpServers": {
    "cloud-phone": {
      "type": "http",
      "url": "https://cloud-phone.example.org/api/mcp",
      "headers": { "Authorization": "Bearer <MCP_KEY>" }
    }
  }
}
```

For a client incapable of custom headers, use a compatible MCP client or a trusted local adapter; do not put the key into the URL. If using Cloudflare Access, configure its service token headers as required by your Access policy in addition to the MCP Bearer key. Don't remove Cloud-Phone authentication.

## HTTPS and access control

Use the existing HTTPS frontend reverse proxy and route `/api/mcp` unchanged (no response buffering or auth header stripping). The built-in frontend forwards the HTTPS scheme over loopback; the MCP endpoint only trusts the forwarded HTTPS indicator from loopback, or real TLS directly. For non-loopback bridge-network backends use genuine backend TLS or an HTTPS reverse proxy on the same backend host; direct plain HTTP is rejected. Keep backend HTTP bound to loopback wherever possible. Cloudflare Tunnel can target the HTTPS frontend; configure its origin TLS trust rather than disabling certificate verification. Never publish port 5037 or the backend HTTP port. Limit access using your firewall, Tailscale or Cloudflare Access if you expose the service.

## Tools and limits

| Tool | Permission |
| --- | --- |
| `list_devices` | Read-only, lists only authorized online Android devices |
| `screenshot` | Read-only, returns image of authorized device |
| `tap`, `swipe`, `press_key`, `type_ascii` | Explicit control permission and strict leases |

Set `CLOUD_PHONE_CONTROL_ENFORCE=1` on backend and recreate it before granting MCP control keys. This is the existing Cloud-Phone strict lease setting: human users also must hold control before changing device state. The MCP tool acquires a short lease, never forcefully preempts existing controllers, and releases its own lease when done. A human administrator may deliberately take control. Disabling the service, rotating or revoking a key denies new operations; an already-dispatched Android input may finish. Native ADB callers are outside the web lease system, so do not share native ADB access concurrently.

Wireless debugging serials may change if the device's IP or port changes. Exact serial allowlists intentionally fail closed for a changed serial: create a new key for the new serial and revoke the previous key. An ADB serial alone is not a physical-device identity. Each operation checks the enrolled Android ID hash and uses the currently verified ADB transport ID for capture/input, so a different ordinary device reusing the same endpoint is denied. Android ID is not hardware-backed attestation: trust the Android OS and local ADB daemon. Old keys without identity bindings fail closed and must be revoked/re-created with the intended online device. After a ROM reset or changed Android ID, create a new key rather than silently rebind. No wildcard, automatic authorization, arbitrary shell, file transfer, app installation, or iOS support is provided by this endpoint. Typed text is intentionally limited to safe ASCII characters. Read-only screenshot keys can still disclose what appears on the authorized phone; issue only to trusted agents.

The SDK handles MCP negotiation and tool list/call requests. The server deliberately does not maintain resumable sessions or SSE subscriptions.

## Verification

From repository root: `node --test backend/node/test/*.test.js`. This includes actual MCP SDK client HTTP negotiation and real app administrator/viewer gating, with mock Android devices and temporary auth databases. Frontend: `cd frontend/web && npm ci && npm run build`. No live-device actions are part of automated tests; validate an unprivileged screenshot with your own device before enabling controls.
