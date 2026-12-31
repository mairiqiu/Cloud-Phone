# Remote ADB: full native CLI, scrcpy, QtScrcpy and optional MCP

**中文速览：** 本工具不改 Cloud Phone 服务，也不要求 NAS 安装新服务。电脑通过经过 SSH 身份认证的回环端口转发，复用已配对的 ADB server。`check` 查看设备列表，`adb -- ...` 转发完整原生 ADB 指令，`scrcpy` 同时转发视频控制端口，`qt` 启动 QtScrcpy（取消“Reverse connection”，刷新设备选择手机，不在无线连接栏填 NAS 的 5037）。可选 MCP 只在本机 stdio 运行，设备白名单、默认只读，显式开启触控，记录操作审计。不要把 5037 或手机调试端口转发公网。

Cloud Phone already owns a local ADB server. In Linux `network_mode: host` deployments it normally listens on `127.0.0.1:5037` on the NAS. The existing server retains the Android pairing; there is no need to move the phone's pairing keys to another PC. Keep the NAS and phone's native ADB ports private. The following optional client tools do not change the Web backend, publish a port, or install anything on the phone.

## 1. Connection model

```mermaid
flowchart LR
  A[Office PC / Agent] -->|Local ADB client| B[127.0.0.1:5038]
  S[Desktop scrcpy] -->|Video and control| V[127.0.0.1:27183]
  B -->|Authenticated SSH -L| C[NAS 127.0.0.1:5037]
  V -->|Authenticated SSH -L| D[NAS 127.0.0.1:27183]
  C --> E[Already paired physical Android]
  D -->|Existing ADB server creates scrcpy forward| E
  W[Cloud Phone Web] --> C
```

- **5037 is the host ADB smart socket**, not the Android device's adbd endpoint. `ADB_SERVER_SOCKET` is the native adb client setting; use `adb devices`, not `adb connect NAS:5037`.
- The Android wireless-debugging port (or USB transport) is the **device adbd protocol**. Its authentication is different; a transparent device TCP relay would require the remote client to perform its own Android pairing. This tool neither emulates adbd nor disables Android TLS/authentication.
- Desktop scrcpy uses an extra data connection for video/audio/control. The ADB socket alone can list devices and run commands but is not enough for desktop mirroring.
- For office access, use a trusted private network (for example existing Tailscale connectivity) to reach the NAS SSH service. Configure a known SSH host alias on the client (`nas-ssh` below is an example), verify its host-key fingerprint, and provision a dedicated SSH key. Use an SSH account/authorization scoped to these forwards when possible. No SSH private key, password, device pairing key or token should be put in a repository. If using OpenSSH authorized_keys, a dedicated tunnel-only key may be restricted with `restrict,port-forwarding,permitopen="127.0.0.1:5037",permitopen="127.0.0.1:27183",command="/bin/false"` before its public key, provided the server supports those options and local forwarding is enabled. Do not alter an existing administrative key; verify the new key independently. This is optional infrastructure configuration to be performed by the owner, not by this helper.

## 2. Recommended: single client command, no extra daemon on NAS

Requires Python 3.10+ and native OpenSSH on the **client**. `check` only needs SSH; other commands additionally require local platform-tools matching the remote ADB protocol and the chosen desktop app. A trusted `~/.ssh/config` host alias or `--ssh-config` may contain an optional jump host; avoid unrelated `LocalForward`, `RemoteForward` or `DynamicForward` settings in that alias.

```powershell
# Show remote ADB protocol version and current device list (no local adb needed).
python tools/remote_adb.py --ssh-target nas-ssh check

# Full native ADB (owner/administrator only). Specify the matching local adb.
python tools/remote_adb.py --ssh-target nas-ssh --adb 'C:\platform-tools\adb.exe' adb -- devices -l
python tools/remote_adb.py --ssh-target nas-ssh --adb 'C:\platform-tools\adb.exe' adb -- -s SERIAL shell getprop ro.build.version.release

# scrcpy: open both the ADB and the video/control forward for this process.
python tools/remote_adb.py --ssh-target nas-ssh --adb 'C:\platform-tools\adb.exe' scrcpy --executable 'C:\scrcpy\scrcpy.exe' -- -s SERIAL --max-size=1280 --max-fps=30

# QtScrcpy (one device, default same local and remote video port 27183).
python tools/remote_adb.py --ssh-target nas-ssh --adb 'C:\platform-tools\adb.exe' qt --executable 'C:\QtScrcpy\QtScrcpy.exe'
```

Replace `nas-ssh`, paths and `SERIAL` with your local configuration and a serial from `check`. Bash on Linux/macOS uses the same arguments with local executable paths (or binaries on `PATH`). In `adb` mode, additional native ADB arguments are passed unchanged, with stdin/stdout/stderr preserved; this supports shell, push/pull, install, logcat and other commands supported by the remote device. Client-local file arguments refer to the client. The native mode deliberately does not impose a command whitelist: it is equivalent to administrator access to **all devices connected to that ADB server**, and not a multi-tenant access boundary. `adb kill-server`, `adb disconnect`, `adb root`, etc. can disrupt the Cloud Phone service or change device state. Do not issue them unless intended. A matching ADB protocol check prevents a different-version client from accidentally terminating the remote daemon.

The helper starts a foreground SSH child, validates the ADB smart socket without starting another ADB server, and closes its SSH tunnel when the chosen client exits. Ports default to local `5038` -> NAS `5037` and local `27183` -> NAS `27183`; use `--local-adb-port`, `--local-video-port` or `--remote-video-port` before the subcommand to choose other free ports. The helper preflights the remote ADB forwarding list, but this does not prevent races with another independent client. For low-end networks, reduce frame rate, resolution and bitrate.

### QtScrcpy notes

The QtScrcpyCore upstream source resolves `QTSCRCPY_ADB_PATH` before the packaged `adb`, and launches it via a child process that inherits `ADB_SERVER_SOCKET`. It uses separate video/control connections to the local forwarded port. In the GUI:

1. Uncheck **Reverse connection** (use ADB forward instead of reverse).
2. Click **Refresh devices**, select the device already connected by the NAS, then **Start service**.
3. Do **not** use **Wireless connect** with port `5037` or `5038`; that button invokes the Android device protocol, not the host smart socket.

Use one device per QtScrcpy instance with the matching local and remote video port, normally `27183`. This path is based on upstream code and must be confirmed for the installed QtScrcpy release; unsupported versions should use native scrcpy. If a GUI release ignores external adb settings, don't replace server-side pairing with an unauthenticated relay.

## 3. Equivalent manual SSH tunnel (Windows or Linux)

Keep this terminal open:

```text
ssh -NT -o BatchMode=yes -o StrictHostKeyChecking=yes -o ExitOnForwardFailure=yes -L 127.0.0.1:5038:127.0.0.1:5037 -L 127.0.0.1:27183:127.0.0.1:27183 nas-ssh
```

Use a separate PowerShell terminal:

```powershell
$env:ADB_SERVER_SOCKET = 'tcp:127.0.0.1:5038'
$env:ADB = 'C:\platform-tools\adb.exe'
& $env:ADB devices -l
& 'C:\scrcpy\scrcpy.exe' --force-adb-forward --port=27183 --tunnel-port=27183 --tunnel-host=127.0.0.1 -s SERIAL
# Or start the GUI from the same environment; uncheck Reverse connection.
$env:QTSCRCPY_ADB_PATH = $env:ADB
& 'C:\QtScrcpy\QtScrcpy.exe'
# Remove these variables when done so your normal local ADB works as usual.
Remove-Item Env:ADB_SERVER_SOCKET, Env:ADB, Env:QTSCRCPY_ADB_PATH -ErrorAction SilentlyContinue
```

On Linux/macOS use `export ADB_SERVER_SOCKET=tcp:127.0.0.1:5038` and `export ADB=/path/to/adb`. The helper can open the same tunnel with `python tools/remote_adb.py --ssh-target nas-ssh tunnel --video`. Close the SSH tunnel when done. Keep remote ADB on loopback; **do not use `adb -a`, public port 5037, a router forward, or an unprotected Cloudflare TCP/HTTP route**. Cloudflare Tunnel/Access for the Web console is separate and does not turn an HTTP URL into an ADB smart socket.

## 4. Optional constrained MCP (local stdio, no public listener)

For an agent needing structured observation/control rather than the full ADB administrative capability, install the official MCP SDK on the **client only**, in a dedicated Python 3.11+ virtual environment:

```text
python -m venv .venv
# Windows:
.\.venv\Scripts\python.exe -m pip install "mcp==2.4.1"
# Or Linux/macOS:
.venv/bin/python -m pip install "mcp==2.4.1"
```

Use a client MCP configuration (replace paths with the actual venv, checkout and matching ADB executable):

```json
{
  "mcpServers": {
    "cloud-phone-adb": {
      "command": "C:\\path\\to\\.venv\\Scripts\\python.exe",
      "args": ["C:\\path\\to\\Cloud-Phone\\tools\\remote_adb_mcp.py", "--ssh-target", "nas-ssh", "--adb", "C:\\platform-tools\\adb.exe", "--device", "SERIAL", "--audit-file", "C:\\path\\to\\private\\phone-agent-audit.jsonl"]
    }
  }
}
```

Codex stdio configuration uses equivalent `command`/`args` under `[mcp_servers.cloud-phone-adb]`. For Pi, use its configured MCP client extension or built-in MCP support with a stdio command. No Cloud Phone password is needed; this uses the client's existing verified SSH authorization. The exact `--device` allowlist is required; repeat `--device` for multiple devices. An unrecognized or changed network serial fails closed and must be reauthorized in configuration. A network serial is an address and port, not permanent hardware identity: if a different previously paired phone later uses the same endpoint, reverify its identity before enabling MCP control. Reserve the intended phone’s IP and keep the reconnect registry and MCP device allowlist aligned. The default tools are `list_devices` and `screenshot`; append `--allow-control` to make `tap`, `swipe`, `press_key` and limited non-command ASCII `type_ascii` available. No raw command, root, file transfer, install/uninstall, payment, account or destructive tool is provided in this mode. An agent should request user confirmation for consequential UI actions even when ordinary controls have been enabled. Screenshots may contain sensitive data: do not grant this capability to an untrusted model or agent.

The required local JSONL audit records timestamp, selected allowed serial, tool and outcome of execution attempts without storing screenshot/text contents. It is designed for oversight of an individual trusted agent, not tamper-proof access logging. The raw ADB native mode does **not** use this tool allowlist or record command-level audit; the SSH forwarding identity has all ADB privileges.

A widely maintained alternative if broader cross-platform mobile tools are needed is [Mobile Next mobile-mcp](https://github.com/mobile-next/mobile-mcp) (supports stdio and authenticated Streamable HTTP). It can reuse a matching local ADB client and SSH socket, but its full toolset includes privileged app/device actions and cannot be considered equivalent to this small allowlisted adapter. Prefer private transport, opt out of telemetry and pin versions; do not expose it directly to the internet.

**Concurrency limitation:** native ADB and this stdio MCP bypass the Web console's device-control lease. Do not simultaneously control the same phone in the Web console and desktop/agent. The adapter serializes its own requests but cannot enforce leases across independent clients. A future unified service should integrate agent identity and permissions into the backend's existing `device-control-lease` and audit logic instead of publicly proxying arbitrary ADB commands.

## 5. Verification and troubleshooting

- On the NAS, check `ss -lnt` for `127.0.0.1:5037`; the current Cloud Phone ADB server must be running. The Linux Docker host-network mode shares the loopback socket. Bridge-mode deployments need a different private transport; do not bind 5037 to every interface as a workaround.
- `check` should show the same currently connected serials as `adb devices -l` in the backend container. An empty list means the existing remote ADB server has not connected a device; recover that connection first.
- If `check` works but desktop video doesn't: verify the second SSH forward, confirm the selected `--port`, uncheck QtScrcpy reverse mode, and ensure no other client occupies the server-side port. Never use desktop `adb kill-server` to fix this unless you intend to stop Cloud Phone's shared session.
- If SSH says host key changed, verify the host fingerprint before changing known-hosts; never disable strict host-key verification.
- Run offline tests using `python -B tools/test_remote_adb.py`. For optional integration tests install `mcp==2.4.1` and `asyncssh==2.26.0` in an isolated test virtual environment. Tests use loopback SSH keys and mock devices/video, never the actual phone. Real Windows QtScrcpy and live H.264/interaction still require an acceptance test with your own device.

References: [official scrcpy tunnel documentation](https://github.com/Genymobile/scrcpy/blob/master/doc/tunnels.md), [official scrcpy ADB path/compatibility](https://github.com/Genymobile/scrcpy/blob/master/FAQ.md#conflicts-between-adb-versions), [Android ADB host services](https://android.googlesource.com/platform/packages/modules/adb/+/HEAD/docs/dev/services.md), [QtScrcpyCore ADB process](https://github.com/barry-ran/QtScrcpyCore/blob/db8ccba4ead20ee8eeb7d8b510394941b67b5211/src/adb/adbprocessimpl.cpp), [QtScrcpyCore desktop sockets](https://github.com/barry-ran/QtScrcpyCore/blob/db8ccba4ead20ee8eeb7d8b510394941b67b5211/src/device/server/server.cpp), [official MCP Python SDK](https://github.com/modelcontextprotocol/python-sdk/releases/tag/v2.4.1).
