import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import test from 'node:test';
import { createBunk } from '../source/bunk.js';
import { createPatStore } from '../source/pats.js';
import { listenForWebListeners } from '../source/web.js';

const window = { from: '2027-02-28', until: '2030-03-01', zone: 'Asia/Tokyo' };
const id = n => n.toString(16).padStart(64, '0');
const book = name => ({ type: 'book', id: id(1), name });
const page = result => JSON.parse(result.json);

function fixture(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let provider = async () => [book('Current')], reads = 0;
  const sync = createBunk({ store: '/synthetic/unused', readBunk: () => { reads++; return provider(); } });
  return {
    get reads() { return reads; },
    request: (query = {}, identity = 'fixture-a', authorized = () => true) =>
      sync(new URLSearchParams({ ...window, ...query }), identity, authorized),
    defer() {
      const gate = Promise.withResolvers();
      provider = () => gate.promise;
      t.after(() => gate.resolve([]));
      return gate;
    },
    current() { provider = async () => [book('Current')]; },
  };
}

async function beforeClientDeadline(t, response) {
  t.mock.timers.tick(7_000);
  assert.deepEqual(await Promise.race([response, turn().then(() => 'still waiting for provider')]), { status: 503 });
}

// @relation(RF-SWT-BUNK-NOC, scope=range_start, role=Test)
test('a read slower than HELM is picked up once and its thousands of rows paginate immutably', async t => {
  const f = fixture(t), gate = f.defer();
  const calendars = Array.from({ length: 3 }, (_, i) => ({ type: 'calendar', id: id(2 + i), name: `Cal ${i}`, color: '' }));
  const rows = [...calendars, ...Array.from({ length: 2400 }, (_, i) => ({
    type: 'occurrence', id: id(10 + i), parent: calendars[i % 3].id, title: `Event ${i}`, location: '',
    start: '2028-01-01', end: '2028-01-02', allDay: true, recurring: false, fields: [],
  }))];
  const initial = f.request(), concurrent = f.request();
  await beforeClientDeadline(t, initial);
  assert.deepEqual(await concurrent, { status: 503 });
  t.mock.timers.tick(30_000);
  assert.deepEqual(await f.request(), { status: 503 }); // Still pending, not restarted.
  assert.equal(f.reads, 1);
  gate.resolve(rows);
  f.current();
  await turn();
  t.mock.timers.tick(30_000); // HELM's next poll.
  let next = page(await f.request());
  assert.equal(next.reset, true);
  assert.equal(next.more, true);
  assert.equal(f.reads, 1);
  const pickedUp = [...next.rows];
  const continuation = { cursor: next.cursor };
  assert.deepEqual(page(await f.request()).rows, [book('Current')]); // No stale first-page cache.
  for (let i = 0; next.more && i < 25; i++) {
    next = page(await f.request({ cursor: next.cursor }));
    assert.equal(next.reset, false);
    pickedUp.push(...next.rows);
  }
  assert.equal(next.more, false);
  assert.deepEqual(pickedUp, rows);
  assert.deepEqual(page(await f.request(continuation)).rows, rows.slice(100, 200));
  assert.equal(f.reads, 2);
});

test('deferred deltas require exactly the same identity, window, zone and base cursor', async t => {
  const f = fixture(t);
  const base = page(await f.request()).cursor;
  const gate = f.defer();
  await beforeClientDeadline(t, f.request({ cursor: base }));
  gate.resolve([book('Deferred edit')]);
  f.current();
  await turn();
  assert.deepEqual(await f.request({ cursor: base }, 'fixture-a', () => false), { status: 401 });
  for (const [query, identity] of [
    [{ cursor: base }, 'fixture-b'],
    [{ cursor: base, zone: 'UTC' }],
    [{ cursor: base, from: '2027-03-01', until: '2030-03-02' }],
    [{ cursor: id(1000) }],
    [{}],
  ]) assert.ok(page(await f.request(query, identity)).rows.every(row => row.name === 'Current'));
  const pickedUp = page(await f.request({ cursor: base }));
  assert.equal(pickedUp.reset, false);
  assert.deepEqual(pickedUp.rows, [book('Deferred edit')]);
  assert.deepEqual(page(await f.request({ cursor: base })).rows, []);
});

test('unclaimed results expire and slow failures are not cached', async t => {
  const f = fixture(t);
  const late = f.defer();
  await beforeClientDeadline(t, f.request());
  late.resolve([book('Expired')]);
  await turn();
  t.mock.timers.tick(120_000);
  const failed = f.defer();
  await beforeClientDeadline(t, f.request());
  failed.reject(new Error('private synthetic diagnostic'));
  f.current();
  await turn();
  assert.deepEqual(page(await f.request()).rows, [book('Current')]);
  assert.equal(f.reads, 3);
});

test('in-flight requests occupy at most two distinct provider slots', async t => {
  const f = fixture(t), gate = f.defer();
  const a = f.request(), b = f.request({}, 'fixture-b');
  assert.deepEqual(await f.request({ zone: 'UTC' }), { status: 503 });
  await beforeClientDeadline(t, a);
  assert.deepEqual(await b, { status: 503 });
  assert.deepEqual(await f.request({ cursor: id(1000) }), { status: 503 });
  assert.equal(f.reads, 2);
  gate.resolve([]);
});
test('a disconnected HTTP client can retry with a session for the same PAT; a revoked PAT cannot continue', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const pat = `rfn_${'a'.repeat(64)}`;
  let allowed = [pat];
  const pats = createPatStore(() => allowed);
  t.after(pats.close);
  await pats.refresh();
  const entered = Promise.withResolvers(), gate = Promise.withResolvers();
  t.after(() => gate.resolve([]));
  let reads = 0;
  const listeners = await listenForWebListeners({ hub: {}, pats, port: 0, localPort: 0,
    bunk: { store: '/synthetic/unused', readBunk: () => { reads++; entered.resolve(); return gate.promise; } } });
  t.after(listeners.close);
  const url = `http://127.0.0.1:${listeners.web.port}/api/bunk/sync?${new URLSearchParams(window)}`;
  const controller = new AbortController();
  const first = fetch(url, { signal: controller.signal, headers: { authorization: `Bearer ${pat}` } });
  await Promise.race([entered.promise, first.then(r => assert.fail(`unexpected HTTP ${r.status}`))]);
  controller.abort();
  await assert.rejects(first, { name: 'AbortError' });
  t.mock.timers.tick(8_000);
  const rows = Array.from({ length: 101 }, (_, i) => ({ ...book(`Deferred ${i}`), id: id(i + 1) }));
  gate.resolve(rows);
  await turn();
  t.mock.timers.tick(30_000);
  const headers = { cookie: `rfn_session=${pats.login(pat)}` };
  const response = await fetch(url, { headers });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('cache-control'), /no-store/);
  const pickedUp = await response.json();
  assert.deepEqual(pickedUp.rows, rows.slice(0, 100));
  assert.equal(pickedUp.more, true);
  assert.equal(reads, 1);
  allowed = [];
  await pats.refresh();
  const denied = await fetch(`${url}&cursor=${pickedUp.cursor}`, { headers });
  assert.equal(denied.status, 401);
  assert.doesNotMatch(await denied.text(), /Deferred|rows|cursor/);
});
// @relation(RF-SWT-BUNK-NOC, scope=range_end)
