import { getAdbReconnectManager, readAndroidIdentity } from "./adb-auto-reconnect.js";
import { rememberDevicePlatforms } from "./device-platform-registry.js";
import { listDevices as listAndroidDevices } from "./adb-service.js";
import { listHarmonyDevices } from "./harmony-device.js";
import { listIosDevices } from "./ios/ios-device.js";
import { getHostRuntimeInfo } from "../config/runtime-env.js";
import { getHostNetworkSummary } from "../utils/host-networks.js";

import { createDeviceGallery } from "./device-gallery.js";
import { runAdb } from "./adb-command.js";
import { listControlLeases } from "./device-control-lease.js";
import { listCastSessions } from "./scrcpy-cast/index.js";

const collapseGallery = createDeviceGallery();
export function mergeRememberedDevices(live, records) {
  const merged = live.map(d => ({...d}));
  for (const r of records) {
    const address = `${r.host}:${r.port}`;
    const match = merged.find(d => d.connected && (d.serial === r.lastSerial || d.serial === address))
      ?? merged.find(d => d.serial === r.lastSerial || d.serial === address);
    const reconnectMeta = { reconnectHost: r.host, galleryKey: `wireless:${r.host}`, lastEndpoint: address };
    if (match) {
      Object.assign(match, reconnectMeta);
      if (!match.connected) Object.assign(match, r.metadata, {ipAddress:r.host});
    }
    else merged.push({...r.metadata, ...reconnectMeta, serial: r.lastSerial || address,
      displayName: r.metadata?.displayName || address, ipAddress: r.host, platform: "android",
      connected: false, state: "offline", rememberedOffline: true});
  }
  return merged;
}

export async function listAllDevices({rememberWireless = false, preferred = ""} = {}) {
  const [androidResult, harmonyResult, iosDevices] = await Promise.all([
    listAndroidDevices().catch(() => ({ adbPath: null, devices: [] })),
    listHarmonyDevices().catch(() => ({ hdcPath: null, devices: [] })),
    listIosDevices().catch(() => []),
  ]);

  const androidDevices = (androidResult.devices ?? []).map((device) => ({
    ...device,
    platform: "android",
  }));
  const harmonyDevices = harmonyResult.devices ?? [];
  const live = [...androidDevices, ...harmonyDevices, ...iosDevices];
  rememberDevicePlatforms(live);
  const manager = getAdbReconnectManager();
  const identities = new Map();
  await Promise.all(androidDevices.filter(d => d.connected && d.wireless).map(async d => {
    try { identities.set(d.serial, await readAndroidIdentity(runAdb, d.serial)); }
    catch { /* no identity means no deduplication */ }
  }));
  const active = new Set([...listControlLeases(), ...listCastSessions()].map(x => x.serial));
  let devices = collapseGallery(live, rememberWireless ? manager.galleryRecords() : [], identities, active, preferred);
  if (rememberWireless) {
    try {
      await manager.rememberOnline(devices.filter(d => d.connected && d.platform === "android"));
      devices = collapseGallery(live, manager.galleryRecords(), identities, active, preferred);
    } catch { /* optional inventory must not hide live devices */ }
  }

  return {
    adbPath: androidResult.adbPath ?? null,
    hdcPath: harmonyResult.hdcPath ?? null,
    host: getHostRuntimeInfo(),
    network: getHostNetworkSummary(),
    total: devices.length,
    devices,
  };
}
