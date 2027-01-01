#!/usr/bin/env python3
"""Deterministically resize the approved mascot for Android launchers (requires Pillow).
The design is kept intact; only masks, scaling and resource sizes are adapted.
"""
from collections import Counter, deque
from pathlib import Path
from PIL import Image, ImageDraw, ImageOps
import math

ANDROID = Path(__file__).resolve().parents[1] / "frontend/android"
RES = ANDROID / "app/src/main/res"
ART = Image.open(ANDROID / "branding/cloud-phone-icon.png").convert("RGB")
assert ART.size == (512,512)
w,h = ART.size
bg = Counter(ART.crop((0,0,w,24)).getdata()).most_common(1)[0][0]
# Only remove the blue field connected to the exterior, never the blue phone
# screen inside the illustration.
flags = Image.new("L",ART.size,0)
seen = flags.load()
pixels = ART.load()
queue = deque([(0,0)])
seen[0,0] = 255
while queue:
    x,y = queue.popleft()
    for xx,yy in ((x-1,y),(x+1,y),(x,y-1),(x,y+1)):
        if 0 <= xx < w and 0 <= yy < h and seen[xx,yy] == 0:
            r,g,b = pixels[xx,yy]
            if r < 95 and g > 145 and b > 215 and b > g+25:
                seen[xx,yy] = 255
                queue.append((xx,yy))
mask = ImageOps.invert(flags)
motif = ART.convert("RGBA")
motif.putalpha(mask)
# Adaptive layer is 108dp, nominal viewport 72dp and guaranteed inner
# safe circle diameter 66dp. Fit the whole illustration in that circle.
radius = max(math.hypot(x-w/2, y-h/2) for y in range(h) for x in range(w) if mask.getpixel((x,y)) == 255)
assert 0.7*w/2 < radius < 1.2*w/2, "Unexpected artwork bounds"
size = round(432 * (32.5/108) * w / radius)
foreground = Image.new("RGBA",(432,432))
foreground.alpha_composite(motif.resize((size,size),Image.Resampling.LANCZOS),((432-size)//2,(432-size)//2))
round_mask = Image.new("L",(1024,1024))
ImageDraw.Draw(round_mask).ellipse((0,0,1023,1023),fill=255)
round_art = ART.convert("RGBA")
round_art.putalpha(round_mask.resize(ART.size,Image.Resampling.LANCZOS))
for name,legacy,layer in (("mdpi",48,108),("hdpi",72,162),("xhdpi",96,216),("xxhdpi",144,324),("xxxhdpi",192,432)):
    mipmap = RES / f"mipmap-{name}"
    mipmap.mkdir(parents=True,exist_ok=True)
    ART.resize((legacy,legacy),Image.Resampling.LANCZOS).save(mipmap/"ic_launcher.webp",format="WEBP",lossless=True)
    round_art.resize((legacy,legacy),Image.Resampling.LANCZOS).save(mipmap/"ic_launcher_round.webp",format="WEBP",lossless=True)
    drawable = RES / f"drawable-{name}"
    drawable.mkdir(parents=True,exist_ok=True)
    foreground.resize((layer,layer),Image.Resampling.LANCZOS).save(drawable/"ic_launcher_mascot.png",optimize=True)
(RES/"drawable/ic_launcher_background.xml").write_text(
    '<?xml version="1.0" encoding="utf-8"?>\n'
    '<shape xmlns:android="http://schemas.android.com/apk/res/android" android:shape="rectangle">\n'
    f'    <solid android:color="#{bg[0]:02X}{bg[1]:02X}{bg[2]:02X}"/>\n'
    '</shape>\n')
(RES/"drawable/ic_launcher_foreground.xml").write_text(
    '<?xml version="1.0" encoding="utf-8"?>\n'
    '<bitmap xmlns:android="http://schemas.android.com/apk/res/android"\n'
    '    android:src="@drawable/ic_launcher_mascot" android:gravity="fill"/>\n')
for filename in ("ic_launcher.xml","ic_launcher_round.xml"):
    (RES/"mipmap-anydpi"/filename).write_text(
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">\n'
        '    <background android:drawable="@drawable/ic_launcher_background"/>\n'
        '    <foreground android:drawable="@drawable/ic_launcher_foreground"/>\n'
        '</adaptive-icon>\n')
print(f"Generated five-density mascot icons; background RGB={bg}, radius={radius:.1f}")
