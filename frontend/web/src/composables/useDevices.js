import { computed, onUnmounted, ref, watch } from "vue";

import { getErrorMessage, isSessionExpiredError, requestJson } from "../utils/api.js";
import { sortDevices } from "../utils/device-format.js";

export function useDevices(
  getDeviceIntervalSeconds,
  getScreenshotIntervalSeconds,
  getAuthenticated,
  getGalleryPollingEnabled = () => true,
  getPreferredSerial = () => "",
) {
  const devices = ref([]);
  const initialLoading = ref(false);
  const error = ref("");
  const screenshotTick = ref(0);
  const lastRefreshedAt = ref(null);
  const adbPath = ref("");
  let deviceTimer = null;
  let screenshotTimer = null;
  let generation = 0;
  let inFlight = null;
  let loadedOnce = false;

  const sortedDevices = computed(() => sortDevices(devices.value));

  function refreshDevices() {
    if (inFlight) return inFlight;
    const epoch = generation;
    initialLoading.value = !loadedOnce && devices.value.length === 0;
    const request = (async () => {
      try {
        const preferred = getPreferredSerial();
        const result = await requestJson("/api/devices" + (preferred ? "?preferred=" + encodeURIComponent(preferred) : ""));
        if (epoch !== generation) return;
        devices.value = result.devices ?? [];
        adbPath.value = result.adbPath ?? "";
        lastRefreshedAt.value = new Date().toISOString();
        error.value = "";
      } catch (requestError) {
        if (epoch === generation && devices.value.length === 0 && !isSessionExpiredError(requestError)) {
          error.value = getErrorMessage(requestError, "设备列表加载失败。");
        }
      } finally {
        if (epoch === generation) {
          loadedOnce = true;
          initialLoading.value = false;
        }
      }
    })();
    inFlight = request;
    void request.finally(() => { if (inFlight === request) inFlight = null; });
    return request;
  }

  function refreshScreenshots() {
    screenshotTick.value += 1;
  }

  async function refresh() {
    await refreshDevices();
    refreshScreenshots();
  }

  function screenshotUrl(serial) {
    return `/api/devices/${encodeURIComponent(serial)}/screenshot?t=${screenshotTick.value}`;
  }

  function start() {
    stopTimers();

    if (!getAuthenticated()) {
      return;
    }

    const deviceIntervalMs = getDeviceIntervalSeconds() * 1000;
    const screenshotIntervalMs = getScreenshotIntervalSeconds() * 1000;

    refreshDevices();
    refreshScreenshots();

    deviceTimer = window.setInterval(() => {
      if (!getGalleryPollingEnabled()) {
        return;
      }

      refreshDevices();
    }, deviceIntervalMs);

    screenshotTimer = window.setInterval(() => {
      if (!getGalleryPollingEnabled()) {
        return;
      }

      refreshScreenshots();
    }, screenshotIntervalMs);
  }

  function stopTimers() {
    if (deviceTimer) {
      window.clearInterval(deviceTimer);
      deviceTimer = null;
    }

    if (screenshotTimer) {
      window.clearInterval(screenshotTimer);
      screenshotTimer = null;
    }

  }

  function stop() {
    stopTimers();
    generation += 1;
    inFlight = null;
    loadedOnce = false;
    devices.value = [];
    lastRefreshedAt.value = null;
    adbPath.value = "";
    initialLoading.value = false;
    error.value = "";
  }

  watch([getDeviceIntervalSeconds, getScreenshotIntervalSeconds, getGalleryPollingEnabled], () => {
    if (getAuthenticated()) {
      start();
    }
  });

  onUnmounted(stop);

  return {
    devices: sortedDevices,
    loading: initialLoading,
    error,
    lastRefreshedAt,
    adbPath,
    refresh,
    screenshotUrl,
    start,
    stop,
  };
}
