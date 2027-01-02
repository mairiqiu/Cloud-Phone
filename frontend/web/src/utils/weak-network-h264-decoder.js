import {
  arraysEqual, codecFromSps, concatUint8, forEachAnnexBNal, startCodeLenAt,
} from "./h264-nal-utils.js";
import { ACCEL_CANDIDATES, pickSupportedConfig } from "./h264-decoder-config.js";

// Four queued buffers at 60 fps represent ~67 ms. Do not keep submitting
// arbitrary dependent frames after congestion: discard the entire old chain
// and wait for an independently decodable IDR. These bounds are local to the
// opt-in player; the established player and all audio/control paths stay intact.
export const WEAK_NETWORK_MAX_DECODE_QUEUE = 4;
const MAX_PENDING_BYTES = 8 * 1024 * 1024;
const REQUEST_INTERVAL_MS = 2000;
const MAX_REQUESTS_PER_RECOVERY = 3;

export class WeakNetworkH264Decoder {
  constructor({ output, discardOutput, requestKeyframe, report }) {
    this.output = output;
    this.discardOutput = discardOutput;
    this.requestKeyframe = requestKeyframe;
    this.report = report;
    this.decoder = null;
    this.cachedConfig = null;
    this.sps = null;
    this.pps = null;
    this.pending = [];
    this.pendingBytes = 0;
    this.sequence = 0;
    this.configuring = false;
    this.accelIndex = 0;
    this.frameIndex = 0;
    this.waiting = true;
    this.recovering = true;
    this.requests = 0;
    this.requestAllowed = true;
    this.lastRequestAt = -Infinity;
    this.timer = null;
    this.closed = false;
    this.lastError = "";
    this.stats = {
      submitted: 0, rendered: 0, discardedDeltas: 0,
      discardedPending: 0, discardedDecodeQueue: 0, resyncs: 0, proxyResets: 0,
      keyframeRequests: 0, maxDecodeQueue: 0,
    };
    // Natural first IDR is preferred, just as in the legacy path.
    this.#scheduleRequest(1500);
  }

  #notify(reason) {
    try { this.report?.(reason, { ...this.stats }); } catch { /* telemetry only */ }
  }

  #clearRequest() {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  #scheduleRequest(delay = REQUEST_INTERVAL_MS) {
    if (this.closed || !this.waiting || !this.requestAllowed || this.requests >= MAX_REQUESTS_PER_RECOVERY || this.timer !== null) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.#askForKeyframe();
    }, delay);
  }

  #askForKeyframe() {
    if (this.closed || !this.waiting || !this.requestAllowed || this.requests >= MAX_REQUESTS_PER_RECOVERY) return;
    const now = performance.now();
    const wait = REQUEST_INTERVAL_MS - (now - this.lastRequestAt);
    if (wait > 0) {
      this.#scheduleRequest(wait);
      return;
    }
    this.requests += 1;
    this.stats.keyframeRequests += 1;
    this.lastRequestAt = now;
    try { this.requestKeyframe?.(); } catch { /* wait for naturally occurring IDR */ }
    this.#scheduleRequest();
  }

  #discardPending() {
    this.stats.discardedPending += this.pending.length;
    this.pending = [];
    this.pendingBytes = 0;
  }

  #closeDecoder() {
    this.sequence += 1;
    this.configuring = false;
    const old = this.decoder;
    this.stats.discardedDecodeQueue += Number(old?.decodeQueueSize) || 0;
    this.decoder = null;
    try {
      if (old && old.state !== "closed") old.close();
    } catch { /* decoder already disposed */ }
    this.discardOutput?.();
  }

  #reset(reason, { clearParams = false, ask = true } = {}) {
    if (this.closed) return;
    this.#clearRequest();
    this.#discardPending();
    this.#closeDecoder();
    if (clearParams) {
      this.sps = null;
      this.pps = null;
      this.cachedConfig = null;
      this.accelIndex = 0;
    }
    if (!this.recovering) this.requests = 0;
    this.waiting = true;
    this.recovering = true;
    this.requestAllowed = ask;
    this.lastError = "";
    this.stats.resyncs += 1;
    this.#notify(reason);
    if (ask) this.#askForKeyframe();
  }

  // The proxy sends true while waiting/requesting a keyframe, and false
  // directly before it forwards a new complete parameter-set + IDR boundary.
  // In the latter case we explicitly cancel retries; never ask the encoder
  // for another keyframe just because it delivered the requested keyframe.
  proxyReset(requestKeyframe) {
    if (this.closed || typeof requestKeyframe !== "boolean") return;
    this.stats.proxyResets += 1;
    this.#reset(requestKeyframe ? "proxy-wait" : "proxy-boundary", {
      clearParams: true,
      ask: requestKeyframe,
    });
  }

  #createDecoder(config, index) {
    let decoder;
    try {
      decoder = new VideoDecoder({
        output: (frame) => {
          if (this.closed || decoder !== this.decoder) {
            frame.close();
            return;
          }
          this.stats.rendered += 1;
          if (this.recovering) {
            this.recovering = false;
            this.requests = 0;
            this.#notify("recovered");
          }
          this.output(frame);
        },
        error: () => {
          if (this.closed || decoder !== this.decoder) return;
          // Drop the whole old generation, never a middle reference frame.
          this.cachedConfig = null;
          this.accelIndex = Math.min(index + 1, ACCEL_CANDIDATES.length - 1);
          this.#reset("decoder-error");
        },
      });
      decoder.configure(config);
      this.decoder = decoder;
      this.cachedConfig = { config, index };
      this.accelIndex = index;
      this.lastError = "";
      return true;
    } catch {
      try { decoder?.close(); } catch { /* ignore */ }
      return false;
    }
  }

  async #configureForPending(codec) {
    if (this.configuring || this.closed || !this.pending.length) return;
    this.configuring = true;
    const sequence = ++this.sequence;
    const existing = this.cachedConfig;
    if (existing?.config.codec === codec && this.#createDecoder(existing.config, existing.index)) {
      this.#flushPending();
      return;
    }
    let index = this.accelIndex;
    while (!this.closed && sequence === this.sequence && index < ACCEL_CANDIDATES.length) {
      const picked = await pickSupportedConfig({ codec, optimizeForLatency: true }, index);
      if (this.closed || sequence !== this.sequence) return;
      if (!picked) break;
      if (this.#createDecoder(picked.config, picked.index)) {
        this.#flushPending();
        return;
      }
      index = picked.index + 1;
    }
    if (this.closed || sequence !== this.sequence) return;
    this.configuring = false;
    this.#discardPending();
    // No compatible decoder is an actual failure rather than a congestion
    // event. Other paths still use the original WebCodecs error behavior.
    this.lastError = "H.264 解码配置不受支持：" + codec;
    this.#notify("unsupported");
  }

  #flushPending() {
    this.configuring = false;
    const entries = this.pending;
    this.pending = [];
    this.pendingBytes = 0;
    for (let i = 0; i < entries.length; i += 1) {
      if (this.closed || !this.decoder || this.decoder.state !== "configured") {
        this.stats.discardedPending += entries.length - i;
        break;
      }
      this.#submit(entries[i]);
    }
  }

  #submit(entry) {
    if (this.closed || !this.decoder || this.decoder.state !== "configured") return;
    if (this.waiting && !entry.isKey) {
      this.stats.discardedDeltas += 1;
      return;
    }
    try {
      this.decoder.decode(new EncodedVideoChunk({
        type: entry.isKey ? "key" : "delta",
        timestamp: this.frameIndex++ * 16_666,
        data: entry.bytes,
      }));
      this.stats.submitted += 1;
      this.stats.maxDecodeQueue = Math.max(this.stats.maxDecodeQueue, Number(this.decoder.decodeQueueSize) || 0);
      if (entry.isKey) {
        this.waiting = false;
        this.#clearRequest();
      }
    } catch {
      this.#reset("decode-submit-error");
    }
  }

  #stage(entry, codec) {
    if (entry.isKey) {
      // A newer IDR supersedes a whole previously staged GOP, never only a
      // reference/delta frame. Configuring the decoder may be asynchronous.
      this.#discardPending();
      this.pending = [entry];
      this.pendingBytes = entry.bytes.byteLength;
      this.#clearRequest();
      if (this.pendingBytes > MAX_PENDING_BYTES) {
        this.#reset("pending-byte-limit");
        return;
      }
      void this.#configureForPending(codec);
      return;
    }
    if (!this.pending.length) {
      this.stats.discardedDeltas += 1;
      return;
    }
    if (this.pending.length >= WEAK_NETWORK_MAX_DECODE_QUEUE
      || this.pendingBytes + entry.bytes.byteLength > MAX_PENDING_BYTES) {
      this.stats.discardedDeltas += 1;
      this.#reset("configure-backlog");
      return;
    }
    this.pending.push(entry);
    this.pendingBytes += entry.bytes.byteLength;
  }

  pushFrame(bytes) {
    if (this.closed || !bytes || !startCodeLenAt(bytes, 0)) return;
    let newSps = null;
    let newPps = null;
    let isKey = false;
    let hasDelta = false;
    const aud = [];
    const body = [];
    forEachAnnexBNal(bytes, (nal, type) => {
      if (type === 7) newSps = nal;
      else if (type === 8) newPps = nal;
      else if (type === 9) aud.push(nal);
      else body.push(nal);
      if (type === 5) isKey = true;
      else if (type >= 1 && type <= 4) hasDelta = true;
    });
    const spsChanged = newSps && this.sps && !arraysEqual(newSps, this.sps);
    const ppsChanged = newPps && this.pps && !arraysEqual(newPps, this.pps);
    if (spsChanged || ppsChanged) {
      this.#reset("parameter-change", { ask: !isKey });
      this.cachedConfig = null;
      this.accelIndex = 0;
      // A new SPS may point at a different PPS; require a fresh one.
      if (spsChanged) this.pps = null;
    }
    if (newSps) this.sps = newSps.slice();
    if (newPps) this.pps = newPps.slice();
    if (!isKey && !hasDelta) return;
    // Each scrcpy MediaCodec packet represents one access unit. An invalid
    // mixture must never be promoted to a keyframe.
    if (isKey && hasDelta) {
      this.#reset("mixed-access-unit");
      return;
    }
    if (isKey) {
      const sc = this.sps ? startCodeLenAt(this.sps, 0) : 0;
      if (!sc || this.sps.length < sc + 4 || !this.pps?.length) {
        this.#scheduleRequest(1500);
        return;
      }
    }
    const queue = Number(this.decoder?.decodeQueueSize) || 0;
    this.stats.maxDecodeQueue = Math.max(queue, this.stats.maxDecodeQueue);
    if (queue >= WEAK_NETWORK_MAX_DECODE_QUEUE) {
      if (!isKey) this.stats.discardedDeltas += 1;
      this.#reset("decode-backlog", { ask: !isKey });
      if (!isKey) return;
    }
    const entry = {
      isKey,
      // Normalize a complete key access unit to AUD + cached SPS/PPS + body.
      // Copy all pending data because frame views may outlive the WS callback.
      bytes: isKey ? concatUint8([...aud, this.sps, this.pps, ...body]) : bytes.slice(),
    };
    if (this.decoder?.state === "configured") {
      this.#submit(entry);
    } else {
      this.#stage(entry, isKey ? codecFromSps(this.sps.subarray(startCodeLenAt(this.sps, 0))) : "");
    }
  }

  destroy() {
    if (this.closed) return;
    this.closed = true;
    this.#clearRequest();
    this.#discardPending();
    this.#closeDecoder();
    this.#notify("summary");
    this.sps = this.pps = this.cachedConfig = null;
  }
}
