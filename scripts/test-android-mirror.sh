#!/usr/bin/env bash
# Requires a disposable x86 emulator, not a personal device.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
serial="${ANDROID_SERIAL:-emulator-5554}"
[[ "$(adb -s "$serial" shell getprop ro.kernel.qemu | tr -d '\r')" == 1 ]] || { echo 'Disposable emulator required'; exit 1; }
export ANDROID_SERIAL="$serial"
tmp="$(mktemp -d)"
assets="$root/frontend/android/app/src/androidTest/assets"
cert="$assets/mirror-test-cert.pem"
mkdir -p "$assets"
test ! -e "$cert"
pid=''
trap 'if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; fi; rm -f "$cert"; rm -rf "$tmp"' EXIT
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=mirror-test.invalid' -addext 'subjectAltName=IP:10.0.2.2,IP:127.0.0.1' -keyout "$tmp/key.pem" -out "$cert" >/dev/null 2>&1
version="$(node -p "require('$root/backend/node/package-lock.json').packages['node_modules/ws'].version")"
npm install --prefix "$tmp" --ignore-scripts --no-audit --no-fund "ws@$version"
NODE_PATH="$tmp/node_modules" node "$root/scripts/fixtures/mirror-stream.cjs" "$tmp/key.pem" "$cert" &
pid=$!
for i in {1..30}; do curl -fsS --cacert "$cert" https://127.0.0.1:19444/api/ping >/dev/null 2>&1 && break; sleep .3; done
curl -fsS --cacert "$cert" https://127.0.0.1:19444/api/ping >/dev/null
cd "$root/frontend/android"
bash gradlew --no-daemon :app:connectedDebugAndroidTest -Pandroid.testInstrumentationRunnerArguments.mirrorFixture=yes -Pandroid.testInstrumentationRunnerArguments.class=com.yiyi.cloud_phone.MirrorSurfaceTest
