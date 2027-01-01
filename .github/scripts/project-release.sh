#!/usr/bin/env bash
# Unified project release and retention. Never delete Git tags.
set -euo pipefail
[[ "$GITHUB_REPOSITORY" == mairiqiu/Cloud-Phone && "$GITHUB_REF" == refs/heads/main ]]
[[ "${RELEASE_VERSION:?}" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
tag="v$RELEASE_VERSION"
dist="$RUNNER_TEMP/cloud-phone-android-dist"
fdroid="$RUNNER_TEMP/fdroid-release"
mode="${1:?prepare, publish, retain, or verify-live}"
release_list() {
  gh api --paginate "repos/$GITHUB_REPOSITORY/releases?per_page=100" | jq -s '[.[][]]'
}
stable_tags() {
  jq -r '[.[] | select(.draft == false and .prerelease == false)
    | select(.tag_name | test("^v[0-9]+\\.[0-9]+\\.[0-9]+$"))
    | select(any(.assets[]; .name == "project-release.json" and .state == "uploaded"))
    | select(any(.assets[]; .name == "android-release.json" and .state == "uploaded"))
    | select(any(.assets[]; .name == "cloud-phone-android.apk" and .state == "uploaded"))]
    | sort_by(.tag_name[1:] | split(".") | map(tonumber)) | reverse | .[].tag_name'
}
verify_dist() {
  local dir="$1"
  (cd "$dir" && sha256sum -c SHA256SUMS.txt)
  python3 - "$dir" <<'PY'
import hashlib, json, pathlib, sys
p = pathlib.Path(sys.argv[1])
project = json.loads((p / "project-release.json").read_text())
android = json.loads((p / "android-release.json").read_text())
expected = {"cloud-phone-android.apk", "CERTIFICATE.txt", "android-release.json"} | {
    f"cloud-phone-adb-{os}-{arch}.zip" for os in ("windows","linux","darwin") for arch in ("amd64","arm64")
}
expected.add(project["scrcpyAsset"])
assert project["scrcpyAsset"].startswith("scrcpy-server-android-") and project["scrcpyAsset"].endswith(".jar")
assert set(project["assets"]) == expected
assert project["versionName"] == android["versionName"] and project["sourceSha"] == android["sourceSha"]
assert project["packageName"] == android["packageName"] == "com.yiyi.cloud_phone"
assert hashlib.sha256((p / "cloud-phone-android.apk").read_bytes()).hexdigest() == android["sha256"]
sums = (p / "SHA256SUMS.txt").read_text().splitlines()
assert {line.split()[1] for line in sums} == expected | {"project-release.json"}
assert all((p / name).is_file() and (p / name).stat().st_size for name in expected)
PY
}
if [[ "$mode" == prepare ]]; then
  signer="$(jq -er .signerSha256 "$dist/android-release.json")"
  code="$(jq -er .versionCode "$dist/android-release.json")"
  [[ "$(jq -er .versionName "$dist/android-release.json")" == "$RELEASE_VERSION" ]]
  [[ "$code" =~ ^[0-9]+$ ]]
  # Build assets are exact current source; a rerun of an already complete release
  # reuses its original bytes, never replacing an existing published asset.
  python3 - "$dist" <<'PY'
import json, pathlib, sys
p = pathlib.Path(sys.argv[1])
android = json.loads((p / "android-release.json").read_text())
assets = ["cloud-phone-android.apk", "CERTIFICATE.txt", "android-release.json"] + sorted(x.name for x in p.glob("cloud-phone-adb-*.zip"))
jar, = p.glob("scrcpy-server-android-*.jar")
assets.append(jar.name)
assert len(assets) == 10
result = {"schemaVersion": 1, "sourceSha": android["sourceSha"], "versionName": android["versionName"],
          "versionCode": android["versionCode"], "packageName": android["packageName"],
          "signerSha256": android["signerSha256"], "scrcpyAsset": jar.name, "assets": assets}
(p / "project-release.json").write_text(json.dumps(result, indent=2, sort_keys=True) + "\n")
PY
  (cd "$dist" && sha256sum cloud-phone-android.apk CERTIFICATE.txt android-release.json cloud-phone-adb-*.zip scrcpy-server-android-*.jar project-release.json > SHA256SUMS.txt)
  verify_dist "$dist"
  if gh release view "$tag" --repo "$GITHUB_REPOSITORY" >/dev/null 2>&1; then
    existing="$(mktemp -d)"
    gh release download "$tag" --repo "$GITHUB_REPOSITORY" --dir "$existing"
    verify_dist "$existing"
    jq -e --arg sha "$GITHUB_SHA" --arg signer "$signer" --argjson code "$code" '.sourceSha == $sha and .signerSha256 == $signer and .versionCode == $code' "$existing/android-release.json" >/dev/null
    "$ANDROID_HOME/build-tools/36.0.0/apksigner" verify --print-certs "$existing/cloud-phone-android.apk" | grep -Fx "Signer #1 certificate SHA-256 digest: $signer"
    cp "$existing/"* "$dist/"
  fi
  mkdir -p "$fdroid"
  # Check signer/version continuity, including the previously released trial APK.
  release_list > "$fdroid/releases.json"
  jq -r '.[] | select(.draft == false and .prerelease == false)
     | select(.tag_name | test("^(v[0-9]+\\.[0-9]+\\.[0-9]+|cloud-phone-android-v.*)$"))
     | select(any(.assets[]; .name == "android-release.json" and .state == "uploaded"))
     | .tag_name' "$fdroid/releases.json" > "$fdroid/all-tags.txt"
  while IFS= read -r previous; do
    [[ -n "$previous" && "$previous" != "$tag" ]] || continue
    tmp="$(mktemp -d)"
    gh release download "$previous" --repo "$GITHUB_REPOSITORY" --dir "$tmp" --pattern android-release.json
    [[ "$(jq -er .signerSha256 "$tmp/android-release.json")" == "$signer" ]] || { echo "APK signing certificate changed" >&2; exit 1; }
    prevcode="$(jq -er .versionCode "$tmp/android-release.json")"
    [[ "$prevcode" =~ ^[0-9]+$ ]] && (( prevcode < code )) || { echo "VersionCode must strictly increase" >&2; exit 1; }
  done < "$fdroid/all-tags.txt"
  # Stable release may contain at most the current version plus four predecessors.
  stable_tags < "$fdroid/releases.json" > "$fdroid/stable-tags.txt"
  python3 - "$fdroid/stable-tags.txt" "$tag" <<'PY'
import pathlib, sys
new = tuple(map(int, sys.argv[2][1:].split(".")))
for tag in pathlib.Path(sys.argv[1]).read_text().splitlines():
    if tag != sys.argv[2] and tuple(map(int, tag[1:].split("."))) >= new:
        raise SystemExit("Stable project versions must strictly increase")
PY
  cp "$dist/cloud-phone-android.apk" "$fdroid/com.yiyi.cloud_phone_${code}.apk"
  cp "$dist/android-release.json" "$fdroid/current.json"
  cp "$dist/android-release.json" "$fdroid/meta-$code.json"
  count=1
  while IFS= read -r previous; do
    [[ -n "$previous" && "$previous" != "$tag" ]] || continue
    (( count < 5 )) || break
    tmp="$(mktemp -d)"
    gh release download "$previous" --repo "$GITHUB_REPOSITORY" --dir "$tmp" --pattern android-release.json --pattern cloud-phone-android.apk
    prevcode="$(jq -er .versionCode "$tmp/android-release.json")"
    [[ "$prevcode" =~ ^[0-9]+$ ]]
    (( prevcode < code ))
    [[ "$(jq -er .signerSha256 "$tmp/android-release.json")" == "$signer" ]]
    [[ "$(sha256sum "$tmp/cloud-phone-android.apk" | cut -d' ' -f1)" == "$(jq -er .sha256 "$tmp/android-release.json")" ]]
    "$ANDROID_HOME/build-tools/36.0.0/apksigner" verify --print-certs "$tmp/cloud-phone-android.apk" | grep -Fx "Signer #1 certificate SHA-256 digest: $signer"
    test ! -e "$fdroid/meta-$prevcode.json"
    cp "$tmp/cloud-phone-android.apk" "$fdroid/com.yiyi.cloud_phone_${prevcode}.apk"
    cp "$tmp/android-release.json" "$fdroid/meta-$prevcode.json"
    ((count+=1))
  done < "$fdroid/stable-tags.txt"
elif [[ "$mode" == publish ]]; then
  verify_dist "$dist"
  if ! gh release view "$tag" --repo "$GITHUB_REPOSITORY" >/dev/null 2>&1; then
    gh release create "$tag" --repo "$GITHUB_REPOSITORY" --target "$GITHUB_SHA" --title "Cloud-Phone v$RELEASE_VERSION" --latest=false --draft \
      --notes "$(cat <<EOF
Cloud-Phone $RELEASE_VERSION from commit $GITHUB_SHA.

### Downloads
- **cloud-phone-android.apk**: signed Android companion (Android 9+). Install on a controlling Android device and configure your Cloud-Phone server.
- **scrcpy-server-android-*.jar**: custom device-side screen/control service compiled from this repository's matching scrcpy source. Upload it through the Cloud-Phone server management UI; it is not a regular app to install.
- **cloud-phone-adb-windows/linux/darwin-amd64/arm64.zip**: CLI for Windows, Linux or macOS, x86-64 or ARM64. Extract and read its README, then use the executable to sign in and connect a device. It requires compatible adb platform-tools.
- **SHA256SUMS.txt**: verify all download assets; **CERTIFICATE.txt**: public APK signing certificate details; **android-release.json** and **project-release.json**: machine-readable release provenance.

APK updates use the same signing certificate. The self-managed F-Droid repository distributes the identical signed APK; it is not the official F-Droid catalogue. No private host address, login credential or pairing key is bundled.
EOF
)" "$dist/cloud-phone-android.apk" "$dist/CERTIFICATE.txt" "$dist/android-release.json" "$dist/project-release.json" "$dist/SHA256SUMS.txt" "$dist"/cloud-phone-adb-*.zip "$dist"/scrcpy-server-android-*.jar
  fi
  verify="$(mktemp -d)"
  gh release download "$tag" --repo "$GITHUB_REPOSITORY" --dir "$verify"
  verify_dist "$verify"
  cmp "$verify/project-release.json" "$dist/project-release.json"
  cmp "$verify/SHA256SUMS.txt" "$dist/SHA256SUMS.txt"
  gh release edit "$tag" --repo "$GITHUB_REPOSITORY" --draft=false --latest=true
  gh release view "$tag" --repo "$GITHUB_REPOSITORY" --json isDraft,assets | jq -e '.isDraft == false and ([.assets[].name] | length) == 12' >/dev/null
  echo "published=true" >> "$GITHUB_OUTPUT"
  echo "tag=$tag" >> "$GITHUB_OUTPUT"
elif [[ "$mode" == retain || "$mode" == verify-live ]]; then
  # Only run after Pages deployment succeeded. Independently validate the live
  # static site points at this version and the APK bytes match the release.
  tmp="$(mktemp -d)"
  if [[ "$mode" == verify-live ]]; then
    # Public, standalone read-only check; this mode never creates or deletes releases.
    curl -fsSL "https://github.com/$GITHUB_REPOSITORY/releases/download/$tag/android-release.json" -o "$tmp/android-release.json"
  else
    gh release download "$tag" --repo "$GITHUB_REPOSITORY" --dir "$tmp" --pattern android-release.json
  fi
  code="$(jq -er .versionCode "$tmp/android-release.json")"
  hash="$(jq -er .sha256 "$tmp/android-release.json")"
  url="https://mairiqiu.github.io/Cloud-Phone"
  for attempt in {1..12}; do
    if curl --fail --silent --show-error --location "$url/release-index.json?rev=$GITHUB_SHA" -o "$tmp/live.json" &&
      jq -e --arg version "$RELEASE_VERSION" --arg hash "$hash" --argjson code "$code" '.versionName == $version and .sha256 == $hash and .versionCode == $code' "$tmp/live.json" >/dev/null; then break; fi
    sleep 10
  done
  jq -e --arg version "$RELEASE_VERSION" --arg hash "$hash" --argjson code "$code" '.versionName == $version and .sha256 == $hash and .versionCode == $code' "$tmp/live.json" >/dev/null
  curl --fail --silent --show-error --location "$url/fdroid/repo/com.yiyi.cloud_phone_${code}.apk" -o "$tmp/live.apk"
  [[ "$(sha256sum "$tmp/live.apk" | cut -d' ' -f1)" == "$hash" ]]
  mkdir -p "$tmp/live-repo"
  # Pages can serve old and new objects during a cache window. Require a
  # consistent newest, signed index before retention (never delete on skew).
  checked=false
  for attempt in {1..12}; do
    revision="$GITHUB_SHA-$attempt"
    base="$url/fdroid/repo"
    repo="$tmp/live-repo"
    if curl -fsSL "$base/entry.jar?rev=$revision" -o "$repo/entry.jar" &&
        curl -fsSL "$base/index-v1.jar?rev=$revision" -o "$repo/index-v1.jar" &&
        curl -fsSL "$base/index-v2.json?rev=$revision" -o "$repo/index-v2.json"; then
      both=true
      for signed in "$repo/entry.jar" "$repo/index-v1.jar"; do
        jarsigner -verify "$signed" || { both=false; break; }
        publicfp="$(LC_ALL=C keytool -printcert -jarfile "$signed" | awk -F'SHA256: ' '/SHA256: / {print $2; exit}' | tr -d ':' | tr 'A-F' 'a-f')"
        [[ "$publicfp" == "$(jq -er .fingerprint "$tmp/live.json")" ]] || { both=false; break; }
      done
      if [[ "$both" == true ]] &&
        icons="$(python3 .github/scripts/fdroid-verify.py icon-paths "$repo" "$tmp/live.json")"; then
        # Both exact paths are validated against the authenticated index, not
        # merely filtered from the unsigned landing-page JSON.
        icons_ok=true
        while IFS= read -r icon; do
          mkdir -p "$(dirname "$repo$icon")"
          curl -fsSL "$base$icon?rev=$revision" -o "$repo$icon" || { icons_ok=false; break; }
        done <<< "$icons"
        if [[ "$icons_ok" == true ]] &&
          python3 .github/scripts/fdroid-verify.py live "$repo" "$tmp/live.json" frontend/android/branding/cloud-phone-icon.png; then
          checked=true; break
        fi
      fi
    fi
    sleep 10
  done
  [[ "$checked" == true ]] || { echo "Live signed repository/index/icon verification failed; retention skipped." >&2; exit 1; }
  if [[ "$mode" == verify-live ]]; then
    echo "Live repository validation complete (no release changes)."
    exit 0
  fi
  release_list | stable_tags > "$tmp/stable-tags.txt"
  [[ "$(head -n 1 "$tmp/stable-tags.txt")" == "$tag" ]] || { echo "Not newest release; no retention changes" >&2; exit 1; }
  if [[ "${CLEANUP_LEGACY_TRIALS:-false}" == true ]]; then
    [[ "$RELEASE_VERSION" == "1.30.0" ]]
    for legacy in cloud-phone-adb-v0.1.0 cloud-phone-android-v1.29.1-fork.1; do
      gh api "repos/$GITHUB_REPOSITORY/git/ref/tags/$legacy" >/dev/null
      release_list > "$tmp/legacy-before.json"
      if jq -e --arg t "$legacy" 'any(.[]; .tag_name == $t)' "$tmp/legacy-before.json" >/dev/null; then
        gh release delete "$legacy" --repo "$GITHUB_REPOSITORY" --yes
      fi
      gh api "repos/$GITHUB_REPOSITORY/git/ref/tags/$legacy" >/dev/null
      release_list > "$tmp/legacy-after.json"
      if jq -e --arg t "$legacy" 'any(.[]; .tag_name == $t)' "$tmp/legacy-after.json" >/dev/null; then
        echo "Legacy trial Release still exists: $legacy" >&2
        exit 1
      fi
    done
  fi
  tail -n +6 "$tmp/stable-tags.txt" | while IFS= read -r older; do
    [[ "$older" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ && "$older" != "$tag" ]]
    gh release delete "$older" --repo "$GITHUB_REPOSITORY" --yes
  done
else
  echo "Unknown operation: $mode" >&2
  exit 1
fi
