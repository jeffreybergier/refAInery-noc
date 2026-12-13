import test from 'node:test';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { createPatStore } from '../source/pats.js';
import { listenForWebListeners } from '../source/web.js';

const pat = `rfn_${'f'.repeat(64)}`;
const bearer = { Authorization: `Bearer ${pat}` };
const bad = { Authorization: 'Bearer invalid' };

async function fixture(t, messPreview, hub = {}) {
  let tokens = [pat];
  const pats = createPatStore(() => tokens);
  await pats.refresh();
  t.after(pats.close);
  const opened = await listenForWebListeners({ hub, pats, port: 0, localPort: 0, messPreview });
  t.after(opened.close);
  return {
    local: `http://127.0.0.1:${opened.local.port}`,
    remote: `http://127.0.0.1:${opened.web.port}`,
    revoke: async () => { tokens = []; await pats.refresh(); },
  };
}

test('NOC home links to modules; FLOOR preserves list, settings and detail bookmarks', async t => {
  const { local, remote } = await fixture(t);
  for (const [base, headers] of [[local, {}], [remote, bearer]]) {
    const home = await fetch(base, { headers });
    assert.equal(home.status, 200);
    const page = await home.text();
    assert.match(page, /href="\/floor"/);
    assert.match(page, /href="\/mess"/);
    assert.doesNotMatch(page, /id="intake"/);
    for (const path of ['/floor', '/floor?tab=desk', '/sessions', '/?tab=desk', '/goals']) {
      const floor = await fetch(base + path, { headers });
      assert.equal(floor.status, 200, path);
      assert.match(await floor.text(), /id="intake"/, path);
    }
    const detail = await fetch(`${base}/sessions/${'b'.repeat(64)}`, { headers });
    assert.equal(detail.status, 200);
    assert.match(await detail.text(), /id="session-tier"/);
  }
  assert.equal((await fetch(remote + '/floor')).status, 401);
});

test('MESS pages and preview are PAT-free only on the dedicated local listener', async t => {
  const { local, remote, revoke } = await fixture(t, true);
  assert.match(await (await fetch(`${local}/mess`)).text(), /id="mess-history"/);
  assert.equal((await fetch(`${local}/api/mess/preview`)).status, 200);
  for (const base of [remote]) {
    for (const headers of [{}, bad]) {
      const page = await fetch(`${base}/mess`, { headers });
      assert.equal(page.status, 401);
      assert.doesNotMatch(await page.text(), /id="mess-history"/);
      for (const method of ['GET', 'HEAD']) {
        const data = await fetch(`${base}/api/mess/preview`, { method, headers });
        assert.equal(data.status, 401);
        assert.doesNotMatch(await data.text(), /Fixture chat/);
      }
    }
    assert.equal((await fetch(`${base}/mess`, { headers: bearer })).status, 200);
    const login = await fetch(`${base}/mess`, { method: 'POST', redirect: 'manual',
      headers: { Origin: base, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ pat }) });
    assert.equal(login.status, 303);
    assert.equal(login.headers.get('location'), '/mess');
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const data = await fetch(`${base}/api/mess/preview`, { headers: { Cookie: cookie } });
    assert.equal(data.status, 200);
    assert.equal(data.headers.get('cache-control'), 'no-store');
    const preview = await data.json();
    assert.equal(preview.conversations.length, 2);
    assert.ok(preview.conversations.every(chat => chat.messages.length > 0));
    assert.equal((await fetch(`${base}/api/mess/preview`, { method: 'POST', headers: bearer })).status, 404);
  }
  await revoke();
  assert.equal((await fetch(`${remote}/api/mess/preview`, { headers: bearer })).status, 401);
  assert.equal((await fetch(`${local}/api/mess/preview`)).status, 200);
});

test('MESS preview data is opt-in and never falls back to demonstration messages', async t => {
  const { local } = await fixture(t);
  assert.equal((await fetch(`${local}/api/mess/preview`, { headers: bearer })).status, 503);
});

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
  const { local, remote, revoke } = await fixture(t, false, hub);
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

test('MESS sends require same-origin intent on both listeners and PAT on the protected listener', async t => {
  const calls = [];
  const hub = { async callModule(...args) {
    calls.push(args);
    return { result: { operationId: args[2].operationId, status: 'matrix-accepted', eventId: '$sent' } };
  } };
  const { local, remote, revoke } = await fixture(t, false, hub);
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
  const { local, remote, revoke } = await fixture(t, false, hub);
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

test('synthetic preview never dispatches a MESS send', async t => {
  const { local } = await fixture(t, true, { callModule() { assert.fail('preview must not contact a module'); } });
  const response = await fetch(local + '/api/mess/send', { method: 'POST', headers: { ...bearer, Origin: local,
    'X-RefAInery-Request': 'mess-send', 'Content-Type': 'application/json' }, body: JSON.stringify({
    id: '!room:matrix.test', text: 'test', operationId: `${Date.now()}-${randomUUID()}`,
  }) });
  assert.equal(response.status, 403);
});
