import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("actual HTTP health version follows the backend package manifest", async () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));
  assert.equal(lock.version, manifest.version);
  assert.equal(lock.packages[""].version, manifest.version);

  const dataDir = mkdtempSync(join(tmpdir(), "cloud-phone-version-"));
  const originalDataDir = process.env.CLOUD_PHONE_DATA_DIR;
  process.env.CLOUD_PHONE_DATA_DIR = dataDir;
  try {
    const { APP_VERSION } = await import("../src/config/version.js");
    assert.equal(APP_VERSION, manifest.version);
    const { createApp } = await import("../src/app.js");
    const server = createApp();
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const response = await fetch(`http://127.0.0.1:${server.address().port}/health`);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), {
        status: "ok",
        service: "cloud-phone-node",
        version: manifest.version,
      });
    } finally {
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections();
      await closed;
    }
  } finally {
    if (originalDataDir === undefined) delete process.env.CLOUD_PHONE_DATA_DIR;
    else process.env.CLOUD_PHONE_DATA_DIR = originalDataDir;
    rmSync(dataDir, { recursive: true, force: true });
  }
});
