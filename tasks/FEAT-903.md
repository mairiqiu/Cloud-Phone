# 任务单 FEAT-903：Cloudflare Tunnel 安全部署指南

## 基本信息
- 任务ID: FEAT-903
- 角色: coder
- 状态: done
- 依赖: 无
- 写入域: docs/remote-access-cloudflare.md, docker-cloud-phone/docker-compose.tunnel.example.yml, docker-cloud-phone/cloudflared.config.example.yml, tasks/FEAT-903.md

## 任务描述
提供可选的 Linux host-network 远程访问配置示例、严格 TLS 与 Access 身份验证指南；解释公共域名和私网路由的差异。仅修改 fork 中的文档/示例，不发布域名、不改变现有服务、不将任何凭据或实际网络资料写入仓库。

## 验收标准
- 独立 Compose overlay 明确限制后端监听范围、保留认证，持久化前端证书目录。
- 本地管理 Tunnel ingress 示例指向前端 HTTPS，启用证书验证及 Access JWT 检查。
- 指南涵盖已有 connector、远程管理 tunnel、首次部署/证书迁移、CORS WebSocket、流量政策和验证/回退。
- 示例 YAML 可解析，参数和当前源码匹配，所有地址均为示例。

## 上下文
- `docker-cloud-phone/docker-compose.yml` 默认 Linux host 网络；后端 HTTP API 与前端 HTTPS 反代分别监听不同端口。
- `tools/env-loader.js` 解析 `CORS_ALLOW_ORIGINS`；`frontend/web/ws-proxy.mjs` 改写后端握手 Host，后端 `src/middleware/ws-auth.js` 校验 Origin 并进行会话认证。
- `frontend/web/tls-self-signed.mjs` 在容器 `/app/frontend/web/.tls` 生成并复用自签证书。
- 仅维护本任务分配的独立文件，不更改上游运行逻辑。

## 输出
- 变更：新增远程访问指南、Compose overlay 与本地管理 Tunnel ingress 示例，不修改现有部署入口。
- 自验：PyYAML 加载两份示例并通过 TLS/Access/绑定/404 兜底静态检查；文档相对链接、代码围栏、无真实内网地址与凭据检查均通过；Node 运行项目 `getServerConfig()` 验证文档中的 CORS 逗号分隔与 HTTPS 模式。
- 既有部署能力确认：同机 connector 正常运行，源站可通过公开自签 CA 严格校验证书（不使用 `-k`）。
- 尚未进行真实公网端到端验证：云工作区无 Docker/cloudflared CLI，且未提供真实公网域名、Access 组织或上线授权。实际公开路由与源站必须按指南验收；未作公网发布、NAS 修改或远端推送。
