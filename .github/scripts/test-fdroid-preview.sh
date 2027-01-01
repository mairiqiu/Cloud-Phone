#!/usr/bin/env bash
# Never call this test on the production release branch. It uses disposable
# APK/repository signatures and serves only an isolated loopback fixture.
set -euo pipefail
[[ "$GITHUB_REF" != refs/heads/main ]]
test ! -e _site
root="$PWD"
scratch="$(mktemp -d)"
trap 'if [[ -n "$server" ]]; then kill "$server" 2>/dev/null || true; fi; rm -rf "$scratch"' EXIT
server=""
sdk="$ANDROID_HOME/build-tools/36.0.0"
apk="frontend/android/app/build/outputs/apk/release/app-release-unsigned.apk"
version_name="$(sed -n 's/ *versionName "\([^"]*\)"/\1/p' frontend/android/app/build.gradle | head -n1)"
version_code="$(sed -n 's/ *versionCode \([0-9]*\)/\1/p' frontend/android/app/build.gradle | head -n1)"
"$sdk/aapt" dump badging "$apk" > "$scratch/badging"
grep -F "versionCode='$version_code' versionName='$version_name'" "$scratch/badging"
"$sdk/aapt" dump resources "$apk" > "$scratch/resources"
grep -q 'drawable/ic_launcher_mascot' "$scratch/resources"
grep -q 'mipmap/ic_launcher_round' "$scratch/resources"
grep -q 'mipmap/ic_launcher' "$scratch/resources"
# Inspect the actual compiled raster asset pixels rather than just resource names.
python - "$apk" <<'PY'
import io, re, sys, zipfile
from PIL import Image, ImageChops
with zipfile.ZipFile(sys.argv[1]) as z:
    names = z.namelist()
    foreground = [n for n in names if re.search(r"/drawable-xxxhdpi[^/]*/ic_launcher_mascot\.png$",n)]
    assert len(foreground) == 1, foreground
    with Image.open(io.BytesIO(z.read(foreground[0]))) as image:
        expected = Image.open("frontend/android/app/src/main/res/drawable-xxxhdpi/ic_launcher_mascot.png")
        assert image.size == expected.size == (432,432)
        assert ImageChops.difference(image.convert("RGBA"),expected.convert("RGBA")).convert("RGB").getbbox() is None
        assert image.convert("RGBA").getpixel((0,0))[3] == 0
        assert image.convert("RGBA").getbbox() is not None
    for density, dimension in (("mdpi",48),("hdpi",72),("xhdpi",96),("xxhdpi",144),("xxxhdpi",192)):
        for icon in ("ic_launcher","ic_launcher_round"):
            files = [n for n in names if re.search(r"/mipmap-"+density+r"[^/]*/"+icon+r"\.webp$",n)]
            assert len(files) == 1, (density,icon,files)
            with Image.open(io.BytesIO(z.read(files[0]))) as actual:
                expected = Image.open(f"frontend/android/app/src/main/res/mipmap-{density}/{icon}.webp")
                assert actual.size == (dimension,dimension)
                assert ImageChops.difference(actual.convert("RGB"),expected.convert("RGB")).getbbox() is None
print("Compiled Android mascot resources and launcher references verified")
PY
cp "$apk" "$scratch/current-unsigned.apk"
# Create a lower-version fixture using the same build. No release credentials are touched.
previous_code=$((version_code-1))
previous_name="${version_name%.*}.$((${version_name##*.}-1))"
cp frontend/android/app/build.gradle "$scratch/build.gradle"
sed -i "s/versionCode $version_code/versionCode $previous_code/;s/versionName \"$version_name\"/versionName \"$previous_name\"/" frontend/android/app/build.gradle
(cd frontend/android && bash gradlew --no-daemon :app:assembleRelease)
cp "$scratch/build.gradle" frontend/android/app/build.gradle
keytool -genkeypair -keyalg RSA -keysize 2048 -keystore "$scratch/apk.p12" -storetype PKCS12 -storepass fixture-pass -alias apk -dname CN=Fixture-APK -validity 3 >/dev/null
keytool -genkeypair -keyalg RSA -keysize 2048 -keystore "$scratch/repo.p12" -storetype PKCS12 -storepass fixture-pass -alias fdroidrepo -dname CN=Fixture-Repository -validity 3 >/dev/null
mkdir -p "$RUNNER_TEMP/fdroid-release" "$scratch/http"
dist="$RUNNER_TEMP/fdroid-release"
keytool -exportcert -keystore "$scratch/apk.p12" -storepass fixture-pass -alias apk > "$scratch/apk-cert.der"
signer="$(sha256sum "$scratch/apk-cert.der" | cut -d' ' -f1)"
for code in "$previous_code" "$version_code"; do
  unsigned="$apk"; name="$previous_name"
  if [[ "$code" == "$version_code" ]]; then unsigned="$scratch/current-unsigned.apk"; name="$version_name"; fi
  "$sdk/apksigner" sign --ks "$scratch/apk.p12" --ks-pass pass:fixture-pass --ks-key-alias apk --out "$scratch/com.yiyi.cloud_phone_$code.apk" "$unsigned"
  "$sdk/apksigner" verify "$scratch/com.yiyi.cloud_phone_$code.apk"
  hash="$(sha256sum "$scratch/com.yiyi.cloud_phone_$code.apk" | cut -d' ' -f1)"
  jq -n --arg name "$name" --argjson code "$code" --arg signer "$signer" --arg hash "$hash" \
    '{versionName:$name,versionCode:$code,packageName:"com.yiyi.cloud_phone",signerSha256:$signer,sha256:$hash}' > "$scratch/meta-$code.json"
done
python -m http.server 19837 --bind 127.0.0.1 --directory "$scratch/http" > "$scratch/http.log" 2>&1 &
server=$!
export FDROID_TEST_PREVIOUS_URL="http://127.0.0.1:19837/repo"
for i in {1..30}; do if curl -s "$FDROID_TEST_PREVIOUS_URL/entry.jar" >/dev/null; then break; fi; sleep .2; done
build_repo() {
  REPO_KEYSTORE="$(base64 -w0 "$scratch/repo.p12")" REPO_PASSWORD=fixture-pass bash .github/scripts/build-fdroid-repo.sh
}
cp "$scratch/com.yiyi.cloud_phone_$previous_code.apk" "$scratch/meta-$previous_code.json" "$dist/"
cp "$dist/meta-$previous_code.json" "$dist/current.json"
build_repo
mv _site/fdroid/repo "$scratch/http/repo"
mv _site "$scratch/old-site"
sleep 2 # fdroidserver timestamps have one-second granularity
cp "$scratch/com.yiyi.cloud_phone_$version_code.apk" "$scratch/meta-$version_code.json" "$dist/"
cp "$dist/meta-$version_code.json" "$dist/current.json"
build_repo
python - "$scratch/http/repo" "$version_code" <<'PY'
import sys,json,pathlib,zipfile
from html.parser import HTMLParser
previous = pathlib.Path(sys.argv[1])
site = pathlib.Path("_site")
repo = site/"fdroid/repo"
old = json.loads((previous/"index-v2.json").read_text())
new = json.loads((repo/"index-v2.json").read_text())
with zipfile.ZipFile(repo/"entry.jar") as z:
    entry = json.loads(z.read("entry.json"))
assert str(old["repo"]["timestamp"]) in entry["diffs"], "No update delta from the previous signed repository"
diff = entry["diffs"][str(old["repo"]["timestamp"])]
def patch(base,delta):
    if not isinstance(base,dict) or not isinstance(delta,dict): return delta
    for key,value in delta.items():
        if value is None: base.pop(key,None)
        else: base[key]=patch(base.get(key),value)
    return base
assert patch(old,json.loads((repo/diff["name"].lstrip("/")).read_text()))==new
listing = json.loads((site/"release-index.json").read_text())
assert listing["versionCode"] == int(sys.argv[2]) and len(listing["versions"]) == 2
class Links(HTMLParser):
    def __init__(self): super().__init__(); self.paths=[]
    def handle_starttag(self,tag,attrs):
        for key,value in attrs:
            if key in ("href","src") and value and not value.startswith("https://"):
                self.paths.append(value.partition("?")[0])
links=Links(); links.feed((site/"index.html").read_text())
assert len([x for x in links.paths if x.endswith(".apk")])==2
for link in links.paths: assert (site/link).is_file(), link
assert (site/"fdroid-repo-qr.png").stat().st_size>0
print("Verified previous → current signed index-v2 delta, stable versions and local HTML download links")
PY
