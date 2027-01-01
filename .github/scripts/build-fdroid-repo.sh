#!/usr/bin/env bash
# Only public repository contents are copied to Pages. Key material stays in a temporary directory.
set -euo pipefail
if [[ -z "${REPO_KEYSTORE:-}" || -z "${REPO_PASSWORD:-}" ]]; then
  echo "F-Droid Pages enabled but separate repository signing secrets are missing." >&2
  exit 1
fi
umask 077
root="$PWD"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
dist="$RUNNER_TEMP/fdroid-release"
mkdir -p "$work/repo" "$work/metadata" "$work/repo/icons"
printf '%s' "$REPO_KEYSTORE" | base64 -d > "$work/repo-key"
unset REPO_KEYSTORE
cp "$dist"/com.yiyi.cloud_phone_*.apk "$work/repo/"
cp "$root/frontend/android/fdroid/com.yiyi.cloud_phone.yml" "$work/metadata/"
artwork="$root/frontend/android/branding/cloud-phone-icon.png"
# fdroidserver reads repo_icon relative to its configuration/work directory;
# placing only repo/icons/icon.png makes it generate a QR placeholder.
cp "$artwork" "$work/icon.png"
cp "$artwork" "$work/repo/icons/icon.png"
mkdir -p "$work/metadata/com.yiyi.cloud_phone/en-US/images"
cp "$artwork" "$work/metadata/com.yiyi.cloud_phone/en-US/images/icon.png"
# Mark the newest known stable version explicitly in both repository protocols.
# The release job has already verified APK signatures and version monotonicity.
python - "$work/metadata/com.yiyi.cloud_phone.yml" "$dist/current.json" <<'PY'
import json, pathlib, sys, yaml
metadata = pathlib.Path(sys.argv[1])
app = yaml.safe_load(metadata.read_text())
current = json.loads(pathlib.Path(sys.argv[2]).read_text())
app["CurrentVersion"] = current["versionName"]
app["CurrentVersionCode"] = int(current["versionCode"])
metadata.write_text(yaml.safe_dump(app, sort_keys=False))
PY
export FDROID_WORK="$work"
python - <<'PY'
import os, pathlib, yaml
p = pathlib.Path(os.environ["FDROID_WORK"])
password = os.environ["REPO_PASSWORD"]
config = {"sdk_path": os.environ["ANDROID_HOME"],
          "repo_url": "https://mairiqiu.github.io/Cloud-Phone/fdroid/repo",
          "repo_name": "Cloud-Phone",
          "repo_description": "Signed official Android releases from mairiqiu/Cloud-Phone",
          "repo_icon": "icon.png",
          "repo_keyalias": "fdroidrepo",
          "keystore": str(p / "repo-key"),
          "keystorepass": password, "keypass": password,
          "archive_older": 0}
(p / "config.yml").write_text(yaml.safe_dump(config))
PY
# Extract only public certificate digest; never copy the keystore or config.
keytool -exportcert -keystore "$work/repo-key" -storepass:env REPO_PASSWORD -alias fdroidrepo > "$work/cert.der"
unset REPO_PASSWORD
fingerprint="$(sha256sum "$work/cert.der" | cut -d' ' -f1)"
apk_signer="$(jq -er .signerSha256 "$dist/current.json")"
[[ "$fingerprint" != "$apk_signer" ]] || { echo "Use an independent F-Droid repository signer." >&2; exit 1; }
# Do not silently rotate the trust root of an existing deployed repository.
previous_url="https://mairiqiu.github.io/Cloud-Phone/fdroid/repo"
# CI can exercise this exact construction with disposable keys and a loopback
# fixture; the main/release workflow always checks the real repository.
if [[ -n "${FDROID_TEST_PREVIOUS_URL:-}" ]]; then
  [[ "${GITHUB_REF:-}" != refs/heads/main && "$FDROID_TEST_PREVIOUS_URL" =~ ^http://127\.0\.0\.1:[0-9]+/repo$ ]] || exit 1
  previous_url="$FDROID_TEST_PREVIOUS_URL"
fi
revision="$(date -u +%s)"
status="$(curl --silent --show-error --location --retry 2 -o "$work/old-entry.jar" -w '%{http_code}' "$previous_url/entry.jar?rev=$revision")"
if [[ "$status" == 200 ]]; then
  jarsigner -verify "$work/old-entry.jar"
  oldfp="$(LC_ALL=C keytool -printcert -jarfile "$work/old-entry.jar" | awk -F'SHA256: ' '/SHA256: / {print $2; exit}' | tr -d ':' | tr 'A-F' 'a-f')"
  [[ "$oldfp" == "$fingerprint" ]] || { echo "F-Droid repository signing certificate changed" >&2; exit 1; }
  # Keep one authenticated previous index for efficient v2 updates. If CDN
  # cache skew prevents the matching snapshot from being obtained, clients can
  # safely fetch the whole new index instead. Never seed an unverified snapshot.
  mkdir -p "$work/tmp"
  for attempt in {1..3}; do
    if curl -fsSL --retry 1 "$previous_url/index-v2.json?rev=$revision-$attempt" -o "$work/old-index.json" &&
      python "$root/.github/scripts/fdroid-verify.py" seed "$work" "$apk_signer"; then
      break
    fi
    echo "Previous index snapshot unavailable; will retry then use full index."
    sleep 2
  done
elif [[ "$status" != 404 ]]; then
  echo "Could not verify existing repository signing certificate (HTTP $status)" >&2
  exit 1
fi
cd "$work"
fdroid update
test -s repo/index-v1.jar
test -s repo/entry.jar
test -s repo/index-v2.json
for signed in repo/index-v1.jar repo/entry.jar; do
  jarsigner -verify "$signed"
  actual="$(LC_ALL=C keytool -printcert -jarfile "$signed" | awk -F'SHA256: ' '/SHA256: / {print $2; exit}' | tr -d ':' | tr 'A-F' 'a-f')"
  [[ "$actual" == "$fingerprint" ]] || { echo "Repository signing certificate mismatch" >&2; exit 1; }
done
python "$root/.github/scripts/fdroid-verify.py" local "$work/repo" "$dist" "$artwork"
cd "$root"
mkdir -p _site/fdroid
cp -r "$work/repo" _site/fdroid/repo
touch _site/.nojekyll
python "$root/.github/scripts/fdroid-page.py" "$fingerprint" "$dist" _site
echo "F-Droid repository: https://mairiqiu.github.io/Cloud-Phone/fdroid/repo?fingerprint=$fingerprint" >> "$GITHUB_STEP_SUMMARY"
