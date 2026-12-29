import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import WebSocket from 'ws';
import { listenForFloor } from '../source/floor-hub.js';
import { createPatStore } from '../source/pats.js';
import { listenForWebListeners } from '../source/web.js';

const id = '1'.repeat(64), ref = '2'.repeat(64), other = '3'.repeat(64), source = '4'.repeat(64);
const operationId = 'podcast-op-1', session = 'episode_play-1';
const cursor = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee:5';
const audio = Buffer.from('synthetic episode bytes');
const version = createHash('sha256').update(audio).digest('hex');
const first = { id, ref, offset: 0, length: 196608, version: '' };
const queue = { operationId, id, action: 'enqueue', queueVersion: 0 };
const receipt = { accepted: true, id, operationId, action: 'enqueue', cursor, queueVersion: 1 };
const chunk = ({ id, ref, offset, length }) => ({ id, ref, offset, total: audio.length, version,
  mime: 'audio/mpeg', data: audio.subarray(offset, offset + length).toString('base64') });

async function fixture(t, hub) {
  const token = `rfn_${'c'.repeat(64)}`, otherToken = `rfn_${'d'.repeat(64)}`;
  let tokens = [token, otherToken];
  const pats = createPatStore(() => tokens);
  await pats.refresh();
  t.after(pats.close);
  const web = await listenForWebListeners({ port: 0, localPort: 0, pats, hub });
  t.after(web.close);
  const local = `http://127.0.0.1:${web.local.port}`, remote = `http://127.0.0.1:${web.web.port}`;
  const auth = { authorization: `Bearer ${token}` };
  const read = (path, at = local, headers) => fetch(`${at}/api/rec/${path}`, { headers });
  const get = (params = first, at, headers) => read(`audio?${new URLSearchParams(params)}`, at, headers);
  const post = (route, input, at = local, headers) => fetch(`${at}/api/rec/${route}`, { method: 'POST',
    headers: { origin: at, 'content-type': 'application/json', 'x-refainery-request': `rec-${route}`, ...headers },
    body: typeof input === 'string' ? input : JSON.stringify(input) });
  const otherAuth = { authorization: `Bearer ${otherToken}` };
  return { local, remote, auth, otherAuth, read, get, post, async revoke() { tokens = [otherToken]; await pats.refresh(); } };
}

// @relation(RF-SWT-REC-004, RF-SWT-REC-POD-002, scope=range_start, role=Test)
test('both valid PATs and loopback have identical podcast access and request-integrity checks', async t => {
  const calls = [];
  const f = await fixture(t, { callModule(role, method, input) {
    calls.push([role, method, input]);
    if (method === 'rec.receipt') return { result: receipt };
    if (method === 'rec.podcast') return { result: { ...receipt, action: input.action } };
    if (input.release) return { result: { id, ref, session, released: true } };
    return { result: chunk(input) };
  } });
  assert.equal((await f.get(first, f.remote)).status, 401);
  assert.equal((await f.post('play', { ...first, session }, f.remote)).status, 401);
  assert.equal((await f.post('podcast', queue, f.remote)).status, 401);
  const wrongHost = await new Promise((resolve, reject) => {
    httpRequest(`${f.local}/api/rec/audio?${new URLSearchParams(first)}`, { headers: { Host: 'wrong.invalid' } }, res => {
      res.resume(); resolve(res.statusCode);
    }).on('error', reject).end();
  });
  assert.equal(wrongHost, 403);
  assert.equal((await f.get(first, f.local, { origin: 'https://wrong.invalid' })).status, 403);
  const clients = [[f.local, {}], [f.remote, f.auth], [f.remote, f.otherAuth]];
  for (const [at, headers] of clients) {
    for (const [route, input] of [['play', { ...first, session }], ['podcast', queue]]) {
      assert.equal((await f.post(route, input, at, { ...headers, 'x-refainery-request': '' })).status, 403);
      assert.equal((await f.post(route, input, at, { ...headers, origin: 'https://wrong.invalid' })).status, 403);
      assert.equal((await f.post(route, input, at, { ...headers, 'content-type': 'text/plain' })).status, 415);
    }
    assert.equal((await f.read('play', at, headers)).status, 405);
  }
  assert.deepEqual(calls, []);
  const tail = { ...first, offset: 4, length: 8, version };
  const release = { id, ref, session, release: true };
  for (const [at, headers] of clients) {
    const response = await f.get(first, at, headers);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('cache-control'), /no-store/);
    assert.deepEqual(await response.json(), chunk(first));
    assert.deepEqual(calls.at(-1), ['rec', 'rec.audio', first]);
    const play = await f.post('play', { ...tail, session }, at, headers);
    assert.equal(play.status, 200);
    assert.deepEqual(await play.json(), chunk(tail));
    assert.deepEqual(calls.at(-1), ['rec', 'rec.play', { ...tail, session }]);
    assert.deepEqual(await (await f.post('play', release, at, headers)).json(), { id, ref, session, released: true });
    assert.deepEqual(calls.at(-1), ['rec', 'rec.play', release]);
    for (const [action, fields] of [['checkpoint', { positionMs: 123 }],
      ['checkpoint', { positionMs: 123000, durationMs: 600000 }], ['complete', {}],
      ['enqueue', { queueVersion: 0 }], ['remove', { queueVersion: 1 }],
      ['move', { queueVersion: 0, beforeId: other }], ['move', { queueVersion: 0, beforeId: '' }],
      ['move', { queueVersion: 0, beforeId: id }]]) {
      const input = { operationId, id, action, ...fields };
      const response = await f.post('podcast', input, at, headers);
      assert.equal(response.status, 200, action);
      assert.deepEqual(await response.json(), { ...receipt, action });
      assert.deepEqual(calls.at(-1), ['rec', 'rec.podcast', input]);
    }
    assert.deepEqual(await (await f.read(`receipt?operationId=${operationId}`, at, headers)).json(), receipt);
  }
});

test('malformed podcast input never crosses the hub', async t => {
  const f = await fixture(t, { callModule() { assert.fail('invalid request crossed the hub'); } });
  for (const query of [{ ...first, id: id.toUpperCase().replace('1', 'A') }, { ...first, ref: 'f'.repeat(64) + '\n' },
    { ...first, offset: -1 }, { ...first, offset: '1e1', version }, { ...first, offset: 1 },
    { ...first, offset: '9007199254740992', version }, { ...first, length: 0 }, { ...first, length: 196609 },
    { ...first, length: '0x20' }, { ...first, length: '4\n' }, { ...first, version: 'bad' },
    { ...first, url: 'https://publisher.invalid/episode' }, { ...first, session }]) {
    assert.equal((await f.get(query)).status, 400, JSON.stringify(query));
  }
  assert.equal((await f.read(`audio?${new URLSearchParams(first)}&id=${id}`)).status, 400);
  const withBody = await new Promise((resolve, reject) => {
    httpRequest(`${f.local}/api/rec/audio?${new URLSearchParams(first)}`, { headers: { 'Content-Length': 2 } }, res => {
      res.resume(); resolve(res.statusCode);
    }).on('error', reject).end('{}');
  });
  assert.equal(withBody, 400);
  for (const [route, input] of [
    ['play', { ...first, session: 'path/../secret' }], ['play', { ...first, session, offset: '0' }],
    ['play', { ...first, session, release: true }], ['play', { id, ref, session, release: false }],
    ['play', { ...first, session, url: 'https://publisher.invalid/episode' }],
    ['podcast', { ...queue, positionMs: 123 }], ['podcast', { ...queue, queueVersion: -1 }],
    ['podcast', { operationId, id, action: 'move', queueVersion: 0 }],
    ['podcast', { operationId, id, action: 'checkpoint', positionMs: 1.5 }],
    ['podcast', { operationId, id, action: 'checkpoint', positionMs: 1, durationMs: 0 }],
    ['podcast', { operationId, id, action: 'checkpoint', positionMs: 101, durationMs: 100 }],
    ['podcast', { operationId, id, action: 'complete', read: true }],
    ['podcast', JSON.stringify(queue).slice(0, -1) + ',"\\u0069d":"' + id + '"}'],
    ['podcast', { ...queue, action: 'toString' }],
  ]) assert.equal((await f.post(route, input)).status, 400, JSON.stringify(input));
  assert.equal((await f.post('play', ' '.repeat(4097))).status, 413);
});

test('chunk and mutation replies fail closed on mismatched, oversized or leaking payloads', async t => {
  let answer;
  const f = await fixture(t, { callModule: () => answer });
  const resumed = { ...first, offset: 1, version };
  const good = chunk(resumed);
  for (const patch of [{ id: other }, { ref: other }, { version: other }, { offset: 0 }, { mime: 'text/html' },
    { total: 536870913 }, { total: 1 }, { total: '23' }, { data: 'AA==' }, { data: good.data + '\n' },
    { data: Buffer.alloc(196609).toString('base64') }, { url: 'https://private.invalid/episode' }, { pending: true }]) {
    answer = { result: { ...good, ...patch } };
    assert.equal((await f.get(resumed)).status, 502, Object.keys(patch).join());
    assert.equal((await f.post('play', { ...resumed, session })).status, 502);
  }
  for (const status of [404, 409, 416, 503]) {
    answer = { status, detail: 'private source' };
    const response = await f.get();
    assert.equal(response.status, status);
    assert.doesNotMatch(await response.text(), /private source/);
  }
  answer = { status: 409, result: chunk(first) };
  assert.equal((await f.get()).status, 409);
  answer = { result: { id, ref, pending: true } };
  assert.deepEqual(await (await f.get()).json(), answer.result);
  assert.deepEqual(await (await f.post('play', { ...first, session })).json(), answer.result);
  answer = { result: { id, ref, session: 'wrong_session', released: true } };
  assert.equal((await f.post('play', { id, ref, session, release: true })).status, 502);
  for (const patch of [{ accepted: false }, { action: 'bad' }, { operationId: 'other-op-id' },
    { cursor: `${cursor}:6` }, { read: true }, { queueVersion: -1 }]) {
    answer = { result: { ...receipt, ...patch } };
    assert.equal((await f.post('podcast', queue)).status, 502);
    assert.equal((await f.read(`receipt?operationId=${operationId}`)).status, 502);
  }
  answer = { result: { ...receipt, action: 'remove' } };
  assert.equal((await f.post('podcast', queue)).status, 502);
});

test('sync and exact item expose safe podcast metadata; doc-v1 remains extensible', async t => {
  const folder = { id: other, title: 'Podcasts', parent: '' };
  const config = { type: 'config', id: 'config', status: 'configured', newsStatus: 'setup', podcastStatus: 'configured', queueVersion: 0 };
  const feed = { type: 'source', id: source, title: '', active: true, failed: false, success: 0, folders: [],
    newsActive: false, newsKnown: false, podcastActive: true, podcastKnown: true, podcastTitle: 'Show', podcastFolders: [folder] };
  const item = { type: 'item', id, source, ref: other, title: 'Episode', read: false, published: 0, received: 0, url: '',
    summary: '', author: '', kind: 'full', audioRef: ref, audioMime: 'audio/mp3', audioBytes: 0, durationMs: 500,
    artwork: '', season: 0, episode: 0, readAt: 0, expiresAt: 0, eligible: true, positionMs: 20, listenedAt: 4,
    completedAt: 0, queueIndex: 1 };
  const doc = { profile: 'rf-md-1', state: 'unavailable' };
  let rows = [config, feed, item];
  const f = await fixture(t, { callModule(_, method, input) {
    if (method === 'rec.item') return { result: rows.at(-1) };
    return { result: { cursor, snapshot: true, reset: false, more: false,
      rows: input.format === 'doc-v1' ? rows.map(row => row.type === 'item' ? { ...row, document: doc } : row) : rows } };
  } });
  assert.deepEqual((await (await f.read('sync')).json()).rows, rows);
  assert.deepEqual((await (await f.read('sync?format=doc-v1')).json()).rows.at(-1), { ...item, document: doc });
  assert.deepEqual(await (await f.read(`item?id=${id}`)).json(), item);
  for (const row of [{ ...config, podcastStatus: 'ready' }, { ...config, podcastStatus: 'invalid' },
    { ...feed, active: false }, { ...feed, podcastKnown: false },
    { ...feed, podcastFolders: [{ ...folder, parent: 'bad' }] }, { ...item, eligible: 1 },
    { ...item, artwork: 'https://publisher.invalid/artwork' }, { ...item, audioRef: '' },
    { ...item, audioBytes: -1 }, { ...item, audioMime: 'text/html' }, { ...item, audio: { data: audio.toString('base64') } },
    { ...item, publisherUrl: 'https://private.invalid/enclosure' }, { ...item, positionMs: '0' }]) {
    rows = [row];
    assert.equal((await f.read('sync')).status, 502, JSON.stringify(row));
    assert.equal((await f.read('sync?format=doc-v1')).status, 502);
  }
});

test('revoking one PAT stops its in-flight podcast request without cancelling loopback or another PAT', { timeout: 5000 }, async t => {
  let dispatch = Promise.withResolvers();
  const f = await fixture(t, { callModule(_, _method, input, { signal }) {
    const reply = Promise.withResolvers();
    dispatch.resolve({ reply, signal, input });
    return reply.promise;
  } });
  const play = { ...first, session };
  const revoked = f.post('play', play, f.remote, f.auth);
  const held = await dispatch.promise;
  dispatch = Promise.withResolvers();
  const local = f.post('play', play, f.local);
  const localCall = await dispatch.promise;
  dispatch = Promise.withResolvers();
  const otherPat = f.post('play', play, f.remote, f.otherAuth);
  const otherCall = await dispatch.promise;

  await f.revoke();
  assert.equal((await revoked).status, 401);
  assert.equal(held.signal.aborted, true);
  held.reply.resolve({ result: chunk(held.input) });
  assert.equal((await f.post('play', play, f.remote, f.auth)).status, 401);

  for (const [response, call] of [[local, localCall], [otherPat, otherCall]]) {
    assert.equal(call.signal.aborted, false);
    call.reply.resolve({ result: chunk(call.input) });
    assert.deepEqual(await (await response).json(), chunk(play));
  }
});

test('client disconnect and REC disconnect stop in-flight podcast deliveries', { timeout: 5000 }, async t => {
  let dispatch = Promise.withResolvers();
  let disconnect;
  const f = await fixture(t, { onRecDisconnect(callback) { disconnect = callback; return () => {}; },
    callModule(_, method, input, { signal }) {
      const reply = Promise.withResolvers();
      dispatch.resolve({ reply, signal, input });
      return reply.promise;
    } });
  const controller = new AbortController();
  const dropped = f.get();
  let held = await dispatch.promise;
  disconnect();
  assert.equal((await dropped).status, 503);
  assert.equal(held.signal.aborted, true);
  held.reply.resolve({ result: chunk(held.input) });

  dispatch = Promise.withResolvers();
  const request = fetch(`${f.local}/api/rec/audio?${new URLSearchParams(first)}`, { signal: controller.signal });
  held = await dispatch.promise;
  const stopped = once(held.signal, 'abort');
  controller.abort();
  await assert.rejects(request, { name: 'AbortError' });
  await stopped;
  held.reply.resolve({ result: chunk(held.input) });
});

test('registered REC hub preserves range errors and discards cancelled late replies', { timeout: 5000 }, async t => {
  const key = 'b'.repeat(64);
  const hub = await listenForFloor({ port: 0, key: 'a'.repeat(64), modules: { rec: key } });
  t.after(hub.close);
  const peer = new WebSocket(`ws://127.0.0.1:${hub.port}/modules/rec`, 'refainery.module.v2',
    { headers: { authorization: `Bearer ${key}` } });
  t.after(() => peer.terminate());
  await once(peer, 'open');
  const send = message => peer.send(JSON.stringify({ jsonrpc: '2.0', ...message }));
  const message = async () => JSON.parse((await once(peer, 'message'))[0]);
  let next = message();
  send({ id: 'register', method: 'noc.register' });
  assert.equal((await next).result.registered, true);
  const f = await fixture(t, hub);
  next = message();
  const controller = new AbortController();
  const cancelled = fetch(`${f.local}/api/rec/audio?${new URLSearchParams(first)}`, { signal: controller.signal });
  const held = await next;
  assert.deepEqual([held.method, held.params], ['rec.audio', first]);
  controller.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  send({ id: held.id, result: chunk(first) });
  next = message();
  const invalid = f.get({ ...first, offset: audio.length, version }, f.remote, f.auth);
  const range = await next;
  send({ id: range.id, error: { code: -32000, message: 'private', data: { status: 416 } } });
  assert.equal((await invalid).status, 416);

  const maxBytes = Buffer.alloc(first.length, 25);
  next = message();
  const full = f.get();
  const pull = await next;
  const result = { ...chunk(first), total: 536870912, data: maxBytes.toString('base64') };
  send({ id: pull.id, result });
  assert.deepEqual(await (await full).json(), result);

  next = message();
  const lost = f.post('podcast', queue);
  assert.equal((await next).method, 'rec.podcast');
  peer.close();
  assert.equal((await lost).status, 504);
  assert.equal((await f.get()).status, 503);
  assert.equal((await f.read(`receipt?operationId=${operationId}`)).status, 503);
});

test('a module route grant cannot bypass the HELM podcast intent boundary', { timeout: 5000 }, async t => {
  const key = 'a'.repeat(64);
  const hub = await listenForFloor({ port: 0, key, modules: { rec: 'b'.repeat(64) },
    routes: [{ from: 'floor', to: 'rec', methods: ['rec.play'] }] });
  t.after(hub.close);
  const peer = new WebSocket(`ws://127.0.0.1:${hub.port}/modules/floor`, 'refainery.module.v2',
    { headers: { authorization: `Bearer ${key}` } });
  t.after(() => peer.terminate());
  await once(peer, 'open');
  const send = message => peer.send(JSON.stringify({ jsonrpc: '2.0', ...message }));
  const message = async () => JSON.parse((await once(peer, 'message'))[0]);
  let next = message();
  send({ id: 'register', method: 'noc.register' });
  assert.equal((await next).result.registered, true);
  next = message();
  send({ id: 'play', method: 'noc.call', params: { to: 'rec', method: 'rec.play', params: { ...first, session } } });
  assert.equal((await next).error.data.status, 403);
});
// @relation(RF-SWT-REC-004, RF-SWT-REC-POD-002, scope=range_end)
