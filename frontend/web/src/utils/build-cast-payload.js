import { createDefaultMirrorSettings } from "./mirror-cast-defaults.js";
import { createDefaultCameraSettings } from "./camera-cast-defaults.js";
import { maxSizeFromMirrorVideo } from "./mirror-video-config.js";

export function buildCastPayloadFromMirrorSettings(
  settings = createDefaultMirrorSettings(),
  deviceSdk = 0,
) {
  const maxSize = maxSizeFromMirrorVideo(settings.video);
  const videoDisabled = settings.video?.disabled === true;
  // True-only wire flag; the default/disabled/unsupported JSON stays unchanged.
  const { weakNetworkLowLatency, ...video } = settings.video ?? {};
  const lowLatency = weakNetworkLowLatency === true && !videoDisabled
    && String(video.codec ?? "h264").toLowerCase() === "h264";

  return {
    castMode: "mirror",
    maxSize,
    mirror: { ...settings, video, deviceSdk },
    ...(lowLatency ? { weakNetworkLowLatency: true } : {}),
    deviceSdk,
    video: !videoDisabled,
    control: true,
    audio: videoDisabled ? true : !settings.audio.disabled,
  };
}

export function buildCastPayloadFromCameraSettings(
  settings = createDefaultCameraSettings(),
  deviceSdk = 0,
) {
  const maxSize = maxSizeFromMirrorVideo(settings.camera);

  return {
    castMode: "camera",
    maxSize,
    mirror: { ...settings, deviceSdk },
    deviceSdk,
    video: true,
    control: true,
    audio: !settings.audio.disabled,
  };
}
