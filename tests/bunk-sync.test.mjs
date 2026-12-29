import assert from 'node:assert/strict';
import test from 'node:test';
import { createPatStore } from '../source/pats.js';
import { listenForWebListeners } from '../source/web.js';
import { listenForFloor } from '../source/floor-hub.js';
import { bunkConfig } from '../source/bunk.js';

const id = n => n.toString(16).padStart(64, '0');
const book = (n, name = `Book ${n}`) => ({ type: 'book', id: id(n), name });
const calendar = { type: 'calendar', id: id(300), name: 'Calendar', color: '#0123ab' };
const contact = { type: 'contact', id: id(301), parent: id(1), name: 'Person', sort: 'Person', mine: true,
  fields: [{ label: 'Email', value: 'fixture@example.invalid' }] };
const event = { type: 'occurrence', id: id(302), parent: calendar.id, title: 'Event', location: '',
  start: '2027-02-27T15:00:00Z', end: '2027-02-28T15:00:00Z', allDay: false, recurring: true,
  fields: [{ label: 'Starts', value: '2027-02-28 00:00 JST' }] };
const window = { from: '2027-02-28', until: '2030-03-01', zone: 'Asia/Tokyo' };
const nextWindow = { ...window, from: '2027-03-01', until: '2030-03-02' };
const token = `rfn_${'a'.repeat(64)}`, other = `rfn_${'b'.repeat(64)}`;
const bearer = authorization => ({ authorization: `Bearer ${authorization}` });

async function fixture(t, readBunk, extra) {
  let tokens = [token, other];
  const pats = createPatStore(() => tokens);
  t.after(pats.close);
  await pats.refresh();
  const opts = readBunk && { store: '/synthetic/pim', myCard: contact.id, readBunk, ...extra };
  const listeners = await listenForWebListeners({ port: 0, localPort: 0, pats, hub: {}, bunk: opts });
  t.after(listeners.close);
  const remote = `http://127.0.0.1:${listeners.web.port}`, local = `http://127.0.0.1:${listeners.local.port}`;
  const request = (query = window, { at = remote, headers = bearer(token), method = 'GET' } = {}) =>
    fetch(`${at}/api/bunk/sync?${new URLSearchParams(query)}`, { method, headers });
  return { remote, local, request, login: () => ({ cookie: `rfn_session=${pats.login(token)}` }),
    async revoke() { tokens = [other]; await pats.refresh(); } };
}

async function page(response) {
  assert.equal(response.status, 200);
  assert.match(response.headers.get('cache-control'), /no-store/);
  const bytes = await response.text();
  assert.ok(Buffer.byteLength(bytes) <= 1024 * 1024);
  const data = JSON.parse(bytes);
  assert.deepEqual(Object.keys(data).sort(), ['cursor', 'from', 'more', 'reset', 'rows', 'until', 'zone']);
  assert.match(data.cursor, /^[a-f0-9]{64}$/);
  assert.ok(data.rows.length <= 100);
  return data;
}

// @relation(RF-SWT-BUNK-NOC, scope=range_start, role=Test)
test('BUNK is opt-in and the hub cannot register a remote BUNK peer', async t => {
  const f = await fixture(t);
  assert.equal((await f.request()).status, 404);
  const listen = listenForFloor({ port: 0, key: id(1), modules: { bunk: id(2) } });
  await assert.rejects(listen.then(async hub => { await hub.close(); }), /Invalid module/);
});

test('BUNK configuration rejects invalid explicit settings without exposing their values', () => {
  assert.equal(bunkConfig({}), undefined);
  assert.deepEqual(bunkConfig({ REFAINERY_NOC_BUNK_STORE: '/isolated/store', REFAINERY_NOC_BUNK_MY_CARD: contact.id }),
    { store: '/isolated/store', myCard: contact.id });
  for (const env of [{ REFAINERY_NOC_BUNK_STORE: '' }, { REFAINERY_NOC_BUNK_STORE: 'private-relative-path' },
    { REFAINERY_NOC_BUNK_MY_CARD: contact.id },
    { REFAINERY_NOC_BUNK_STORE: '/private-path', REFAINERY_NOC_BUNK_MY_CARD: 'private-invalid-id' }]) {
    assert.throws(() => bunkConfig(env), { message: /^Invalid NOC BUNK configuration[^\n]*$/ });
    assert.throws(() => bunkConfig(env), error => !error.message.includes('private'));
  }
});

test('BUNK trusts only the dedicated local listener without PAT or session proof', async t => {
  const calls = [];
  const rows = [book(1), calendar, contact, event];
  const f = await fixture(t, async input => { calls.push(input); return rows; });
  assert.equal((await f.request(window, { headers: {} })).status, 401);
  assert.equal((await f.request(window, { headers: bearer('bad') })).status, 401);
  for (const at of [f.remote, f.local]) {
    assert.equal((await f.request(window, { at, method: 'POST' })).status, 405);
    assert.equal((await f.request(window, { at, headers: { ...bearer(token), origin: 'https://invalid.example' } })).status, 403);
    assert.equal((await f.request({ ...window, pat: token }, { at })).status, 401);
  }
  assert.deepEqual(calls, []);
  for (const [at, headers] of [[f.remote, f.login()], [f.local, {}], [f.local, bearer(token)]]) {
    const data = await page(await f.request(window, { at, headers }));
    assert.deepEqual(data, { ...window, cursor: data.cursor, reset: true, more: false, rows });
  }
  assert.deepEqual(calls[0], { ...window, store: '/synthetic/pim', myCard: contact.id });
});

test('revocation during a source read wins over both success and provider errors', async t => {
  for (const fail of [false, true]) {
    const entered = Promise.withResolvers(), finish = Promise.withResolvers();
    const f = await fixture(t, async () => {
      entered.resolve(); await finish.promise;
      if (fail) throw Object.assign(new Error('provider credential fixture'), { status: 418 });
      return [book(1, 'private fixture')];
    });
    const pending = f.request(window, { headers: fail ? bearer(token) : f.login() });
    await Promise.race([entered.promise, pending.then(r => assert.fail(`provider not called: HTTP ${r.status}`))]);
    await f.revoke();
    finish.resolve();
    const response = await pending;
    assert.equal(response.status, 401);
    assert.doesNotMatch(await response.text(), /fixture|cursor/);
  }
});

test('civil window must match clamped client dates and a named IANA zone', async t => {
  let calls = 0;
  const f = await fixture(t, async () => { calls++; return []; });
  for (const query of [{ ...window, from: '2027-02-29' }, { ...window, until: '2030-02-28' },
    { ...window, from: '2027-02-27' }, { ...window, zone: '+01:00' }, { ...window, zone: 'Mars/Olympus' },
    { ...window, cursor: `${id(1)}\n` }, { ...window, cursor: 'A'.repeat(64) },
    { ...window, from: ['2027-02-28', '2027-02-28'].join(',') }, { ...window, extra: '1' }]) {
    assert.equal((await f.request(query)).status, 400, JSON.stringify(query));
  }
  assert.equal((await fetch(`${f.remote}/api/bunk/sync?${new URLSearchParams(window)}&zone=UTC`,
    { headers: bearer(token) })).status, 400);
  assert.equal(calls, 0);
  assert.deepEqual((await page(await f.request())).rows, []);
});

test('continuations are immutable, replayable, and scoped; final cursor yields actual deltas', async t => {
  const original = Array.from({ length: 102 }, (_, i) => book(i + 1));
  let rows = structuredClone(original), reads = 0;
  const f = await fixture(t, async () => { reads++; return rows; });
  const first = await page(await f.request());
  assert.deepEqual(first.rows, original.slice(0, 100));
  assert.equal(first.reset, true);
  assert.equal(first.more, true);
  rows[101].name = 'Changed after the first page';
  rows.shift();
  rows.push(book(103));
  const continuation = { ...window, cursor: first.cursor };
  const last = await page(await f.request(continuation));
  assert.equal(last.reset, false);
  assert.equal(last.more, false);
  assert.deepEqual(last.rows, original.slice(100));
  assert.deepEqual(await page(await f.request(continuation)), last);
  assert.equal(reads, 1);
  assert.equal((await page(await f.request(continuation, { headers: bearer(other) }))).reset, true);
  assert.equal((await page(await f.request({ ...nextWindow, cursor: first.cursor }))).reset, true);
  const delta = await page(await f.request({ ...nextWindow, cursor: last.cursor }));
  assert.equal(delta.reset, false);
  assert.equal(delta.more, false);
  assert.equal(delta.from, nextWindow.from);
  assert.deepEqual(delta.rows, [rows[100], book(103), { type: 'book', id: id(1), deleted: true }]);
  const unchanged = await page(await f.request({ ...nextWindow, cursor: delta.cursor }));
  assert.deepEqual(unchanged.rows, []);
  assert.equal(unchanged.reset, false);
});

test('a large delta paginates on UTF-8 bytes and never resets on either page', async t => {
  let rows = [book(1)];
  const f = await fixture(t, async () => rows);
  const prior = await page(await f.request());
  rows = [book(2, '日'.repeat(200_000)), book(3, '日'.repeat(200_000))];
  const first = await page(await f.request({ ...window, cursor: prior.cursor }));
  assert.equal(first.more, true);
  assert.equal(first.reset, false);
  const last = await page(await f.request({ ...window, cursor: first.cursor }));
  assert.equal(last.more, false);
  assert.equal(last.reset, false);
  assert.deepEqual([...first.rows, ...last.rows], [...rows, { type: 'book', id: id(1), deleted: true }]);
});

test('expired and unknown cursors reset from a new complete read', async t => {
  let now = 0, rows = [book(1)];
  const f = await fixture(t, async () => rows, { now: () => now });
  const initial = await page(await f.request());
  now += 24 * 60 * 60_000;
  rows = [];
  for (const cursor of [initial.cursor, id(1000)]) {
    const reset = await page(await f.request({ ...window, cursor }));
    assert.equal(reset.reset, true);
    assert.deepEqual(reset.rows, []);
  }
});

test('a failed or incomplete source is not an empty result or a partial page', async t => {
  let rows = [book(1)], error;
  const f = await fixture(t, async () => { if (error) throw error; return rows; });
  const prior = await page(await f.request());
  const query = { ...window, cursor: prior.cursor };
  for (const malformed of [null, Array(3), [contact], [book(1), book(1)],
    [{ ...book(1), raw: 'private fixture' }], [book(1), { ...contact, fields: [{ label: 'Bad', value: 1 }] }],
    [{ ...calendar, color: 'not-a-color' }], [calendar, { ...event, end: '2027-02-27T15:00:00+00:00' }],
    [calendar, { ...event, allDay: true, start: '2027-02-27', end: '2027-02-28' }],
    Array.from({ length: 101 }, (_, i) => book(i + 1)).concat(book(500, '日'.repeat(400_000)))]) {
    rows = malformed;
    const response = await f.request(query);
    assert.equal(response.status, 502);
    assert.doesNotMatch(await response.text(), /private fixture|rows|cursor/);
  }
  error = Object.assign(new Error('private fixture credential'), { status: 418 });
  const failure = await f.request(query);
  assert.equal(failure.status, 502);
  assert.doesNotMatch(await failure.text(), /private fixture|credential|rows|cursor/);
  error = undefined;
  rows = [book(2)];
  assert.deepEqual((await page(await f.request(query))).rows, [book(2), { type: 'book', id: id(1), deleted: true }]);
});
// @relation(RF-SWT-BUNK-NOC, scope=range_end)
