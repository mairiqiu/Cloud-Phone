# Cloudflare Tunnel / 私网远程访问 Cloud-Phone

本文针对 Linux Docker Compose（host 网络），不改变默认部署方式，也不会自动创建域名或发布公网服务。

## 1. 先选择访问方式

Cloud-Phone 能看到手机屏幕、执行 ADB 操作、管理应用与文件。它不是普通的只读网站；不要直接把控制台或 ADB 端口转发到互联网。

| 路线 | 外网端需要客户端 | 浏览器 HTTPS | 建议用途 |
| --- | --- | --- | --- |
| Cloudflare Tunnel 私网 IP/私有主机名路由 + Cloudflare One Client (WARP) | 是 | 仍需源站可信证书 | 长期远程投屏、私网 Agent |
| Tailscale Serve（仅 tailnet） | 是 | MagicDNS HTTPS 可自动签发证书 | 已有 Tailscale 的家庭设备、长期投屏 |
| Cloudflare Tunnel 公共 hostname + Cloudflare Access | 否 | 公共域名边缘证书 | 确实需要从浏览器访问的场景；需确认流量合规 |

**流量边界**：Cloudflare Tunnel 支持 WebSocket，但官方说明公共 hostname 路由在 Free/Pro/Business 计划受到视频和大文件传输条款限制；该限制不适用于私网路由。Cloud-Phone 的投屏经 WebSocket 传输视频帧，不应假设公共 Tunnel 可不限量承载长期投屏。本文优先建议私网访问，不以更改协议、缓存或其他方式规避该限制。

- [Cloudflare Tunnel FAQ：支持 WebSocket、视频/大文件政策](https://developers.cloudflare.com/cloudflare-one/faq/cloudflare-tunnels-faq/#large-file-and-streaming-traffic-through-tunnel)
- [Cloudflare 视频传输说明](https://developers.cloudflare.com/fundamentals/reference/policies-compliances/delivering-videos-with-cloudflare/)

## 2. 架构

```text
公网模式：
浏览器 HTTPS / WSS
  -> Cloudflare Access（限定身份、JWT）
  -> Cloudflare Tunnel（连接器主动发起出站连接）
  -> cloudflared（和 Cloud-Phone 同一台 Linux 主机）
  -> https://127.0.0.1:5173   前端（源站 TLS 仍严格验证）
        ├── 静态 Web 控制台
        └── /api/* 与 WebSocket 反代
            -> http://127.0.0.1:3000   后端（仅回环）
            -> ADB / scrcpy -> 手机

私网模式：
工作端已认证私网客户端 -> 私网隧道 -> Cloud-Phone HTTPS 前端 -> 后端
```

端口号仅示例，以实际 `FRONTEND_PORT`、`BACKEND_PORT` 为准。只代理 **前端**；不要将后端 HTTP 端口、ADB 5037/5555、手机无线调试端口、scrcpy 转发端口或 NAS 管理端口发布。浏览器使用同一个 HTTPS 域名访问页面与 API，视频和输入控制使用 WSS。Cloudflare 边缘会终止公开 HTTPS，源站 HTTPS 则保护 connector 到前端的流量并验证源站身份。

## 3. 原生私网路线（推荐长期使用）

### Cloudflare 私网路由 + WARP

1. 在已有 Tunnel 的 Private network / IP route 中，仅添加 Cloud-Phone 主机的单个地址（例如文档示例 `192.0.2.10/32`，实际部署换成可达的私网地址）。不必把整个家庭网段发布。
2. 将客户端加入自己的 Cloudflare Zero Trust 组织，在 Split Tunnel 配置中确保该地址进入 WARP。Gateway 默认禁止其他私网访问，明确允许本人身份、目标 IP 与前端 TCP 端口；不放行后端和 ADB 端口。
3. 使用已有内网 HTTPS 地址访问。此模式不提供公开域名边缘证书；仍应在客户端验证源站证书，使用正确签发的 HTTPS 证书或在可控客户端**限定**建立信任，而不要全局禁用证书校验。
4. `CORS_ALLOW_ORIGINS` 包含浏览器实际访问的精确 HTTPS origin（协议、主机和端口）。私网模式下应将前端绑定至 connector 可访问的指定主机地址；已有 LAN 访问可以按需保留。

官方：[Connect an IP/CIDR to Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/private-net/cloudflared/connect-cidr/)

### Tailscale Serve

如果两端已经有 Tailscale，使用 Serve（**不是 Funnel**）：仅允许已登录 tailnet 的授权用户访问。启用 MagicDNS 和 HTTPS，Serve 可以为尾网域名自动提供浏览器信任的证书；在后端 CORS 白名单加入实际的 `https://<machine>.<tailnet>.ts.net` origin。

查看当前 Serve 配置和端口是否已有其他服务，再决定部署，不覆盖既有服务。若使用仅回环的自签 HTTPS 源站，Serve 支持 `https+insecure://127.0.0.1:5173`，这仅适用于同主机环回且明确接受源站证书不校验的情况；若有可信源站证书则正常验证，不需要 `https+insecure`；不要把该选项用于跨主机网络，也不要为了 Serve 关闭 Cloud-Phone 的前端 HTTPS。

官方：[Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve) · [serve CLI](https://tailscale.com/docs/reference/tailscale-cli/serve)

## 4. 公共 hostname + Access 安全部署

> 只有在确定访问需求、流量政策和目标域名后才执行本节。所有域名、路径和 UUID 仅示例；不会使用账户、令牌或实际网络资料。以下先保护目标域名，再创建对外路由。

### 4.1 Access 先于发布

1. 在 Cloudflare Zero Trust 创建 Self-hosted Access application，范围是整个 `phone.example.com`（**不只首页**；包含所有 `/api/*` 和 WebSocket）。仅允许所有者明确授权的邮箱/身份；不创建 Everyone Allow、Bypass 或公开 API 例外。
2. 使用应用的 Audience tag 和 Zero Trust team 名称配置 connector 的 Protect with Access（会验证 `Cf-Access-Jwt-Assertion`）。保留 Cloud-Phone 应用自身认证；首次登录后修改默认密码。
3. 对该 hostname 设置不缓存（Cache Bypass）；不要缓存登录、截图、API 或下载请求。WebSocket 保持开启。如其他 Worker/WAF/挑战拦截 API 或 Upgrade，应针对该应用精确调整配置，而不是关闭 Access。
4. 不开路由器端口转发。若前端也有 LAN 入口，应确认所在局域网可信、限制网络范围；直接访问该 LAN 入口会绕过 Cloudflare Access，但仍须经过 Cloud-Phone 登录。

官方：[Publish a self-hosted application with Access](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/) · [Origin parameters / Protect with Access](https://developers.cloudflare.com/tunnel/reference/origin-parameters/)

### 4.2 Compose 与源站证书持久化

可使用同目录的 [Docker Compose overlay](../docker-cloud-phone/docker-compose.tunnel.example.yml)，Linux host 网络和同主机 connector 专用。它不会被默认 Compose 加载。若已经有自定义 Compose，则手动合并相应环境变量及挂载，保留既有的 USB、数据卷、ADB 和其他配置。

在项目根目录的 `.env` 中增加或更新（沿用已有端口和镜像配置；若使用 `./compose.sh` 并另有 docker-cloud-phone/.env，请确保两处变量一致）：

```dotenv
FRONTEND_PORT=5173
BACKEND_PORT=3000
CLOUD_PHONE_FRONTEND_TLS_DIR=/var/lib/cloud-phone/frontend-tls
CLOUD_PHONE_FRONTEND_HOST=127.0.0.1
CORS_ALLOW_ORIGINS=https://phone.example.com
```

- 默认前后端仅绑定回环地址，适用于同主机 connector。若要保留 LAN 访问，前端可指定 NAS 地址或按需用 `0.0.0.0`，保留 LAN origin，例如将 CORS 设置为 `https://phone.example.com,https://192.0.2.10:5173`（示例地址）。后端仍保持回环。
- `CORS_ALLOW_ORIGINS` 是逗号分隔的精确 origin，不含路径、尾部斜杠、通配符；HTTPS 默认 443 的域名通常不写端口。只加入真实需要的访问地址。
- 原来配置的 `FRONTEND_TLS_SAN` 要保持不变；公开域名证书由 Cloudflare 提供，源站 SAN 只需覆盖 connector 实际连接地址（默认已覆盖 localhost 与 127.0.0.1）。不要仅为公网上线重签源站 SAN。
- 本 overlay 使用绝对宿主机路径持久化前端 `.tls`，放在仓库和镜像构建上下文之外，避免私钥误提交或打入镜像。

首次部署为空目录：

```bash
sudo install -d -m 0700 -o 10001 -g 10001 /var/lib/cloud-phone/frontend-tls
```

如已运行前端且已有信任的自签证书，**首次加挂载以前**先迁移证书（仅当确认指定目录是新建的专用空目录；在站点维护窗口执行）。以下命令在 Docker 项目目录运行：

```bash
# 子 shell 遇到错误即停止，不在检查失败时继续复制。
(
  set -eu
  frontend_id="$(docker compose ps -q frontend)"
  test -n "$frontend_id"

  # 检查专用目标目录为空，才复制已有的证书、私钥及元数据。
  test -d /var/lib/cloud-phone/frontend-tls
  test ! -L /var/lib/cloud-phone/frontend-tls
  entries="$(sudo ls -A /var/lib/cloud-phone/frontend-tls)"
  test -z "$entries"
  sudo docker cp "${frontend_id}:/app/frontend/web/.tls/." /var/lib/cloud-phone/frontend-tls/
  sudo chown -R 10001:10001 /var/lib/cloud-phone/frontend-tls
  sudo chmod 0700 /var/lib/cloud-phone/frontend-tls
  sudo chmod 0600 /var/lib/cloud-phone/frontend-tls/server-key.pem \
    /var/lib/cloud-phone/frontend-tls/server-cert.pem \
    /var/lib/cloud-phone/frontend-tls/cert-meta.json
)
```

不读出或发送私钥，不将整个 `.tls` 目录提供给 cloudflared。自签证书生成逻辑参考 `frontend/web/tls-self-signed.mjs`：SAN 变更、接近过期或缓存文件无效时会生成新证书，证书更新后须同步替换 connector 的 CA 文件。

使用示例 overlay 的部署入口如下。先保证根目录 `.env` 存在，以及后端原有数据目录已正确授权 UID 10001。先检查 `config -q`，再按需执行 up（会重建配置变化的服务，并暂时断开投屏；配对数据卷不应删除）。

```bash
cd docker-cloud-phone
./compose.sh -f docker-compose.yml -f docker-compose.tunnel.example.yml config -q
./compose.sh -f docker-compose.yml -f docker-compose.tunnel.example.yml up -d
```

对于已经有自己的 Compose 的部署，改动只涉及后端 CORS、前端证书卷或 bind 地址。如仅修改 CORS，不需要重新下载镜像和重建前端。

### 4.3 验证并配置 cloudflared 源站信任

从持久化目录复制**公开证书**（不是私钥）到 cloudflared 专用配置目录。对自签证书，cloudflared 使用此证书作为其源站信任锚；有私有 CA 签发的独立证书时，则使用该 CA 的公开 PEM。不要把 Cloudflare 帐户的 `cert.pem` 或连接器 credentials JSON 当成源站 CA。

源站验证（以下均在 NAS 主机执行，端口按实际配置调整）：

```bash
# 证书公开信息与 SAN
sudo openssl x509 -in /var/lib/cloud-phone/frontend-tls/server-cert.pem \
  -noout -subject -issuer -dates -ext subjectAltName -fingerprint -sha256

# 不使用 -k：自签证书必须由明确的 CA 文件验证，且匹配实际连接地址。
sudo curl --fail --silent --show-error \
  --cacert /var/lib/cloud-phone/frontend-tls/server-cert.pem \
  -o /dev/null -w 'frontend HTTPS=%{http_code}\n' https://127.0.0.1:5173/
```

验证成功后，将这份公开证书以独立文件放到当前 cloudflared 运行环境能读取的位置；如果 connector 是 Docker 容器，需要将该单独文件 bind mount 为只读，例如：

```yaml
# 在已有 cloudflared 服务的 volumes 下追加（不是替换原有挂载）：
- /var/lib/cloud-phone-origin-ca/cloud-phone-origin-ca.pem:/etc/cloudflared/cloud-phone-origin-ca.pem:ro
```

宿主机专用路径中的文件必须与上面已验证证书的 SHA-256 指纹一致。新增 bind mount 可能需重建 connector，影响其承载的其他 Tunnel 服务，先安排维护窗口。证书旋转后重新复制公开文件、核对指纹并按需重新加载 connector；不要在发现证书报错时改成跳过校验。

### 4.4 Tunnel ingress

已有 remotely managed Tunnel（用 token 运行）：使用控制台 **仅新增对应应用路由**，不要把其管理方式改成本地配置。目标为 `HTTPS`，服务地址 `127.0.0.1:5173`；额外设置：

| 设置 | 值 |
| --- | --- |
| Origin Server Name | `127.0.0.1`（或证书覆盖的实际主机名） |
| CA Pool | `/etc/cloudflared/cloud-phone-origin-ca.pem`（connector 容器内路径） |
| No TLS Verify | 关闭 |
| Match SNI to Host | 关闭；公开域名不属于内网证书 |
| HTTP/2 to Origin | 关闭；使用常规 HTTP/1.1 Upgrade |
| Protect with Access | 开启，选择对应应用 Audience |

已有 locally managed Tunnel：参考 [cloudflared.config.example.yml](../docker-cloud-phone/cloudflared.config.example.yml)。将单条 ingress 合并进已有配置并保留最后兜底规则。目标地址、UUID、team、audTag、credentials 路径按实际配置替换。验证命令：

```bash
cloudflared tunnel --config /path/to/config.yml ingress validate
cloudflared tunnel --config /path/to/config.yml ingress rule https://phone.example.com/
```

注意：若 connector 在 bridge 网络，`127.0.0.1` 指向其容器而非 NAS。此例要求 host 网络或同一 Linux 主机上的原生 cloudflared；不要为解决 502 而直接把后端公开绑定到全网卡。

## 5. 验收清单

在授权发布后，分层依次验证，不依赖默认密码、不输出会话 Cookie/Access JWT：

- [ ] Compose 配置检查通过，容器均 healthy/running（项目未定义健康检查时检查 HTTP）。
- [ ] NAS 检查后端 `127.0.0.1:3000/health` 返回 200；不再直接监听 LAN 的 API 端口。
- [ ] NAS 使用明确 CA 校验前端 HTTPS，返回 200；错误 CA 应验证失败。
- [ ] 未登录外网浏览器访问首页、API、投屏 WebSocket，确认均被 Access 拦截。
- [ ] 用户先通过 Access 身份验证，再登录 Cloud-Phone，确认普通浏览器地址栏 HTTPS 正常、无需自签名例外。
- [ ] 浏览器 Network > WS 中看到 `wss://phone.example.com/api/devices/…/cast/ws` 等请求的 101（会话开始之后）；确认投屏可以显示、停止，已授权的操作正常。不主动读取私人内容。
- [ ] 精确检查原站日志：不再出现 `origin_not_allowed`；用不在白名单的测试 origin 验证仍被拒绝，不允许设置 `*`。
- [ ] 若长时间空闲后断线，测试通过界面重新连接及正常关停；Cloudflare 网络维护或空闲超时可能关闭 WebSocket，不能保证永久在线。见 [WebSockets 文档](https://developers.cloudflare.com/network/websockets/)。
- [ ] 仅在私网测试长时投屏和大文件传输；通过 Access/云网络发出的敏感请求仍需用户授权。

常见错误：

| 症状 | 优先检查 |
| --- | --- |
| Tunnel 健康但 502 | connector 与前端的网络空间、正确 HTTPS 端口、CA Pool 路径及源站 SAN。 |
| 登录成功但投屏 WebSocket 无画面/403 | 浏览器实际 Origin 是否在后端 `CORS_ALLOW_ORIGINS`；确认 Access 保护全站且 WebSocket Upgrade 未被拦截。 |
| 证书不匹配或源站自签证书变化 | 先确定前端是否重生成证书；检查持久化挂载与 CA 指纹，更新公开证书而非关闭校验。 |
| 断线或延迟高 | 家庭上行带宽、跨网延迟、Tunnel 日志、WebSocket 空闲超时、客户端重连。 |
| 域名访问失败但局域网正常 | 确认 DNS route、Access 登录、Tunnel 当前健康状态与服务 URL；不开放 ADB 或后端服务作为临时绕行。 |

## 6. 回退

若不继续外网访问：先移除本项目对应的公共 hostname route（保留已有其他 Tunnel routes），然后再停用对应 Access application；不要反过来让路由短时无保护。还原本项目 Compose 原有的前端绑定范围和 CORS 白名单。保留现有设备授权、后端数据、已安装组件与 TLS 目录；不要执行 `docker compose down -v`、删除数据目录或重置 ADB 密钥。

本指南为部署示例，不替用户创建域名或改变现有服务。正式环境需实际验证目标域名、身份与网络路径。
