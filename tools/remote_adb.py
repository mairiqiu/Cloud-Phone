#!/usr/bin/env python3
"""Use an existing Cloud Phone ADB server through authenticated SSH forwarding."""
from __future__ import annotations

import argparse
import contextlib
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import time
from dataclasses import dataclass
from typing import Iterator

LOOPBACK = "127.0.0.1"


class RemoteAdbError(RuntimeError):
    pass


@dataclass(frozen=True)
class Settings:
    target: str
    local_port: int = 5038
    remote_port: int = 5037
    local_video: int = 27183
    remote_video: int = 27183
    ssh: str = "ssh"
    ssh_config: str | None = None
    ssh_port: int | None = None
    timeout: float = 15.0

    def __post_init__(self) -> None:
        if not re.fullmatch(r"[A-Za-z0-9_.@:\[\]-]+", self.target) or self.target.startswith("-"):
            raise RemoteAdbError("Use an SSH host alias or user@host, not SSH options")
        for port in (self.local_port, self.remote_port, self.local_video, self.remote_video, self.ssh_port):
            if port is not None and not 1 <= port <= 65535:
                raise RemoteAdbError("Port must be in 1..65535")
        if not 1 <= self.timeout <= 120:
            raise RemoteAdbError("Tunnel timeout must be between 1 and 120 seconds")

    @property
    def adb_socket(self) -> str:
        return f"tcp:{LOOPBACK}:{self.local_port}"


def ssh_argv(settings: Settings, video: bool = False) -> list[str]:
    if video and (settings.local_port == settings.local_video or settings.remote_port == settings.remote_video):
        raise RemoteAdbError("ADB and scrcpy video ports must be distinct")
    args = [settings.ssh, "-N", "-T", "-S", "none", "-o", "BatchMode=yes",
            "-o", "StrictHostKeyChecking=yes", "-o", "ExitOnForwardFailure=yes",
            "-o", "GatewayPorts=no", "-o", "ServerAliveInterval=20",
            "-o", "ServerAliveCountMax=3", "-o", "ForwardAgent=no",
            "-o", "ForwardX11=no", "-o", f"ConnectTimeout={int(settings.timeout)}"]
    if settings.ssh_config:
        args += ["-F", settings.ssh_config]
    if settings.ssh_port:
        args += ["-p", str(settings.ssh_port)]
    args += ["-L", f"{LOOPBACK}:{settings.local_port}:{LOOPBACK}:{settings.remote_port}"]
    if video:
        args += ["-L", f"{LOOPBACK}:{settings.local_video}:{LOOPBACK}:{settings.remote_video}"]
    return [*args, "--", settings.target]


def recv_exact(sock: socket.socket, size: int) -> bytes:
    data = bytearray()
    while len(data) < size:
        chunk = sock.recv(size - len(data))
        if not chunk:
            raise RemoteAdbError("ADB server closed the connection")
        data.extend(chunk)
    return bytes(data)


def smart_query(port: int, service: str) -> str:
    """Only use read-only ADB host queries. Never auto-start a local daemon."""
    if service not in {"host:version", "host:devices-l", "host:list-forward"}:
        raise RemoteAdbError("Unsupported read-only ADB host query")
    request = service.encode("ascii")
    with socket.create_connection((LOOPBACK, port), timeout=2.0) as sock:
        sock.sendall(f"{len(request):04x}".encode("ascii") + request)
        status = recv_exact(sock, 4)
        if status not in (b"OKAY", b"FAIL"):
            raise RemoteAdbError("Endpoint is not an ADB host smart socket")
        try:
            length = recv_exact(sock, 4)
            if not re.fullmatch(rb"[0-9A-Fa-f]{4}", length):
                raise ValueError("invalid length")
            size = int(length, 16)
        except ValueError as error:
            raise RemoteAdbError("Invalid ADB response length") from error
        result = recv_exact(sock, size).decode("utf-8", errors="replace")
    if status != b"OKAY":
        raise RemoteAdbError(f"ADB query failed: {result}")
    return result


def server_protocol(port: int) -> int:
    value = smart_query(port, "host:version")
    if not re.fullmatch(r"[0-9A-Fa-f]{4}", value):
        raise RemoteAdbError("Invalid ADB host protocol version")
    return int(value, 16)


def wait_for_server(proc: subprocess.Popen, settings: Settings) -> int:
    deadline = time.monotonic() + settings.timeout
    last_error: Exception | None = None
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            raise RemoteAdbError(f"SSH tunnel exited ({proc.returncode}); inspect SSH errors")
        try:
            value = server_protocol(settings.local_port)
            if proc.poll() is None:
                return value
        except (OSError, RemoteAdbError) as error:
            last_error = error
        time.sleep(0.1)
    raise RemoteAdbError(f"Remote ADB server not reachable over SSH: {last_error}")


def require_free_local_port(port: int) -> None:
    try:
        with socket.socket() as sock:
            if os.name == "nt" and hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            else:
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            sock.bind((LOOPBACK, port))
    except OSError as error:
        raise RemoteAdbError(f"Local port {port} unavailable; choose a different local port") from error


def stop_process(proc: subprocess.Popen) -> None:
    if proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()


@contextlib.contextmanager
def tunnel(settings: Settings, video: bool = False) -> Iterator[tuple[subprocess.Popen, int]]:
    args = ssh_argv(settings, video)
    require_free_local_port(settings.local_port)
    if video:
        require_free_local_port(settings.local_video)
    # SSH never prompts, and owns both loopback forwarding listeners. No -g or -R.
    proc = subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=sys.stderr)
    try:
        protocol = wait_for_server(proc, settings)
        if video:
            forwards = smart_query(settings.local_port, "host:list-forward")
            if any(len(parts) >= 3 and parts[1] == f"tcp:{settings.remote_video}"
                   for parts in (line.split() for line in forwards.splitlines())):
                raise RemoteAdbError(f"Remote ADB video port {settings.remote_video} already belongs to an existing forward")
        yield proc, protocol
    finally:
        stop_process(proc)


def compatible_adb(path: str, expected: int) -> str:
    executable = shutil.which(path)
    if executable is None:
        raise RemoteAdbError(f"ADB executable not found: {path}")
    version = subprocess.run([executable, "version"], capture_output=True, text=True,
                             timeout=5, check=True).stdout
    match = re.search(r"Android Debug Bridge version \d+\.\d+\.(\d+)", version)
    if match is None or int(match.group(1)) != expected:
        raise RemoteAdbError(f"ADB client protocol does not match remote server ({expected}); use matching platform-tools")
    return os.path.abspath(executable)


def remote_env(settings: Settings, adb_path: str) -> dict[str, str]:
    env = dict(os.environ)
    for key in ("ANDROID_ADB_SERVER_ADDRESS", "ANDROID_ADB_SERVER_PORT", "ANDROID_SERIAL"):
        env.pop(key, None)
    env.update(ADB_SERVER_SOCKET=settings.adb_socket, ADB=adb_path, QTSCRCPY_ADB_PATH=adb_path)
    return env


def scrcpy_argv(settings: Settings, executable: str, arguments: list[str]) -> list[str]:
    controlled = {"--port", "-p", "--tunnel-port", "--tunnel-host", "--force-adb-forward",
                  "--kill-adb-on-close", "--tcpip", "--otg"}
    if any(arg.split("=", 1)[0] in controlled or re.match(r"^-p\d", arg) for arg in arguments):
        raise RemoteAdbError("Do not override managed tunnel, ADB lifecycle or TCP/IP options")
    return [executable, "--force-adb-forward", f"--port={settings.remote_video}",
            f"--tunnel-host={LOOPBACK}", f"--tunnel-port={settings.local_video}", *arguments]


def run_client(command: list[str], env: dict[str, str], ssh: subprocess.Popen) -> int:
    # Keep the tunnel alive for the lifetime of adb/scrcpy. Never start-server here.
    if ssh.poll() is not None:
        raise RemoteAdbError("SSH tunnel is down")
    proc = subprocess.Popen(command, env=env)
    try:
        while proc.poll() is None:
            if ssh.poll() is not None:
                raise RemoteAdbError("SSH tunnel disconnected; stopping client")
            time.sleep(0.1)
        return proc.returncode
    finally:
        stop_process(proc)


def add_connection_args(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--ssh-target", required=True, help="Known SSH alias or user@host")
    parser.add_argument("--ssh-config", help="Optional OpenSSH config file")
    parser.add_argument("--ssh-port", type=int)
    parser.add_argument("--ssh", default="ssh", help="SSH executable")
    parser.add_argument("--local-adb-port", type=int, default=5038)
    parser.add_argument("--remote-adb-port", type=int, default=5037)
    parser.add_argument("--local-video-port", type=int, default=27183)
    parser.add_argument("--remote-video-port", type=int, default=27183)
    parser.add_argument("--timeout", type=float, default=15.0)
    parser.add_argument("--adb", default="adb", help="Matching local platform-tools executable")


def settings_from_args(args: argparse.Namespace) -> Settings:
    return Settings(args.ssh_target, args.local_adb_port, args.remote_adb_port,
                    args.local_video_port, args.remote_video_port, args.ssh,
                    args.ssh_config, args.ssh_port, args.timeout)


def install_shutdown_handler() -> None:
    # Clean up the SSH child on normal process termination (not SIGKILL).
    def interrupted(signum, frame):
        raise KeyboardInterrupt
    signal.signal(signal.SIGTERM, interrupted)


def main() -> int:
    install_shutdown_handler()
    parser = argparse.ArgumentParser(description=__doc__)
    add_connection_args(parser)
    sub = parser.add_subparsers(dest="mode", required=True)
    sub.add_parser("check", help="Read-only ADB server protocol and device list")
    serve = sub.add_parser("tunnel", help="Keep authenticated local forwarding open (Ctrl-C to stop)")
    serve.add_argument("--video", action="store_true", help="Also forward scrcpy video/control")
    adb = sub.add_parser("adb", help="Run the full native ADB client (trusted administrator only)")
    adb.add_argument("arguments", nargs=argparse.REMAINDER)
    scrcpy = sub.add_parser("scrcpy", help="Run scrcpy through both authenticated forwards")
    scrcpy.add_argument("--executable", default="scrcpy")
    scrcpy.add_argument("arguments", nargs=argparse.REMAINDER)
    qt = sub.add_parser("qt", help="Launch QtScrcpy using matching ADB; uncheck Reverse connection")
    qt.add_argument("--executable", default="QtScrcpy")
    qt.add_argument("arguments", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    try:
        settings = settings_from_args(args)
        if args.mode == "qt" and settings.local_video != settings.remote_video:
            raise RemoteAdbError("QtScrcpy needs the same local and remote video port")
        video = args.mode in {"scrcpy", "qt"} or getattr(args, "video", False)
        with tunnel(settings, video) as (ssh, protocol):
            if args.mode == "check":
                print(f"ADB host protocol: {protocol}")
                print(smart_query(settings.local_port, "host:devices-l"), end="")
                return 0
            if args.mode == "tunnel":
                print(f"ADB_SERVER_SOCKET={settings.adb_socket}", flush=True)
                if video:
                    print(f"Video/control forward: {settings.local_video} -> {settings.remote_video}", flush=True)
                print("Keep this process running; Ctrl-C closes the SSH forwarding.", flush=True)
                return ssh.wait()
            target = compatible_adb(args.adb, protocol)
            env = remote_env(settings, target)
            trailing = args.arguments[1:] if args.arguments[:1] == ["--"] else args.arguments
            if args.mode == "adb":
                if not trailing:
                    parser.error("adb mode requires an ADB command")
                command = [target, *trailing]
            elif args.mode == "scrcpy":
                command = scrcpy_argv(settings, args.executable, trailing)
            else:
                print("QtScrcpy: uncheck Reverse connection, Refresh devices, select device, Start service.", file=sys.stderr)
                command = [args.executable, *trailing]
            return run_client(command, env, ssh)
    except KeyboardInterrupt:
        return 130
    except (RemoteAdbError, OSError, subprocess.SubprocessError) as error:
        print(f"remote-adb: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
