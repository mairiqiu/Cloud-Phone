// Disposable loopback-only TLS/WSS fixture. The AVC samples encode a generated
// solid lime 64x64 frame, not a screenshot or a recording. No ADB is used.
const fs = require('node:fs');
const https = require('node:https');
const {WebSocketServer} = require('ws');
const json = (res, status, obj) => {
  res.writeHead(status, {'Content-Type':'application/json'});
  res.end(JSON.stringify(obj));
};
const prefix='/api/devices/mirror-fixture/cast/';
const server=https.createServer({key:fs.readFileSync(process.argv[2]),cert:fs.readFileSync(process.argv[3])},(req,res)=>{
  if (req.url === '/api/devices') {
    return json(res,200,{success:true,devices:[{
      serial:'mirror-fixture',state:'device',connected:true,product:'Test device',
      model:'Test handset',device:'fixture',manufacturer:'Cloud-Phone test',
      androidVersion:'11',sdkVersion:'30',displayName:'Test pattern',wireless:false,platform:'android'
    }]});
  }
  if (req.url === '/api/auth/session') {
    return json(res,200,{authenticated:true,passwordConfigured:true});
  }
  if(req.url === '/api/ping' || ['start','status','stop'].some(x=>req.url===prefix+x)) {
    req.resume(); return json(res,200,{success:true,startupLogs:[]});
  }
  return json(res,404,{success:false});
});
const wsServer = new WebSocketServer({server,path:prefix+'ws',maxPayload:8192,perMessageDeflate:false});
const nals=['AAAAAWdCwArcQmwEQAAAAwBAAAAEI8SJ4A==','AAAAAWjOD8g=','AAAAAWWIhDoRigACBlHAAEJWOAAIY8nJyddddddddddddeA='].map(x=>Buffer.from(x,'base64'));
wsServer.on('connection',ws=>{
  let timer;
  ws.once('message',(data,binary)=>{
    if(!binary || data[0]!==101) { ws.close(1002,'missing stream settings'); return; }
    ws.send(Buffer.from('scrcpy_initial'));
    const frame=()=>{ for(const nal of nals) ws.send(nal); };
    frame(); timer=setInterval(frame,100);
  });
  ws.on('close',()=>clearInterval(timer)); ws.on('error',()=>clearInterval(timer));
});
server.listen(19444,'127.0.0.1');
