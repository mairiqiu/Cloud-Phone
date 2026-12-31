#!/usr/bin/env python3
"""Offline tests; optional AsyncSSH and MCP SDK exercise real loopback SSH/MCP."""
import asyncio
import importlib.util
import json
import os
from pathlib import Path
import shutil
import socket
import socketserver
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import Mock, patch

import remote_adb as r
from remote_adb_mcp import DevicePolicy, create_server

TOOLS = Path(__file__).resolve().parent
DEVICES = "test-phone:12345\tdevice product:test model:phone\nother-phone:23456\tdevice model:other\n"


class SmartHandler(socketserver.BaseRequestHandler):
    def handle(self):
        try:
            size = int(r.recv_exact(self.request, 4), 16)
            query = r.recv_exact(self.request, size).decode()
            result = {"host:version": "0029", "host:devices-l": DEVICES,
                      "host:devices": "test-phone:12345\tdevice\n", "host:list-forward": getattr(self.server, "forward_list", "")}.get(query)
            if result is None:
                self.request.sendall(b"FAIL000bunsupported")
            else:
                data = result.encode()
                self.request.sendall(b"OKAY" + f"{len(data):04x}".encode() + data)
        except (OSError, ValueError, r.RemoteAdbError):
            # Connection probes and unexpected peer closure are valid test traffic.
            return


class EchoHandler(socketserver.BaseRequestHandler):
    def handle(self):
        data = self.request.recv(4096)
        self.request.sendall(b"video/control:" + data)


class Server(socketserver.ThreadingTCPServer):
    daemon_threads = True
    allow_reuse_address = True


def start_server(handler):
    server = Server((r.LOOPBACK, 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def free_port():
    with socket.socket() as sock:
        sock.bind((r.LOOPBACK, 0))
        return sock.getsockname()[1]


class UnitTests(unittest.TestCase):
    def test_ssh_is_loopback_and_strict(self):
        settings = r.Settings("test-ssh", 5038, 5037, 27184, 27183)
        args = r.ssh_argv(settings, video=True)
        self.assertIn("StrictHostKeyChecking=yes", args)
        self.assertIn("ExitOnForwardFailure=yes", args)
        self.assertIn("ForwardAgent=no", args)
        self.assertEqual([args[i + 1] for i, x in enumerate(args) if x == "-L"],
                         ["127.0.0.1:5038:127.0.0.1:5037", "127.0.0.1:27184:127.0.0.1:27183"])
        self.assertNotIn("-R", args)
        self.assertNotIn("-g", args)
        self.assertEqual(args[-2:], ["--", "test-ssh"])
        for bad in ("-oProxyCommand=bad", "host; something", "host\ncommand"):
            with self.subTest(bad=bad), self.assertRaises(r.RemoteAdbError):
                r.Settings(bad)
        with self.assertRaises(r.RemoteAdbError):
            r.ssh_argv(r.Settings("test", local_video=5038), video=True)

    def test_scrcpy_forward_target(self):
        s = r.Settings("test", local_video=27184)
        args = r.scrcpy_argv(s, "scrcpy", ["-s", "test-phone:12345"])
        self.assertIn("--force-adb-forward", args)
        self.assertIn("--port=27183", args)
        self.assertIn("--tunnel-port=27184", args)
        self.assertIn("--tunnel-host=127.0.0.1", args)
        with self.assertRaises(r.RemoteAdbError):
            r.scrcpy_argv(s, "scrcpy", ["--kill-adb-on-close"])

    def test_version_mismatch_no_client_operation(self):
        with patch("remote_adb.shutil.which", return_value="adb"), patch("remote_adb.subprocess.run") as run:
            run.return_value.stdout = "Android Debug Bridge version 1.0.39\n"
            with self.assertRaises(r.RemoteAdbError):
                r.compatible_adb("adb", 41)
            run.assert_called_once()
            self.assertEqual(run.call_args.args[0], ["adb", "version"])

    def test_smart_socket_reads_only(self):
        server = start_server(SmartHandler)
        try:
            port = server.server_address[1]
            self.assertEqual(r.server_protocol(port), 41)
            self.assertEqual(r.smart_query(port, "host:devices-l"), DEVICES)
            with self.assertRaises(r.RemoteAdbError):
                r.smart_query(port, "host:kill")
            with self.assertRaises(r.RemoteAdbError):
                r.require_free_local_port(port)
        finally:
            server.shutdown()
            server.server_close()

    def test_mcp_policy_allowlist_and_read_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            policy = DevicePolicy(["test-phone:12345"], "adb", r.Settings("test"), Mock(poll=lambda: None), str(Path(tmp) / "audit"))
            with patch("remote_adb.server_protocol", return_value=41), patch("remote_adb.smart_query", return_value=DEVICES), patch("remote_adb_mcp.subprocess.run") as run:
                self.assertEqual(policy.list_devices(), [{"serial": "test-phone:12345", "state": "device"}])
                with self.assertRaises(r.RemoteAdbError):
                    policy.tap("test-phone:12345", 1, 2)
                with self.assertRaises(r.RemoteAdbError):
                    policy.screenshot("other-phone:23456")
                run.assert_not_called()
                policy.control = True
                run.return_value = Mock(returncode=0, stdout=b"")
                self.assertEqual(policy.tap("test-phone:12345", 5, 8), "Tap delivered")
                self.assertEqual(run.call_args.args[0], ["adb", "-s", "test-phone:12345", "shell", "input", "tap", "5", "8"])
                with self.assertRaises(r.RemoteAdbError):
                    policy.type_ascii("test-phone:12345", "bad;cmd")
                policy.type_ascii("test-phone:12345", "private text")
            audit = (Path(tmp) / "audit").read_text()
            self.assertNotIn("private text", audit)
            self.assertNotIn("other-phone", audit)
            self.assertIn('"operation": "tap"', audit)
            self.assertIn('"outcome": "failed"', audit)

    @unittest.skipUnless(importlib.util.find_spec("mcp") is not None, "MCP SDK optional")
    def test_mcp_tool_registration(self):
        try:
            from mcp import Client
        except ImportError:
            self.skipTest("MCP SDK v2 required")
        async def test():
            policy = Mock(control=False)
            policy.observe_devices.return_value = [{"serial": "test-phone:12345", "state": "device"}]
            async with Client(create_server(policy)) as client:
                tools = await client.list_tools()
                names = {tool.name for tool in tools.tools}
                self.assertEqual(names, {"list_devices", "screenshot"})
                result = await client.call_tool("list_devices", {})
                self.assertFalse(result.is_error)
            policy.control = True
            async with Client(create_server(policy)) as client:
                tools = await client.list_tools()
                self.assertEqual({tool.name for tool in tools.tools}, {"list_devices", "screenshot", "tap", "swipe", "press_key", "type_ascii"})
        asyncio.run(test())


@unittest.skipUnless(importlib.util.find_spec("asyncssh") is not None and shutil.which("ssh"), "Optional AsyncSSH integration dependency")
class RealSshIntegration(unittest.TestCase):
    def setUp(self):
        import asyncssh
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.directory = Path(self.tmp.name)
        self.adb = start_server(SmartHandler)
        self.video = start_server(EchoHandler)
        for server in (self.adb, self.video):
            self.addCleanup(server.server_close)
            self.addCleanup(server.shutdown)
        permitted = {self.adb.server_address[1], self.video.server_address[1]}
        host_key = asyncssh.generate_private_key("ssh-ed25519")
        client_key = asyncssh.generate_private_key("ssh-ed25519")
        (self.directory / "id").write_bytes(client_key.export_private_key())
        os.chmod(self.directory / "id", 0o600)
        pub = client_key.export_public_key()
        class SshServer(asyncssh.SSHServer):
            def begin_auth(self, username):
                return True
            def public_key_auth_supported(self):
                return True
            def validate_public_key(self, username, key):
                return key.export_public_key() == pub
            def connection_requested(self, dest_host, dest_port, orig_host, orig_port):
                return dest_host == r.LOOPBACK and dest_port in permitted
        self.loop = asyncio.new_event_loop()
        self.loop_thread = threading.Thread(target=self.loop.run_forever, daemon=True)
        self.loop_thread.start()
        def stop_loop():
            self.loop.call_soon_threadsafe(self.loop.stop)
            self.loop_thread.join(timeout=3)
            self.loop.close()
        self.addCleanup(stop_loop)
        async def start():
            return await asyncssh.create_server(SshServer, r.LOOPBACK, 0, server_host_keys=[host_key])
        self.ssh = asyncio.run_coroutine_threadsafe(start(), self.loop).result(10)
        self.addCleanup(self.loop.call_soon_threadsafe, self.ssh.close)
        (self.directory / "known_hosts").write_bytes(b"mock-nas " + host_key.export_public_key())
        self.config = self.directory / "ssh_config"
        self.config.write_text(f"Host mock-nas\n  HostName 127.0.0.1\n  Port {self.ssh.get_port()}\n  User test\n  HostKeyAlias mock-nas\n  IdentityFile {self.directory / 'id'}\n  IdentitiesOnly yes\n  UserKnownHostsFile {self.directory / 'known_hosts'}\n  GlobalKnownHostsFile /dev/null\n")
        self.settings = r.Settings("mock-nas", free_port(), self.adb.server_address[1], free_port(), self.video.server_address[1], ssh_config=str(self.config), timeout=6)

    def test_real_ssh_dual_forward_and_cli(self):
        s = self.settings
        prefix = [sys.executable, str(TOOLS / "remote_adb.py"), "--ssh-target", s.target,
                  "--ssh-config", s.ssh_config, "--local-adb-port", str(s.local_port),
                  "--remote-adb-port", str(s.remote_port), "--local-video-port", str(s.local_video),
                  "--remote-video-port", str(s.remote_video), "--timeout", "6"]
        result = subprocess.run([*prefix, "check"], capture_output=True, text=True, timeout=15)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("ADB host protocol: 41", result.stdout)
        self.assertIn("test-phone", result.stdout)
        # Use the actual Linux ADB distribution bundled in this repository if available.
        source = TOOLS.parent / "backend/bin/adb/platform-tools-latest-linux/platform-tools"
        if sys.platform.startswith("linux") and (source / "adb").is_file():
            installed = self.directory / "platform-tools"
            shutil.copytree(source, installed)
            adb = installed / "adb"
            adb.chmod(0o700)
            result = subprocess.run([*prefix, "--adb", str(adb), "adb", "--", "devices", "-l"], capture_output=True, text=True, timeout=15)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("test-phone", result.stdout)
            fake = self.directory / "mock-scrcpy"
            fake.write_text("#!" + sys.executable + "\n" + """import os, socket, sys
assert os.environ['ADB_SERVER_SOCKET'].startswith('tcp:127.0.0.1:')
assert os.environ['ADB'].endswith('/adb')
assert '--force-adb-forward' in sys.argv
p=int(next(a.split('=')[1] for a in sys.argv if a.startswith('--tunnel-port=')))
with socket.create_connection(('127.0.0.1', p), timeout=3) as sock:
    sock.sendall(b'gui-probe')
    assert sock.recv(4096) == b'video/control:gui-probe'
print('mock desktop client received video/control bytes')
""")
            fake.chmod(0o700)
            result = subprocess.run([*prefix, "--adb", str(adb), "scrcpy", "--executable", str(fake), "--", "-s", "test-phone:12345"], capture_output=True, text=True, timeout=15)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("mock desktop client received", result.stdout)
        # Both forwards are simultaneously active. Video/control bytes go through the second tunnel.
        with r.tunnel(s, video=True) as (_, version):
            self.assertEqual(version, 41)
            self.assertIn("test-phone", r.smart_query(s.local_port, "host:devices-l"))
            with socket.create_connection((r.LOOPBACK, s.local_video), timeout=3) as sock:
                sock.sendall(b"frame-and-control")
                self.assertEqual(sock.recv(4096), b"video/control:frame-and-control")

    def test_refuse_existing_remote_video_forward(self):
        self.adb.forward_list = f"test-phone tcp:{self.settings.remote_video} tcp:8886\n"
        with self.assertRaisesRegex(r.RemoteAdbError, "already belongs"):
            with r.tunnel(self.settings, video=True):
                self.fail("must not overwrite existing ADB forward")

    def test_mcp_stdio_entry_point(self):
        try:
            from mcp import Client, StdioServerParameters
        except ImportError:
            self.skipTest("MCP SDK v2 required")
        source = TOOLS.parent / "backend/bin/adb/platform-tools-latest-linux/platform-tools"
        if not sys.platform.startswith("linux") or not (source / "adb").is_file():
            self.skipTest("bundled Linux ADB required")
        installed = self.directory / "platform-tools"
        shutil.copytree(source, installed)
        adb = installed / "adb"
        adb.chmod(0o700)
        audit = self.directory / "audit.jsonl"
        s = self.settings
        params = StdioServerParameters(command=sys.executable, args=["-B", str(TOOLS / "remote_adb_mcp.py"),
            "--ssh-target", s.target, "--ssh-config", s.ssh_config, "--local-adb-port", str(s.local_port),
            "--remote-adb-port", str(s.remote_port), "--timeout", "6", "--adb", str(adb),
            "--device", "test-phone:12345", "--audit-file", str(audit)])
        async def test():
            async with Client(params, read_timeout_seconds=15) as client:
                self.assertEqual({t.name for t in (await client.list_tools()).tools}, {"list_devices", "screenshot"})
                result = await client.call_tool("list_devices", {})
                self.assertFalse(result.is_error)
                self.assertIn("test-phone", str(result.content))
                self.assertNotIn("other-phone", str(result.content))
                denied = await client.call_tool("screenshot", {"serial": "other-phone:23456"})
                self.assertTrue(denied.is_error)
        asyncio.run(test())
        self.assertIn('"operation": "list_devices"', audit.read_text())
        self.assertIn('"outcome": "failed"', audit.read_text())
        self.assertNotIn("other-phone", audit.read_text())

    def test_wrong_ssh_host_key_fails_closed(self):
        import asyncssh
        (self.directory / "known_hosts").write_bytes(b"mock-nas " + asyncssh.generate_private_key("ssh-ed25519").export_public_key())
        with self.assertRaises(r.RemoteAdbError):
            with r.tunnel(self.settings):
                self.fail("untrusted host key must not open an ADB connection")


if __name__ == "__main__":
    unittest.main(verbosity=2)
