import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer, request } from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, writeFile, rm, truncate } from 'node:fs/promises';
import { createPatStore } from '../source/pats.js';
import { listenForWebListeners } from '../source/web.js';

const pat = `rfn_${'a'.repeat(64)}`;
const input = {id:'!test:example',operationId:`${Date.now()}-${randomUUID()}`,image:'YWJj'};
async function fixture(t) {
  let active = true;
  const pats = createPatStore(() => active ? [pat] : []);
  await pats.refresh();
  const calls = [];
  const hub = {async callModule(role,method,p) {
    calls.push({role,method,p});
    if (hub.wait) await hub.wait;
    return {result:{operationId:p.operationId,id:input.id,status:'matrix-accepted',eventId:'$sent'}};
  }};
  const listeners = await listenForWebListeners({pats,hub,port:0,localPort:0});
  t.after(async()=>{await listeners.close(); pats.close();});
  const local = `http://127.0.0.1:${listeners.local.port}`, remote = `http://127.0.0.1:${listeners.web.port}`;
  const post = async (origin,p=input,headers={}) => (await fetch(origin+'/api/mess/send-image',{method:'POST',headers:{
    Origin:origin,'X-RefAInery-Request':'mess-send-image','Content-Type':'application/json',...headers},body:JSON.stringify(p)})).status;
  return {calls,hub,local,remote,post,revoke:async()=>{active=false; await pats.refresh();}};
}

// @relation(RF-SWT-NOC-036, scope=range_start, role=Test)
test('image POST validates authorization, intent, Base64 and exact fields before forwarding', async t => {
  const {local,remote,post,calls,revoke} = await fixture(t);
  const auth = {Authorization:`Bearer ${pat}`};
  assert.equal(await post(remote),401);
  assert.equal(await post(remote,input,{Authorization:'Bearer invalid'}),401);
  for (const origin of [local,remote]) {
    const headers = origin === remote ? auth : {};
    for (const override of [{Origin:'https://elsewhere.test'},{'X-RefAInery-Request':'mess-send'},{'Sec-Fetch-Site':'cross-site'}]) {
      assert.equal(await post(origin,input,{...headers,...override}),403);
    }
    assert.equal(await post(origin,input,{...headers,'Content-Type':'text/plain'}),415);
    for (const data of [{image:'YQ'}, {image:'YR=='}, {image:''}, {image:'mxc://a/b'}, {image:'https://example.test'},
      {file:'/tmp/photo.jpg'}, {text:'caption'}, {artwork:[]}, {operationId:'bad'}, {id:'a name'}]) {
      assert.equal(await post(origin,{...input,...data},headers),400);
    }
  }
  assert.equal(await post(local,{...input,image:Buffer.alloc(8388609).toString('base64')}),413);
  assert.equal(await post(local,{...input,image:'a'.repeat(12*1024*1024)}),413);
  assert.equal(calls.length,0);
  assert.equal(await post(local),200);
  assert.equal(await post(remote,input,auth),200);
  await revoke();
  assert.equal(await post(remote,input,auth),401);
  assert.deepEqual(calls,Array(2).fill({role:'mess',method:'mess.sendImage',p:input}));
});

test('a revoked PAT during body upload never forwards an operation',async t => {
  const {calls,remote,revoke} = await fixture(t);
  const req = request(remote+'/api/mess/send-image',{method:'POST',headers:{Origin:remote,
    Authorization:`Bearer ${pat}`,'X-RefAInery-Request':'mess-send-image','Content-Type':'application/json',Expect:'100-continue'}});
  const response = once(req,'response');
  req.flushHeaders();
  await once(req,'continue');
  req.write('{');
  await revoke();
  req.end(JSON.stringify(input).slice(1));
  const [res] = await response;
  res.resume();
  assert.equal(res.statusCode,401);
  assert.equal(calls.length,0);
});

test('image work has bounded slots across both listeners and rechecks a revoked PAT',async t => {
  const {hub,calls,local,remote,post,revoke} = await fixture(t);
  const hold = Promise.withResolvers();
  hub.wait = hold.promise;
  const pending = [post(remote,input,{Authorization:`Bearer ${pat}`}),post(local)];
  try {
    for (let i=0; i<50 && calls.length<2; i++) await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal(calls.length,2);
    assert.equal(await post(local),503);
    await revoke();
  } finally { hold.resolve(); }
  assert.deepEqual(await Promise.all(pending),[401,200]);
  assert.equal(await post(local),200);
});

test('CLI reads locally, supplies an operation ID and checks a receipt without the file',async t => {
  const {calls,local,remote} = await fixture(t);
  const dir = await mkdtemp(join(tmpdir(),'noc-cli-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const key = join(dir,'pat'), file = join(dir,'private name.png');
  await writeFile(key,pat,{mode:0o600});
  const cli = (...args) => promisify(execFile)(process.execPath,[fileURLToPath(new URL('../source/mess-send-image.js',import.meta.url)),...args]);
  const send = path => cli('--origin',local,'--room',input.id,'--file',path);
  await assert.rejects(send(dir));
  await assert.rejects(send(file));
  await writeFile(file,'');
  await assert.rejects(send(file));
  await truncate(file,8388609);
  await assert.rejects(send(file));
  assert.equal(calls.length,0);
  await writeFile(file,'abc');
  await assert.rejects(cli('--origin',local,'--room',input.id,'--room','!different:example','--file',file));
  await assert.rejects(cli('--origin',local,'--room',input.id,'--file',file,'--file',file));
  assert.equal(calls.length,0);
  const {stdout,stderr} = await send(file);
  const {operationId} = JSON.parse(stdout);
  assert.ok(stderr.includes(operationId));
  assert.equal((stdout+stderr).includes('private name'),false);
  assert.deepEqual(calls[0].p,{...input,operationId});
  await rm(file);
  const status = await cli('--origin',remote,'--pat-file',key,'--status',operationId);
  assert.equal(JSON.parse(status.stdout).eventId,'$sent');
  assert.equal(calls[1].method,'mess.sendStatus');
});
test('CLI losing a reply prints the original status command and never repeats the POST',async t => {
  let sends = 0;
  const server = createServer((req,res)=>{sends++; req.resume(); req.on('end',()=>res.destroy());});
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  t.after(()=>server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  const file = fileURLToPath(import.meta.url);
  await assert.rejects(promisify(execFile)(process.execPath,[fileURLToPath(new URL('../source/mess-send-image.js',import.meta.url)),
    '--origin',origin,'--room',input.id,'--operation-id',input.operationId,'--file',file]),
    error=>error.code===2 && error.stderr.includes(`--status ${input.operationId}`) && !error.stderr.includes(file));
  assert.equal(sends,1);
});
// @relation(RF-SWT-NOC-036, scope=range_end, role=Test)
