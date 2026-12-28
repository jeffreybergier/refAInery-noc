import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';
import { listenForFloor } from '../source/floor-hub.js';
import { createPatStore } from '../source/pats.js';
import { listenForWebListeners } from '../source/web.js';

const hash = s => createHash('sha256').update(s).digest('hex');
const floor = '/api/pi-sessions/' + 'd'.repeat(64), profile = 'rf-md-1', format = 'doc-v1';
const mail = '/api/mess/mail/', owner = {account:'demo-a',mailbox:'archive-fixture',id:'42'};
const chat = '/api/mess/', room = {id:'!room:example.invalid',event:'$repeat'};
const rec = '/api/rec/', ref = 'b'.repeat(64), item = 'c'.repeat(64), asset = 'a'.repeat(64);
const revision = markdown => hash(JSON.stringify([profile,markdown,[]]));
const ready = (markdown, fields = {}) => ({profile,state:'ready',revision:revision(markdown),bytes:Buffer.byteLength(markdown),
  assets:[],offset:0,nextOffset:null,markdown,...fields});
const url = (path, query) => path + '?' + new URLSearchParams(query);
const specFixture = async name => JSON.parse(await readFile(new URL(`../../refAInery-spec/fixtures/document-read/${name}.json`,import.meta.url)));
const success = result => ({result});
const error = status => ({error:{code:-32000,message:'fixture withheld',data:{status}}});
const config = {type:'config',id:'config',status:'configured'};
const itemRow = {type:'item',id:item,ref,read:true,title:'*Literal title*',source:'5'.repeat(64),published:1,received:2,url:'',summary:'',author:'',kind:'full'};
const sync = rows => ({rows,cursor:'ab345678-abcd-abcd-abcd-abcdef123456:42',reset:false,snapshot:true,more:false});

async function fixture(t, {withHelm = false} = {}) {
  const key = '1'.repeat(64), credentials = {floor:key,mess:'2'.repeat(64),rec:'3'.repeat(64)};
  const hub = await listenForFloor({port:0,key,modules:{mess:credentials.mess,rec:credentials.rec}});
  t.after(hub.close);
  const handlers = new Map(), calls = [];
  async function register(role) {
    const ws = new WebSocket(`ws://127.0.0.1:${hub.port}/modules/${role}`, 'refainery.module.v2',
      {headers:{Authorization:`Bearer ${credentials[role]}`}});
    t.after(() => ws.terminate());
    await once(ws,'open');
    const registration = once(ws,'message');
    ws.send(JSON.stringify({jsonrpc:'2.0',id:'register',method:'noc.register'}));
    assert.equal(JSON.parse((await registration)[0]).result.registered,true);
    ws.on('message', async raw => {
      const {id,method,params} = JSON.parse(raw);
      calls.push([role,method,params]);
      const result = await handlers.get(role)?.(method,params) ?? error(503);
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({jsonrpc:'2.0',id,...result}));
    });
  }
  await Promise.all(Object.keys(credentials).map(register));
  const token = 'rfn_'+'4'.repeat(64), other = 'rfn_'+'5'.repeat(64);
  let tokens = [token,other];
  const pats = createPatStore(() => tokens);
  await pats.refresh();
  t.after(pats.close);
  let helmDirectory;
  if (withHelm) {
    helmDirectory = await mkdtemp(join(tmpdir(),'noc-doc-'));
    t.after(() => rm(helmDirectory,{recursive:true,force:true}));
    await Promise.all(['index.html','boot.js','helm.css','helm.js','helm.wasm','noc-worker.mjs','noc-protocol.mjs','noc-storage.mjs',
      'media-bridge.mjs','media-http.mjs','media-player.mjs','media-storage.mjs']
      .map(name => writeFile(join(helmDirectory,name),name)));
  }
  const app = await listenForWebListeners({hub,pats,port:0,localPort:0,helmDirectory});
  t.after(app.close);
  const local = `http://127.0.0.1:${app.local.port}`, web = `http://127.0.0.1:${app.web.port}`;
  return {handlers,calls,token,other, local,web,pats, revoke:async () => {tokens = [other]; await pats.refresh();},
    get:(path,query,extra) => fetch(local + url(path,query),extra)};
}

// @relation(RF-SW-TEST-DOC-006, scope=line, role=Test)
test('registered producers relay the sibling SPEC exchanges with owner metadata untouched', async t => {
  let wire;
  try { wire = await specFixture('wire'); }
  catch (error) { if (error.code === 'ENOENT') return t.skip('sibling SPEC wire fixture not checked out'); throw error; }
  const {get,handlers,calls} = await fixture(t);
  const {mail:m,chat:c,rec:r,floor:f} = wire.exchanges;
  const routes = [
    [m.read,m.result,'mess','mess.mail',{action:'read',input:{...owner,format}}],
    [m.thread,m.thread.result,'mess','mess.mail',{action:'thread',input:{account:owner.account,id:m.thread.id,format}}],
    [m.sync,m.sync.result,'mess','mess.mail',{action:'sync',input:{bodies:m.sync.bodies,format}}],
    [m.content,m.content.result,'mess','mess.mail',{action:'content',input:{...owner,format}}],
    [{...m.content,account:m.otherAccount.account},{document:m.otherAccount.document},'mess','mess.mail',
      {action:'content',input:{...owner,account:m.otherAccount.account,format}}],
    [c.history,{messages:[c.present],next:'page-2'},'mess','mess.history',{id:room.id,format}],
    [c.history,{messages:[{...c.present,document:wire.documents.localReference}],next:null},'mess','mess.history',{id:room.id,format}],
    [c.sameEventRead,c.present,'mess','mess.event',{...room,format}],
    [{path:chat+'relations',...room,kind:'thread',from:'my/page',format},{items:[c.redaction],next:null},
      'mess','mess.relations',{...room,kind:'thread',from:'my/page',format}],
    [{path:chat+'event',id:'imessage:chat/1',event:'native-event',format},{document:wire.documents.unavailable},
      'mess','mess.event',{id:'imessage:chat/1',event:'native-event',format}],
    [{path:chat+'event',...room,part:'0',format},{document:c.present.parts[0].document},'mess','mess.event',{...room,part:0,format}],
    [{path:rec+'sync',format},sync([config,{...itemRow,document:wire.documents.pending}]),'rec','rec.sync',{format}],
    [r.query,r.result,'rec','rec.bodies',{refs:[ref],format}],
    ...[[f.detail,f.result],[f.bodyRequest,f.resultForPiece]].map(([request,result]) => {
      const {path,...fields} = request;
      return [request,result,'floor','floor.sessionOperation',{op:'detail',key:path.split('/').at(-1),query:new URLSearchParams(fields).toString()}];
    }),
  ];
  for (const [{path,result: _exampleResult,...query}, result, role, method, params] of routes) {
    handlers.set(role, () => success(result));
    const response = await get(path,query);
    assert.equal(response.status,200,path);
    assert.equal(await response.text(),JSON.stringify(result),path);
    assert.deepEqual(calls.at(-1),[role,method,params]);
  }
});

// @relation(RF-SW-TEST-DOC-007, scope=line, role=Test)
test('relay keeps UTF-8 pages unchanged and rejects mismatches and oversized JSON', async t => {
  const {get,handlers} = await fixture(t);
  let transfer;
  try { transfer = await specFixture('transfer'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  // Standalone checkouts still exercise the multibyte boundary; the sibling
  // recipe also verifies the complete >256 KiB transfer.
  const split = transfer?.recipes[0];
  const first = split ? split.prefix+split.repeatAscii.unit.repeat(split.repeatAscii.count) : 'a'.repeat(65534);
  const tail = split ? split.separator+split.tail.repeat(split.repeatTail) : '日\n```日本語```';
  const text = first+tail, rev = revision(text), data = Buffer.from(text), bytes = data.length;
  const part = (offset, markdown, nextOffset) => success({document:ready(markdown,{revision:rev,bytes,offset,nextOffset})});
  handlers.set('mess', (_,{input}) => {
    const offset = Number(input.offset ?? 0);
    const interior = i => (data[i] & 0xc0) === 0x80;
    if (interior(offset)) return error(400);
    let end = Math.min(offset+65536,bytes);
    while (interior(end)) end--;
    return part(offset,data.toString('utf8',offset,end),end===bytes ? null : end);
  });
  const read = fields => get(mail+'content',{...owner,format,...fields});
  const left = (await (await read()).json()).document;
  assert.equal(left.nextOffset,65534);
  let assembled = left.markdown;
  for (let offset=left.nextOffset; offset!==null;) {
    const response = await read({revision:rev,offset});
    assert.equal(response.status,200);
    const {document} = await response.json();
    assert.equal(document.offset,offset);
    assert.equal(document.revision,rev);
    assert.ok(Buffer.byteLength(document.markdown) <= 65536);
    assembled += document.markdown;
    offset = document.nextOffset;
  }
  assert.equal(assembled,text);
  assert.equal((await read({revision:rev,offset:'65535'})).status,400);
  handlers.set('mess', () => part(0,first,65534));
  assert.equal((await read({revision:rev,offset:'65534'})).status,502);
  handlers.set('mess', () => success({document:ready('different bytes')}));
  assert.equal((await read({revision:rev,offset:'65534'})).status,409);
  const escaped = ready('"'.repeat(65536));
  handlers.set('mess', () => success({messages:Array.from({length:9},(_,i)=>({id:String(i),mailbox:owner.mailbox,document:escaped}))}));
  assert.equal((await get(mail+'thread',{account:owner.account,id:'thread',format})).status,502);
  handlers.set('mess', () => success({document:ready('')}));
  const base = JSON.stringify({id:owner.id,document:ready(''),subject:''});
  const exact = {id:owner.id,document:ready(''),subject:'s'.repeat(1048576-Buffer.byteLength(base))};
  handlers.set('mess', () => success(exact));
  assert.equal((await (await get(mail+'read',{...owner,format})).text()).length,1048576);
  exact.subject += 's';
  assert.equal((await get(mail+'read',{...owner,format})).status,502);
});

// @relation(RF-SW-TEST-DOC-006, RF-SW-TEST-DOC-007, scope=line, role=Test)
test('FLOOR forwards transcript cursors and filter-scoped continuation; peer denials are not body responses', async t => {
  const {get,handlers,calls} = await fixture(t);
  const after = `300.23.${'a'.repeat(43)}.${'B'.repeat(43)}`;
  const view = {format,tip:'23',tier:'4',order:'desc',errors:'0',usage:'1'};
  const page = {entries:[],cursor:after,nextOffset:null,reset:false,deltaMore:false};
  const doc = ready('**Exact piece.**');
  const locator = {line:'23',card:'1',piece:'2',revision:doc.revision,offset:'0'};
  handlers.set('floor', (_,{query}) => {
    const p = new URLSearchParams(query);
    if (p.has('after')) return success(page);
    if (p.get('tier') !== '4' || p.get('tip') !== '23' || p.get('card') !== '1') return error(404);
    return p.get('revision') === doc.revision ? success({document:doc}) : error(409);
  });
  assert.deepEqual(await (await get(floor,{...view,after})).json(),page);
  assert.deepEqual(await (await get(floor,{...view,...locator})).json(),{document:doc});
  assert.equal((await get(floor,{...view,...locator,tier:'1'})).status,404);
  assert.equal((await get(floor,{...view,...locator,revision:ref})).status,409);
  assert.equal((await get(floor,{...view,...locator,after})).status,400);
  assert.equal(calls.length,4);
  handlers.set('floor', () => success({entries:[{body:[{format:'html',html:'<p>old</p>'}]}]}));
  assert.equal((await get(floor,view)).status,502);
  const old = await get(floor,{format:'text'});
  assert.equal(old.status,200);
});

// @relation(RF-SW-TEST-DOC-006, RF-SW-TEST-MAIL-DOC-001, scope=line, role=Test)
test('mail cutover blocks legacy HTML retrieval and fails closed on old V1 producers', async t => {
  const {get,handlers,calls,local} = await fixture(t);
  handlers.set('mess', () => success({id:'42',text:'literal *',html:'<img src="https://example.invalid">',hasHtml:true,htmlOnly:true}));
  assert.equal((await get(mail+'content',{...owner,format:'html'})).status,400);
  assert.equal((await get(mail+'content',{...owner,format:'html'},{method:'HEAD'})).status,400);
  assert.equal((await fetch(local+mail+'read?format=doc-v1&unexpected=1')).status,400);
  assert.equal((await fetch(local+mail+'read?format=doc-v1&account=%FF&mailbox=x&id=42')).status,400);
  assert.equal((await get(mail+'content',{...owner,format,offset:'0'})).status,400);
  assert.equal((await get(mail+'sync',{format,since:ref,page:ref})).status,400);
  assert.equal((await fetch(local+mail+'read?format=doc-v1&format=doc-v1')).status,400);
  assert.equal(calls.length,0);
  assert.deepEqual(await (await get(mail+'read',owner)).json(),{id:'42',text:'literal *'});
  const old = await get(mail+'read',{...owner,format});
  assert.ok([502,503].includes(old.status));
  assert.doesNotMatch(await old.text(), /img|literal \*/);
  handlers.set('mess', () => success({id:'42',document:ready('canonical'),extra:{html:'<p>tracking</p>'}}));
  assert.equal((await get(mail+'read',{...owner,format})).status,502);
  handlers.set('mess', () => success({id:room.event,document:ready('canonical'),formatted_body:'<p>raw alternative</p>'}));
  assert.equal((await get(chat+'event',{...room,format})).status,502);
  handlers.set('mess', () => success({bodies:[{ref,text:'old text',html:'<p>tracking</p>'}]}));
  assert.deepEqual(await (await get(mail+'sync',{bodies:ref})).json(),{bodies:[{ref,text:'old text'}]});
  assert.ok([502,503].includes((await get(mail+'sync',{bodies:ref,format})).status));
  handlers.set('mess', (_, p) => p.input.mailbox === owner.mailbox ? success({name:'receipt.txt',data:'VGVh'}) : error(404));
  const attachment = await get(mail+'attachment',{...owner,part:'p1'});
  assert.equal(await attachment.text(),'Tea');
  assert.equal(attachment.headers.get('content-type'),'application/octet-stream');
  assert.equal((await get(mail+'attachment',{...owner,mailbox:'other',part:'p1'})).status,404);
  for (const status of [401,403,404,409,413,503]) {
    handlers.set('mess', () => error(status));
    assert.equal((await get(mail+'content',{...owner,format})).status,status);
    assert.equal((await get(chat+'event',{...room,format})).status,status);
  }
});

// @relation(RF-SW-TEST-DOC-006, scope=line, role=Test)
test('cache scope and PAT recheck apply after a registered producer has started work', async t => {
  const {web,handlers,calls,revoke,token,other,pats} = await fixture(t,{withHelm:true});
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  handlers.set('mess', async () => { started.resolve(); await resume.promise; return success({document:ready('private fixture')}); });
  const auth = value => ({Authorization:`Bearer ${value}`});
  const request = url(web+mail+'content',{...owner,format});
  const response = await fetch(web+'/api/context',{headers:auth(token)});
  assert.equal(response.status,200);
  const {cacheScope} = await response.json();
  const scope = {'X-refainery-cache-scope':cacheScope};
  assert.equal((await fetch(request)).status,401);
  assert.equal((await fetch(request,{headers:{...auth(other),...scope}})).status,401);
  assert.equal((await fetch(request,{headers:{...auth(token),Origin:'https://example.invalid'}})).status,403);
  assert.equal(calls.length,0);
  const cookie = pats.login(token);
  const pending = fetch(request,{headers:{cookie:`rfn_session=${cookie}`,...scope}});
  await started.promise;
  await revoke();
  resume.resolve();
  const revoked = await pending;
  assert.equal(revoked.status,401);
  assert.doesNotMatch(await revoked.text(), /private fixture/);
  assert.equal((await fetch(request,{headers:auth(other)})).status,200);
});

// @relation(RF-SW-TEST-DOC-006, scope=line, role=Test)
test('REC scoped media cannot reach the proxy with a wrong ref or an old producer', async t => {
  const {get,handlers,calls} = await fixture(t);
  const media = query => get(rec+'media',{id:item,asset,...query});
  const mediaCalls = () => calls.filter(([,method])=>method==='rec.media');
  let current = ref, legacy = false;
  handlers.set('rec', (method,params) => {
    if (method==='rec.item') return success({...itemRow,ref:current});
    if (method==='rec.bodies') return success({bodies:[legacy ? {ref:current,body:'old'} : {ref:current,document:ready('with asset',{assets:[asset]})}]});
    return legacy || params.ref===current ? success({mime:'image/png',data:'AA=='}) : error(404);
  });
  assert.equal((await media({format})).status,400);
  assert.equal((await media({ref:'e'.repeat(64)})).status,404);
  legacy = true;
  assert.ok([502,503].includes((await media({ref})).status));
  assert.equal(mediaCalls().length,0);
  legacy = false;
  const image = await media({ref});
  assert.equal(image.status,200);
  assert.equal(image.headers.get('content-type'),'image/png');
  assert.deepEqual(mediaCalls().at(-1),['rec','rec.media',{id:item,asset,ref}]);
  current = '7'.repeat(64);
  assert.equal((await media({ref})).status,404);
  assert.equal(mediaCalls().length,1);
});
