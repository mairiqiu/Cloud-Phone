// Actual production bundle and browser engines; every API/device/frame is synthetic.
// Build first; set TEST_ENGINE, PLAYWRIGHT_MODULE, CHROME_BIN and SHOT_DIR.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { basename } from "node:path";

const { chromium, webkit, devices } = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");
const dist = new URL("../dist/", import.meta.url);
const server = createServer(async (req, res) => {
  const file = new URL(req.url, "http://localhost").pathname;
  if (!(file === "/" || /^\/assets\/[\w.-]+\.(css|js)$/.test(file))) return res.writeHead(404).end();
  try {
    res.setHeader("content-type", file === "/" ? "text/html" : file.endsWith(".css") ? "text/css" : "text/javascript");
    res.end(await readFile(new URL(file === "/" ? "index.html" : "assets/" + basename(file), dist)));
  } catch { res.writeHead(404).end(); }
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const origin = "http://127.0.0.1:" + server.address().port;
const engine = process.env.TEST_ENGINE || "chromium";
const palette = {
  light: { accent: "#356ea7", ink: "#ffffff", container: "#dcebfa", onContainer: "#193a5b", success: "#166534", danger: "#b91c1c", warning: "#b45309" },
  dark: { accent: "#80b6e8", ink: "#172b40", container: "#223a52", onContainer: "#a6ccf0", success: "#4ade80", danger: "#fda4af", warning: "#fbbf24" },
};
const device = { serial: "theme-fixture", displayName: "测试安卓", state: "device", platform: "android", connected: true, model: "Test Phone", sdkVersion: 33 };
const offline = { serial: "offline-fixture", displayName: "离线设备", state: "offline", platform: "android", connected: false, model: "Test Phone" };
const castPrefix = "/api/devices/theme-fixture/cast/";
const nals = [
  "AAAAAWdCwArcQmwEQAAAAwBAAAAEI8SJ4A==", "AAAAAWjOD8g=",
  "AAAAAWWIhDoRigACBlHAAEJWOAAIY8nJyddddddddddddeA=",
].map(nal => Buffer.from(nal, "base64"));

const rgb = hex => "rgb(" + [1,3,5].map(i => parseInt(hex.slice(i,i+2),16)).join(", ") + ")";
function luminance(hex) {
  const channels = [1,3,5].map(i => parseInt(hex.slice(i,i+2),16) / 255)
    .map(c => c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4);
  return channels[0] * .2126 + channels[1] * .7152 + channels[2] * .0722;
}
function contrast(a,b) {
  const [x,y] = [luminance(a),luminance(b)].sort((a,b) => b-a);
  return (x + .05) / (y + .05);
}
for (const colors of Object.values(palette)) {
  assert(contrast(colors.accent, colors.ink) >= 4.5, "primary button contrast AA");
  assert(contrast(colors.container, colors.onContainer) >= 4.5, "selected navigation contrast AA");
}

async function fixture(browser, options, theme, authenticated) {
  const context = await browser.newContext({...options, reducedMotion:"reduce"});
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on("pageerror", err => errors.push(err.message));
  await page.addInitScript(authenticated => {
    if (authenticated) sessionStorage.setItem("cloud-phone-api-session-key", btoa("0".repeat(32)));
    // A deterministic synthetic Android frame, never actual user data.
    class FixtureDecoder {
      static async isConfigSupported(config) { return { supported: true, config }; }
      constructor({output}) { this.output = output; this.state = "unconfigured"; }
      configure() { this.state = "configured"; }
      reset() { this.state = "unconfigured"; }
      close() { this.state = "closed"; }
      decode() {
        const frame = document.createElement("canvas"); frame.width = 90; frame.height = 160;
        const ctx = frame.getContext("2d"); ctx.fillStyle = "#94b0cc"; ctx.fillRect(0,0,90,160);
        ctx.fillStyle = "#f7fafe"; ctx.fillRect(0,0,90,30);
        Object.defineProperties(frame,{displayWidth:{value:90},displayHeight:{value:160},close:{value:()=>{}}});
        this.output(frame);
      }
    }
    Object.defineProperty(window,"VideoDecoder",{configurable:true,value:FixtureDecoder});
    Object.defineProperty(window,"EncodedVideoChunk",{configurable:true,value:class {}});
  },authenticated);
  const logs = ["info","warn","error"].map((level,i) => ({
    id: "log-"+i, level, category: "device", message: "模拟日志 " + level, timestamp: Date.now()+i,
  }));
  const runtimeState = {
    activeTab: "devices", groupControlGridSerials: [device.serial], groupControlActiveSerials: [],
    "cloud-phone.icon-helper.preference": "never",
  };
  await page.route("**/*", async route => {
    const {origin: target, pathname} = new URL(route.request().url());
    if (target !== origin) return route.abort();
    if (!pathname.startsWith("/api/")) return route.continue();
    const data = {
      "/api/public/preferences": {preferences:{locale:"zh-CN",theme}},
      "/api/access": {role:"admin"},
      "/api/auth/session": {authenticated,passwordConfigured:true},
      "/api/devices": {devices:[device,offline]},
      "/api/local-persistence": {runtimeState,settings:{theme},logs},
      "/api/logs": {logs},
      "/api/mcp-admin": {enabled:false,keys:[],audit:[],controlAvailable:false},
      [castPrefix + "start"]:{success:true,startupLogs:[],sessionKey:device.serial},
      [castPrefix + "status"]:{success:true,startupLogs:[]},
      [castPrefix + "stop"]:{success:true},
    };
    await route.fulfill({json:data[pathname] || {success:true}});
  });
  if (authenticated) await page.routeWebSocket("**/api/devices/theme-fixture/cast/ws**", ws => {
    let sent=false;
    ws.onMessage(data => {
      if (typeof data === "string") return;
      if (Buffer.from(data)[0] === 101 && !sent) {
        sent=true; ws.send(Buffer.from("scrcpy_initial")); ws.send(nals[0]); ws.send(nals[1]);
        setTimeout(()=>ws.send(nals[2]),80);
      }
    });
  });
  await page.goto(origin);
  await page.waitForFunction(theme => document.documentElement.dataset.theme === theme, theme);
  return {context,page,errors};
}
async function assertTokens(page, theme) {
  const vars = await page.evaluate(() => {
    const style = getComputedStyle(document.documentElement);
    return Object.fromEntries(["--accent","--primary-text","--brand-container","--brand-on-container","--success-text","--danger-text","--warning"].map(n=>[n,style.getPropertyValue(n).trim()]));
  });
  const c=palette[theme];
  assert.deepEqual(Object.values(vars),[c.accent,c.ink,c.container,c.onContainer,c.success,c.danger,c.warning]);
}
async function assertPrimary(button, theme) {
  await button.waitFor();
  const c = palette[theme];
  // Naive uses its own CSS variables; verify these independently of the base CSS.
  const actual = await button.evaluate(el => {
    const css = getComputedStyle(el);
    return [css.getPropertyValue("--n-color").trim().toLowerCase(),css.getPropertyValue("--n-text-color").trim().toLowerCase()];
  });
  assert.deepEqual(actual,[c.accent,c.ink]);
}
async function capture(page,name) {
  if (!process.env.SHOT_DIR) return;
  await mkdir(process.env.SHOT_DIR,{recursive:true});
  await page.screenshot({path:process.env.SHOT_DIR+"/"+engine+"-"+name+".png"});
}
let browser;
try {
  browser = engine === "webkit" ? await webkit.launch({headless:true}) :
      await chromium.launch({executablePath:process.env.CHROME_BIN || undefined,headless:true});
  const {defaultBrowserType,...iphone} = devices["iPhone 13"];
  for (const [size,options] of [
    ["desktop",{viewport:{width:1280,height:800}}],
    ["mobile",{...iphone,viewport:{width:390,height:844}}],
  ]) {
    for (const theme of ["light","dark"]) {
      const shot = size+"-"+theme;
      const c=palette[theme];
      const login=await fixture(browser,options,theme,false);
      await login.page.locator(".auth-page").waitFor();
      await assertTokens(login.page,theme);
      await assertPrimary(login.page.locator(".auth-form button[type=submit]"),theme);
      const logo=login.page.locator(".auth-page__brand-icon:visible").first();
      assert.equal(await logo.evaluate(el=>getComputedStyle(el).backgroundColor),rgb(c.container));
      await capture(login.page,shot+"-login");
      // The real switch must change both native and CSS-var brand colors.
      const other = theme === "light" ? "dark" : "light";
      await login.page.locator(".auth-card-shell__theme .theme-toggle__option").nth(other==="light"?0:1).click();
      await login.page.waitForFunction(t=>document.documentElement.dataset.theme===t,other);
      await assertTokens(login.page,other);
      await assertPrimary(login.page.locator(".auth-form button[type=submit]"),other);
      // Pre-existing best-effort event log writes during an unauthenticated
      // login view have no session encryption key (same as the existing
      // viewer navigation fixture). Theme switching/rendering is independent.
      const known = /^(?:SessionExpiredError: )?缺少会话加密密钥，请重新登录。$/;
      assert.deepEqual(login.errors.filter(message => !known.test(message)), []);
      if (login.errors.length) console.warn("Known unauthenticated event-log rejections:", login.errors.length);
      await login.context.close();

      const f=await fixture(browser,options,theme,true), page=f.page;
      await page.locator(".device-card").first().waitFor();
      await assertTokens(page,theme);
      const nav=page.getByRole("navigation",{name:"主导航"});
      const online=page.locator(".device-card__status--online").first();
      assert.equal(await online.evaluate(el=>getComputedStyle(el).color),rgb(c.success));
      const pages=[["设备",".devices-view","devices"],["群控",".group-control-view","group"],["日志",".logs-page","logs"],["MCP",".mcp-panel","mcp"],["设置",".settings-page","settings"]];
      for (const [label,selector,name] of pages) {
        const b=nav.getByRole("button",{name:label,exact:true});
        await b.click(); await page.locator(selector).waitFor();
        assert.equal(await b.getAttribute("aria-current"),"page");
        // Existing transitions interpolate these colors after tab clicks.
        // Wait for the final computed colors, rather than sampling a frame mid-transition.
        await page.waitForFunction(({label,background,foreground}) => {
          const item = [...document.querySelectorAll(".sidebar__tab[aria-current=page]")].find(el => el.textContent.trim() === label);
          if (!item) return false;
          const style = getComputedStyle(item);
          return style.backgroundColor === background && style.color === foreground;
        },{label,background:rgb(c.container),foreground:rgb(c.onContainer)});
        if (name==="mcp") {
          const mcp=page.locator(".mcp-primary-button").first();
          await mcp.waitFor();
          assert.equal(await mcp.evaluate(el=>getComputedStyle(el).backgroundColor),rgb(c.accent));
          assert.equal(await mcp.evaluate(el=>getComputedStyle(el).color),rgb(c.ink));
        }
        if(name==="settings") await assertPrimary(page.locator(".settings-page .n-button--primary-type").first(),theme);
        await capture(page,shot+"-"+name);
      }
      await nav.getByRole("button",{name:"设备",exact:true}).click(); await page.locator(".devices-view").waitFor();
      await page.locator(".panel-header__add-device").click(); await page.locator(".add-device-modal").waitFor();
      await capture(page,shot+"-add-device");
      await page.locator(".modal-layer").click({position:{x:2,y:2}});
      await page.locator(".add-device-modal").waitFor({state:"hidden"});
      await page.locator(".device-card").filter({hasText:device.displayName}).click();
      const workspace=page.locator(".device-workspace"); await workspace.waitFor();
      await page.getByRole("button",{name:"开始投屏",exact:true}).click();
      await page.waitForFunction(()=>{
        const canvas=document.querySelector(".device-cast-viewport__canvas");
        return canvas?.width===90 && canvas?.height===160 && canvas.getContext("2d").getImageData(45,80,1,1).data[0]===148;
      });
      const stage=await page.evaluate(()=>getComputedStyle(document.documentElement).getPropertyValue("--bg-stage").trim());
      assert.equal(stage,"#0b0f14","cast stage stays neutral to avoid altering device frame");
      await capture(page,shot+"-cast");
      assert.deepEqual(f.errors,[]);
      await f.context.close();
      console.log("PASS "+engine+" "+shot+" login/theme switch, five console pages, online status, add-device, synthetic mirror");
    }
  }
} finally {
  await browser?.close();
  await new Promise(resolve=>server.close(resolve));
}
