// Test the production Vite bundle through the actual static server, not a mock
// asset response. The mobile viewport is Chromium emulation, not real iOS.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const { chromium, devices } = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");
const root = new URL("../", import.meta.url);
const icons = [
  { rel: "icon", href: "/favicon-16x16.png", sizes: "16x16", mime: "image/png", pixels: 16 },
  { rel: "icon", href: "/favicon-32x32.png", sizes: "32x32", mime: "image/png", pixels: 32 },
  { rel: "apple-touch-icon", href: "/apple-touch-icon.png", sizes: "180x180", mime: "image/png", pixels: 180 },
];

async function reservePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

const port = await reservePort();
let backendPort = await reservePort();
while (backendPort === port) backendPort = await reservePort();
const origin = `http://127.0.0.1:${port}`;
const server = spawn(process.execPath, [fileURLToPath(new URL("server.mjs", root))], {
  env: {
    ...process.env,
    HOST: "127.0.0.1",
    FRONTEND_PORT: String(port),
    FRONTEND_HTTPS: "0",
    BACKEND_PORT: String(backendPort),
    BACKEND_ORIGIN: `http://127.0.0.1:${backendPort}`,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let output = "";
server.stdout.on("data", chunk => { output += chunk; });
server.stderr.on("data", chunk => { output += chunk; });
let browser;
try {
  let ready = false;
  for (let attempt = 0; attempt < 100 && server.exitCode === null; attempt++) {
    try {
      if ((await fetch(origin, { signal: AbortSignal.timeout(500) })).ok) {
        ready = true;
        break;
      }
    } catch {}
    await delay(100);
  }
  assert(ready, "Production static server did not start: " + output);
  browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_BIN || undefined });
  for (const [name, options] of [
    ["desktop", { viewport: { width: 1280, height: 800 } }],
    ["iPhone viewport", devices["iPhone 13"]],
  ]) {
    const context = await browser.newContext(options);
    try {
      const page = await context.newPage();
      page.on("requestfailed", req => console.warn("Failed request:", req.url(), req.failure()));
      // Never connect a real backend/device when exercising branding.
      await page.route("**/api/**", route => route.fulfill({
        status: 401, json: { authenticated: false, passwordConfigured: true },
      }));
      const response = await page.goto(origin);
      assert.equal(response.status(), 200);
      assert.equal(await page.title(), "Cloud Phone Control");
      for (const icon of icons) {
        const link = page.locator(`link[rel="${icon.rel}"][href="${icon.href}"]`);
        assert.equal(await link.count(), 1, `${name}: missing ${icon.href}`);
        assert.equal(await link.getAttribute("sizes"), icon.sizes);
        const asset = await page.request.get(origin + icon.href);
        assert.equal(asset.status(), 200);
        assert.equal(asset.headers()["content-type"], icon.mime);
        assert.equal(asset.headers()["x-content-type-options"], "nosniff");
        assert.deepEqual(await asset.body(), await readFile(new URL("public" + icon.href, root)));
        const size = await page.evaluate(async href => {
          const image = new Image();
          image.src = new URL(href, location.href).href;
          try {
            await image.decode();
          } catch (error) {
            throw new Error(`Unable to decode ${href}: ${error.message}`);
          }
          return [image.naturalWidth, image.naturalHeight];
        }, icon.href);
        assert.equal(size[0], size[1]);
        assert.equal(size[0], icon.pixels);
      }
      console.log(`${name}: all three declared icons served by production server and decoded`);
    } finally {
      await context.close();
    }
  }
} finally {
  await browser?.close();
  if (server.exitCode === null) {
    const exited = once(server, "exit");
    server.kill();
    await exited;
  }
}
