// Actual Chromium WebCodecs (no synthetic decoder). ffmpeg builds independent
// Annex-B GOPs. The production Web bundle uses a delayed fixture WS; a second
// direct player test creates genuine decoder backpressure in a single JS task.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { once } from "node:events";
import { mkdir, readFile } from "node:fs/promises";
import { basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { decryptPayload } from "../src/utils/api-crypto.js";
import { forEachAnnexBNal } from "../src/utils/h264-nal-utils.js";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");
function makeGop(color) {
  const result=spawnSync("ffmpeg", [
    "-hide_banner","-loglevel","error","-f","lavfi","-i","color=c="+color+":s=96x160:r=60",
    "-frames:v","24","-an","-c:v","libx264","-preset","ultrafast","-tune","zerolatency",
    "-profile:v","baseline","-pix_fmt","yuv420p","-x264-params",
    "keyint=24:min-keyint=24:scenecut=0:repeat-headers=1:aud=1","-f","h264","pipe:1",
  ], {maxBuffer:8*1024*1024});
  assert.equal(result.status,0,result.stderr?.toString());
  const access=[];let units=[];
  forEachAnnexBNal(result.stdout,(nal,type)=>{
    if(type===9 && units.length){access.push(units);units=[];}
    units.push({nal:Buffer.from(nal),type});
  });
  if(units.length)access.push(units);
  assert.equal(access.length,24);
  const first=access[0];
  assert.ok(first.some(x=>x.type===5));
  const sps=first.find(x=>x.type===7).nal,pps=first.find(x=>x.type===8).nal;
  return {
    key:Buffer.concat(first.map(x=>x.nal)),sps,pps,
    legacyIdr:Buffer.concat(first.filter(x=>![7,8,9].includes(x.type)).map(x=>x.nal)),
    deltas:access.slice(1).map(a=>Buffer.concat(a.filter(x=>x.type!==9).map(x=>x.nal))),
  };
}
const red=makeGop("red"),blue=makeGop("blue");
const dist=new URL("../dist/",import.meta.url);
const src=new URL("../src/utils/",import.meta.url);
const server=createServer(async(req,res)=>{
  const path=new URL(req.url,"http://localhost").pathname;
  try {
    if (/^\/source\/[\w.-]+\.js$/.test(path)){
      res.setHeader("content-type","text/javascript");
      return res.end(await readFile(new URL(basename(path),src)));
    }
    if (!(path==="/" || /^\/assets\/[\w.-]+\.(css|js)$/.test(path)))return res.writeHead(404).end();
    res.setHeader("content-type",path==="/"?"text/html":path.endsWith(".css")?"text/css":"text/javascript");
    res.end(await readFile(new URL(path==="/"?"index.html":"assets/"+basename(path),dist)));
  }catch{res.writeHead(404).end();}
});
await new Promise(r=>server.listen(0,"127.0.0.1",r));
const origin="http://127.0.0.1:"+server.address().port;
const actualProxy = process.env.REAL_WEAK_PROXY === "1";
let browser, bridgeServer, deviceServer;
try{
  browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||undefined,args:["--autoplay-policy=no-user-gesture-required"]});
  const context=await browser.newContext({viewport:{width:1280,height:900}});
  const page=await context.newPage();
  page.setDefaultTimeout(15000);
  const calls={starts:[],socketUrls:[],resets:0,touch:0,stops:0,notices:[],audio:0,binary:0};
  const errors=[];
  page.on("pageerror",e=>errors.push(e.message));
  page.on("websocket",ws=>{
    if (actualProxy) calls.socketUrls.push(ws.url());
    ws.on("framereceived", ({payload})=>{
      if(typeof payload==="string"){
        try{const data=JSON.parse(payload);if(data.type==="weak_network_video_reset")calls.notices.push(data.requestKeyframe);}catch{}
      }else{
        calls.binary++;
        if(Buffer.from(payload).subarray(0,12).equals(Buffer.from("scrcpy_audio")))calls.audio++;
      }
    });
  });
  await page.addInitScript(()=>{
    sessionStorage.setItem("cloud-phone-api-session-key",btoa("0".repeat(32)));
  });
  const device={serial:"weak-fixture",displayName:"弱网安卓",state:"device",platform:"android",connected:true,model:"Fixture",sdkVersion:33};
  const prefix="/api/devices/weak-fixture/cast/";
  await page.route("**/*",async route=>{
    const {origin:target,pathname}=new URL(route.request().url());
    if(target!==origin)return route.abort();
    if(!pathname.startsWith("/api/"))return route.continue();
    if(pathname===prefix+"start"){
      const envelope=route.request().postDataJSON();
      calls.starts.push(await decryptPayload(envelope,new TextEncoder().encode("0".repeat(32))));
    }
    if(pathname===prefix+"stop")calls.stops++;
    const data={
      "/api/public/preferences":{preferences:{locale:"zh-CN"}},
      "/api/access":{role:"admin"},
      "/api/auth/session":{authenticated:true,passwordConfigured:true},
      "/api/devices":{devices:[device]},
      "/api/local-persistence":{runtimeState:{activeTab:"devices","cloud-phone.icon-helper.preference":"never"},settings:{},logs:[]},
      "/api/logs":{logs:[]},
      [prefix+"start"]:{success:true,startupLogs:[],sessionKey:"test-slot",wsPath:prefix+"ws?sessionKey=test-slot"},
      [prefix+"status"]:{success:true,startupLogs:[]},
      [prefix+"stop"]:{success:true},
    };
    await route.fulfill({json:data[pathname]||{success:true}});
  });
  let activeWs;
  let buffered=0;
  function attachProducer(ws, onMessage){
    activeWs=ws;
    let sent=false;
    onMessage(data=>{
      if(typeof data==="string")return;
      const b=Buffer.from(data);
      if(b[0]===17) calls.resets++;
      if(b[0]===2&&b.length===32) calls.touch++;
      if(b[0]===101&&!sent){
        sent=true;
        ws.send(Buffer.from("scrcpy_initial"));
        if(calls.starts.at(-1)?.weakNetworkLowLatency===true)ws.send(red.key);
        else {
          ws.send(red.sps); ws.send(red.pps);
          setTimeout(()=>{if(!actualProxy||ws.readyState===1)ws.send(red.legacyIdr);},350);
        }
      }
    });
  }
  if(actualProxy){
    // Same real server proxy and policy used in device-cast-ws.js. Only the
    // physical scrcpy stream and congestion gauge are deterministic fixtures.
    // Both sides use actual TCP/WebSocket connections to the local servers.
    const backend=new URL("../../../backend/node/",import.meta.url);
    const requireBackend=createRequire(new URL("package.json",backend));
    const {WebSocketServer}=requireBackend("ws");
    const {proxyWebSocket}=await import(new URL("src/services/scrcpy-cast/ws-scrcpy-ws-proxy.js",backend));
    const {shouldUseWeakNetworkVideo}=await import(new URL("src/services/scrcpy-cast/weak-network-video.js",backend));
    const {resolveCastServerOptions}=await import(new URL("src/services/scrcpy-cast/cast-options.js",backend));
    deviceServer=new WebSocketServer({host:"127.0.0.1",port:0});
    await once(deviceServer,"listening");
    deviceServer.on("connection",ws=>attachProducer(ws,cb=>ws.on("message",cb)));
    bridgeServer=new WebSocketServer({server});
    bridgeServer.on("connection",(front,request)=>{
      const optIn=new URL(request.url,origin).searchParams.get("weakNetworkLowLatency")==="1";
      const cast=calls.starts.at(-1);
      const castOptions={...resolveCastServerOptions(cast),castMode:cast.castMode};
      // Inject only the local backlog gauge, as the backend's deterministic
      // congestion test does; this is not a measured WAN/TCP latency.
      Object.defineProperty(front,"bufferedAmount",{get:()=>buffered});
      void proxyWebSocket(front,"ws://127.0.0.1:"+deviceServer.address().port+"/",{
        serial:device.serial,weakNetworkLowLatency:shouldUseWeakNetworkVideo({castOptions},optIn),
        videoBitRate:castOptions.videoBitRate,
      }).catch(error=>{errors.push("proxy fixture: "+error.message);});
    });
  }else{
    await page.routeWebSocket("**/api/devices/weak-fixture/cast/ws**",ws=>{calls.socketUrls.push(ws.url());attachProducer(ws,cb=>ws.onMessage(cb));});
  }
  async function enter(){
    await page.goto(origin);
    await page.locator(".device-card").first().waitFor();
    await page.locator(".device-card").first().click();
    await page.locator(".device-workspace").waitFor();
    try {
      await switchControl().waitFor();
    } catch (error) {
      console.error("Fixture workspace:", (await page.locator(".device-workspace").innerText()).slice(0,2200));
      console.error("Switch nodes:", await page.locator('[role="switch"]').evaluateAll(nodes=>nodes.map(n=>n.outerHTML.slice(0,500))));
      if(process.env.SHOT_DIR){
        await mkdir(process.env.SHOT_DIR,{recursive:true});
        await page.screenshot({path:process.env.SHOT_DIR+"/weak-network-entry-failed.png"});
      }
      throw error;
    }
  }
  const switchControl=()=>page.locator(".mirror-setting-row").filter({hasText:"弱网低延迟模式"}).getByRole("switch");
  async function waitColor(index){
    await page.waitForFunction(index=>{
      const c=document.querySelector("canvas.device-cast-viewport__canvas");
      if(!c || c.width!==96 || c.height!==160)return false;
      const p=c.getContext("2d").getImageData(48,80,1,1).data;
      return p[index]>170 && p[(index+1)%3]<90 && p[(index+2)%3]<90;
    },index);
  }
  async function start(){
    await page.getByRole("button",{name:"开始投屏",exact:true}).click();
    await waitColor(0);
  }
  async function stop(){
    await page.getByRole("button",{name:"取消投屏",exact:true}).click();
    await page.getByRole("button",{name:"开始投屏",exact:true}).waitFor();
  }

  await enter();
  assert.equal(await switchControl().getAttribute("aria-checked"),"false");
  await start();
  assert.equal(Object.hasOwn(calls.starts[0],"weakNetworkLowLatency"),false);
  assert.equal(new URL(calls.socketUrls[0]).searchParams.has("weakNetworkLowLatency"),false);
  const legacyRequests=calls.resets;
  // OFF must forward the same legacy delta at a backlog below 2 MiB.
  // In the intercepted fixture, verify even an unexpected reset text is ignored.
  const legacyBinary=calls.binary;
  if(actualProxy)buffered=300_000;
  else activeWs.send(JSON.stringify({type:"weak_network_video_reset",requestKeyframe:true}));
  activeWs.send(red.deltas[0]);
  await delay(300);
  if(actualProxy){assert.ok(calls.binary>legacyBinary);assert.deepEqual(calls.notices,[]);buffered=0;}
  assert.equal(calls.resets,legacyRequests);
  await waitColor(0);
  await stop();

  await switchControl().click();
  assert.equal(await switchControl().getAttribute("aria-checked"),"true");
  await enter(); // explicit setting survives reload for this origin/device
  assert.equal(await switchControl().getAttribute("aria-checked"),"true");
  if(process.env.SHOT_DIR){
    await mkdir(process.env.SHOT_DIR,{recursive:true});
    await page.screenshot({path:process.env.SHOT_DIR+(actualProxy?"/proxy-weak-network-switch.png":"/chromium-weak-network-switch.png")});
  }
  await start();
  assert.equal(calls.starts.at(-1).weakNetworkLowLatency,true);
  assert.equal(Object.hasOwn(calls.starts.at(-1).mirror.video,"weakNetworkLowLatency"),false);
  const url=new URL(calls.socketUrls.at(-1));
  assert.deepEqual(url.searchParams.getAll("weakNetworkLowLatency"),["1"]);
  assert.equal(url.searchParams.get("sessionKey"),"test-slot");
  const before=calls.resets;
  // Simulate a stalled relay: after an explicit recovery boundary, dependent
  // frames are not allowed to advance the old decoder. Audio and control retain
  // their own paths. Then supply a fresh independently decodable blue IDR.
  const noticesBefore=calls.notices.length;
  let drainedAt=0;
  if(actualProxy){
    buffered=300_000;
    activeWs.send(red.deltas[0]);
    activeWs.send(red.deltas[1]);
    await delay(250);
    assert.equal(calls.resets,before,"do not reset while admitted bytes remain congested");
    drainedAt=performance.now();
    buffered=0; // actual proxy must autonomously request the new IDR
  }else activeWs.send(JSON.stringify({type:"weak_network_video_reset",requestKeyframe:true}));
  for(let i=0;i<40 && calls.resets===before;i++)await delay(50);
  assert.equal(calls.resets,before+1);
  const resetDelayMs=drainedAt ? Math.round(performance.now()-drainedAt) : null;
  activeWs.send(blue.deltas[0]);
  activeWs.send(Buffer.concat([Buffer.from("scrcpy_audio"),Buffer.alloc(1920)]));
  await delay(350);
  await waitColor(0);
  let touchBefore=calls.touch;
  await page.locator("canvas.device-cast-viewport__canvas").click({position:{x:40,y:70}});
  for(let i=0;i<20&&calls.touch===touchBefore;i++)await delay(50);
  assert.ok(calls.touch>touchBefore,"control still reaches WS while waiting for fresh IDR");
  if(!actualProxy)activeWs.send(JSON.stringify({type:"weak_network_video_reset",requestKeyframe:false}));
  const freshAt=performance.now();
  activeWs.send(blue.key); // real proxy emits boundary false itself before forwarding

  await waitColor(2);
  const freshRenderMs=Math.round(performance.now()-freshAt);
  await delay(300);
  assert.equal(calls.resets,before+1,"proxy boundary false must not request another keyframe");
  if(actualProxy){
    assert.deepEqual(calls.notices.slice(noticesBefore),[true,false]);
    const audioBefore=calls.audio;
    activeWs.send(Buffer.concat([Buffer.from("scrcpy_audio"),Buffer.alloc(1920)]));
    for(let i=0;i<30&&calls.audio===audioBefore;i++)await delay(50);
    assert.ok(calls.audio>audioBefore,"PCM resumes after video backlog recovery");
    console.log("PASS production UI through real Node proxy and real WS producer; injected local congestion, autonomous true/false recovery boundaries, control 17, touch, and PCM recovery.",
      JSON.stringify({localGaugeDrainToResetMs:resetDelayMs,freshIdrToVisibleFrameMs:freshRenderMs,notices:calls.notices.slice(noticesBefore),resetMessages:calls.resets-before}));
  }
  if(process.env.SHOT_DIR){
    await mkdir(process.env.SHOT_DIR,{recursive:true});
    await page.screenshot({path:process.env.SHOT_DIR+(actualProxy?"/proxy-weak-network-recovered.png":"/chromium-weak-network-recovered.png")});
  }
  await stop();
  // Uncheck and reload proves default legacy mode can be restored.
  await switchControl().click();
  await enter();
  assert.equal(await switchControl().getAttribute("aria-checked"),"false");

  // Real WebCodecs queue test, using source module in an isolated canvas.
  // Synchronously submit many genuine contiguous red deltas, not a fake decoder
  // or fabricated queue size. After the reset only a blue IDR may paint.
  const stats=await page.evaluate(async({redKey,redDeltas,blueKey,preview})=>{
    const {WeakNetworkH264Decoder}=await import("/source/weak-network-h264-decoder.js");
    const canvas=document.createElement("canvas");canvas.width=96;canvas.height=160;
    const ctx=canvas.getContext("2d"); let requests=0;
    const decoder=new WeakNetworkH264Decoder({
      output:frame=>{ctx.drawImage(frame,0,0);frame.close();},
      discardOutput(){},requestKeyframe(){requests++},report(){},
    });
    const wait=async pred=>{const end=performance.now()+8000;while(!pred()){if(performance.now()>end)throw Error("real decoder timed out");await new Promise(r=>setTimeout(r,10));}};
    const pixel=i=>ctx.getImageData(48,80,1,1).data[i];
    try {
      decoder.pushFrame(Uint8Array.from(redKey));
      await wait(()=>pixel(0)>170);
      for(const unit of redDeltas) {
        decoder.pushFrame(Uint8Array.from(unit));
        if(decoder.stats.resyncs>0)break;
      }
      if(decoder.stats.discardedDecodeQueue<1||!decoder.waiting)throw Error("genuine decoder queue never crossed threshold");
      decoder.pushFrame(Uint8Array.from(preview));
      if(decoder.stats.discardedDeltas<1)throw Error("dependent delta was not discarded");
      decoder.proxyReset(false);
      decoder.pushFrame(Uint8Array.from(blueKey));
      await wait(()=>pixel(2)>170);
      return {...decoder.stats,requests};
    }finally{decoder.destroy();}
  },{redKey:[...red.key],redDeltas:red.deltas.map(x=>[...x]),blueKey:[...blue.key],preview:[...blue.deltas[0]]});
  assert.ok(stats.maxDecodeQueue>=4 && stats.discardedDecodeQueue>0 && stats.resyncs>=2 && stats.requests===1,JSON.stringify(stats));
  assert.deepEqual(errors.filter(e=>!/^(?:SessionExpiredError: )?缺少会话加密密钥，请重新登录。$/.test(e)),[]);
  console.log("PASS real production Web mirror UI OFF→ON→OFF, encrypted payload, shared-session WS query, delayed proxy reset, fresh IDR, control and audio multiplexed.");
  console.log("PASS native Chromium WebCodecs H.264 backpressure + fresh blue IDR:",JSON.stringify(stats));
  await context.close();
}finally{
  await browser?.close();
  for(const wsServer of [bridgeServer,deviceServer]){
    if(!wsServer)continue;
    for(const socket of wsServer.clients)socket.terminate();
    await new Promise(r=>wsServer.close(r));
  }
  await new Promise(r=>server.close(r));
}
