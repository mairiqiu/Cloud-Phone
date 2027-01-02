import assert from "node:assert/strict";
import test from "node:test";
import { createDefaultMirrorSettings } from "../src/utils/mirror-cast-defaults.js";
import { buildCastPayloadFromMirrorSettings } from "../src/utils/build-cast-payload.js";
import { applyNewDisplaySelect } from "../src/utils/mirror-screen-utils.js";
import {
  serializeChangeStreamParameters,
  videoSettingsFromCastOptions,
} from "../src/utils/ws-scrcpy-video-settings.js";

function wire(castOptions, sessionMeta) {
  const bytes = serializeChangeStreamParameters(videoSettingsFromCastOptions(castOptions, sessionMeta));
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert.equal(v.getUint8(0), 101);
  const width = v.getInt16(10);
  const height = v.getInt16(12);
  return {
    width, height, maxSize: Math.max(width, height),
    displayId: v.getInt32(24),
    lockedOrientation: v.getInt8(23),
    extras: Object.fromEntries(
      new TextDecoder().decode(bytes.subarray(32, 32 + v.getInt32(28)))
        .split(",").map(part => part.split("=")),
    ),
  };
}
test("ordinary mirror payload respects all resolution caps, even with stored virtual display defaults", () => {
  for (const [resolution, maxSize] of [
    ["540p", 960], ["720p", 1280], ["1080p", 1920], ["1440p", 1440],
    ["4k", 2160], ["original", 0],
  ]) {
    const settings = createDefaultMirrorSettings();
    settings.video.resolution = resolution;
    assert.equal(settings.screen.newDisplayWidth, 1920);
    assert.equal(settings.screen.newDisplayHeight, 1080);
    const payload = buildCastPayloadFromMirrorSettings(settings, 33);
    const result = wire(payload);
    assert.equal(payload.maxSize, maxSize);
    assert.deepEqual([result.width, result.height, result.maxSize], [maxSize, 0, maxSize]);
    assert.equal(result.displayId, 0);
    assert.equal(result.extras.new_display, undefined);
  }
});
test("physical screen ID and capture orientation are independent of the longest edge", () => {
  const settings = createDefaultMirrorSettings();
  settings.video.resolution = "540p";
  settings.video.captureOrientation = "90";
  settings.screen.displayId = "3";
  const result = wire(buildCastPayloadFromMirrorSettings(settings));
  assert.deepEqual([result.width, result.height, result.displayId], [960, 0, 3]);
  assert.equal(result.extras.capture_orientation, "@90");
  assert.equal(result.extras.display_id, "3");
  assert.equal(result.lockedOrientation, -1);
});
test("explicit virtual display presets and dimensions remain independent from ordinary cap", () => {
  const settings = createDefaultMirrorSettings();
  settings.video.resolution = "540p";
  applyNewDisplaySelect(settings.screen, "1280x720/160");
  const preset = wire(buildCastPayloadFromMirrorSettings(settings));
  assert.deepEqual([preset.width, preset.height, preset.displayId], [1280, 720, -1]);
  assert.equal(preset.extras.new_display, "1280x720/160");

  applyNewDisplaySelect(settings.screen, "__custom__");
  Object.assign(settings.screen, { newDisplayWidth: 1080, newDisplayHeight: 2400, newDisplayDpi: 416 });
  const custom = wire(buildCastPayloadFromMirrorSettings(settings));
  assert.deepEqual([custom.width, custom.height, custom.displayId], [1072, 2400, -1]);
  assert.equal(custom.extras.new_display, "1080x2400/416");

  applyNewDisplaySelect(settings.screen, "__main__");
  const main = wire(buildCastPayloadFromMirrorSettings(settings));
  assert.deepEqual([main.width, main.height, main.displayId], [960, 0, -1]);
  assert.equal(main.extras.new_display, "");
});
test("legacy selector off and true flag with absent selector retain intended modes", () => {
  const settings = createDefaultMirrorSettings();
  settings.video.resolution = "540p";
  settings.screen.newDisplaySelect = "off";
  settings.screen.useNewDisplay = true;
  const off = wire(buildCastPayloadFromMirrorSettings(settings));
  assert.deepEqual([off.width, off.height, off.displayId], [960, 0, 0]);
  assert.equal(off.extras.new_display, undefined);
  applyNewDisplaySelect(settings.screen, "off");
  assert.equal(settings.screen.newDisplaySelect, "");
  assert.equal(settings.screen.useNewDisplay, false);

  settings.screen.useNewDisplay = true;
  const legacy = wire(buildCastPayloadFromMirrorSettings(settings));
  assert.deepEqual([legacy.width, legacy.height, legacy.displayId], [1920, 1072, -1]);
  assert.equal(legacy.extras.new_display, "1920x1080/420");
});
test("legacy explicit maxima and native zero survive session merging", () => {
  const mirror = createDefaultMirrorSettings();
  mirror.video.resolution = "540p";
  const stale = { castOptions: { maxSize: 1920, mirror } };
  for (const maxSize of [0, "0", 800, "800"]) {
    const result = wire({ maxSize, mirror }, stale);
    assert.equal(result.maxSize, Number(maxSize));
  }
  for (const maxSize of [undefined, null, "", -1, "invalid"]) {
    const result = wire({ maxSize, mirror }, stale);
    assert.equal(result.maxSize, 960);
  }
  assert.equal(wire({}, stale).maxSize, 1920);
});
