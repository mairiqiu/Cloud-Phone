// Route-specific opt-in: a public domain's setting must not silently switch
// LAN, group-control, other devices or existing native Android casts.
const PREFIX = "cloud-phone.mirror.weak-network.";

export function readWeakNetworkPreference(serial, storage) {
  if (!serial) return false;
  try {
    return (storage ?? globalThis.localStorage)?.getItem(PREFIX + serial) === "1";
  } catch {
    return false;
  }
}

export function saveWeakNetworkPreference(serial, enabled, storage) {
  if (!serial) return;
  try {
    const target = storage ?? globalThis.localStorage;
    if (enabled === true) target?.setItem(PREFIX + serial, "1");
    else target?.removeItem(PREFIX + serial);
  } catch {
    // Storage denial must not prevent the current cast.
  }
}

export function isWeakNetworkMirrorCast(options = {}) {
  return options.weakNetworkLowLatency === true
    && options.castMode === "mirror"
    && options.video !== false
    && options.mirror?.video?.disabled !== true
    && String(options.mirror?.video?.codec ?? "h264").toLowerCase() === "h264";
}

export function parseWeakNetworkVideoReset(raw) {
  try {
    const data = JSON.parse(raw);
    if (data?.type === "weak_network_video_reset" && typeof data.requestKeyframe === "boolean") {
      return { requestKeyframe: data.requestKeyframe };
    }
  } catch {
    // Unrelated legacy text messages continue through the original handler.
  }
  return null;
}
