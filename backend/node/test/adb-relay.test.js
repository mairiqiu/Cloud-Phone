import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import http from "node:http";
import https from "node:https";
import { once } from "node:events";
import { execFile,spawn } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WebSocket, WebSocketServer } from "ws";

const tmp = await fs.mkdtemp(path.join(os.tmpdir(),"cp-adb-relay-"));
process.env.CLOUD_PHONE_DATA_DIR = tmp;
const { createAdbRelay,isTrustedRelayHttps } = await import("../src/services/adb-relay.js");
const { removeSession,onSessionRevoked } = await import("../src/services/session-store.js");
const exec = promisify(execFile);
const serial = "allowed:5555";
const other = "different:5555";
function packet(s) { const text=Buffer.from(s); return Buffer.concat([Buffer.from(text.length.toString(16).padStart(4,"0")),text]); }
function reply(s) { return Buffer.concat([Buffer.from("OKAY"),packet(s)]); }
function uint32(n) { const b=Buffer.alloc(4); b.writeUInt32LE(n);return b; }

async function listen(server) {
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  return server.address().port;
}
async function fixture({ttl=60_000,maxConnections=8,delayList=0,verifySession=null}={}) {
  const commands=[], upstreamSockets=new Set();
  const users=new Set(["browser","cli"]);
  let id="42", fingerprint="1234567890abcdef", contents=Buffer.from("fake contents");
  let denyControl=false;
  const upstream=net.createServer(socket => {
    upstreamSockets.add(socket);
    socket.on("close",()=>upstreamSockets.delete(socket));
    socket.on("error",()=>{});
    let pending=Buffer.alloc(0), selected=false, mode="smart", writing=[];
    socket.on("data",bytes=>{
      pending=Buffer.concat([pending,bytes]);
      while(pending.length) {
        if(mode==="sync"){
          if(pending.length<8)return;
          const op=pending.subarray(0,4).toString(),n=pending.readUInt32LE(4);
          if(op==="DONE"||op==="QUIT"){
            pending=pending.subarray(8);
            if(op==="QUIT")return socket.end();
            contents=Buffer.concat(writing);writing=[];
            socket.write(Buffer.concat([Buffer.from("OKAY"),uint32(0)]));continue;
          }
          if(n>65536||pending.length<8+n)return;
          const data=pending.subarray(8,8+n);pending=pending.subarray(8+n);
          if(op==="STAT"){
            const result=Buffer.concat([Buffer.from("STAT"),uint32(0o100644),uint32(contents.length),uint32(123)]);
            socket.write(result);
          }else if(op==="SEND"){writing=[];}
          else if(op==="DATA"){writing.push(data);}
          else if(op==="RECV"){socket.write(Buffer.concat([Buffer.from("DATA"),uint32(contents.length),contents,Buffer.from("DONE"),uint32(0)]));}
          else throw new Error("unexpected sync opcode: "+op);
          continue;
        }
        if(mode==="raw"){socket.write(pending);pending=Buffer.alloc(0);return;}
        if(pending.length<4)return;
        const n=parseInt(pending.subarray(0,4).toString(),16);
        if(pending.length<n+4)return;
        const cmd=pending.subarray(4,n+4).toString();pending=pending.subarray(n+4);
        commands.push(cmd);
        if(cmd==="host:version")return socket.end(reply("0029"));
        if(cmd==="host:devices-l")return setTimeout(()=>socket.end(reply(`${serial}\tdevice transport_id:${id}\n${other}\tdevice transport_id:99\n`)),delayList);
        if(cmd===`host:transport-id:${id}`&&!selected){selected=true;socket.write("OKAY");continue;}
        if(selected&&cmd==="shell:settings get secure android_id")return socket.end("OKAY"+fingerprint+"\n");
        if(selected&&cmd==="shell:echo hello")return socket.end("OKAYhello\n");
        if(selected&&cmd==="shell:cat"){mode="raw";socket.write("OKAY");continue;}
        if(selected&&cmd==="sync:"){mode="sync";socket.write("OKAY");continue;}
        socket.end("FAIL"+packet("unexpected command").toString());return;
      }
    });
  });
  const upstreamPort=await listen(upstream);
  const relay=createAdbRelay({connect:()=>net.createConnection({host:"127.0.0.1",port:upstreamPort}),
    session:verifySession??(async token=>users.has(token)?{token}:null),control:()=>{if(denyControl)throw Error("lease lost");},log:()=>{},ttl,maxConnections});
  const server=http.createServer();
  const wss=new WebSocketServer({noServer:true,maxPayload:65536});
  server.on("upgrade",async(req,socket,head)=>{
    const url=new URL(req.url,"http://127.0.0.1");
    const admission=await relay.admit(url.searchParams.get("serial"),req.headers.authorization);
    if(admission.code)return socket.end(`HTTP/1.1 ${admission.code} Denied\r\n\r\n`);
    wss.handleUpgrade(req,socket,head,ws=>relay.handle(ws,admission));
  });
  const port=await listen(server);
  async function ws(device=serial,token="cli"){
    const connection=new WebSocket(`ws://127.0.0.1:${port}/api/adb-relay/ws?serial=${encodeURIComponent(device)}`,{headers:{Authorization:token}});
    await once(connection,"open");
    return connection;
  }
  function message(connection){return once(connection,"message").then(([data])=>data);}
  async function request(connection,cmd) {
    const response=message(connection);
    connection.send(packet(cmd));
    return response;
  }
  function cleanup(){
    relay.disable(serial);
    for(const socket of upstreamSockets)socket.destroy();
    for(const socket of wss.clients)socket.terminate();
    wss.close();server.close();upstream.close();
  }
  return {relay,commands,users,ws,message,request,cleanup,setId:x=>id=x,setFingerprint:x=>fingerprint=x,
    loseControl:()=>denyControl=true,contents:()=>contents};
}

test("default off; one virtual device and exact pinned selection only",async t=>{
  const f=await fixture();t.after(f.cleanup);
  assert.equal(f.relay.status(serial).enabled,false);
  assert.equal((await f.relay.admit(serial,"cli")).code,403);
  await f.relay.enable(serial,"browser");
  assert.equal((await f.relay.admit(other,"cli")).code,403);
  assert.equal((await f.relay.admit(serial,"bad")).code,403);
  const ws=await f.ws();
  assert.equal((await f.request(ws,"host:devices-l")).toString(),reply(`${serial}\tdevice transport_id:1\n`).toString());
  const denied=await f.ws();
  assert.match((await f.request(denied,`host:transport:${other}`)).toString(),/^FAIL/);
  assert.ok(!f.commands.includes(`host:transport:${other}`));
  const kill=await f.ws();
  assert.match((await f.request(kill,"host:kill")).toString(),/^FAIL/);
  assert.ok(!f.commands.includes("host:kill"));
  const selected=await f.ws();
  assert.equal((await f.request(selected,`host:transport:${serial}`)).toString(),"OKAY");
  assert.match((await f.request(selected,"host:kill")).toString(),/^FAIL/);
  assert.ok(!f.commands.includes("host:kill"));
  for (const command of ["host:transport-id:99","host:connect:example.invalid:5555","host:pair:example.invalid:1234","host:disconnect:",`host-serial:${other}:features`]) {
    const bad=await f.ws();
    assert.match((await f.request(bad,command)).toString(),/^FAIL/);
    assert.ok(!f.commands.includes(command));
  }
  for (const command of ["reverse:forward:tcp:1234;tcp:2345","tcpip:5555","reboot:","host:forward:tcp:1;tcp:2"]) {
    const bad=await f.ws();
    assert.equal((await f.request(bad,`host:transport:${serial}`)).toString(),"OKAY");
    assert.match((await f.request(bad,command)).toString(),/^FAIL/);
    assert.ok(!f.commands.includes(command));
  }
});
test("binary stream fragmented and pipelined, explicit disable closes sockets",async t=>{
  const f=await fixture();t.after(f.cleanup);await f.relay.enable(serial,"browser");
  const ws=await f.ws();
  const response=f.message(ws);
  const p=packet(`host:transport:${serial}`);
  ws.send(p.subarray(0,2));ws.send(p.subarray(2));
  assert.equal((await response).toString(),"OKAY");
  assert.equal((await f.request(ws,"shell:cat")).toString(),"OKAY");
  const data=Buffer.from([0,255,1,234,0]);
  const echo=f.message(ws);ws.send(data);assert.deepEqual(await echo,data);
  const closed=once(ws,"close");f.relay.disable(serial);await closed;
  assert.equal(f.relay.status(serial).activeConnections,0);
  assert.ok(!f.commands.includes("host:kill"));
});
test("identity change and transport-id change reject even same serial",async t=>{
  const f=await fixture();t.after(f.cleanup);await f.relay.enable(serial,"browser");
  const ws=await f.ws();
  assert.equal((await f.request(ws,`host:transport:${serial}`)).toString(),"OKAY");
  f.setFingerprint("2234567890abcdef");
  assert.match((await f.request(ws,"shell:echo hello")).toString(),/^FAIL/);
  assert.ok(!f.commands.includes("shell:echo hello"));
  await f.relay.enable(serial,"browser");f.setId("43");
  const ws2=await f.ws();
  assert.match((await f.request(ws2,`host:transport:${serial}`)).toString(),/^FAIL/);
});
test("client/owner revocation, control lease and TTL close streams",async t=>{
  const f=await fixture({ttl:1200,maxConnections:1});t.after(f.cleanup);await f.relay.enable(serial,"browser");
  const ws=await f.ws();assert.equal((await f.relay.admit(serial,"cli")).code,429);
  const closed=once(ws,"close");f.relay.revoke("cli");await closed;assert.equal(f.relay.status(serial).enabled,true);
  const ws2=await f.ws();const closed2=once(ws2,"close");f.relay.revoke("browser");await closed2;
  assert.equal(f.relay.status(serial).enabled,false);
  await f.relay.enable(serial,"browser");const ws3=await f.ws();const closed3=once(ws3,"close");f.loseControl();await closed3;
  assert.equal(f.relay.status(serial).enabled,false);
});

const nativeAdb=process.env.CLOUD_PHONE_TEST_ADB;
test("native adb devices, explicit shell and sync push/pull over WSS", {skip:!nativeAdb}, async t=>{
  const f=await fixture();t.after(f.cleanup);await f.relay.enable(serial,"browser");
  const sockets=new Set();
  const bridge=net.createServer(async socket=>{
    sockets.add(socket);socket.pause();socket.on("error",()=>{});
    try{
      const ws=await f.ws();
      socket.on("data",data=>{ for(let offset=0;offset<data.length;offset+=65536)ws.send(data.subarray(offset,offset+65536)); });
      socket.on("close",()=>{sockets.delete(socket);ws.terminate();});
      ws.on("message",data=>socket.write(data));
      ws.on("close",()=>socket.end());
      ws.on("error",()=>socket.destroy());
      socket.resume();
    }catch{socket.destroy();}
  });
  const port=await listen(bridge);
  t.after(()=>{for(const s of sockets)s.destroy();bridge.close();});
  const adb=async (...args)=>exec(nativeAdb,["-H","127.0.0.1","-P",String(port),...args],{timeout:10000});
  const devices=await adb("devices","-l");
  assert.match(devices.stdout,/allowed:5555/);assert.doesNotMatch(devices.stdout,/different:5555/);
  assert.equal((await adb("-s",serial,"shell","echo","hello")).stdout.trim(),"hello");
  const source=path.join(tmp,"push.bin"),dest=path.join(tmp,"pull.bin");
  const contents=Buffer.from([1,2,3,4,0,9,255]);
  await fs.writeFile(source,contents);
  await adb("-s",serial,"push",source,"/data/local/tmp/mock.bin");
  assert.deepEqual(f.contents(),contents);
  await adb("-s",serial,"pull","/data/local/tmp/mock.bin",dest);
  assert.deepEqual(await fs.readFile(dest),contents);
  assert.ok(!f.commands.includes("host:kill"));
});

test("real HTTP/WS routing denies guests and viewers, requires encrypted admin mutation",async t=>{
  const { createApp }=await import("../src/app.js");
  const { setupDeviceWebSocket }=await import("../src/ws/device-websocket-server.js");
  const { changePassword }=await import("../src/services/auth-service.js");
  const { createShareToken }=await import("../src/services/share-tokens.js");
  const { encryptPayload,decryptPayload }=await import("../src/utils/api-crypto.js");
  const { session }=await changePassword("admin","isolated-test-password");
  const adminCookie=`cloud_phone_session=${session.token}`;
  const shareCookie=`cloud_phone_share=${createShareToken().token}`;
  const server=createApp({relayDevices:async()=>({devices:[
    {serial,platform:"android",connected:true,displayName:"Allowed Mock",transportId:"must-not-leak",fingerprint:"must-not-leak"},
    {serial:"ios",platform:"ios",connected:true},
  ]})});setupDeviceWebSocket(server);
  const port=await listen(server);
  t.after(()=>server.close());
  const url=`http://127.0.0.1:${port}/api/devices/${encodeURIComponent(serial)}/adb-relay`;
  assert.equal((await fetch(url)).status,401);
  assert.equal((await fetch(url,{headers:{Cookie:shareCookie}})).status,403);
  assert.equal((await fetch(url,{method:"POST",headers:{Cookie:shareCookie}})).status,403);
  assert.equal((await fetch(url,{headers:{Cookie:adminCookie}})).status,403);
  const httpsHeader={"X-Forwarded-Proto":"https"};
  const result=await fetch(url,{headers:{Cookie:adminCookie,...httpsHeader}});
  assert.equal(result.status,200);
  assert.equal(decryptPayload(await result.json(),session.encryptionKey).enabled,false);
  const discovery=`http://127.0.0.1:${port}/api/adb-relay/devices`;
  assert.equal((await fetch(discovery,{headers:httpsHeader})).status,401);
  assert.equal((await fetch(discovery,{headers:{Cookie:shareCookie,...httpsHeader}})).status,403);
  assert.equal((await fetch(discovery,{headers:{Cookie:adminCookie}})).status,403);
  const list=await fetch(discovery,{headers:{Cookie:adminCookie,...httpsHeader}});
  assert.equal(list.headers.get("cache-control"),"no-store");
  const listBody=await list.json();
  assert.ok(listBody.success && listBody.expiresAt>Date.now());
  assert.deepEqual(listBody.devices,[{serial,name:"Allowed Mock",connected:true,enabled:false,expiresAt:null}]);
  const noCSRF=await fetch(url,{method:"POST",headers:{Cookie:adminCookie,...httpsHeader}});
  assert.equal(noCSRF.status,403);
  const fakeCSRF=await fetch(url,{method:"POST",headers:{Cookie:adminCookie,...httpsHeader,"Content-Type":"application/json","X-Encrypted-Request":"1"},body:"{}"});
  assert.equal(fakeCSRF.status,403);
  const valid=await fetch(url,{method:"DELETE",headers:{Cookie:adminCookie,...httpsHeader,"Content-Type":"application/json","X-Encrypted-Request":"1"},
    body:JSON.stringify(encryptPayload({},session.encryptionKey))});
  assert.equal(valid.status,200);
  async function rejectedWs(cookie,expected){
    const ws=new WebSocket(`ws://127.0.0.1:${port}/api/adb-relay/ws?serial=${encodeURIComponent(serial)}`,{headers:{...httpsHeader,...(cookie?{Cookie:cookie}:{})}});
    const error=await once(ws,"error");
    assert.match(error[0].message,new RegExp(String(expected)));
  }
  await rejectedWs(null,401);
  await rejectedWs(shareCookie,403);
  await rejectedWs(adminCookie,403); // Admin but no grant.
  removeSession(session.token);
  await rejectedWs(adminCookie,401);
});

test("disabling a pending authorization cannot resurrect the grant",async t=>{
  const f=await fixture({delayList:100});t.after(f.cleanup);
  const opening=f.relay.enable(serial,"browser");
  const rejected=assert.rejects(opening);
  await new Promise(resolve=>setTimeout(resolve,20));
  f.relay.disable(serial);
  await rejected;
  assert.equal(f.relay.status(serial).enabled,false);
});
test("TLS transport is mandatory, forwarded HTTPS trusted only from loopback",()=>{
  assert.equal(isTrustedRelayHttps({socket:{remoteAddress:"192.168.1.2"},headers:{"x-forwarded-proto":"https"}}),false);
  assert.equal(isTrustedRelayHttps({socket:{remoteAddress:"127.0.0.1"},headers:{"x-forwarded-proto":"http"}}),false);
  assert.equal(isTrustedRelayHttps({socket:{remoteAddress:"127.0.0.1"},headers:{"x-forwarded-proto":"https"}}),true);
  assert.equal(isTrustedRelayHttps({socket:{remoteAddress:"192.168.1.2",encrypted:true}}),true);
});

const goCli=process.env.CLOUD_PHONE_TEST_RELAY_CLI;
test("real Go login through HTTPS frontend + native adb shell and sync + admin revoke", {skip:!goCli||!nativeAdb}, async t=>{
  const { createApp }=await import("../src/app.js");
  const { setupDeviceWebSocket }=await import("../src/ws/device-websocket-server.js");
  const { loginWithPassword }=await import("../src/services/auth-service.js");
  const { requireApiSession }=await import("../src/middleware/api-auth.js");
  const { encryptPayload,decryptPayload }=await import("../src/utils/api-crypto.js");
  const { attachApiWebSocketProxy }=await import("../../../frontend/web/ws-proxy.mjs");
  const f=await fixture({verifySession:requireApiSession});t.after(f.cleanup);
  const unsubscribe=onSessionRevoked(token=>f.relay.revoke(token));t.after(unsubscribe);
  const browser=(await loginWithPassword("isolated-test-password")).session;
  assert.ok(browser?.token);
  const backend=createApp({relay:f.relay});setupDeviceWebSocket(backend,{relay:f.relay});
  const backendPort=await listen(backend);t.after(()=>backend.close());
  const cert=path.join(tmp,"relay-cert.pem"),key=path.join(tmp,"relay-key.pem");
  await exec("openssl",["req","-x509","-newkey","rsa:2048","-nodes","-keyout",key,"-out",cert,"-days","1",
    "-subj","/CN=localhost","-addext","subjectAltName=IP:127.0.0.1"]);
  const frontend=https.createServer({key:await fs.readFile(key),cert:await fs.readFile(cert)},(req,res)=>{
    const proxy=http.request({hostname:"127.0.0.1",port:backendPort,path:req.url,method:req.method,
      headers:{...req.headers,host:`127.0.0.1:${backendPort}`,"x-forwarded-proto":"https"}},upstream=>{
      res.writeHead(upstream.statusCode,upstream.headers);upstream.pipe(res);
    });
    proxy.on("error",()=>res.destroy());req.pipe(proxy);
  });
  const frontendPort=await listen(frontend);t.after(()=>frontend.close());
  attachApiWebSocketProxy(frontend,{backendOrigin:`http://127.0.0.1:${backendPort}`,frontendPort,frontendHttps:true});
  const url=`https://127.0.0.1:${frontendPort}`;
  const ca=await fs.readFile(cert);
  const apiPath=`/api/devices/${encodeURIComponent(serial)}/adb-relay`;
  const mutate=method=>new Promise((resolve,reject)=>{
    const body=JSON.stringify(encryptPayload({},browser.encryptionKey));
    const req=https.request(url+apiPath,{method,ca,headers:{Cookie:`cloud_phone_session=${browser.token}`,
      "Content-Type":"application/json","X-Encrypted-Request":"1","Content-Length":Buffer.byteLength(body)}},res=>{
      let chunks=[];res.on("data",c=>chunks.push(c));res.on("end",()=>{try{resolve({status:res.statusCode,body:decryptPayload(JSON.parse(Buffer.concat(chunks)),browser.encryptionKey)});}catch(e){reject(new Error("mutation HTTP "+res.statusCode+" bytes="+Buffer.concat(chunks).length+" "+e.message));}});
    });
    req.on("error",reject);req.end(body);
  });
  const enabled=await mutate("POST");assert.equal(enabled.status,200);assert.equal(enabled.body.enabled,true);
  // Reserve and release a test-only local port before launching CLI. Nothing
  // touches host ADB server or uses an external network.
  const reserve=net.createServer();const localPort=await listen(reserve);await new Promise(resolve=>reserve.close(resolve));
  const cli=spawn(goCli,["connect","--url",url,"--device",serial,"--port",String(localPort),"--ca-file",cert],
    {env:{...process.env,CLOUD_PHONE_PASSWORD:"isolated-test-password"},stdio:["ignore","pipe","pipe"]});
  let output="";
  cli.stdout.on("data",chunk=>output+=chunk);cli.stderr.on("data",chunk=>output+=chunk);
  t.after(()=>{if(cli.exitCode===null)cli.kill();});
  async function waitForLocal(){
    for(let i=0;i<100;i++){
      if(cli.exitCode!==null)throw Error("CLI exited: "+output);
      if(await new Promise(resolve=>{const s=net.createConnection({host:"127.0.0.1",port:localPort});s.once("connect",()=>{s.destroy();resolve(true);});s.once("error",()=>resolve(false));}))return;
      await new Promise(r=>setTimeout(r,50));
    }
    throw Error("CLI did not listen: "+output);
  }
  await waitForLocal();
  const adb=async(...args)=>exec(nativeAdb,["-H","127.0.0.1","-P",String(localPort),...args],{timeout:10000});
  assert.match((await adb("devices","-l")).stdout,/allowed:5555/);
  assert.equal((await adb("-s",serial,"shell","echo","hello")).stdout.trim(),"hello");
  const source=path.join(tmp,"go-push.bin"),dest=path.join(tmp,"go-pull.bin"),contents=Buffer.from([0,6,4,255,99]);
  await fs.writeFile(source,contents);
  await adb("-s",serial,"push",source,"/data/local/tmp/mock.bin");
  await adb("-s",serial,"pull","/data/local/tmp/mock.bin",dest);
  assert.deepEqual(await fs.readFile(dest),contents);
  const shell=spawn(nativeAdb,["-H","127.0.0.1","-P",String(localPort),"-s",serial,"shell","cat"],{stdio:["pipe","pipe","pipe"]});
  t.after(()=>{if(shell.exitCode===null)shell.kill();});
  const echoed=once(shell.stdout,"data");shell.stdin.write("revocation-echo\n");
  assert.match((await echoed)[0].toString(),/revocation-echo/);
  const shellExit=once(shell,"exit");
  const disabled=await mutate("DELETE");assert.equal(disabled.status,200);assert.equal(disabled.body.enabled,false);
  await shellExit;
  assert.equal(f.relay.status(serial).activeConnections,0);
  await assert.rejects(adb("devices"));
  assert.ok(!f.commands.includes("host:kill"));
});
