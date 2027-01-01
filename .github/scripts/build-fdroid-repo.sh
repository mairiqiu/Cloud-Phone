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
python - "$root/frontend/android/app/src/main/res/mipmap-xxxhdpi/ic_launcher.webp" "$work/repo/icons/icon.png" <<'PY'
import sys
from PIL import Image
Image.open(sys.argv[1]).save(sys.argv[2])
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
status="$(curl --silent --show-error --location --retry 2 -o "$work/old-entry.jar" -w '%{http_code}' "https://mairiqiu.github.io/Cloud-Phone/fdroid/repo/entry.jar")"
if [[ "$status" == 200 ]]; then
  jarsigner -verify "$work/old-entry.jar"
  oldfp="$(LC_ALL=C keytool -printcert -jarfile "$work/old-entry.jar" | awk -F'SHA256: ' '/SHA256: / {print $2; exit}' | tr -d ':' | tr 'A-F' 'a-f')"
  [[ "$oldfp" == "$fingerprint" ]] || { echo "F-Droid repository signing certificate changed" >&2; exit 1; }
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
python - "$dist" <<'PY'
import hashlib, json, pathlib, sys, zipfile
source = pathlib.Path(sys.argv[1])
expected = [json.loads(p.read_text()) for p in source.glob("meta-*.json")]
assert 1 <= len(expected) <= 5
with zipfile.ZipFile("repo/index-v1.jar") as z:
    index = json.loads(z.read("index-v1.json"))
packages = index["packages"]["com.yiyi.cloud_phone"]
assert len(packages) == len(expected), "Unexpected APK count in index"
for item in expected:
    matches = [apk for apk in packages if int(apk["versionCode"]) == item["versionCode"] and apk["hash"] == item["sha256"]]
    if len(matches) != 1:
        raise SystemExit("Signed index does not contain the intended exact APK")
    apk = pathlib.Path("repo") / matches[0]["apkName"]
    if hashlib.sha256(apk.read_bytes()).hexdigest() != item["sha256"]:
        raise SystemExit("Repository APK hash changed")
    assert apk.name == f'com.yiyi.cloud_phone_{item["versionCode"]}.apk'
with zipfile.ZipFile("repo/entry.jar") as z:
    entry = json.loads(z.read("entry.json"))
if hashlib.sha256(pathlib.Path("repo/index-v2.json").read_bytes()).hexdigest() != entry["index"]["sha256"]:
    raise SystemExit("Signed index-v2 reference mismatch")
PY
cd "$root"
mkdir -p _site/fdroid
cp -r "$work/repo" _site/fdroid/repo
touch _site/.nojekyll
python - "$fingerprint" "$dist/current.json" <<'PY'
import json, pathlib, sys
import qrcode
fingerprint = sys.argv[1]
url = "https://mairiqiu.github.io/Cloud-Phone/fdroid/repo?fingerprint=" + fingerprint
site = pathlib.Path("_site")
current = json.loads(pathlib.Path(sys.argv[2]).read_text())
current["fingerprint"] = fingerprint
current["repoUrl"] = url
(site / "release-index.json").write_text(json.dumps(current, indent=2, sort_keys=True) + "\n")
qrcode.make(url).save(site / "fdroid-repo-qr.png")
(site / "index.html").write_text('<!doctype html><html lang="en"><meta charset="utf-8"><title>Cloud-Phone F-Droid repository</title><h1>Cloud-Phone F-Droid repository</h1><p>Self-managed repository for Cloud-Phone (not the official F-Droid catalogue).</p><p>Add this repository in F-Droid:</p><p><a href="' + url + '">' + url + '</a></p><img width="250" alt="Scan to add the signed Cloud-Phone repository" src="fdroid-repo-qr.png"></html>')
print("Verified repository URL: " + url)
PY
echo "F-Droid repository: https://mairiqiu.github.io/Cloud-Phone/fdroid/repo?fingerprint=$fingerprint" >> "$GITHUB_STEP_SUMMARY"
