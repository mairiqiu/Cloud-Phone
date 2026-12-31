# Cloud-Phone ADB 命令行客户端

通过 Cloud-Phone **现有 HTTPS 域名**，将一台已授权设备接到电脑本机的 ADB。无需增加 NAS 端口，也不依赖 Cloudflare。只在你明确启动客户端后工作。

## 使用

直接运行客户端（不带参数）可按终端提示输入域名、设备序列号和本机端口。也可以用下面的显式命令接入脚本。

1. 使用支持 ADB 中继的 Cloud-Phone 服务端。在设备页面仅为要操作的那台设备开启临时 ADB 中继权限。授权默认关闭，并会到期。
2. 在 Windows 终端运行下面的第一条命令（下载的 Windows 文件名如果是 `cloud-phone-adb.exe`，按示例使用）。Linux / macOS 将 `.\cloud-phone-adb.exe` 换为 `./cloud-phone-adb`。将示例域名和序列号换成自己的：

   ```powershell
   .\cloud-phone-adb.exe connect --url https://cloudphone.example.net --device SERIAL
   ```

   输入已有的 Cloud-Phone 管理员密码，终端不会回显。不需要在命令里放密码；自动化可在进程环境中安全注入 `CLOUD_PHONE_PASSWORD`，不要将值写进脚本、命令历史或日志。
3. 保持这扇终端窗口，在另一扇终端使用电脑已有的 platform-tools：

   ```text
   adb -H 127.0.0.1 -P 15037 devices
   adb -H 127.0.0.1 -P 15037 shell
   ```

默认端口为 `15037`。如果本机被占用，可加 `--port 0` 自动选择，然后用客户端输出的端口；或用 `--port 15038` 指定空闲端口。结束后按 Ctrl+C 停止。客户端只监听 `127.0.0.1`，不要将它转发到局域网或公网。电脑上的其他本地进程能连接该本机端口，使用完请关闭。

如果 HTTPS 使用自建 CA，传 `--ca-file ca.pem`。可再用 `--pin-sha256 <证书 SHA-256 指纹>` 校验叶证书指纹。指纹校验不能跳过证书链及域名校验；证书更换后要核对新指纹。客户端不会跟随登录跳转，也不支持将密码发送到 HTTP 地址。只接受域名根地址（不带路径、查询参数或密码）。

## 构建和验证

需要 Go 1.24 或更新。进入 `tools/cloud-phone-adb` 后：

```sh
go test ./...
go build -trimpath -o cloud-phone-adb .
```

可将 `CLOUD_PHONE_TEST_ADB` 设置为本系统 ADB 的绝对路径，再运行 `go test ./...`；测试启动本机模拟服务器，不访问真实手机或 Cloud-Phone 实例。交叉构建例如：

```sh
CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -trimpath -o cloud-phone-adb.exe .
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -o cloud-phone-adb-linux .
CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 go build -trimpath -o cloud-phone-adb-macos .
```

每条本机 ADB TCP 连接对应一条 WSS 连接；只有通过服务端临时授权的设备可以访问。服务端决定允许哪些 ADB 服务；客户端不会启动或修改全局 ADB 服务，也不支持管理 NAS 上的 ADB 服务。这个版本不是 scrcpy 远程视频通道，scrcpy 仍需另外支持转发其数据流。

## 可选记住登录（与停止中继分开）

`cloud-phone-adb auth login --url https://cloudphone.example.net --save-session` 保存登录；交互式引导也会询问，默认不保存。文件只写到启动时的**当前工作目录**，名为 `.cloud-phone-adb-session.json`，只包含会话、到期时间、服务器和 TLS 信任配置，不保存账号密码。不要复制、提交、共享或贴出这个文件。Windows 上使用当前用户专属 ACL，Linux/macOS 上使用 0600；不要把它放在共享或多人可写目录。记住后可用：

- `cloud-phone-adb auth status`：验证当前目录会话是否仍有效。
- `cloud-phone-adb devices`：列出真实设备及其临时授权，未授权时仍需在 Cloud-Phone 页面开启。
- `cloud-phone-adb connect --device SERIAL`：使用当前目录已保存的服务器和有效会话。
- `cloud-phone-adb auth logout`：清除本地登录，并尝试撤销服务器上的会话；仅按 Ctrl+C 不会删除已选保存的登录。

原会话过期或被服务器明确拒绝时会要求重新登录。也可用 `connect --fresh-login --url ... --device ...` 忽略当前目录的保存状态。登录信息仅会复用于完全相同的 HTTPS 源及匹配的 TLS 信任设置。
