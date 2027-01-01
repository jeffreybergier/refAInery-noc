// Run explicitly with the sibling MESS checkout. No production credentials or services.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { listenForFloor } from '../source/floor-hub.js';
import { listenForWebListeners } from '../source/web.js';
import { createPatStore } from '../source/pats.js';

function fullImage() {
  const jpeg = execFileSync('magick',['-size','32x64','xc:blue','JPEG:-']);
  // Valid, ignorable APP15 segments exercise the limit without a huge pixel allocation.
  const data = Buffer.alloc(8388608);
  jpeg.copy(data,0,0,2);
  let pos = 2, remaining = data.length - jpeg.length;
  while (remaining) {
    const n = remaining <= 65536 ? remaining : Math.min(65536, remaining-4);
    data.writeUInt16BE(0xffef,pos); data.writeUInt16BE(n-2,pos+2);
    pos += n; remaining -= n;
  }
  jpeg.copy(data,pos,2);
  return data;
}

// @relation(RF-SYST-MATRIX-003, scope=range_start, role=Test)
test('disk → CLI → NOC → MESS → Matrix, media retrieval and restart reconciliation',{timeout:30000},async t => {
  const dir = await mkdtemp(join(tmpdir(),'noc-image-system-'));
  const key = 'a'.repeat(64), pat = `rfn_${'c'.repeat(64)}`, user = '@fixture:example', room = '!one:example';
  const uploads = [], events = [], keyFile = join(dir,'pat'), file = join(dir,'a private photo.jpg');
  let echo = false;
  const matrix = createServer(async (req,res)=>{
    const path = decodeURIComponent(req.url.split('?')[0]);
    const json = value => res.end(JSON.stringify(value));
    if (req.headers.authorization !== 'Bearer fixture') return res.writeHead(401).end();
    if (path.endsWith('/whoami')) return json({user_id:user});
    if (path.endsWith('/sync')) {
      const state = {events:[{type:'m.room.name',state_key:'',content:{name:'Same'}}]};
      return json({next_batch:'ok',rooms:{join:{[room]:{state,timeline:{events:echo ? events : []}},'!two:example':{state}}}});
    }
    if (path.endsWith('/media/config')) return json({'m.upload.size':8388608});
    if (path.endsWith('/messages')) return json({chunk:events});
    if (path.endsWith('/event/$photo1')) return json(events[0]);
    if (path.endsWith('/media/download/example/1')) return res.writeHead(200,{'Content-Type':'image/jpeg'}).end(uploads[0]);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (path === '/_matrix/media/v3/upload') {
      uploads.push(Buffer.concat(chunks));
      return json({content_uri:`mxc://example/${uploads.length}`});
    }
    if (path.startsWith(`/_matrix/client/v3/rooms/${room}/send/m.room.message/`)) {
      const event_id = `$photo${events.length+1}`;
      events.push({event_id,type:'m.room.message',sender:user,origin_server_ts:Date.now(),room_id:room,
        content:JSON.parse(Buffer.concat(chunks)),unsigned:{transaction_id:path.split('/').at(-1)}});
      if (events.length === 2) return res.destroy();
      return json({event_id});
    }
    res.writeHead(404).end('{}');
  });
  matrix.listen(0,'127.0.0.1'); await once(matrix,'listening');
  const hub = await listenForFloor({port:0,key:'b'.repeat(64),modules:{mess:key}});
  const pats = createPatStore(()=>[pat]); await pats.refresh();
  const web = await listenForWebListeners({hub,pats,port:0,localPort:0});
  const local = `http://127.0.0.1:${web.local.port}`, remote = `http://127.0.0.1:${web.web.port}`;
  let child;
  async function stop() {
    if (child && child.exitCode === null && !child.signalCode) { child.kill(); await once(child,'exit'); }
  }
  t.after(async()=>{
    await stop(); await web.close(); await hub.close(); pats.close();
    matrix.closeAllConnections(); matrix.close(); await rm(dir,{recursive:true,force:true});
  });
  async function start() {
    child = spawn(process.execPath,[fileURLToPath(new URL('../../refAInery-mess/source/main.mjs',import.meta.url))],{
      env:{...process.env, REFAINERY_MESS_CONFIG_DIR:dir,REFAINERY_MESS_STATE_DIR:join(dir,'state'),REFAINERY_NOC_MODULE_PORT:String(hub.port)},
      stdio:['ignore','ignore','inherit']});
    for (let i=0;i<80;i++) {
      const list = await (await fetch(local+'/api/mess/conversations')).json();
      if (list.conversations?.some(r=>r.id===room && r.sendImage)) return;
      await delay(50);
    }
    assert.fail('Image capability unavailable');
  }
  for (const [name,value] of Object.entries({'module.key':key,'matrix.token':'fixture',pat,
    'matrix.json':JSON.stringify({base:`http://127.0.0.1:${matrix.address().port}`,sendUser:user,sendText:true,sendImage:true})})) {
    await writeFile(join(dir,name),value,{mode:0o600});
  }
  await writeFile(file,fullImage());
  await start();
  const cli = (...args)=>promisify(execFile)(process.execPath,[fileURLToPath(new URL('../source/mess-send-image.js',import.meta.url)),...args]);
  const send = ['--room',room,'--file',file];
  const first = await cli('--origin',remote,'--pat-file',keyFile,...send);
  assert.equal(JSON.parse(first.stdout).eventId,'$photo1');
  assert.equal(events[0].content.msgtype,'m.image');
  assert.equal(events[0].content.info.size,uploads[0].length);
  assert.ok(uploads[0].length < 8388608);
  const headers = {Authorization:`Bearer ${pat}`};
  const history = await (await fetch(`${remote}/api/mess/history?id=${room}`,{headers})).json();
  assert.equal(history.messages[0].media.kind,'image');
  const media = `${remote}/api/mess/media?id=${room}&event=$photo1`;
  assert.equal((await fetch(media)).status,401);
  assert.deepEqual(Buffer.from(await (await fetch(media,{headers})).arrayBuffer()),uploads[0]);
  const op = `${Date.now()}-${randomUUID()}`;
  await assert.rejects(cli('--origin',local,...send,'--operation-id',op),err=>JSON.parse(err.stdout).status==='unknown');
  await stop(); echo = true; await start();
  await rm(file);
  const receipt = await cli('--origin',local,'--status',op);
  assert.equal(JSON.parse(receipt.stdout).eventId,'$photo2');
  assert.equal(uploads.length,2); assert.equal(events.length,2);
  const text = await fetch(local+'/api/mess/send',{method:'POST',headers:{Origin:local,'Content-Type':'application/json','X-RefAInery-Request':'mess-send'},
    body:JSON.stringify({id:room,provider:'matrix',account:'primary',text:'hello',operationId:`${Date.now()}-${randomUUID()}`})});
  assert.equal((await text.json()).status,'matrix-accepted');
  assert.equal(events[2].content.msgtype,'m.text');
});
// @relation(RF-SYST-MATRIX-003, scope=range_end, role=Test)
