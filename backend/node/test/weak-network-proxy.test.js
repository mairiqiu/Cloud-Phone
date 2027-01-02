import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { setTimeout as pause } from "node:timers/promises";
import WS, { WebSocketServer } from "ws";
import { proxyWebSocket } from "../src/services/scrcpy-cast/ws-scrcpy-ws-proxy.js";

const nal = type => Buffer.from([0,0,0,1,type,0x88,0x99]);
const config = Buffer.concat([nal(0x67),nal(0x68)]);
const key = Buffer.concat([config,nal(0x65)]);
const delta = nal(0x41);

async function waitUntil(check) {
  for (let i=0;i<100;i++) { if(check())return; await pause(10); }
  assert.fail("timeout waiting for proxied messages");
}

async function fixture(t, enabled) {
  const device = new WebSocketServer({port:0});
  const bridge = new WebSocketServer({port:0});
  await Promise.all([once(device,"listening"),once(bridge,"listening")]);
  const incoming=once(device,"connection"), bridged=once(bridge,"connection");
  const browser=new WS("ws://127.0.0.1:"+bridge.address().port);
  const received=[], control=[];
  browser.on("message",(data,isBinary)=>received.push({data,isBinary}));
  await once(browser,"open");
  const [front] = await bridged;
  let buffered=0;
  // Deterministic congestion injection, true ws on both sides for wire assertions.
  Object.defineProperty(front,"bufferedAmount",{get:()=>buffered});
  await proxyWebSocket(front,"ws://127.0.0.1:"+device.address().port,{
    serial:"fixture",weakNetworkLowLatency:enabled,videoBitRate:1_000_000,
  });
  const [target] = await incoming;
  target.on("message",data=>control.push(data));
  t.after(async()=>{
    for(const socket of [browser,front,target])socket.terminate();
    await Promise.all([new Promise(r=>bridge.close(r)),new Promise(r=>device.close(r))]);
  });
  return { browser, target, received, control, setBuffered:n=>{buffered=n;} };
}

test("OFF existing real WS path sends identical binary frame and no reset notification", async(t)=>{
  const f=await fixture(t,false);
  f.setBuffered(50_000);
  for(const data of [key,delta,delta,Buffer.from("scrcpy_audioPCM")])f.target.send(data);
  await waitUntil(()=>f.received.length===4);
  assert.deepEqual(f.received.map(x=>x.data),[key,delta,delta,Buffer.from("scrcpy_audioPCM")]);
  assert(f.received.every(x=>x.isBinary));
});

test("ON real WS emits text resync before config+IDR; control still flows during congestion",async(t)=>{
  const f=await fixture(t,true);
  f.target.send(key);
  await waitUntil(()=>f.received.length===1);
  f.setBuffered(50_000);
  f.target.send(delta);
  f.target.send(delta);
  f.target.send(Buffer.from("scrcpy_message-control"));
  await waitUntil(()=>f.received.length===2);
  f.browser.send(Buffer.from([2,1])); // a control UP frame fixture; proxy must not discard it
  await waitUntil(()=>f.control.length===1);
  assert.deepEqual(f.control[0],Buffer.from([2,1]));
  f.setBuffered(0);
  await waitUntil(()=>f.received.length===3);
  assert.equal(f.received[2].isBinary,false);
  assert.deepEqual(JSON.parse(f.received[2].data),{type:"weak_network_video_reset",requestKeyframe:true});
  f.browser.send(Buffer.from([17]));
  await waitUntil(()=>f.control.length===2);
  assert.deepEqual(f.control[1],Buffer.from([17]));
  f.target.send(delta);
  f.target.send(nal(0x65));
  f.target.send(delta);
  await waitUntil(()=>f.received.length===6);
  assert.equal(f.received[3].isBinary,false);
  assert.deepEqual(JSON.parse(f.received[3].data),{type:"weak_network_video_reset",requestKeyframe:false});
  assert(f.received[4].data.equals(key));
  assert(f.received[5].data.equals(delta));
});
