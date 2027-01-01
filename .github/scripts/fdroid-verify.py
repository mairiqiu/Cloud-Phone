#!/usr/bin/env python3
"""Verify both F-Droid index formats, public icon files, stable recommendations and APK identity."""
import hashlib, json, pathlib, re, subprocess, sys, time, zipfile

APP = "com.yiyi.cloud_phone"
ADDRESS = "https://mairiqiu.github.io/Cloud-Phone/fdroid/repo"

def read(path):
    return json.loads(pathlib.Path(path).read_text())

def digest(path):
    return hashlib.sha256(pathlib.Path(path).read_bytes()).hexdigest()

def signed_json(jar, name):
    with zipfile.ZipFile(jar) as z:
        assert z.namelist().count(name) == 1, "Ambiguous signed index"
        assert z.getinfo(name).file_size <= 5 * 1024 * 1024, "Oversize signed index"
        return json.loads(z.read(name))

def file_in_repo(repo, ref):
    name = ref["name"]
    assert name.startswith("/") and not name.startswith("//")
    path = (repo / name.lstrip("/")).resolve()
    assert path.is_relative_to(repo.resolve())
    return path

def verify_file(repo, ref):
    p = file_in_repo(repo, ref)
    assert p.is_file()
    assert p.stat().st_size == ref["size"] and digest(p) == ref["sha256"], "Signed file hash mismatch"
    return p

def indexes(repo):
    entry = signed_json(repo/"entry.jar", "entry.json")
    assert entry["index"]["name"] == "/index-v2.json"
    verify_file(repo, entry["index"])
    v2 = read(repo/"index-v2.json")
    assert v2["repo"]["address"] == ADDRESS and v2["repo"]["timestamp"] == entry["timestamp"]
    v1 = signed_json(repo/"index-v1.jar", "index-v1.json")
    assert v1["repo"]["timestamp"] == entry["timestamp"]
    return v1, v2, entry

def icon_refs(v2):
    return v2["repo"]["icon"]["en-US"], v2["packages"][APP]["metadata"]["icon"]["en-US"]

def select_icon_paths(v2, listing):
    """Accept exactly both icon refs from the authenticated v2 index."""
    repo_ref, app_ref = icon_refs(v2)
    if listing.get("repoIcon") != repo_ref or listing.get("appIcon") != app_ref:
        raise ValueError("Landing page icon references do not match signed index")
    # F-Droid uses URL-safe base64 (including '=' padding) for metadata
    # image names. Restrict to these known directories and PNG basenames;
    # reject traversal, encoded separators, queries, fragments and newlines.
    repo_path, app_path = repo_ref["name"], app_ref["name"]
    if repo_path != "/icons/icon.png" or not isinstance(app_path, str) or not re.fullmatch(
            rf"/{re.escape(APP)}/en-US/icon(?:_[A-Za-z0-9_-]+={{0,2}})?\.png", app_path):
        raise ValueError("Unsafe or unexpected signed icon path")
    return repo_path, app_path

def icon_paths(repo, listing):
    # The caller also verifies the entry.jar signer fingerprint. Check that
    # its payload is signed before trusting any icon path named by the index.
    verified = subprocess.check_output(["jarsigner", "-verify", "-verbose", str(repo/"entry.jar")], text=True)
    assert any(line.strip().startswith("sm") and line.strip().endswith("entry.json") for line in verified.splitlines()), "Entry payload is not signed"
    _, v2, _ = indexes(repo)
    return select_icon_paths(v2, read(listing))

def seed(work, apk_signer):
    old_entry = work/"old-entry.jar"
    # Existing build script checks the index signing certificate fingerprint;
    # this additionally verifies the entry payload itself is covered by the signature.
    verified = subprocess.check_output(["jarsigner", "-verify", "-verbose", str(old_entry)], text=True)
    assert any(line.strip().startswith("sm") and line.strip().endswith("entry.json") for line in verified.splitlines()), "Entry payload is not signed"
    entry = signed_json(old_entry, "entry.json")
    old = work/"old-index.json"
    assert entry["index"]["name"] == "/index-v2.json"
    assert entry["index"]["sha256"] == digest(old) and entry["index"]["size"] == old.stat().st_size
    index = read(old)
    timestamp = index["repo"]["timestamp"]
    assert type(timestamp) is int and 0 < timestamp < int(time.time()*1000)
    assert timestamp == entry["timestamp"] and index["repo"]["address"] == ADDRESS
    assert index["packages"][APP]["metadata"]["preferredSigner"] == apk_signer
    (work/"tmp").mkdir(exist_ok=True)
    (work/"tmp"/f"repo_{timestamp}.json").write_bytes(old.read_bytes())
    print(f"Verified previous repository index at {timestamp}")

def local(repo, dist, canonical):
    from PIL import Image, ImageChops
    v1, v2, entry = indexes(repo)
    expected = [read(p) for p in dist.glob("meta-*.json")]
    current = read(dist/"current.json")
    assert 1 <= len(expected) <= 5
    assert current["versionCode"] == max(item["versionCode"] for item in expected)
    apk_signer = current["signerSha256"]
    apps = {app["packageName"]: app for app in v1["apps"]}
    assert int(apps[APP]["suggestedVersionCode"]) == current["versionCode"]
    assert apps[APP].get("suggestedVersionName") == current["versionName"]
    assert len(v1["packages"][APP]) == len(expected)
    package = v2["packages"][APP]
    assert package["metadata"]["preferredSigner"] == apk_signer
    assert len(package["versions"]) == len(expected)
    for item in expected:
        code = item["versionCode"]
        sha = item["sha256"]
        filename = f"{APP}_{code}.apk"
        matching = [a for a in v1["packages"][APP] if a["versionCode"] == code]
        assert len(matching) == 1
        one = matching[0]
        assert one["apkName"] == filename and one["hash"] == sha and one["signer"] == apk_signer
        two = package["versions"][sha]
        manifest = two["manifest"]
        assert manifest["versionCode"] == code and manifest["versionName"] == item["versionName"]
        assert manifest["signer"]["sha256"] == [apk_signer] and "Beta" not in two.get("releaseChannels", [])
        assert manifest["usesSdk"]["minSdkVersion"] == 28
        assert two["file"]["name"] == "/" + filename
        assert verify_file(repo,two["file"]) == (repo/filename).resolve()
        assert digest(repo/filename) == sha
    repo_ref, app_ref = icon_refs(v2)
    repo_icon, app_icon = verify_file(repo,repo_ref), verify_file(repo,app_ref)
    assert digest(repo_icon) == digest(canonical)
    with Image.open(app_icon) as a, Image.open(canonical) as b:
        assert a.size == b.size == (512,512)
        assert ImageChops.difference(a.convert("RGB"),b.convert("RGB")).getbbox() is None, "Store icon differs from mascot"
    for _,ref in entry.get("diffs",{}).items():
        verify_file(repo,ref)
    print(f"Verified {len(expected)} stable APK(s), recommended {current['versionName']}, matching repo and app icons")

def live(repo, listing, canonical):
    v1,v2,entry = indexes(repo)
    current = read(listing)
    app = v2["packages"][APP]
    code = current["versionCode"]
    sha = current["sha256"]
    versions = app["versions"]
    assert code == max(v["manifest"]["versionCode"] for v in versions.values())
    assert versions[sha]["manifest"]["versionName"] == current["versionName"]
    assert versions[sha]["manifest"]["signer"]["sha256"] == [current["signerSha256"]]
    assert "Beta" not in versions[sha].get("releaseChannels",[])
    assert app["metadata"]["preferredSigner"] == current["signerSha256"]
    assert int(next(a for a in v1["apps"] if a["packageName"] == APP)["suggestedVersionCode"]) == code
    assert len(versions) == len(current["versions"])
    for version in current["versions"]:
        item = versions[version["sha256"]]
        assert item["manifest"]["versionCode"] == version["versionCode"]
        assert item["file"]["name"] == "/" + version["apkName"]
    repo_ref, app_ref = icon_refs(v2)
    assert repo_ref["sha256"] == digest(canonical) == current["repoIcon"]["sha256"]
    assert current["appIcon"]["sha256"] == app_ref["sha256"]
    assert verify_file(repo,repo_ref).is_file() and verify_file(repo,app_ref).is_file()
    print("Live signed indexes advertise latest stable release and correct mascot icons")

if __name__ == "__main__":
    cmd,*args = sys.argv[1:]
    if cmd == "seed": seed(pathlib.Path(args[0]),args[1])
    elif cmd == "local": local(*(pathlib.Path(x) for x in args))
    elif cmd == "live": live(*(pathlib.Path(x) for x in args))
    elif cmd == "icon-paths": print("\n".join(icon_paths(*(pathlib.Path(x) for x in args))))
    else: raise SystemExit("Expected seed, local, live or icon-paths")
