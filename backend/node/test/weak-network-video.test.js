import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  createWeakNetworkVideoPolicy, scanH264AccessUnit, shouldUseWeakNetworkVideo,
} from "../src/services/scrcpy-cast/weak-network-video.js";

const nal = (type, bytes = 6) => Buffer.concat([Buffer.from([0, 0, 0, 1, type]), Buffer.alloc(bytes, 0x88)]);
const sps = nal(0x67), pps = nal(0x68), idr = nal(0x65), delta = nal(0x41);
const aud = nal(0x09);
const key = Buffer.concat([aud, sps, pps, idr]);

test("per-connection strict opt-in; existing Android, H265, camera and audio-only unchanged", () => {
  const session = { castOptions: {castMode: "mirror", video: true, videoCodec: "h264", weakNetworkLowLatency: true} };
  assert.equal(shouldUseWeakNetworkVideo(session, undefined), false);
  assert.equal(shouldUseWeakNetworkVideo(session, false), false);
  assert.equal(shouldUseWeakNetworkVideo(session, "1"), false);
  assert.equal(shouldUseWeakNetworkVideo(session, true), true);
  for (const opts of [{ videoCodec: "h265" }, { castMode: "camera" }, { video: false }]) {
    assert.equal(shouldUseWeakNetworkVideo({castOptions: {...session.castOptions, ...opts}}, true), false);
  }
});

test("SPS/PPS or AUD are not an IDR; scan whole access unit", () => {
  assert.equal(scanH264AccessUnit(sps).idr, false);
  assert.equal(scanH264AccessUnit(Buffer.concat([aud,sps,pps])).idr, false);
  assert.equal(scanH264AccessUnit(key).idr, true);
  assert.equal(scanH264AccessUnit(Buffer.concat([key,delta])).idr, false);
  assert.equal(scanH264AccessUnit(key).sets[7].equals(sps), true);
  assert.equal(scanH264AccessUnit(key).sets[8].equals(pps), true);
});

test("congestion waits for IDR, emits ordered reset+complete config, bounds requests and preserves nonvideo", () => {
  let now = 0, buffered = 0;
  const out = [];
  const pipe = createWeakNetworkVideoPolicy({
    now: () => now, getBufferedAmount: () => buffered, bitRate: 1_000_000,
    sendBinary: (data, cb) => { out.push(data); cb?.(); },
    sendResetNotice: (request) => out.push(request),
  });
  pipe.admit(key);
  buffered = 50_000;
  pipe.admit(delta);
  pipe.admit(delta);
  pipe.admit(Buffer.from("scrcpy_audioDATA"));
  pipe.admit(Buffer.from("scrcpy_messageKEEP"));
  assert.equal(out.length, 2);
  assert.equal(out[1].toString(), "scrcpy_messageKEEP");
  buffered = 0;
  pipe.tick();
  assert.equal(out.at(-1), true);
  now = 1999; pipe.tick(); assert.equal(out.length, 3);
  now = 2000; pipe.tick(); now = 4000; pipe.tick(); now = 6000; pipe.tick();
  assert.equal(out.filter(x => x === true).length, 3);
  pipe.admit(delta);
  pipe.admit(sps);
  pipe.admit(pps);
  assert.equal(out.length, 5);
  pipe.admit(idr);
  assert.equal(out.at(-2), false);
  assert.equal(out.at(-1).equals(Buffer.concat([sps,pps,idr])), true);
  pipe.admit(delta); assert.equal(out.at(-1).equals(delta), true);
  assert.equal(pipe.snapshot().recovered, 1);
  assert.equal(pipe.snapshot().droppedAudio, 1);
  pipe.dispose();
  pipe.admit(delta);
  assert.equal(out.length, 8);
});

test("healthy LAN forwards access units exactly without reset or delay", () => {
  const out = [];
  const pipe = createWeakNetworkVideoPolicy({
    getBufferedAmount: () => 0,
    sendBinary: (data, cb) => { out.push(data); cb?.(); },
    sendResetNotice: () => assert.fail("unnecessary reset"),
  });
  for (const input of [key,delta,delta,sps,pps,idr,delta]) pipe.admit(input);
  assert.deepEqual(out,[key,delta,delta,sps,pps,idr,delta]);
  assert.equal(pipe.snapshot().droppedVideo,0);
});

function splitByAud(stream) {
  const cuts = [];
  for (let i=0;i+4<stream.length;i++) {
    if (stream[i] || stream[i+1]) continue;
    const n = stream[i+2] === 1 ? 3 : stream[i+2] === 0 && stream[i+3] === 1 ? 4 : 0;
    if (!n) continue;
    if ((stream[i+n] & 31) === 9) cuts.push(i);
    i += n-1;
  }
  return cuts.map((start,i)=>stream.subarray(start,cuts[i+1]??stream.length));
}

test("actual encoded H264 fixture, deterministic WAN rate/jitter/stall transport and independent recovery decode", (t) => {
  const encoded = spawnSync("ffmpeg", ["-hide_banner","-loglevel","error","-f","lavfi","-i","testsrc2=size=640x360:rate=20","-t","6","-c:v","libx264","-threads","2","-preset","ultrafast","-tune","zerolatency","-x264-params","keyint=20:min-keyint=20:scenecut=0:aud=1:repeat-headers=1:bframes=0","-f","h264","pipe:1"],{maxBuffer:16*1024*1024});
  if (encoded.error?.code === "ENOENT") { t.skip("ffmpeg unavailable; install ffmpeg/libx264 to exercise the encoded WAN fixture"); return; }
  assert.equal(encoded.status,0,encoded.stderr?.toString());
  const units = splitByAud(encoded.stdout);
  assert.equal(units.length,120);
  assert.equal(units.filter(x=>scanH264AccessUnit(x).idr).length,6);
  function simulate(enabled) {
    let now=0, buffered=0;
    const queue=[], delivered=[], epochs=[[]], ages=[];
    const send=(data,cb)=>{queue.push({data,cb,remaining:data.length,sentAt:now});buffered+=data.length;};
    const policy=createWeakNetworkVideoPolicy({
      now:()=>now,getBufferedAmount:()=>buffered,bitRate:1_000_000,
      sendBinary:send,sendResetNotice:(request)=>{if(!request) epochs.push([]);},
    });
    let maxQueue=0;
    function step(capacity) {
      while(queue.length && capacity>0) {
        const item=queue[0],n=Math.min(item.remaining,capacity);
        item.remaining-=n; buffered-=n; capacity-=n;
        if(!item.remaining) {queue.shift(); delivered.push(item.data); ages.push(now-item.sentAt); item.cb?.();}
      }
      if(enabled)policy.tick();
    }
    for(let i=0;i<units.length;i++){
      now=i*50;
      // stall 0.7sec then jitter around a deliberately undersized pipe;
      // final 2sec recover to healthy throughput.
      step(i<20||i>=80 ? 80_000 : i<34 ? 0 : 1_000+(i%3)*330);
      if(enabled){ const before=policy.metrics.admittedVideo;policy.admit(units[i]);if(policy.metrics.admittedVideo>before)epochs.at(-1).push(queue.at(-1).data);}
      else send(units[i]);
      maxQueue=Math.max(maxQueue,buffered);
    }
    for(let i=0;queue.length;i++){now+=50;step(80_000);assert(i<200);}
    return {maxQueue,epochs,metrics:policy.snapshot(),ages,delivered};
  }
  const baseline=simulate(false), optimized=simulate(true);
  assert(optimized.metrics.recoveryEpisodes>0);
  assert(optimized.metrics.recovered>0);
  assert(optimized.metrics.droppedVideo>0);
  assert(optimized.maxQueue<baseline.maxQueue);
  for(const segment of optimized.epochs.filter(x=>x.length)){
    assert(scanH264AccessUnit(segment[0]).idr);
    const decoded=spawnSync("ffmpeg",["-hide_banner","-loglevel","error","-xerror","-f","h264","-i","pipe:0","-f","null","-"],{input:Buffer.concat(segment),maxBuffer:16*1024*1024});
    assert.equal(decoded.status,0,decoded.stderr.toString());
  }
  const age95=x=>[...x].sort((a,b)=>a-b)[Math.floor(x.length*.95)];
  t.diagnostic(JSON.stringify({sourceBytes:encoded.stdout.length, sourceFrames:units.length,
    baseline:{maxQueue:baseline.maxQueue,localAgeP95Ms:age95(baseline.ages),delivered:baseline.delivered.length},
    enabled:{maxQueue:optimized.maxQueue,localAgeP95Ms:age95(optimized.ages),delivered:optimized.delivered.length,epochs:optimized.epochs.length,...optimized.metrics}}));
});
