#!/usr/bin/env bash
# Disposable x86 emulator only. Generate a transient HTTPS fixture on the runner;
# no test private key enters the app, the repository, CI artifacts or production.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
serial="${ANDROID_SERIAL:-emulator-5554}"
[[ "$(adb -s "$serial" shell getprop ro.kernel.qemu | tr -d '\r')" == 1 ]] || { echo 'A disposable emulator is required'; exit 1; }
export ANDROID_SERIAL="$serial"
tmp="$(mktemp -d)"
assets="$root/frontend/android/app/src/androidTest/assets"
mkdir -p "$assets"
test ! -e "$assets/routing-test-cert.pem"
server=''
trap 'if [[ -n "$server" ]]; then kill "$server" 2>/dev/null || true; fi; rm -f "$assets/routing-test-cert.pem"; rm -rf "$tmp"' EXIT
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=routing-test.invalid' \
    -addext 'subjectAltName=IP:10.0.2.2' -keyout "$tmp/key.pem" -out "$assets/routing-test-cert.pem" >/dev/null 2>&1
python3 - "$assets/routing-test-cert.pem" "$tmp/key.pem" <<'PY' &
import http.server, json, ssl, sys
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        # No real credentials are requested, accepted or logged by this fixture.
        if self.path == '/api/ping': data = {'success':True,'service':'cloud-phone-node'}
        elif self.path == '/api/auth/session': data = {'authenticated':False,'passwordConfigured':True}
        else: self.send_error(404); return
        body = json.dumps(data).encode()
        self.send_response(200); self.send_header('Content-Type','application/json')
        self.send_header('Content-Length',str(len(body))); self.end_headers(); self.wfile.write(body)
    def log_message(self, *args): pass
s = http.server.ThreadingHTTPServer(('127.0.0.1',19443),H)
ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); ctx.load_cert_chain(*sys.argv[1:])
s.socket = ctx.wrap_socket(s.socket,server_side=True); s.serve_forever()
PY
server=$!
for i in {1..50}; do if curl -skf https://127.0.0.1:19443/api/ping >/dev/null; then break; fi; sleep .2; done
kill -0 "$server"
cd "$root/frontend/android"
bash gradlew --no-daemon :app:connectedDebugAndroidTest -Pandroid.testInstrumentationRunnerArguments.routingFixture=yes -Pandroid.testInstrumentationRunnerArguments.class=com.yiyi.cloud_phone.DualEndpointEntryTest
