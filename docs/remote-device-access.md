# 远程真机访问与开发交接

适用稳定分支：`main`。项目基于上游 Cloud-Phone v1.29.1 独立维护；保留已有 Web、Android 伴侣 App、iOS WDA 等能力。本页是远程功能索引和维护入口。

## 1. 架构

```mermaid
flowchart LR
  PC[电脑原生 adb] -->|本机 TCP Smart Socket| CLI[Go CLI]
  CLI -->|HTTPS 登录与 WSS| HTTP[Cloud-Phone HTTPS 入口]
  WEB[Web / Android App] -->|已有接口| HTTP
  AGENT[MCP Agent] -->|HTTPS Streamable HTTP| HTTP
  HTTP --> BACK[Node 后端：鉴权、设备权限、租约]
  BACK --> ADB[已有 ADB Server]
  ADB --> PHONE[已配对的 Android 真机]
```

外部客户端只使用现有 HTTPS 入口，不需要公开 NAS 的 ADB socket，也不依赖 Cloudflare；局域网、私网或正确配置的 HTTPS 反向代理均可。完整信任的 SSH 转发属于另一条可选管理路径，不等于受限 WSS 中转。iOS WDA 使用上游独立链路，以下 ADB/MCP 功能不适用于 iOS。

## 2. 功能与文档

| 功能 | 用途 | 详细文档 |
| --- | --- | --- |
| Go CLI ADB over WSS | 管理员登录、会话、设备清单、对选定设备临时开启原生 ADB 中转 | [CLI 使用与构建](../tools/cloud-phone-adb/README.md) · [发布下载](https://github.com/mairiqiu/Cloud-Phone/releases/latest) |
| 远程 MCP | 只读观察或限权设备控制，供 Agent 使用 | [远程 MCP](remote-mcp.md) |
| 无线 ADB 重连 | 已配对手机的动态端口发现、手动重连、可选自动重连 | [自动重连](adb-auto-reconnect.md) |
| HTTPS 接入 | Cloudflare Tunnel / Tailscale / WARP、TLS 证书信任 | [远程访问](remote-access-cloudflare.md) |
| 原生 SSH 转发 | 已信任管理员的完整 ADB，以及独立 scrcpy 视频/控制通道 | [SSH 与 scrcpy / QtScrcpy](remote-adb.md) |
| 移动导航与设备去重 | 小屏抽屉、同一设备的多 ADB transport 去重、历史离线设备重连 | 见下文 |

## 3. 模块边界

| 目录或文件 | 职责 |
| --- | --- |
| `tools/cloud-phone-adb/` | Go 跨平台 CLI；`main.go` 命令入口、`auth*.go` 登录、`session*.go` 会话、`origin.go` TLS 约束、`relay.go` 本地 TCP/WSS 转发 |
| `backend/node/src/services/adb-relay.js` | 30 分钟临时授权、设备 Android ID 摘要与 transport 验证、ADB Smart Socket 命令边界、连接数和撤销 |
| `backend/node/src/app.js` / `backend/node/src/ws/device-websocket-server.js` | HTTP 权限、HTTPS 检查、WSS 握手与中继入口 |
| `backend/node/src/routes/mcp-routes.js` | MCP Streamable HTTP 和管理入口 |
| `backend/node/src/services/mcp-store.js` / `mcp-tools.js` | 密钥、白名单、权限、审计与设备工具实现 |
| `backend/node/src/services/adb-auto-reconnect.js` / `device-gallery.js` / `device-list-service.js` / `device-transport.js` | 重连与设备身份校验、去重 |
| `frontend/web/src/components/AdbRelayDialog.vue` / `McpPanel.vue` | 管理员设置、启停中继与 MCP 管理 |
| `frontend/web/src/components/MobileNavDrawer.vue` / `AppShell.vue` / `ConsoleLayout.vue` | 窄屏抽屉导航；复用原权限与页面入口 |
| `frontend/web/vite.config.js` / `ws-proxy.mjs` | 开发与生产 WebSocket 代理 |
| `.github/workflows/cloud-phone-adb-release.yml` | 独立 Go CLI 构建验证，不发布正式 Release |
| `.github/workflows/project-release.yml` | main 分支手动统一发布 APK、JAR、Go CLI 与 F-Droid |

同一台 Android 可能同时通过 IP:port 和 mDNS 出现；后端必须先验证设备身份再合并，不以型号或设备名判断。保留有效会话和选中的 transport，不通过主动断开其他设备来去重。离线记录用于已登记设备的手动重连，自动扫描默认关闭。窄屏导航打开抽屉后选择入口会关闭抽屉；桌面布局与原管理员/只读分享权限不变。

## 4. 新增接口摘要（非完整上游 API）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/adb-relay/devices` | 需要管理员登录和可信 HTTPS；查询设备及中继状态 |
| GET/POST/DELETE | `/api/devices/:serial/adb-relay` | 查询、明确开启或撤销指定在线设备中继；使用现有管理会话 |
| WSS | `/api/adb-relay/ws` | CLI 的二进制 Smart Socket 流；不是 Android adbd 直连 |
| POST | `/api/mcp` | MCP Streamable HTTP，Bearer Key，默认不启用 |
| GET | `/api/mcp-admin` | 管理 MCP 状态与密钥；必须管理员会话 |
| POST | `/api/mcp-admin/settings` / `/api/mcp-admin/keys` | 管理开关与密钥；具体请求以路由和 MCP 管理 UI 为准 |

MCP 工具：`list_devices`、`screenshot`（观察）；`tap`、`swipe`、`press_key`、`type_ascii`（需额外控制权限及租约）。不是把所有原有 HTTP API 开放给 Agent；不允许任意 shell、全局设备管理、安装或文件传输。Go CLI 可用 native adb 的 devices/shell/exec/sync 等受支持能力；不支持管理 NAS ADB Server、跨设备命令和 scrcpy 独立视频流。具体以测试与文档为准。

## 5. 开发、构建与验证

检出本仓库的 `main`（开发内容先在功能分支验证）。保留上游安装与构建说明；新增模块验证：

```bash
npm --prefix backend/node ci
node --test backend/node/test/*.test.js
cd frontend/web && npm ci && npm run build
# 再从仓库根目录：
cd tools/cloud-phone-adb
go test ./...
go vet ./...
go build -trimpath -o cloud-phone-adb .
```

Go 版本见 go.mod。发布流程测试 Linux 构建入口并交叉构建 Windows、Linux、macOS（amd64/arm64）；每个平台独立 ZIP 含 CLI 与 README，SHA256SUMS.txt 用于核验。客户端是单文件 Go 程序，需要另有原生 Android platform-tools 的 adb。不要在发布包放本地服务器证书、配对文件、会话或密码。

验收边界：真实 Android 真机上已验证一次从外部 CLI 经现有 HTTPS/WSS 的 ADB 查询、操作与撤销中继；模拟测试覆盖权限拒绝、身份/transport 变化和各种 CLI/ADB 情况。手机重启后的长期无线重连、桌面 scrcpy 额外通道、不同客户端环境和 iOS 接入须另行实测。不要把交叉编译成功当作每台平台真机运行通过。

## 6. 部署与安全

- 使用本仓库稳定版本源码和原项目部署方法；升级前备份原有数据与镜像，保留 ADB 配对文件和数据库，确认 TLS 信任与 WSS 代理正常。不应为 CLI 新增公网端口。
- 中继默认关闭，临时授权到期、管理员会话撤销或手动关闭时断开；控制租约丢失、目标身份变化也会拒绝。手机自身的无线调试配对保持不变。
- MCP 必须单独启用，密钥明文仅在创建后显示一次；不要把密钥放在 URL 或源码，按需轮换与撤销。严格控制租约按 [MCP 指南](remote-mcp.md) 配置。
- 本地记住登录只保存会话而非密码，限制文件权限；不用时停止 CLI、撤销服务端授权并注销。不得把本地 ADB 监听转发公网。
- 维护者新增功能或升级时应更新本页及对应模块文档，保留测试和已知限制；不修改上游许可证或把私有部署详情写入仓库。
