// Actual Chromium WebCodecs (no synthetic decoder). ffmpeg builds independent
// Annex-B GOPs. The production Web bundle uses a delayed fixture WS; a second
// direct player test creates genuine decoder backpressure in a single JS task.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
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
let browser;
try{
  browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||undefined,args:["--autoplay-policy=no-user-gesture-required"]});
  const context=await browser.newContext({viewport:{width:1280,height:900}});
  const page=await context.newPage();
  page.setDefaultTimeout(15000);
  const calls={starts:[],socketUrls:[],resets:0,touch:0,stops:0};
  const errors=[];
  page.on("pageerror",e=>errors.push(e.message));
  page.on("websocket",ws=>calls.socketUrls.push(ws.url()));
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
  await page.routeWebSocket("**/api/devices/weak-fixture/cast/ws**",ws=>{
    activeWs=ws;
    let sent=false;
    ws.onMessage(data=>{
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
          setTimeout(()=>ws.send(red.legacyIdr),350);
        }
      }
    });
  });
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
  // Legacy path sees no behavioral change: a proxy text signal is ignored.
  activeWs.send(JSON.stringify({type:"weak_network_video_reset",requestKeyframe:true}));
  activeWs.send(red.deltas[0]);
  await delay(300);
  assert.equal(calls.resets,legacyRequests);
  await waitColor(0);
  await stop();

  await switchControl().click();
  assert.equal(await switchControl().getAttribute("aria-checked"),"true");
  await enter(); // explicit setting survives reload for this origin/device
  assert.equal(await switchControl().getAttribute("aria-checked"),"true");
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
  activeWs.send(JSON.stringify({type:"weak_network_video_reset",requestKeyframe:true}));
  for(let i=0;i<40 && calls.resets===before;i++)await delay(50);
  assert.equal(calls.resets,before+1);
  activeWs.send(blue.deltas[0]);
  activeWs.send(Buffer.concat([Buffer.from("scrcpy_audio"),Buffer.alloc(1920)]));
  await delay(350);
  await waitColor(0);
  let touchBefore=calls.touch;
  await page.locator("canvas.device-cast-viewport__canvas").click({position:{x:40,y:70}});
  for(let i=0;i<20&&calls.touch===touchBefore;i++)await delay(50);
  assert.ok(calls.touch>touchBefore,"control still reaches WS while waiting for fresh IDR");
  activeWs.send(JSON.stringify({type:"weak_network_video_reset",requestKeyframe:false}));
  activeWs.send(blue.key);
  await waitColor(2);
  await delay(300);
  assert.equal(calls.resets,before+1,"proxy boundary false must not request another keyframe");
  if(process.env.SHOT_DIR){
    await mkdir(process.env.SHOT_DIR,{recursive:true});
    await page.screenshot({path:process.env.SHOT_DIR+"/chromium-weak-network-recovered.png"});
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
  await new Promise(r=>server.close(r));
}
