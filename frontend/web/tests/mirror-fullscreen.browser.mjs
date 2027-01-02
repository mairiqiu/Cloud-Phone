// Production browser bundle, fixture APIs and scrcpy WebSocket messages only.
// The synthetic decoder supplies a generated frame so this test isolates
// fullscreen/layout/touch from codec availability on headless Linux WebKit.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { basename } from "node:path";

const { chromium, webkit, devices } = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");
const dist = new URL("../dist/", import.meta.url);
const server = createServer(async (req, res) => {
  const path = new URL(req.url, "http://localhost").pathname;
  if (!(path === "/" || /^\/assets\/[\w.-]+\.(css|js)$/.test(path))) {
    res.writeHead(404).end(); return;
  }
  try {
    res.setHeader("content-type", path === "/" ? "text/html" : path.endsWith(".css") ? "text/css" : "text/javascript");
    res.end(await readFile(new URL(path === "/" ? "index.html" : "assets/" + basename(path), dist)));
  } catch { res.writeHead(404).end(); }
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const origin = "http://127.0.0.1:" + server.address().port;
const nals = [
  "AAAAAWdCwArcQmwEQAAAAwBAAAAEI8SJ4A==",
  "AAAAAWjOD8g=",
  "AAAAAWWIhDoRigACBlHAAEJWOAAIY8nJyddddddddddddeA=",
].map(nal => Buffer.from(nal, "base64"));

async function fixture(browser, contextOptions, capability = "native", resolution = null) {
  const context = await browser.newContext(contextOptions);
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  const calls = { starts: 0, stops: 0, sockets: 0, closed: 0, touch: [], escape: [], bounds: [] };
  page.on("pageerror", error => errors.push(error.message));
  await page.addInitScript(capability => {
    sessionStorage.setItem("cloud-phone-api-session-key", btoa("0".repeat(32)));
    // Exercise the real canvas/player/touch layout with a deterministic frame,
    // not an emulated browser or production codec change.
    class FixtureDecoder {
      static async isConfigSupported(config) { return { supported: true, config }; }
      constructor({ output }) { this.output = output; this.state = "unconfigured"; }
      configure() { this.state = "configured"; }
      reset() { this.state = "unconfigured"; }
      close() { this.state = "closed"; }
      decode() {
        const frame = document.createElement("canvas");
        frame.width = 90; frame.height = 160;
        const ctx = frame.getContext("2d");
        ctx.fillStyle = "#00ff00"; ctx.fillRect(0, 0, 90, 160);
        Object.defineProperties(frame, {
          displayWidth: { value: 90 }, displayHeight: { value: 160 },
          close: { value: () => {} },
        });
        this.output(frame);
      }
    }
    Object.defineProperty(window, "VideoDecoder", { configurable: true, value: FixtureDecoder });
    Object.defineProperty(window, "EncodedVideoChunk", { configurable: true, value: class {} });
    if (capability !== "native") {
      const supported = capability !== "unsupported";
      Object.defineProperty(document, "fullscreenEnabled", { configurable: true, value: supported });
      Object.defineProperty(document, "webkitFullscreenEnabled", { configurable: true, value: false });
      for (const name of ["requestFullscreen", "webkitRequestFullscreen", "webkitRequestFullScreen"]) {
        const value = capability === "reject"
          ? () => Promise.reject(new DOMException("Fixture native fullscreen denied", "NotAllowedError"))
          : capability === "noop" ? () => undefined : undefined;
        Object.defineProperty(Element.prototype, name, { configurable: true, value });
      }
    }
  }, capability);
  const device = {
    serial: "mirror-fixture", displayName: "测试安卓", state: "device", platform: "android",
    connected: true, model: "Fixture", sdkVersion: 33,
  };
  const castPrefix = "/api/devices/mirror-fixture/cast/";
  await page.route("**/*", async route => {
    const { origin: target, pathname } = new URL(route.request().url());
    if (target !== origin) return route.abort();
    if (!pathname.startsWith("/api/")) return route.continue();
    if (pathname === castPrefix + "start") calls.starts++;
    if (pathname === castPrefix + "stop") calls.stops++;
    const data = {
      "/api/public/preferences": { preferences: { locale: "zh-CN" } },
      "/api/access": { role: "admin" },
      "/api/auth/session": { authenticated: true, passwordConfigured: true },
      "/api/devices": { devices: [device] },
      "/api/local-persistence": { runtimeState: { activeTab: "devices", "cloud-phone.icon-helper.preference": "never" }, settings: {}, logs: [] },
      "/api/logs": { logs: [] },
      [castPrefix + "start"]: { success: true, startupLogs: [], sessionKey: device.serial },
      [castPrefix + "status"]: { success: true, startupLogs: [] },
      [castPrefix + "stop"]: { success: true },
    };
    await route.fulfill({ json: data[pathname] || { success: true } });
  });
  await page.routeWebSocket("**/api/devices/mirror-fixture/cast/ws**", ws => {
    calls.sockets++;
    let sent = false;
    ws.onMessage(data => {
      if (typeof data === "string") return;
      const bytes = Buffer.from(data);
      if (bytes[0] === 101 && !sent) {
        sent = true;
        calls.bounds.push([bytes.readInt16BE(10), bytes.readInt16BE(12)]);
        ws.send(Buffer.from("scrcpy_initial"));
        ws.send(nals[0]);
        ws.send(nals[1]);
        setTimeout(() => ws.send(nals[2]), 80);
      } else if (bytes[0] === 0 && bytes.length === 14 && bytes.readUInt32BE(2) === 111) {
        calls.escape.push(bytes[1]);
      } else if (bytes[0] === 2 && bytes.length === 32) {
        calls.touch.push({
          action: bytes[1], x: bytes.readUInt32BE(10), y: bytes.readUInt32BE(14),
          width: bytes.readUInt16BE(18), height: bytes.readUInt16BE(20),
        });
      }
    });
    ws.onClose(() => calls.closed++);
  });
  await page.goto(origin);
  // The mock online Android is already configured to never install the
  // optional IconHelper. Keep the real installation consent gate untouched.
  await page.locator(".device-card").first().waitFor();
  try {
    await page.locator(".device-card").first().click();
  } catch (error) {
    await capture(page, "fixture-entry-failed");
    console.warn("Fixture entry text:", (await page.locator("body").innerText()).slice(0, 1500));
    throw error;
  }
  const workspace = page.locator(".device-workspace");
  await workspace.waitFor();
  if (resolution) {
    const row = workspace.locator(".mirror-setting-row").filter({ has: page.locator('label[title="分辨率"]') });
    await row.locator(".mirror-searchable-select__trigger").first().click();
    await page.getByRole("option", { name: resolution.label, exact: true }).click();
  }
  await page.getByRole("button", { name: "开始投屏", exact: true }).click();
  const canvas = workspace.locator("canvas.device-cast-viewport__canvas");
  await page.waitForFunction(() => {
    const canvas = document.querySelector(".device-cast-viewport__canvas");
    return canvas?.width === 90 && canvas?.height === 160 &&
      canvas.getContext("2d").getImageData(45, 80, 1, 1).data[1] === 255;
  });
  const button = workspace.locator(".device-cast-viewport__fullscreen-btn");
  await button.waitFor();
  assert.equal(calls.starts, 1);
  assert.equal(calls.sockets, 1);
  if (resolution) assert.deepEqual(calls.bounds, [[resolution.maxSize, 0]]);
  return { context, page, errors, calls, workspace, canvas, button };
}

async function capture(page, name) {
  if (!process.env.SHOT_DIR) return;
  await mkdir(process.env.SHOT_DIR, {recursive: true});
  await page.screenshot({path: process.env.SHOT_DIR + "/" + name + ".png"});
}

async function assertPageFullscreen(f) {
  const {page, workspace, button} = f;
  await page.waitForFunction(() => {
    const el = document.querySelector(".device-workspace--page-fullscreen");
    const v = visualViewport;
    if (!el || !v) return false;
    const r = el.getBoundingClientRect();
    return Math.abs(r.x - v.offsetLeft) < 2 && Math.abs(r.y - v.offsetTop) < 2 &&
      Math.abs(r.width - v.width) < 2 && Math.abs(r.height - v.height) < 2;
  });
  assert(await workspace.locator(".device-workspace__intro").isHidden(), "workspace chrome hidden");
  assert(await workspace.locator(".device-workspace__pane--left").isHidden(), "options hidden");
  assert(await workspace.getByRole("toolbar", { name: "设备控制" }).isVisible(), "controls remain");
  assert.equal(await button.innerText(), "退出全屏");
  assert.equal(await button.getAttribute("aria-pressed"), "true");
  const target = await button.boundingBox();
  assert(target && target.height >= 44, "exit must be accessible");
  assert(await page.evaluate(() => {
    const btn = document.querySelector(".device-cast-viewport__fullscreen-btn");
    const r = btn.getBoundingClientRect();
    return document.elementFromPoint(r.x+r.width/2, r.y+r.height/2) === btn;
  }), "exit is not occluded by the toolbar");
  assert.equal(await page.evaluate(() => document.documentElement.classList.contains("cloud-phone-page-fullscreen")), true);
}

async function tapCanvas(f, touch) {
  const before = f.calls.touch.length;
  const rect = await f.canvas.boundingBox();
  assert(rect && rect.width > 20 && rect.height > 20, "visible rendered canvas");
  if (touch) await f.page.touchscreen.tap(rect.x + rect.width / 2, rect.y + rect.height / 2);
  else await f.page.mouse.click(rect.x + rect.width / 2, rect.y + rect.height / 2);
  for (let i = 0; i < 30 && f.calls.touch.slice(before).filter(x => x.action <= 1).length < 2; i++) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const sent = f.calls.touch.slice(before).filter(x=>x.action <= 1);
  assert(sent.some(x => x.action === 0) && sent.some(x => x.action === 1), "tap emits scrcpy DOWN/UP");
  for (const x of sent) {
    assert.deepEqual([x.width, x.height], [90, 160]);
    assert(Math.abs(x.x-45) <= 3 && Math.abs(x.y-80) <= 3, "touch correctly maps to generated frame center");
  }
}

async function assertExited(f) {
  await f.page.waitForFunction(() => !document.querySelector(".device-workspace--page-fullscreen"));
  assert.equal(await f.button.innerText(), "全屏");
  assert.equal(await f.button.getAttribute("aria-pressed"), "false");
  assert.equal(await f.page.evaluate(() => document.documentElement.classList.contains("cloud-phone-page-fullscreen")), false);
  assert(await f.workspace.locator(".device-workspace__intro").isVisible());
  assert(await f.canvas.isVisible(), "exit preserves active cast");
  assert.equal(f.calls.starts, 1);
  assert.equal(f.calls.sockets, 1);
  assert.equal(f.calls.closed, 0);
}

let chrome, safari;
try {
  const engine = process.env.TEST_ENGINE || "both";
  if (engine !== "webkit") {
    chrome = await chromium.launch({executablePath: process.env.CHROME_BIN || undefined, headless: true});
    const c = await fixture(chrome, {viewport: {width: 1280,height: 800}}, "native", {label: "540p（长边 960）", maxSize: 960});
    console.log("PASS Chromium actual 540p UI selection emits type-101 bounds 960 × 0");
    await c.button.click();
    await c.page.waitForFunction(() => document.fullscreenElement?.classList.contains("device-workspace"));
    assert.equal(await c.page.locator(".device-workspace--page-fullscreen").count(), 0);
    assert.equal(await c.button.innerText(), "退出全屏");
    await tapCanvas(c, false);
    await capture(c.page, "chromium-native");
    await c.button.click();
    await c.page.waitForFunction(() => document.fullscreenElement === null);
    await assertExited(c);
    assert.deepEqual(c.errors, []);
    await c.context.close();
    console.log("PASS Chromium actual native fullscreen, touch mapping and exit");
    for (const capability of ["reject", "noop"]) {
      const f = await fixture(chrome, {viewport:{width:390,height:844}, hasTouch:true, isMobile:true}, capability);
      await f.button.click();
      await assertPageFullscreen(f);
      await tapCanvas(f, true);
      await f.page.keyboard.press("Escape");
      await assertExited(f);
      await tapCanvas(f, true);
      assert.deepEqual(f.calls.escape, [], "local Escape must not be injected into Android");
      await f.page.keyboard.press("Escape");
      for (let i = 0; i < 30 && f.calls.escape.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 50));
      assert.deepEqual(f.calls.escape, [0, 1], "normal Cast Escape still works");
      await f.button.click();
      await assertPageFullscreen(f);
      await f.button.click();
      await assertExited(f);
      assert.deepEqual(f.errors, []);
      await f.context.close();
      console.log("PASS Chromium mobile " + capability + " fallback and repeated exit");
    }
  }
  if (engine !== "chromium") {
    safari = await webkit.launch({headless:true});
    const { defaultBrowserType, ...iphone } = devices["iPhone 13"];
    const w = await fixture(safari, {...iphone, viewport:{width:390,height:844}}, "unsupported");
    await w.button.click();
    await assertPageFullscreen(w);
    await tapCanvas(w, true);
    await capture(w.page, "webkit-iphone-portrait");
    // Exercise visualViewport-only resize/scroll (mobile browser chrome).
    await w.page.evaluate(() => {
      Object.defineProperty(visualViewport, "height", {configurable:true, value:visualViewport.height-74});
      Object.defineProperty(visualViewport, "offsetTop", {configurable:true, value:12});
      visualViewport.dispatchEvent(new Event("resize"));
      visualViewport.dispatchEvent(new Event("scroll"));
    });
    await assertPageFullscreen(w);
    await w.page.evaluate(() => {
      delete visualViewport.height; delete visualViewport.offsetTop;
      visualViewport.dispatchEvent(new Event("resize"));
    });
    await w.page.setViewportSize({width:844,height:390});
    await assertPageFullscreen(w);
    await w.page.waitForFunction(() => document.querySelector(".device-cast-viewport__rotator")?.dataset.rotation === "90");
    await tapCanvas(w, true);
    await capture(w.page, "webkit-iphone-landscape");
    await w.page.setViewportSize({width:390,height:844});
    await assertPageFullscreen(w);
    await w.page.waitForFunction(() => document.querySelector(".device-cast-viewport__rotator")?.dataset.rotation === "0");
    await w.button.click();
    await assertExited(w);
    await w.button.click();
    await assertPageFullscreen(w);
    await w.button.click();
    await assertExited(w);
    await w.workspace.locator(".device-workspace__back").first().click();
    await w.page.locator(".sidebar--dock").waitFor();
    assert.equal(await w.page.evaluate(() => document.documentElement.classList.contains("cloud-phone-page-fullscreen")), false);
    assert.deepEqual(w.errors, []);
    await w.context.close();
    console.log("PASS actual WebKit iPhone viewport, fallback, browser viewport changes, rotate, touch, reenter and back");
  }
} finally {
  await chrome?.close();
  await safari?.close();
  await new Promise(resolve => server.close(resolve));
}
