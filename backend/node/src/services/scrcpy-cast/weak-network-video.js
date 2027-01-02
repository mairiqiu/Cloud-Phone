import { performance } from "node:perf_hooks";
import { isLikelyVideoAnnexB, toBuffer } from "./ws-scrcpy-ws-proxy-hotpath.js";

const AUDIO_MAGIC = Buffer.from("scrcpy_audio");
const MAX_PARAMETER_BYTES = 64 * 1024;
const MAX_VIDEO_PACKET = 2 * 1024 * 1024;
const SOFT_MS = 250;
const HARD_MS = 1000;
const MAX_RESETS = 3;
const RESET_INTERVAL_MS = 2000;

/** The opt-in belongs to one connection, not the possibly shared cast session. */
export function shouldUseWeakNetworkVideo(session, optIn) {
  const options = session?.castOptions;
  return optIn === true && options?.castMode === "mirror" &&
    options.video === true && options.videoCodec === "h264";
}

/** One ws-scrcpy message contains one MediaCodec access unit/config buffer.
 * Scan all NAL headers: AUD and parameter sets can precede IDR.
 */
export function scanH264AccessUnit(data) {
  const bytes = toBuffer(data);
  const starts = [];
  for (let i = 0; i + 3 < bytes.length; i++) {
    if (bytes[i] !== 0 || bytes[i + 1] !== 0) continue;
    const size = bytes[i + 2] === 1 ? 3 :
      bytes[i + 2] === 0 && bytes[i + 3] === 1 ? 4 : 0;
    if (!size || i + size >= bytes.length) continue;
    starts.push({ start: i, type: bytes[i + size] & 31 });
    i += size - 1;
  }
  const sets = {};
  let idr = false, delta = false;
  for (let i = 0; i < starts.length; i++) {
    const { start, type } = starts[i];
    if (type === 5) idr = true;
    if (type >= 1 && type <= 4) delta = true;
    if (type === 7 || type === 8) {
      const end = starts[i + 1]?.start ?? bytes.length;
      if (end - start <= MAX_PARAMETER_BYTES) sets[type] = bytes.subarray(start, end);
    }
  }
  return { idr: idr && !delta, sets };
}

/** No additional video backlog: admit video only while local socket backlog is
 * small. Already written TCP bytes cannot be revoked. Once a video unit is
 * discarded, never resume delta until complete SPS/PPS + IDR is available.
 */
export function createWeakNetworkVideoPolicy({
  sendBinary, sendResetNotice, getBufferedAmount, bitRate = 5_000_000,
  now = () => performance.now(),
} = {}) {
  const rate = Number.isFinite(bitRate) && bitRate > 0 ? bitRate : 5_000_000;
  const softBytes = Math.min(256 * 1024, Math.max(32 * 1024, rate / 8 * SOFT_MS / 1000));
  const lowBytes = Math.max(16 * 1024, softBytes / 3);
  const metrics = {
    admittedVideo: 0, droppedVideo: 0, droppedAudio: 0, recoveryEpisodes: 0,
    recovered: 0, resetNotices: 0, maxBufferedBytes: 0, maxLocalQueueAgeMs: 0,
  };
  let sps = null, pps = null, waiting = false, disposed = false;
  let queuedSince = null, lastResetAt = -Infinity, resetCount = 0;
  // Local send callback, NOT a browser delivery acknowledgement.
  const pending = new Map();
  let sendId = 0;
  const sample = () => {
    const buffered = getBufferedAmount() || 0;
    const at = now();
    if (buffered > lowBytes) queuedSince ??= at;
    else queuedSince = null;
    const oldest = pending.size ? pending.values().next().value : at;
    const age = Math.max(queuedSince == null ? 0 : at - queuedSince, at - oldest);
    metrics.maxBufferedBytes = Math.max(metrics.maxBufferedBytes, buffered);
    metrics.maxLocalQueueAgeMs = Math.max(metrics.maxLocalQueueAgeMs, age);
    return { buffered, age };
  };
  const forwardVideo = (data) => {
    const id = ++sendId;
    pending.set(id, now());
    metrics.admittedVideo++;
    sendBinary(data, () => pending.delete(id));
  };
  const beginRecovery = () => {
    if (waiting) return;
    waiting = true;
    resetCount = 0;
    lastResetAt = -Infinity;
    metrics.recoveryEpisodes++;
  };
  const tick = () => {
    if (disposed) return;
    const { buffered, age } = sample();
    // Old admitted bytes must drain before requesting a new IDR.
    if (!waiting || buffered > lowBytes || age >= SOFT_MS ||
        resetCount >= MAX_RESETS || now() - lastResetAt < RESET_INTERVAL_MS) return;
    lastResetAt = now();
    resetCount++;
    metrics.resetNotices++;
    sendResetNotice(true);
  };
  const admit = (raw) => {
    if (disposed) return;
    const data = toBuffer(raw);
    const { buffered, age } = sample();
    if (!isLikelyVideoAnnexB(data)) {
      // PCM blocks are independent. Do not discard control, handshake or status.
      if (data.subarray(0, AUDIO_MAGIC.length).equals(AUDIO_MAGIC) &&
          (waiting || buffered + data.length > softBytes || age >= SOFT_MS)) {
        metrics.droppedAudio++;
        return;
      }
      sendBinary(raw);
      return;
    }
    if (data.length > MAX_VIDEO_PACKET) {
      beginRecovery();
      metrics.droppedVideo++;
      return;
    }
    const unit = scanH264AccessUnit(data);
    if (unit.sets[7]) {
      if (!sps || !sps.equals(unit.sets[7])) pps = null;
      sps = Buffer.from(unit.sets[7]);
    }
    if (unit.sets[8]) pps = Buffer.from(unit.sets[8]);

    // One larger keyframe can be admitted with empty socket, never behind backlog.
    const congested = age >= HARD_MS || (buffered > 0 && (age >= SOFT_MS || buffered + data.length > softBytes));
    if (!waiting && !congested) {
      forwardVideo(raw);
      return;
    }
    beginRecovery();
    if (buffered <= lowBytes && age < SOFT_MS && unit.idr && sps && pps) {
      const complete = unit.sets[7] && unit.sets[8] ? data : Buffer.concat([sps, pps, data]);
      if (complete.length > MAX_VIDEO_PACKET || (buffered > 0 && buffered + complete.length > softBytes)) {
        metrics.droppedVideo++;
        return;
      }
      waiting = false;
      metrics.recovered++;
      // Same ordered socket: reset notice, complete config + IDR, then delta.
      sendResetNotice(false);
      forwardVideo(complete);
      return;
    }
    metrics.droppedVideo++;
    tick();
  };
  return {
    admit, tick, metrics,
    dispose() { disposed = true; pending.clear(); },
    snapshot() { return { ...metrics, waiting, softBytes }; },
  };
}
