import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createDefaultMirrorSettings } from "../src/utils/mirror-cast-defaults.js";
import { buildCastPayloadFromMirrorSettings, buildCastPayloadFromCameraSettings } from "../src/utils/build-cast-payload.js";
import { buildCastWebSocketUrl } from "../src/utils/scrcpy-cast-helpers.js";
import { isWeakNetworkMirrorCast, parseWeakNetworkVideoReset, readWeakNetworkPreference, saveWeakNetworkPreference } from "../src/utils/weak-network-mode.js";
import { WeakNetworkH264Decoder, WEAK_NETWORK_MAX_DECODE_QUEUE } from "../src/utils/weak-network-h264-decoder.js";

const sps = Uint8Array.from([0,0,0,1,0x67,0x42,0xc0,0x1e,0xda]);
const pps = Uint8Array.from([0,0,0,1,0x68,0xce,0x0f,0xc8]);
const idr = Uint8Array.from([0,0,0,1,0x65,0x88,0x84]);
const delta = Uint8Array.from([0,0,0,1,0x41,0x99,0x33]);
const aud = Uint8Array.from([0,0,0,1,0x09,0x10]);
const key = Uint8Array.from([...aud,...sps,...pps,...idr]);

test("strict default OFF, current cast/codec gating, no camera flag", () => {
  const settings = createDefaultMirrorSettings();
  assert.equal(settings.video.weakNetworkLowLatency, false);
  let payload = buildCastPayloadFromMirrorSettings(settings);
  assert.equal(Object.hasOwn(payload, "weakNetworkLowLatency"), false);
  assert.equal(Object.hasOwn(payload.mirror.video, "weakNetworkLowLatency"), false);
  assert.equal(isWeakNetworkMirrorCast(payload), false);
  settings.video.weakNetworkLowLatency = "true";
  assert.equal(isWeakNetworkMirrorCast(buildCastPayloadFromMirrorSettings(settings)), false);
  settings.video.weakNetworkLowLatency = true;
  payload = buildCastPayloadFromMirrorSettings(settings);
  assert.equal(payload.weakNetworkLowLatency, true);
  assert.equal(isWeakNetworkMirrorCast(payload), true);
  settings.video.disabled = true;
  assert.equal(isWeakNetworkMirrorCast(buildCastPayloadFromMirrorSettings(settings)), false);
  settings.video.disabled = false;
  settings.video.codec = "h265";
  assert.equal(isWeakNetworkMirrorCast(buildCastPayloadFromMirrorSettings(settings)), false);
  assert.equal(isWeakNetworkMirrorCast(buildCastPayloadFromCameraSettings()), false);
});

test("storage opt-in is explicit, per host-origin storage and device; denied storage safe", () => {
  const map = new Map();
  const storage = { getItem: k=>map.get(k), setItem: (k,v)=>map.set(k,v), removeItem: k=>map.delete(k) };
  assert.equal(readWeakNetworkPreference("a", storage), false);
  saveWeakNetworkPreference("a", true, storage);
  assert.equal(readWeakNetworkPreference("a", storage), true);
  assert.equal(readWeakNetworkPreference("b", storage), false);
  saveWeakNetworkPreference("a", false, storage);
  assert.equal(readWeakNetworkPreference("a", storage), false);
  const denied = { getItem(){throw Error("no storage")}, setItem(){throw Error("no storage")} };
  assert.equal(readWeakNetworkPreference("a", denied), false);
  assert.doesNotThrow(() => saveWeakNetworkPreference("a", true, denied));
});

test("connection-level option preserves sessionKey and cannot leak from inherited wsPath", () => {
  globalThis.window = { location:{ protocol:"https:", host:"fixture.invalid" } };
  const meta = { wsPath:"/api/devices/a/cast/ws?sessionKey=isolated%2Fkey&weakNetworkLowLatency=1" };
  const normal = new URL(buildCastWebSocketUrl("a", meta));
  assert.equal(normal.searchParams.get("weakNetworkLowLatency"), null);
  assert.equal(normal.searchParams.get("sessionKey"), "isolated/key");
  assert.equal(buildCastWebSocketUrl("a", null), "wss://fixture.invalid/api/devices/a/cast/ws");
  const opted = new URL(buildCastWebSocketUrl("a", meta, true));
  assert.deepEqual(opted.searchParams.getAll("weakNetworkLowLatency"), ["1"]);
  assert.equal(opted.searchParams.get("sessionKey"), "isolated/key");
  assert.deepEqual(parseWeakNetworkVideoReset('{"type":"weak_network_video_reset","requestKeyframe":false}'), {requestKeyframe: false});
  assert.equal(parseWeakNetworkVideoReset('{"type":"weak_network_video_reset","requestKeyframe":"true"}'), null);
  delete globalThis.window;
});

class MockDecoder {
  static instances=[];
  static async isConfigSupported(config) { return { supported:true, config }; }
  constructor(callbacks) {
    this.callbacks=callbacks; this.state="unconfigured";
    this.decodeQueueSize=0; this.chunks=[];
    MockDecoder.instances.push(this);
  }
  configure() { this.state="configured"; }
  decode(chunk) {
    assert.equal(this.state, "configured");
    this.chunks.push(chunk);
    this.decodeQueueSize++;
  }
  close() { this.state="closed"; }
  emit(frame={close(){}}) {
    this.decodeQueueSize = Math.max(0,this.decodeQueueSize-1);
    this.callbacks.output(frame);
  }
}
class MockChunk { constructor(options) { Object.assign(this, options); } }
globalThis.VideoDecoder=MockDecoder;
globalThis.EncodedVideoChunk=MockChunk;
const latest=()=>MockDecoder.instances.at(-1);
const settle=()=>delay(0);

test("backlog discards whole old GOP, stale outputs close, only complete IDR resumes", async t => {
  let requests=0, rendered=0, staleClosed=0, discarded=0;
  const player = new WeakNetworkH264Decoder({
    output: frame=>{frame.close();rendered++}, discardOutput:()=>discarded++,
    requestKeyframe:()=>requests++, report:()=>{},
  });
  t.after(()=>player.destroy());
  player.pushFrame(key);
  await settle();
  const first=latest();
  assert.equal(first.chunks[0].type,"key");
  first.emit();
  assert.equal(rendered,1);
  for(let i=0;i<WEAK_NETWORK_MAX_DECODE_QUEUE;i++)player.pushFrame(delta);
  assert.equal(first.decodeQueueSize,WEAK_NETWORK_MAX_DECODE_QUEUE);
  player.pushFrame(delta);
  assert.equal(first.state,"closed");
  assert.equal(requests,1);
  assert.equal(player.stats.discardedDecodeQueue, WEAK_NETWORK_MAX_DECODE_QUEUE);
  first.emit({close(){staleClosed++}});
  assert.equal(staleClosed,1);
  assert.equal(rendered,1);
  player.pushFrame(delta);
  assert.equal(first.chunks.length,WEAK_NETWORK_MAX_DECODE_QUEUE+1);
  assert.equal(player.stats.discardedDeltas,2);
  // A request=false server boundary must clear previously cached SPS/PPS,
  // drop deltas and partial IDRs, and must not trigger another reset request.
  player.proxyReset(false);
  player.pushFrame(idr);
  player.pushFrame(delta);
  await settle();
  assert.equal(latest(),first);
  assert.equal(requests,1);
  player.pushFrame(key);
  await settle();
  const next=latest();
  assert.notEqual(next,first);
  assert.equal(next.chunks[0].type,"key");
  next.emit();
  player.pushFrame(delta);
  assert.equal(next.chunks[1].type,"delta");
  assert.equal(rendered,2);
  assert.ok(discarded>=2);
  assert.equal(requests,1);
});

test("async config holds a complete key and contiguous bounded deltas, stale configuration cannot resurrect", async t => {
  let resolveConfig;
  const original=MockDecoder.isConfigSupported;
  MockDecoder.isConfigSupported=(_config)=>new Promise(resolve=>{ resolveConfig=resolve; });
  const player=new WeakNetworkH264Decoder({output:frame=>frame.close(),discardOutput(){},requestKeyframe(){},report(){}});
  t.after(()=>{player.destroy();MockDecoder.isConfigSupported=original;});
  const oldCount=MockDecoder.instances.length;
  player.pushFrame(key);
  const staleResolve=resolveConfig;
  player.pushFrame(delta);
  player.pushFrame(delta);
  assert.equal(player.pending.length,3);
  player.pushFrame(delta);
  player.pushFrame(delta);
  assert.equal(player.pending.length,0);
  assert.ok(player.stats.discardedPending>=WEAK_NETWORK_MAX_DECODE_QUEUE);
  staleResolve({supported:true});
  await settle();
  assert.equal(MockDecoder.instances.length,oldCount);
  MockDecoder.isConfigSupported=original;
  player.pushFrame(key);
  player.pushFrame(delta);
  await settle();
  assert.deepEqual(latest().chunks.map(x=>x.type),["key","delta"]);
});

test("keyframe requests are at most three per recovery; false proxy boundary cancels retries", {timeout:12000}, async t => {
  let requests=0;
  const player=new WeakNetworkH264Decoder({output:f=>f.close(),discardOutput(){},requestKeyframe(){requests++},report(){}});
  t.after(()=>player.destroy());
  player.proxyReset(true);
  player.proxyReset(true);
  assert.equal(requests,1);
  await delay(2200);
  assert.equal(requests,2);
  await delay(2200);
  assert.equal(requests,3);
  await delay(2200);
  assert.equal(requests,3);
  player.proxyReset(false);
  player.pushFrame(idr); // intentionally incomplete
  await delay(1800);
  assert.equal(requests,3);
});
