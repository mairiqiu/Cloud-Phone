# 任务单 FEAT-ADB-RECONNECT

- 角色: coder
- 状态: done（代码自验通过，待合并后的独立审查/真机验收）
- 依赖: 已配对的 Android 11+ 无线调试；同一台 Cloud Phone 后端持久化 ADB 授权目录
- 写入域: `backend/node/src/services/adb-auto-reconnect.js`、`backend/node/src/routes/device-connect-routes.js`、`backend/node/src/index.js`、`backend/node/test/adb-auto-reconnect.test.js`、`frontend/web/src/components/AddDeviceModal.vue`、`frontend/web/src/components/add-device/AddDeviceAutoReconnectPanel.vue`、本任务单

## 任务描述

提供后端可运行的原型：管理员在设备已连接、确认通过 Android 无线调试配对后，显式登记自动重连；后台先根据已有 ADB mDNS 安全连接服务发现端口，再尝试最后已知端口。对于明确允许的单台 RFC1918 IPv4 地址，可选限速高端口发现（默认关闭）。不重新配对、不保存配对码、不导出 ADB 密钥、不尝试旧式明文 5555、不修改手机。用户可以暂停、恢复、移除登记；手动断开设备同步暂停自动重连。

## 验收标准

- 空登记、暂停、设备当前在线时不做自动连接尝试；启动后恢复本地已授权登记。
- 只对显式登记的固定内网 IPv4 地址和安全 ADB 端口操作，身份校验失败不保留新连接。
- mDNS 类型与目标地址必须匹配；最后端口重试有退避；主动发现严格 opt-in、单批次数量及并发限制。
- 连接前检查无线 ADB 的 STLS 响应；实际配对鉴权交给原有 ADB CLI/keystore；不使用旧明文端口或改变安全设置。
- 管理员 API 使用既有加密/会话鉴权；只读访客不得修改或读取管理配置。
- 完整本地 mock 测试，不访问真实手机或部署 NAS。

## 上下文

现有 `adb-service.js` 的 connect 函数用于手工连接/配对，默认部分路径尝试 5555；本任务自动重连不复用该扫描逻辑，不更改现有手动连接行为。复用 `runAdb` 和 host 锁。`device-connect-routes.js` 由 `app.js` 在会话鉴权之后调用；管理接口统一 POST，因此只读访客被现有鉴权拒绝。 `BACKEND_DATA_PATH` 是持久化目录；`index.js` 启停定时器。采用 AOSP Android 13 ADB protocol CNXN/STLS 头，仅做端口协议识别；ADB 本身完成原有 TLS 认证。

## 使用说明

1. 手机打开 Android 11+ 无线调试，在 Cloud Phone 或 ADB 配对一次，然后连接到手机无线调试主页上的当前 IP 和连接端口（不是配对码端口）。
2. Cloud Phone Web 打开「添加设备」→「无线 ADB 自动重连」，从当前在线的 IP:端口设备中选择这一台，勾选明确确认，再点「启用 / 更新自动重连」。同一页会显示登记、状态和暂停/恢复/移除按钮。没有在线的 IP:端口设备时先直接连接。
3. 默认只使用已知端口及 mDNS。若已确认旧 Android ROM 不发布 mDNS，且该手机的 IP 不会改变，可以另勾选仅该固定 IP 的高端口发现。它只在离线时启动，每批最多 32 个探测、每轮最多 128 个，范围 32768–60999；成功即停止，走完整范围失败后等待 30 分钟。不扫描其他设备或整个子网，旧式明文端口 5555 从不用于本功能。完成一次发现可能需较长时间。
4. 手机仍须开启无线调试并保持信任该 Wi-Fi；如果断电/重启后系统关闭无线调试，或 Android 的配对授权失效，本服务无法从外部替你开启它。建议固定 DHCP 地址。IP 变化请手动连接并重新登记；此版本不会根据未认证的广播改变授权目标。
5. 暂停或手工断开可阻止本管理器继续主动重连；设备原来的配对记录不会被删除。ADB 自身已有的 mDNS 自动连接机制仍保持原样，不受暂停开关控制。移除登记不等于手机取消配对。
6. 只保存管理员确认的 IP、最后端口、已验证安卓 ID 的 SHA-256 摘要和选项到后端挂载数据目录 `adb-auto-reconnect.json`，不保存或显示配对码/ADB 私钥。日志在控制台和现有活动日志中。协议预检检查 ADB STLS 握手，不代表对端身份认证；真实 TLS 鉴权由现有 ADB server 完成，再校验稳定设备身份。未通过身份校验则暂停或清理本次连接。请只登记可信自有设备，勿公开暴露 ADB。

### API（既有管理员会话及加密请求）

`POST /api/devices/auto-reconnect` 使用 Cloud Phone 前端既有 `requestJson` 加密封装。以下为加密前的 JSON 示例，地址是示例占位符而非实际用户设备：

- 查询：`{"action":"status"}`
- 登记：`{"action":"enable","host":"192.168.12.34","port":38125,"confirmPaired":true,"allowScan":false}`，仅已连接且 TLS 预检成功；需要主动发现时明确将 allowScan 设为 true。
- 暂停：`{"action":"pause","host":"192.168.12.34"}`。
- 恢复：`{"action":"resume","host":"192.168.12.34"}`。
- 移除：`{"action":"forget","host":"192.168.12.34"}`。

`status` 返回已登记记录及当前运行状态（不含指纹）；只读分享用户不能调用此管理接口。后端重新启动会读取登记并自动执行重连，恢复的 ADB 设备通过现有设备列表轮询显示。无设备登记时不执行连接或扫描。

### 验证命令

从仓库根目录：`npm --prefix backend/node ci --ignore-scripts`，`node --test backend/node/test/adb-auto-reconnect.test.js`。测试仅使用模拟 ADB 与回环协议服务、临时数据目录。真实手机/NAS 尚未部署。

## 输出与验证结果

- 已完成后端持久化、生命周期、管理员 API、手动断开暂停，以及网页管理面板。
- 后端测试 11/11 通过（mock ADB、安全边界、重启后的端口恢复、暂停、限速、协议探测、实际 HTTP 管理员/访客/未登录鉴权）。
- 前端生产构建通过，Vite 仅报告既有大 bundle 的体积警告。
- 尝试在云浏览器打开临时 mock 服务，返回 ERR_CONNECTION_REFUSED；未能完成 GUI 实际点击/控制台验证。仍需要集成分支 UI 验证（不要把生产设备当测试设备）。
- 没有部署、连接、扫描或操作真实用户手机，没有推送远端。实际 ROM 的 mDNS 修复不属于此原型，保留已有连接的网络/配对前提。
