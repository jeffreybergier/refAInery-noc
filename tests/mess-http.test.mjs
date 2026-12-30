import test from 'node:test';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { createPatStore } from '../source/pats.js';
import { listenForWebListeners } from '../source/web.js';

const pat = `rfn_${'f'.repeat(64)}`;
const bearer = { Authorization: `Bearer ${pat}` };
const bad = { Authorization: 'Bearer invalid' };

async function fixture(t, hub) {
  let tokens = [pat];
  const pats = createPatStore(() => tokens);
  await pats.refresh();
  t.after(pats.close);
  const opened = await listenForWebListeners({ hub, pats, port: 0, localPort: 0 });
  t.after(opened.close);
  return {
    local: `http://127.0.0.1:${opened.local.port}`,
    remote: `http://127.0.0.1:${opened.web.port}`,
    revoke: async () => { tokens = []; await pats.refresh(); },
  };
}

test('live MESS reads go only to the MESS hub and never fall back to samples', async t => {
  const calls = [];
  let connected = true;
  const hub = { async callModule(...args) {
    calls.push(args);
    if (!connected) return { status: 503 };
    if (args[1] === 'mess.conversations') return { result: { conversations: [
      { id: '!a:matrix.test', title: 'Same', provider: 'line', account: 'primary' },
      { id: '!b:matrix.test', title: 'Same', provider: 'imessage', account: 'primary' },
    ], next: null } };
    return { result: { messages: [{ id: '$1', text: '<img src=x>' }], next: 'opaque', coverage: 'partial' } };
  } };
  const { local, remote, revoke } = await fixture(t, hub);
  const history = '/api/mess/history?id=!a%3Amatrix.test&from=opaque';
  for (const url of ['/api/mess/conversations', history]) {
    for (const headers of [{}, bad]) assert.equal((await fetch(remote + url, { headers })).status, 401);
  }
  assert.deepEqual(calls, []);
  const list = await fetch(local + '/api/mess/conversations');
  assert.equal(list.status, 200);
  assert.equal(list.headers.get('cache-control'), 'no-store');
  assert.deepEqual((await list.json()).conversations.map(chat => chat.provider), ['line', 'imessage']);
  assert.deepEqual((await (await fetch(remote + history, { headers: bearer })).json()).messages.map(x => x.text), ['<img src=x>']);
  assert.deepEqual(calls, [['mess', 'mess.conversations', {}], ['mess', 'mess.history', { id: '!a:matrix.test', from: 'opaque' }]]);
  assert.equal((await fetch(local + '/api/mess/history?id=not-a-room', { headers: bearer })).status, 400);
  connected = false;
  assert.equal((await fetch(local + '/api/mess/conversations', { headers: bearer })).status, 503);
  await revoke();
  assert.equal((await fetch(remote + history, { headers: bearer })).status, 401);
});

test('LINE account pack scopes route authorized reads only', async t => {
  const calls = [];
  const { remote, revoke } = await fixture(t, { async callModule(...args) {
    calls.push(args);
    return { result: { packs: [] } };
  } });
  const id = `line-${'a'.repeat(64)}`;
  const path = `${remote}/api/mess/line-packs`;
  assert.equal((await fetch(`${path}?id=${id}`)).status, 401);
  assert.equal((await fetch(`${path}?id=${id}`, { headers: bearer })).status, 200);
  assert.equal((await fetch(`${path}?id=${id}&pack=sticker-1`, { headers: bearer })).status, 200);
  assert.equal((await fetch(path, { method: 'POST', headers: { ...bearer, Origin: remote,
    'Content-Type': 'application/json', 'X-RefAInery-Request': 'mess-packs' },
  body: JSON.stringify({ id, pack: 'sticker-1' }) })).status, 400);
  await revoke();
  assert.equal((await fetch(`${path}?id=${id}`, { headers: bearer })).status, 401);
  assert.deepEqual(calls, [['mess', 'mess.packs', { action: 'list', id, pack: null, asset: null }],
    ['mess', 'mess.packs', { action: 'assets', id, pack: 'sticker-1', asset: null }]]);
});

test('MESS sends require same-origin intent on both listeners and PAT on the protected listener', async t => {
  const calls = [];
  const hub = { async callModule(...args) {
    calls.push(args);
    return { result: { operationId: args[2].operationId, status: 'matrix-accepted', eventId: '$sent' } };
  } };
  const { local, remote, revoke } = await fixture(t, hub);
  const operationId = `${Date.now()}-${randomUUID()}`;
  const input = { id: '!room:matrix.test', text: ' α\n😉 ', operationId, provider: 'line', account: 'primary' };
  const statusPath = `/api/mess/send-status?operationId=${operationId}`;
  for (const base of [local, remote]) {
    const credentials = base === remote ? bearer : {};
    const headers = { ...credentials, Origin: base, 'Content-Type': 'application/json', 'X-RefAInery-Request': 'mess-send' };
    const send = (overrides, body) => fetch(`${base}/api/mess/send`, { method: 'POST',
      headers: { ...headers, ...overrides }, body: body ?? JSON.stringify(input) });
    if (base === remote) assert.equal((await send({ Authorization: 'Bearer invalid' })).status, 401);
    assert.equal((await send({ Origin: 'https://other.test' })).status, 403);
    assert.equal((await send({ 'X-RefAInery-Request': '' })).status, 403);
    assert.equal((await send({ 'Content-Type': 'text/plain' })).status, 415);
    assert.equal((await send({}, '{')).status, 400);
    assert.equal((await send({}, JSON.stringify({ ...input, text: 'x'.repeat(20000) }))).status, 413);
    if (base === remote) assert.equal((await fetch(base + statusPath)).status, 401);
    assert.equal((await send()).status, 200);
    const status = await fetch(base + statusPath, { headers: credentials });
    assert.equal(status.status, 200);
    assert.equal((await status.json()).status, 'matrix-accepted');
  }
  assert.deepEqual(calls, [...Array(2)].flatMap(() => [['mess', 'mess.send', input], ['mess', 'mess.sendStatus', { operationId }]]));
  await revoke();
  assert.equal((await fetch(remote + statusPath, { headers: bearer })).status, 401);
});

test('MESS streams are PAT-free locally; protected streams close on PAT revocation', { timeout: 3000 }, async t => {
  const listeners = new Set();
  const hub = { onMessChange(fn) { listeners.add(fn); return () => listeners.delete(fn); } };
  const { local, remote, revoke } = await fixture(t, hub);
  const streams = [];
  for (const base of [local, remote]) {
    if (base === remote) assert.equal((await fetch(base + '/api/mess/events')).status, 401);
    const response = await fetch(base + '/api/mess/events', { headers: base === remote ? bearer : {} });
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    assert.match((await reader.read()).value, /event: changed\ndata: \{\}/);
    streams.push(reader);
  }
  for (const listener of listeners) listener({ id: '!room:matrix.test' });
  for (const reader of streams) assert.match((await reader.read()).value, /!room:matrix.test/);
  await revoke();
  await assert.rejects(streams[1].read());
  for (const listener of listeners) listener({ id: '!still-local:matrix.test' });
  assert.match((await streams[0].read()).value, /!still-local:matrix.test/);
});
