// Production bundle + fixture-only APIs, no running Cloud-Phone or Android device.
// npm run build first; set PLAYWRIGHT_MODULE or install playwright-core for testing.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { basename } from "node:path";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");
const dist = new URL("../dist/", import.meta.url);
const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const file = url.pathname;
  if (!(file === "/" || /^\/assets\/[\w.-]+\.(css|js)$/.test(file))) {
    res.writeHead(404).end(); return;
  }
  try {
    res.setHeader("content-type", file === "/" ? "text/html" : file.endsWith(".css") ? "text/css" : "text/javascript");
    res.end(await readFile(new URL(file === "/" ? "index.html" : "assets/" + basename(file), dist)));
  } catch { res.writeHead(404).end(); }
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const origin = "http://127.0.0.1:" + server.address().port;
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined, headless: true });
  const pages = [["设备", ".devices-view"], ["群控", ".group-control-view"], ["日志", ".logs-page"], ["MCP", ".mcp-panel"], ["设置", ".settings-page"]];
  const devices = Array.from({ length: 18 }, (_, i) => ({
    serial: "demo-" + (i+1), displayName: "测试设备 " + (i+1),
    state: "offline", platform: "android", connected: false, model: "Demo",
  }));
  async function fixture(role, width, height) {
    const page = await browser.newPage({ viewport: { width, height } });
    page.setDefaultTimeout(5000);
    const privileged = [];
    const errors = [];
    page.on("pageerror", err => errors.push(err.message));
    // Synthetic 32 byte value for the local mocked admin flow; never a real session.
    if (role === "admin") await page.addInitScript(() => sessionStorage.setItem("cloud-phone-api-session-key", btoa("0".repeat(32))));
    await page.route("**/*", async route => {
      const { origin: target, pathname } = new URL(route.request().url());
      if (target !== origin) return route.abort();
      if (!pathname.startsWith("/api/")) return route.continue();
      if (pathname.startsWith("/api/mcp-admin")) privileged.push(pathname);
      const data = {
        "/api/public/preferences": { preferences: { locale: "zh-CN" } },
        "/api/access": { role },
        "/api/auth/session": { authenticated: role === "admin", passwordConfigured: true },
        "/api/devices": { devices },
        "/api/local-persistence": { runtimeState: { activeTab: "devices" }, settings: {}, logs: [] },
        "/api/logs": { logs: [] },
        "/api/mcp-admin": { enabled: false, keys: [], audit: [], controlAvailable: false },
      };
      await route.fulfill({ json: data[pathname] || {} });
    });
    await page.goto(origin);
    await page.locator(".device-card").first().waitFor();
    return {page, privileged, errors};
  }
  const nav = page => page.getByRole("navigation", { name: "主导航" });
  const rect = async locator => {
    const r = await locator.boundingBox(); assert(r); return r;
  };
  async function pinned(page) {
    const bar = await rect(page.locator(".sidebar--dock"));
    const main = await rect(page.locator(".main-panel"));
    const h = await page.evaluate(() => window.visualViewport.height + window.visualViewport.offsetTop);
    assert(Math.abs(bar.y + bar.height - h) < 2, "dock follows viewport bottom");
    assert(main.y + main.height <= bar.y + 1, "content does not extend under dock");
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth), true, "no horizontal page overflow");
  }
  async function capture(page, name) {
    if (!process.env.SHOT_DIR) return;
    await mkdir(process.env.SHOT_DIR, { recursive:true });
    await page.screenshot({ path: process.env.SHOT_DIR + "/" + name + ".png" });
  }
  const { page, privileged, errors } = await fixture("admin", 390, 844);
  const cdp = await page.context().newCDPSession(page);
  for (const [width,height] of [[320,568],[390,844],[560,760],[561,760],[1280,800]]) {
    await page.setViewportSize({ width,height });
    await page.waitForFunction(w => Boolean(document.querySelector(".sidebar--dock")) === (w <= 560), width);
    const menu = nav(page);
    assert.deepEqual(await menu.getByRole("button").allTextContents(), pages.map(p=>p[0]));
    assert.equal(await page.locator("dialog[open],.mobile-nav-header").count(), 0);
    if (width <= 560) {
      await pinned(page);
      const first = await rect(menu.getByRole("button").first());
      assert(first.width >= 44 && first.height >= 44);
      const scroller = page.locator(".devices-view__gallery-wrap");
      const before = await rect(page.locator(".sidebar--dock"));
      assert(await scroller.evaluate(e=>{ e.scrollTop=e.scrollHeight; return e.scrollTop>0; }), "fixture has a scrolling gallery");
      await pinned(page);
      assert.deepEqual(await rect(page.locator(".sidebar--dock")), before, "dock stays still while scrolling");
      const last = await rect(page.locator(".device-card").last());
      assert(last.y + last.height <= before.y+1, "last card not covered");
      await scroller.evaluate(e=>e.scrollTop=0);
      await capture(page,"admin-"+width);
      if (width === 390) {
        await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { bottom: 20 } });
        await page.waitForFunction(()=>parseFloat(getComputedStyle(document.querySelector(".sidebar--dock")).paddingBottom) >= 20);
        await pinned(page);
        await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: {} });
        // The OS keyboard is not available headlessly. Exercise the Safari
        // visual-viewport-only resize path with the same resize event instead.
        const base = await page.evaluate(() => visualViewport.height);
        await page.evaluate(h => {
          Object.defineProperty(visualViewport,"height",{ configurable:true, value:h-220 });
          visualViewport.dispatchEvent(new Event("resize"));
        },base);
        await page.waitForFunction(()=>parseFloat(getComputedStyle(document.querySelector(".sidebar--dock")).bottom)>=219);
        await pinned(page);
        await page.evaluate(()=>{ delete visualViewport.height; visualViewport.dispatchEvent(new Event("resize")); });
        await pinned(page);
      }
      for (const [name, selector] of [...pages.slice(1),pages[0]]) {
        const b = menu.getByRole("button", { name, exact:true });
        await b.click(); await page.locator(selector).waitFor();
        assert.equal(await b.getAttribute("aria-current"), "page");
        await pinned(page);
      }
      assert.notEqual(await menu.getByRole("button",{name:"MCP"}).locator("svg").innerHTML(), await menu.getByRole("button",{name:"设置"}).locator("svg").innerHTML());
      await page.locator(".device-card").first().click();
      await page.locator(".device-workspace").waitFor();
      assert.equal(await page.locator(".sidebar--dock").count(), 0, "casting workspace unobstructed");
      await page.locator(".device-workspace__back").first().click();
      await pinned(page);
    } else {
      assert(await page.locator(".sidebar__brand").isVisible());
      if (width === 1280) {
        const shelf = await rect(page.locator(".sidebar")), main = await rect(page.locator("main"));
        assert(shelf.x+shelf.width<=main.x+1, "wide desktop stays side-by-side");
        await capture(page, "desktop-1280");
      }
    }
    console.log("PASS admin "+width+"x"+height);
  }
  assert(privileged.length > 0, "admin can enter MCP");
  assert.deepEqual(errors,[]);
  const viewer = await fixture("viewer",390,844);
  assert.deepEqual(await nav(viewer.page).getByRole("button").allTextContents(), ["设备","日志","设置"]);
  assert(await viewer.page.locator(".read-only-banner").isVisible());
  await pinned(viewer.page);
  await nav(viewer.page).getByRole("button",{name:"设置"}).click();
  await viewer.page.locator(".settings-page").waitFor();
  assert.deepEqual(viewer.privileged,[]);
  // A fresh viewer session has no admin session key. The existing event logger
  // rejects its best-effort log writes; the navigation change never grants one.
  // Keep that separate from UI failures and expose any occurrences in the report.
  const known = "缺少会话加密密钥，请重新登录。";
  assert.deepEqual(viewer.errors.filter(message => message !== known), []);
  if (viewer.errors.length) console.warn("Known pre-existing viewer event-log rejections:", viewer.errors.length);
  console.log("PASS viewer role, banner, no MCP/admin calls");
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
}
