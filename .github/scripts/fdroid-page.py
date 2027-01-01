#!/usr/bin/env python3
"""Create the public, entirely static Cloud-Phone repository landing page."""
import html, json, pathlib, sys, qrcode
fingerprint, dist, output = sys.argv[1:]
site, dist = pathlib.Path(output), pathlib.Path(dist)
app = "com.yiyi.cloud_phone"
repo = site/"fdroid/repo"
current = json.loads((dist/"current.json").read_text())
index = json.loads((repo/"index-v2.json").read_text())
current["fingerprint"] = fingerprint
current["repoUrl"] = "https://mairiqiu.github.io/Cloud-Phone/fdroid/repo?fingerprint=" + fingerprint
current["repoIcon"] = index["repo"]["icon"]["en-US"]
current["appIcon"] = index["packages"][app]["metadata"]["icon"]["en-US"]
current["versions"] = []
for p in dist.glob("meta-*.json"):
    value = json.loads(p.read_text())
    code = int(value["versionCode"])
    name = f"{app}_{code}.apk"
    current["versions"].append({"versionName":value["versionName"],"versionCode":code,
                                "apkName":name,"bytes":(repo/name).stat().st_size,"sha256":value["sha256"]})
current["versions"].sort(key=lambda v:v["versionCode"],reverse=True)
(site/"release-index.json").write_text(json.dumps(current,indent=2,sort_keys=True)+"\n")
qrcode.make(current["repoUrl"]).save(site/"fdroid-repo-qr.png")
def esc(s):
    return html.escape(str(s),quote=True)
def version_row(item):
    ver,code = esc(item["versionName"]),item["versionCode"]
    apk,sha = esc(item["apkName"]),esc(item["sha256"])
    badge = '<span class="badge">最新 · Latest</span>' if code == current["versionCode"] else ""
    return f'''<tr><td><strong>v{ver}</strong> {badge}<small>Version code {code}</small></td>
<td>{item["bytes"]/1048576:.1f} MB</td><td><a class="download" href="fdroid/repo/{apk}">APK 下载</a>
<small><a href="https://github.com/mairiqiu/Cloud-Phone/releases/tag/v{ver}">Release</a></small></td>
<td><details><summary>SHA-256</summary><code>{sha}</code></details></td></tr>'''
url = esc(current["repoUrl"])
icon = "fdroid/repo" + esc(current["repoIcon"]["name"]) + "?v=" + esc(current["repoIcon"]["sha256"][:12])
page = f'''<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Cloud-Phone · F-Droid 软件仓库</title><link rel="icon" href="{icon}">
<style>
:root{{color-scheme:light;--ink:#122640;--muted:#4b6175;--accent:#036caa;--line:#dbe6ed}}
*{{box-sizing:border-box}}body{{margin:0;background:#f2f8fc;color:var(--ink);font:16px/1.55 system-ui,-apple-system,sans-serif}}
main{{max-width:900px;margin:auto;padding:40px 20px 56px}}header{{display:flex;gap:20px;align-items:center;margin-bottom:24px}}header img{{width:104px;height:104px;border-radius:24px;box-shadow:0 8px 18px #0b274d20}}h1{{font-size:32px;margin:0}}h2{{margin:0 0 12px;font-size:20px}}p{{margin:6px 0}}a{{color:var(--accent)}}small{{display:block;color:var(--muted);font-size:12px}}.muted{{color:var(--muted)}}.card{{border:1px solid var(--line);border-radius:18px;background:white;margin-bottom:18px;padding:24px;box-shadow:0 3px 8px #09325508}}.badge{{display:inline-block;background:#d9f6ec;color:#14643c;border-radius:20px;padding:2px 8px;font-size:12px}}.grid{{display:grid;grid-template-columns:1fr 168px;gap:24px;align-items:center}}.qr{{width:168px;height:168px;display:block;border-radius:12px}}.url{{overflow-wrap:anywhere;display:block;margin:14px 0;font:13px/1.6 ui-monospace,monospace;padding:12px;border:1px solid var(--line);border-radius:8px;background:#f5f9fc}}button,.download{{display:inline-block;background:var(--accent);border:0;border-radius:8px;color:white;font:600 14px system-ui,sans-serif;text-decoration:none;padding:9px 14px;cursor:pointer}}.download{{white-space:nowrap}}table{{border-collapse:collapse;width:100%}}th,td{{text-align:left;border-bottom:1px solid var(--line);padding:12px 8px}}th{{color:var(--muted);font-size:12px}}td code{{font-size:11px;overflow-wrap:anywhere;display:block;max-width:150px}}td summary{{cursor:pointer;color:var(--accent);font-size:12px}}footer{{color:var(--muted);font-size:13px;text-align:center}}@media(max-width:560px){{main{{padding:20px 12px}}header img{{width:74px;height:74px;border-radius:16px}}h1{{font-size:25px}}.card{{padding:16px}}.grid{{grid-template-columns:1fr}}.qr{{width:148px;height:148px;margin:auto}}th,td{{padding:10px 4px}}td code{{max-width:75px}}}}
</style></head>
<body><main><header><img src="{icon}" alt="Cloud-Phone 灰白鹦鹉标识"><div><h1>Cloud-Phone</h1><p class="muted">Android 客户端 · 自建 F-Droid 软件仓库</p><span class="badge">当前稳定版 v{esc(current["versionName"])}</span></div></header>
<section class="card grid"><div><h2>添加 F-Droid 更新源</h2><p>在 F-Droid → 设置 → 软件仓库 → 添加仓库，扫描二维码或复制下方地址。证书指纹已包含在链接中。</p><a class="url" id="repo-url" href="{url}">{url}</a><button id="copy" type="button">复制仓库地址</button> <small id="status" role="status"></small></div><div><img class="qr" src="fdroid-repo-qr.png?v={current["versionCode"]}" alt="扫描添加签名 Cloud-Phone 仓库"><small style="text-align:center">扫描二维码添加</small></div></section>
<section class="card"><h2>正式版本 · Releases</h2><p class="muted">最近五个稳定版本。安装包与 GitHub Releases 完全相同，使用固定 APK 签名，支持覆盖更新。</p><table><thead><tr><th>版本</th><th>大小</th><th>安装包</th><th>校验值</th></tr></thead><tbody>{"".join(version_row(item) for item in current["versions"])}</tbody></table><p><a href="https://github.com/mairiqiu/Cloud-Phone/releases/latest">GitHub 全部发布组件（Go CLI / scrcpy JAR）</a></p></section>
<section class="card"><h2>更新说明</h2><p>仓库刷新后，F-Droid 会识别最新兼容稳定版。GitHub Pages 可能缓存约 10 分钟；若刚发布还没出现，稍后在 F-Droid 手动刷新。</p><p>此仓库由 Cloud-Phone 项目独立维护，不是 F-Droid 官方应用目录。</p><small>仓库签名 SHA-256</small><code class="url">{esc(fingerprint)}</code></section><footer><a href="https://github.com/mairiqiu/Cloud-Phone">项目源码</a> · Apache-2.0</footer></main>
<script>document.getElementById('copy').addEventListener('click',async()=>{{const a=document.getElementById('repo-url'),s=document.getElementById('status');try{{await navigator.clipboard.writeText(a.href);s.textContent='已复制'}}catch(e){{const r=document.createRange();r.selectNodeContents(a);const sel=window.getSelection();sel.removeAllRanges();sel.addRange(r);s.textContent='已选中地址，请复制'}}}})</script></body></html>'''
(site/"index.html").write_text(page)
print("Verified repository URL:",current["repoUrl"])
