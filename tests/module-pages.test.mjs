import test from 'node:test';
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

test('MESS preview requires a valid PAT on both listeners including local browser login', async t => {
  const { local, remote, revoke } = await fixture(t, true);
  for (const base of [local, remote]) {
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
  assert.equal((await fetch(`${local}/api/mess/preview`, { headers: bearer })).status, 401);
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
  for (const base of [local, remote]) {
    for (const url of ['/api/mess/conversations', history]) {
      for (const headers of [{}, bad]) assert.equal((await fetch(base + url, { headers })).status, 401);
    }
  }
  assert.deepEqual(calls, []);
  const list = await fetch(local + '/api/mess/conversations', { headers: bearer });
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
