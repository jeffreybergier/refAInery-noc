import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { get, request as rawRequest } from 'node:http';
import { listenForWebListeners } from '../source/web.js';
import { createPatStore } from '../source/pats.js';

// @relation(RF-SWT-REC-004, scope=line, role=Test)
test('REC only through the normal HELM boundary; explicit reading receipts',async t=>{
  const pat=`rfn_${'e'.repeat(64)}`;
  const pats=createPatStore(()=>[pat]); await pats.refresh(); t.after(pats.close);
  const id='a'.repeat(64), operationId='op-00000001', calls=[];
  const cursor='aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee:1';
  let online=true,bad=false,malformed=false;
  const hub={callModule(role,method,p){
    calls.push([role,method,p]);
    if (!online) return {status:503};
    if (method==='rec.read') return {result:{...p,id:p.id??p.scope,accepted:!bad,cursor:malformed?'broken':cursor}};
    if (method==='rec.storage' || method==='rec.purge') return {result:{news:12,podcasts:3,youtube:4,audioBasis:id,videoBasis:id,private:'hidden'}};
    if (method==='rec.bodies') return {result:{bodies:[{ref:malformed?'0'.repeat(64):id,body:'story'}]}};
    return {result:{snapshot:true,reset:false,cursor,rows:malformed?[{type:'item',id,read:'no'}]:[],more:false}};
  }};
  const web=await listenForWebListeners({port:0,localPort:0,pats,hub}); t.after(web.close);
  const origin=`http://127.0.0.1:${web.local.port}`, local=origin+'/api/rec/', remote=`http://127.0.0.1:${web.web.port}/api/rec/`;
  const headers={origin,'content-type':'application/json','x-refainery-request':'rec-read'};
  const write=(data,extra={})=>fetch(local+'read',{method:'POST',headers:{...headers,...extra},body:JSON.stringify(data)});
  const op={operationId,id,read:true};
  assert.equal((await fetch(remote+'sync')).status,401);
  assert.equal((await write(op,{origin:'https://other.example'})).status,403);
  assert.equal((await write(op,{'x-refainery-request':''})).status,403);
  assert.equal((await write({...op,read:'true'})).status,400);
  assert.equal((await fetch(local+'media?id='+id+'&asset=bad')).status,400);
  assert.equal(calls.length,0);
  const purge=(category,kind='rec-purge')=>fetch(local+'purge',{method:'POST',headers:{...headers,'x-refainery-request':kind},body:JSON.stringify({category,basis:id})});
  assert.equal((await fetch(remote+'storage')).status,401);
  assert.deepEqual(await (await fetch(local+'storage')).json(),{news:12,podcasts:3,youtube:4,audioBasis:id,videoBasis:id});
  assert.equal((await purge('podcasts','rec-read')).status,403);
  assert.equal((await purge('news')).status,400);
  assert.equal((await purge('youtube')).status,200);
  assert.deepEqual(calls.at(-1),['rec','rec.purge',{category:'youtube',basis:id}]);
  assert.equal((await fetch(remote+'sync',{headers:{authorization:'Bearer '+pat}})).status,200);
  assert.equal((await fetch(local+'bodies?refs='+id)).status,200);
  assert.deepEqual(calls.at(-1),['rec','rec.bodies',{refs:[id]}]);
  assert.equal((await write(op)).status,200); assert.deepEqual(calls.at(-1),['rec','rec.read',op]);
  for (const scope of [id,'news-all','podcast-all','podcast-progress'])
    assert.equal((await write({operationId,scope,cursor,read:false})).status,200);
  assert.equal((await write({operationId,scope:'unknown',cursor,read:false})).status,400);
  malformed=true;
  assert.equal((await write(op)).status,502);
  assert.equal((await fetch(local+'sync')).status,502);
  assert.equal((await fetch(local+'bodies?refs='+id)).status,502);
  malformed=false;bad=true;assert.equal((await write(op)).status,502);
  online=false;assert.equal((await fetch(local+'sync')).status,503);
  hub.moduleConfigured=()=>false;
  assert.equal((await fetch(local+'sync')).status,404);
  assert.equal((await fetch(local+'receipt?operationId='+operationId)).status,503);
  assert.equal((await write(op)).status,503);
  hub.moduleConfigured=()=>true;
  hub.callModule=()=>({status:404});
  assert.equal((await fetch(local+'receipt?operationId='+operationId)).status,404);
  assert.equal((await write(op)).status,409);
});

const operationId = '12345678-abcd-4abc-8abc-123456789abc';
const control = { operationId, action: 'download', id: 'ytv_synthetic' };
const representation = { id: 'rcf_synthetic', revision: 'rv_original' };
const file = `file?${new URLSearchParams(representation)}`;
const chunk = 65536;
const total = chunk * 3;
const timestamp = '2026-01-01T00:00:00.000Z';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQUHAAAAC0AHFx/LsfAAAAAElFTkSuQmCC';
const sync = { type: 'status', kind: 'sync', state: 'current', lastAttemptAt: timestamp, lastSuccessAt: timestamp,
  nextEligibleAt: null, failure: null, historyEpoch: 0, completeBytes: 0, incompleteBytes: 0 };
const playlist = { type: 'playlist', id: 'ytp_synthetic', kind: 'watch-later', title: null, artworkId: null,
  entryCount: 0, downloadedCount: 0, syncState: 'current' };
const catalog = (cursor = null) => ({ cursor, next: null, rows: cursor === null ? [sync] : [playlist] });
const receipt = body => ({ ...body, outcome: 'accepted', jobId: 'rcj_synthetic', viewVersion: null, historyEpoch: null });
const bytesAt = (offset, length) => Buffer.from(Array.from({ length }, (_, i) => (offset + i) % 251));
const fileReply = ({ id, revision, offset, length }, size = total) => offset + length > size ?
  { result: { error: 'invalid_range', total: size } } :
  { result: { id, revision, offset, total: size, data: bytesAt(offset, length).toString('base64') } };
const ready = (method, input) => {
  if (method === 'rec.file') return fileReply(input);
  if (method === 'rec.catalog') return { result: catalog(input.cursor) };
  if (method === 'rec.control') return { result: receipt(input) };
  if (method === 'rec.artwork') return { result: { id: input.id, mime: 'image/png', data: png } };
  if (method === 'rec.sync') return { result: { snapshot: true, reset: false, cursor: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee:1', rows: [], more: false } };
  throw Error(`Unexpected fixture method ${method}`);
};

async function mediaFixture(t, reply = ready) {
  const pat = `rfn_${'c'.repeat(64)}`, other = `rfn_${'d'.repeat(64)}`;
  let tokens = [pat, other];
  const pats = createPatStore(() => tokens);
  await pats.refresh();
  t.after(pats.close);
  const calls = [];
  const recEvents = new EventEmitter();
  const hub = { onRecDisconnect(listener) {
    recEvents.on('disconnect', listener);
    return () => recEvents.off('disconnect', listener);
  }, callModule(role, method, input, context) {
    calls.push([role, method, input]);
    return reply(method, input, context);
  }, status: async () => ({ available: true, enabled: true, busy: false, halted: false }) };
  const web = await listenForWebListeners({ port: 0, localPort: 0, pats, hub });
  t.after(web.close);
  const origin = `http://127.0.0.1:${web.local.port}`;
  const remote = `http://127.0.0.1:${web.web.port}`;
  const auth = { authorization: `Bearer ${pat}` }, otherAuth = { authorization: `Bearer ${other}` };
  const request = (path, headers, host = origin) => fetch(`${host}/api/rec/${path}`, { headers });
  const post = (data, headers, host = origin) => fetch(`${host}/api/rec/control`, { method: 'POST',
    headers: { origin: host, 'content-type': 'application/json', 'x-refainery-request': 'rec-control', ...headers },
    body: typeof data === 'string' ? data : JSON.stringify(data) });
  return { calls, origin, remote, auth, otherAuth, request, post, pat,
    disconnectRec() { recEvents.emit('disconnect'); },
    async revoke() { tokens = [other]; await pats.refresh(); } };
}

async function mediaError(response, status, error) {
  assert.equal(response.status, status);
  assert.deepEqual(await response.json(), { error });
}

// @relation(RF-SWT-MEDIA-NOC-001, scope=range_start, role=Test)
test('both valid PATs and the local listener have identical media access; revocation is independent', async t => {
  const f = await mediaFixture(t, ready);
  const range = { Range: 'bytes=0-0' };
  assert.equal((await f.request(file, range, f.remote)).status, 401);
  assert.equal((await f.request(`catalog?token=${f.pat}`)).status, 401);
  assert.equal((await f.request('catalog', { 'x-refainery-cache-scope': 'wrong' })).status, 401);
  assert.equal((await f.post(control, { origin: 'https://other.invalid' })).status, 403);
  assert.equal((await f.post(control, { 'x-refainery-request': 'rec-read' })).status, 403);
  assert.equal((await f.post(control, {}, f.remote)).status, 401);
  assert.deepEqual(f.calls, []);
  const response = await f.request(file, { ...range, ...f.auth }, f.remote);
  assert.equal(response.status, 206);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytesAt(0, 1));
  for (const auth of [f.auth, f.otherAuth]) assert.equal((await f.post(control, auth, f.remote)).status, 200);
  assert.equal((await f.post(control)).status, 200);
  await f.revoke();
  assert.equal((await f.request(file, { ...range, ...f.auth }, f.remote)).status, 401);
  assert.equal((await f.post(control, f.auth, f.remote)).status, 401);
  assert.equal(f.calls.length, 4);
  assert.equal((await f.post(control, f.otherAuth, f.remote)).status, 200);
  assert.equal((await f.post(control)).status, 200);
});
// @relation(RF-SWT-MEDIA-NOC-001, scope=range_end)

// @relation(RF-SWT-MEDIA-NOC-006, scope=range_start, role=Test)
test('media validates request shapes and dispatches only the fixed REC methods', async t => {
  const f = await mediaFixture(t);
  for (const path of ['catalog?cursor=a&cursor=b', 'catalog?url=https://example.invalid', 'catalog?cursor=',
    'artwork?id=ytv_wrong', 'artwork?id=%2Fetc%2Fpasswd', 'file?id=rca_other&revision=rv_old']) {
    await mediaError(await f.request(path), 400, 'invalid_request');
  }
  for (const value of [{ ...control, url: 'https://example.invalid' }, { ...control, id: 'ytp_wrong' },
    { ...control, operationId: operationId.toUpperCase() }, JSON.stringify(control).slice(0, -1) + ',"\\u0069d":"ytv_synthetic"}',
    { ...control, action: 'view', event: 'start', playId: '12345678-abcd-4abc-8abc-123456789abd',
      baseVersion: 0, historyEpoch: 0, positionMs: 1, durationMs: 1000 }]) {
    await mediaError(await f.post(value), 400, 'invalid_request');
  }
  await mediaError(await f.post(' '.repeat(4097)), 413, 'too_large');
  await mediaError(await f.post(control, { 'content-type': 'text/plain' }), 415, 'unsupported_content_type');
  await mediaError(await f.request('control'), 405, 'method_not_allowed');
  const unexpectedBody = await new Promise((resolve, reject) => {
    rawRequest(`${f.origin}/api/rec/catalog`, { headers: { 'Content-Length': 2 } }, res => {
      res.resume(); resolve(res.statusCode);
    }).on('error', reject).end('{}');
  });
  assert.equal(unexpectedBody, 400);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(await (await f.request('catalog')).json(), catalog());
  assert.deepEqual(await (await f.request('catalog?cursor=next_page')).json(), catalog('next_page'));
  assert.deepEqual(await (await f.post(control)).json(), receipt(control));
  const art = await f.request('artwork?id=rca_synthetic');
  assert.equal(art.status, 200);
  assert.equal(art.headers.get('content-type'), 'image/png');
  assert.equal(art.headers.get('content-length'), '69');
  assert.equal(art.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await art.arrayBuffer()), Buffer.from(png, 'base64'));
  assert.deepEqual(f.calls, [['rec', 'rec.catalog', { cursor: null }], ['rec', 'rec.catalog', { cursor: 'next_page' }],
    ['rec', 'rec.control', control], ['rec', 'rec.artwork', { id: 'rca_synthetic' }]]);
});

test('control allows only the typed fields for each action and projects its receipt', async t => {
  const f = await mediaFixture(t, (_, input) => {
    const job = ['download', 'pause', 'resume', 'cancel', 'retry'].includes(input.action);
    return { result: { ...input, outcome: 'accepted', jobId: job ? 'rcj_fixture' : null,
      viewVersion: input.action === 'view' ? 8 : null, historyEpoch: input.historyEpoch ?? null, debug: '/private' } };
  });
  const view = { event: 'start', playId: operationId, baseVersion: 7, historyEpoch: 2, positionMs: 20000, durationMs: null };
  await mediaError(await f.post({ operationId, action: 'refresh', id: null }), 400, 'invalid_request');
  assert.equal(f.calls.length, 0);
  const requests = [
    ['download', 'ytv_fixture'], ['playlist', 'ytp_fixture'],
    ...['pause', 'resume', 'cancel', 'retry'].map(action => [action, 'rcj_fixture']),
    ['remove', 'rcf_fixture', { revision: 'rv_old' }], ['view', 'ytv_fixture', view],
    ['forget', 'rch_fixture', { historyEpoch: 2 }], ['clear', null, { historyEpoch: 2 }],
  ];
  for (const [action, id, extra] of requests) {
    const input = { operationId, action, id, ...extra };
    const response = await f.post(input);
    assert.equal(response.status, 200, action);
    const value = await response.json();
    assert.deepEqual(Object.keys(value), ['operationId', 'action', 'id', 'outcome', 'jobId', 'viewVersion', 'historyEpoch']);
    assert.deepEqual(f.calls.at(-1), ['rec', 'rec.control', input]);
  }
  await mediaError(await f.post({ operationId, action: 'view', id: 'ytv_fixture', ...view, durationMs: 1 }), 400, 'invalid_request');
  await mediaError(await f.post({ operationId, action: 'clear', id: null, historyEpoch: Number.MAX_SAFE_INTEGER + 1 }), 400, 'invalid_request');
  assert.equal(f.calls.length, requests.length);
});

test('catalog validates and projects each typed row without leaking nested unknown fields', async t => {
  const video = { type: 'video', id: 'ytv_fixture', title: 'Fixture', channel: null, durationMs: 900000,
    publishedAt: '2024-02-29', artworkId: null, availability: 'available',
    file: { ...representation, total, mime: 'video/mp4' }, view: { version: 0, viewed: false, completed: false, positionMs: null } };
  const job = { type: 'status', kind: 'job', id: 'rcj_fixture', videoId: video.id, state: 'queued',
    bytes: 0, total: null, etaSeconds: null, failure: null, updatedAt: timestamp };
  const history = { type: 'status', kind: 'history', id: 'rch_fixture', videoId: video.id, playedAt: timestamp, completed: false };
  const entry = { type: 'entry', id: 'yte_fixture', ordinal: 0, playlistId: playlist.id, videoId: video.id,
    availability: 'available', title: null };
  const page = { ...catalog(), rows: [sync, job, history, playlist, video, entry] };
  let answer = { ...page, rows: [sync, job, history, playlist, { ...video,
    view: { ...video.view, secret: 'debug' }, file: { ...video.file, privatePath: '/internal' } }, entry] };
  const f = await mediaFixture(t, () => ({ result: answer }));
  assert.deepEqual(await (await f.request('catalog')).json(), page);
  const unknownVideo = { ...video, availability: 'unknown', file: null };
  const unknownEntry = { ...entry, availability: 'unknown' };
  answer = { ...page, rows: [sync, playlist, unknownVideo, unknownEntry] };
  const unknown = await f.request('catalog');
  assert.equal(unknown.status, 200);
  assert.deepEqual((await unknown.json()).rows, [sync, playlist, unknownVideo, unknownEntry]);
  for (const broken of [{ ...video, publishedAt: '2026-02-29' }, { ...video, durationMs: 0 },
    { ...video, title: '\u{1F680}'.repeat(257) }, { ...video, file: { ...video.file, mime: 'text/html' } },
    { ...video, view: { ...video.view, viewed: 'yes' } }]) {
    answer = { ...page, rows: [sync, job, history, playlist, broken, entry] };
    await mediaError(await f.request('catalog'), 502, 'bad_module_response');
  }
});

test('media strips unknown response fields and never relays malformed data or internal errors', async t => {
  let answer;
  const f = await mediaFixture(t, () => answer);
  for (const result of [{ ...catalog(), rows: [{ ...sync, state: 'secret' }] }, { ...catalog(), cursor: 'other' },
    { ...catalog(), next: 'nonterminal', rows: [] }, { ...catalog(), rows: Array(65).fill(sync) },
    { ...catalog(), debug: 'x'.repeat(262145) }, { error: 'secret internal path' }]) {
    answer = { result };
    await mediaError(await f.request('catalog'), 502, 'bad_module_response');
  }
  answer = { result: { ...catalog(), secret: '/internal', rows: [{ ...sync, secret: '/internal' }] } };
  assert.deepEqual(await (await f.request('catalog')).json(), catalog());
  answer = { result: { error: 'snapshot_expired', detail: '/internal' } };
  await mediaError(await f.request('catalog?cursor=old'), 409, 'snapshot_expired');
  for (const result of [{ id: 'rca_synthetic', mime: 'image/png', data: 'Zh==' },
    { id: 'rca_synthetic', mime: 'image/svg+xml', data: 'Zg==' }, { id: 'rca_other', mime: 'image/png', data: 'Zg==' },
    { id: 'rca_synthetic', mime: 'image/png', data: Buffer.alloc(262145).toString('base64') }]) {
    answer = { result };
    await mediaError(await f.request('artwork?id=rca_synthetic'), 502, 'bad_module_response');
  }
  answer = { result: { ...receipt(control), operationId: 'wrong' } };
  await mediaError(await f.post(control), 502, 'bad_module_response');
  answer = { status: 503 };
  await mediaError(await f.request('catalog'), 503, 'rec_unavailable');
});
// @relation(RF-SWT-MEDIA-NOC-006, scope=range_end)

// @relation(RF-SWT-MEDIA-NOC-004, scope=range_start, role=Test)
test('file ranges begin at the requested offset and end exactly at the requested byte', async t => {
  const f = await mediaFixture(t);
  for (const [start, end] of [[0,0], [123,123 + chunk], [total - 1,total - 1]]) {
    const response = await f.request(file, { Range: `bytes=${start}-${end}` });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('content-range'), `bytes ${start}-${end}/${total}`);
    assert.equal(response.headers.get('content-length'), String(end - start + 1));
    assert.equal(response.headers.get('etag'), '"rv_original"');
    assert.equal(response.headers.get('accept-ranges'), 'bytes');
    assert.equal(response.headers.get('content-type'), 'video/mp4');
    assert.equal(response.headers.get('content-encoding'), null);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytesAt(start, end - start + 1));
  }
  assert.deepEqual(f.calls.map(([role, method, input]) => [role, method, input.offset, input.length]),
    [['rec','rec.file',0,1], ['rec','rec.file',123,chunk], ['rec','rec.file',123 + chunk,1], ['rec','rec.file',total - 1,1]]);
});

test('malformed and unsatisfiable ranges never deliver file bytes', async t => {
  const f = await mediaFixture(t);
  for (const range of [null, 'bytes=0-', 'bytes=-1', 'bytes=0-0,2-3', 'bytes=7-6', 'bytes=0-9007199254740992']) {
    await mediaError(await f.request(file, range === null ? {} : { Range: range }), 416, 'invalid_range');
  }
  assert.deepEqual(f.calls, []);
  for (const range of [`bytes=0-${total}`, `bytes=${total}-${total}`]) {
    const response = await f.request(file, { Range: range });
    assert.equal(response.headers.get('content-range'), `bytes */${total}`);
    await mediaError(response, 416, 'invalid_range');
  }
  assert.equal(f.calls.length, 2);
});
// @relation(RF-SWT-MEDIA-NOC-004, scope=range_end)

// @relation(RF-SWT-MEDIA-NOC-003, scope=range_start, role=Test)
test('a strong If-Range is required when supplied; replacement or invalid continuation never splices bytes', async t => {
  let mode = 'normal';
  const f = await mediaFixture(t, (method, input) => {
    if (mode === 'replaced') return { result: { error: 'stale_revision' } };
    const answer = ready(method, input);
    if (input.offset >= chunk) {
      if (mode === 'wrong revision') answer.result.revision = 'rv_replaced';
      if (mode === 'wrong total') answer.result.total += 1;
      if (mode === 'wrong offset') answer.result.offset += 1;
      if (mode === 'wrong length') answer.result.data = 'AA==';
    }
    return answer;
  });
  for (const validator of ['W/"rv_original"', '"rv_replaced"']) {
    await mediaError(await f.request(file, { Range: 'bytes=0-0', 'If-Range': validator }), 409, 'stale_revision');
  }
  assert.deepEqual(f.calls, []);
  const resume = await f.request(file, { Range: 'bytes=60-100', 'If-Range': '"rv_original"' });
  assert.equal(resume.status, 206);
  assert.deepEqual(Buffer.from(await resume.arrayBuffer()), bytesAt(60, 41));
  mode = 'replaced';
  await mediaError(await f.request(file, { Range: 'bytes=60-100' }), 409, 'stale_revision');
  for (const bad of ['wrong revision', 'wrong total', 'wrong offset', 'wrong length']) {
    mode = bad;
    const response = await f.request(file, { Range: `bytes=0-${chunk+10}` });
    assert.equal(response.status, 206);
    const received = [];
    await assert.rejects(async () => { for await (const bytes of response.body) received.push(bytes); });
    const prefix = Buffer.concat(received);
    assert.ok(prefix.length <= chunk);
    assert.deepEqual(prefix, bytesAt(0, prefix.length));
  }
});
// @relation(RF-SWT-MEDIA-NOC-003, scope=range_end)

class BlockedResponse extends EventEmitter {
  output = [];
  writeHead(status) { this.headersSent = true; this.status = status; }
  write(bytes) { this.output.push(bytes); this.emit('write'); return false; }
  end() { this.emit('finish'); }
  destroy() { this.destroyed = true; this.emit('close'); }
}

// @relation(RF-SWT-MEDIA-NOC-002, scope=range_start, role=Test)
test('a blocked response never reads ahead, even for virtual multi-gigabyte ranges', async () => {
  const { serveMediaFile } = await import('../source/rec-media.js');
  const res = new BlockedResponse(), pulls = [];
  const signal = new AbortController();
  const virtualSize = 8 * 1024 ** 3;
  const written = once(res, 'write');
  const transfer = serveMediaFile({ res, input: representation, range: { start: 0, end: virtualSize - 1 },
    signal: signal.signal, pull: async p => { pulls.push(p); return fileReply(p, virtualSize); } });
  await written;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(pulls, [{ ...representation, offset: 0, length: chunk }]);
  const next = once(res, 'write');
  res.emit('drain');
  await next;
  assert.equal(pulls.length, 2);
  assert.equal(pulls[1].offset, chunk);
  assert.ok(res.output.every(bytes => bytes.length === chunk));
  signal.abort();
  await transfer;
  assert.equal(res.destroyed, true);
  assert.equal(pulls.length, 2);
});

// @relation(RF-SWT-MEDIA-NOC-005, scope=line, role=Test)
test('stalled downstream drain and final flush time out without another pull', { timeout: 1000 }, async () => {
  const { serveMediaFile } = await import('../source/rec-media.js');
  for (const stall of ['drain', 'finish']) {
    const res = new BlockedResponse(), pulls = [];
    const controller = new AbortController();
    const guard = setTimeout(() => controller.abort(), 250);
    if (stall === 'finish') {
      res.write = () => true;
      res.end = () => {};
    }
    try {
      await serveMediaFile({ res, input: representation, range: { start: 0, end: stall === 'drain' ? chunk : 0 },
        signal: controller.signal, deliveryTimeout: 10,
        pull: async p => { pulls.push(p); return fileReply(p); } });
      assert.equal(controller.signal.aborted, false, stall);
      assert.equal(res.destroyed, true, stall);
      assert.equal(pulls.length, 1, stall);
      assert.equal(res.listenerCount(stall), 0, stall);
    } finally { clearTimeout(guard); }
  }
});

test('bounded admission is shared across listeners without queuing excess ranges', { timeout: 5000 }, async t => {
  let holding = true;
  const held = [];
  const f = await mediaFixture(t, (method, input) => {
    if (holding && method === 'rec.file') return new Promise(resolve => held.push(() => resolve(fileReply(input))));
    return ready(method, input);
  });
  const requests = Array.from({ length: 4 }, () => f.request(file, { Range: 'bytes=0-0' }));
  while (held.length < requests.length) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal((await f.request(file, { ...f.auth, Range: 'bytes=0-0' }, f.remote)).status, 503);
  assert.equal((await f.request('catalog')).status, 200);
  assert.equal(held.length, 4);
  holding = false;
  for (const release of held) release();
  for (const response of await Promise.all(requests)) assert.equal(response.status, 206);
  assert.equal((await f.request(file, { Range: 'bytes=0-0' })).status, 206);
});
// @relation(RF-SWT-MEDIA-NOC-002, scope=range_end)

// @relation(RF-SWT-MEDIA-NOC-005, scope=range_start, role=Test)
test('revocation and client cancellation discard held replies while RSS, FLOOR and another client progress', { timeout: 5000 }, async t => {
  const held = new Map();
  const f = await mediaFixture(t, (method, input, context) => {
    if (method !== 'rec.file' || input.offset >= 2) return ready(method, input);
    return new Promise(resolve => held.set(input.offset, { signal: context?.signal, release: () => resolve(fileReply(input)) }));
  });
  const revoked = f.request(file, { ...f.auth, Range: 'bytes=0-0' }, f.remote);
  const local = get(`${f.origin}/api/rec/${file}`, { headers: { Range: 'bytes=1-1' } });
  local.on('error', () => {});
  while (held.size < 2) await new Promise(resolve => setTimeout(resolve, 5));
  local.destroy();
  await f.revoke();
  await mediaError(await revoked, 401, 'unauthorized');
  while (!held.get(1).signal?.aborted) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(held.get(0).signal.aborted, true);
  assert.equal((await f.request('sync')).status, 200);
  assert.equal((await fetch(`${f.origin}/api/status`)).status, 200);
  const other = await f.request(file, { ...f.otherAuth, Range: 'bytes=2-2' }, f.remote);
  assert.equal(other.status, 206);
  assert.deepEqual(Buffer.from(await other.arrayBuffer()), bytesAt(2, 1));
  for (const pending of held.values()) pending.release();
});

test('REC disconnect aborts existing deliveries even before a held pull settles', { timeout: 5000 }, async t => {
  const held = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const f = await mediaFixture(t, (method, input, context) => {
    if (input.offset !== 0) return ready(method, input);
    held.resolve(context.signal);
    return pending.promise;
  });
  const request = f.request(file, { Range: 'bytes=0-0' });
  const signal = await held.promise;
  try {
    f.disconnectRec();
    assert.equal(signal.aborted, true);
    await mediaError(await request, 503, 'rec_unavailable');
  } finally {
    pending.resolve(fileReply({ ...representation, offset: 0, length: 1 }));
    await request.catch(() => {});
  }
  const independent = await f.request(file, { Range: 'bytes=1-1' });
  assert.equal(independent.status, 206);
  assert.deepEqual(Buffer.from(await independent.arrayBuffer()), bytesAt(1, 1));
});
// @relation(RF-SWT-MEDIA-NOC-005, scope=range_end)
