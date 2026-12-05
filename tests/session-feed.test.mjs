import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createPatStore } from '../source/pats.js';
import { listenForWeb } from '../source/web.js';

const patA = `rfn_${'a'.repeat(64)}`, patB = `rfn_${'b'.repeat(64)}`;
const keyA = '1'.repeat(64), keyB = '2'.repeat(64);
const row = (key, revision) => ({ session: { key, title: `Title ${revision}` }, revision });
const bearer = pat => ({ Authorization: `Bearer ${pat}` });

async function fixture(t) {
  let view = { rows: [row(keyA, '1'), row(keyB, '1')], requests: [] }, tokens = [patA, patB];
  const pats = createPatStore(() => tokens);
  await pats.refresh();
  let scans = 0;
  const monitoring = [];
  const hub = { setSessionMonitoring(active) { monitoring.push(active); }, call: async method => {
    assert.equal(method, 'floor.sessionSnapshot');
    scans++;
    return view ? { result: view } : { status: 503 };
  } };
  const web = await listenForWeb({ hub, pats, port: 0, feedOptions: { history: 3, interval: 100 } });
  t.after(async () => { await web.close(); pats.close(); });
  const base = `http://127.0.0.1:${web.port}`;
  const get = (path, headers = bearer(patA)) => fetch(base + path, { headers, signal: AbortSignal.timeout(4000) });
  async function stream({ cursor, headers, path = '/api/sync' } = {}) {
    const response = await get(path + (cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''), headers);
    assert.equal(response.status, 200);
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    t.after(() => reader.cancel().catch(() => {}));
    let buffer = '';
    return { close: () => reader.cancel(), async next() {
      for (;;) {
        const end = buffer.indexOf('\n\n');
        if (end !== -1) {
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const match = /^event: (\w+)\ndata: (.*)$/s.exec(frame);
          if (match) return { event: match[1], data: JSON.parse(match[2]) };
          continue;
        }
        const chunk = await reader.read();
        if (chunk.done) return null;
        buffer += chunk.value;
      }
    } };
  }
  const change = (rows, requests = []) => { view = rows ? { rows, requests } : undefined; };
  return { get, stream, change, monitoring, scans: () => scans, async set(rows, requests = []) {
    change(rows, requests);
    const response = await get('/api/pi-sessions', bearer(patB));
    assert.equal(response.status, rows ? 200 : 503);
    await response.json();
  }, async login(pat) {
    const response = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual',
      headers: { Origin: base }, body: new URLSearchParams({ pat }) });
    assert.equal(response.status, 303);
    return { Cookie: response.headers.get('set-cookie').split(';')[0] };
  }, async revoke() { tokens = [patB]; await pats.refresh(); } };
}

function apply(client, item) {
  assert.equal(item.event, 'change');
  const { upserts, removals, cursor } = item.data;
  for (const { session } of upserts) client.rows.set(session.key, session);
  for (const key of removals) client.rows.delete(key);
  client.cursor = cursor; // Clients commit projection plus cursor as one local transaction.
  return item.data;
}
const start = ({ event, data }) => {
  assert.equal(event, 'snapshot');
  return { cursor: data.cursor, rows: new Map(data.sessions.map(({ session }) => [session.key, session])) };
};

test('browser monitoring stops with the last viewer and returns a fresh baseline', async t => {
  const f = await fixture(t);
  const viewer = await f.stream({ path: '/api/pi-sessions/events' });
  assert.equal((await viewer.next()).event, 'snapshot');
  assert.deepEqual(f.monitoring, [true]);
  await viewer.close();
  for (let tries = 0; f.monitoring.length < 2 && tries < 20; tries++) await delay(10);
  assert.deepEqual(f.monitoring, [true, false]);
  const count = f.scans();
  f.change([row(keyA, 'new')]);
  await delay(250);
  assert.equal(f.scans(), count);
  const reopened = await f.stream({ path: '/api/pi-sessions/events' });
  assert.deepEqual(await reopened.next(), { event: 'snapshot', data: { sessions: [row(keyA, 'new').session], requests: [] } });
});

test('session asset versions match the served content and revalidation still requires authentication', async t => {
  const f = await fixture(t);
  const page = await f.get('/sessions');
  assert.equal(page.headers.get('cache-control'), 'no-store');
  const [, path, hash] = /"(\/assets\/sessions\.js)\?v=([a-f0-9]{64})"/.exec(await page.text());
  const versioned = `${path}?v=${hash}`;
  const response = await f.get(versioned);
  assert.match(response.headers.get('cache-control'), /private,.*immutable/);
  assert.equal(createHash('sha256').update(Buffer.from(await response.arrayBuffer())).digest('hex'), hash);
  for (const id of [path, `${path}?v=other`]) {
    assert.doesNotMatch((await f.get(id)).headers.get('cache-control'), /immutable/);
  }
  const conditional = { 'If-None-Match': response.headers.get('etag') };
  assert.equal((await f.get(versioned, conditional)).status, 401);
  assert.equal((await f.get(versioned, { ...conditional, ...bearer(patA) })).status, 304);
  assert.equal((await f.get('/api/pi-sessions')).headers.get('cache-control'), 'no-store');
});

test('two clients resume independently, transition to live in order, and reset an expired cursor', async t => {
  const f = await fixture(t);
  const directory = await mkdtemp(join(tmpdir(), 'refainery-sync-clients-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const local = (device, state) => {
    const db = new DatabaseSync(join(directory, `${device}.sqlite`));
    try {
      db.exec('CREATE TABLE IF NOT EXISTS saved (id INTEGER PRIMARY KEY, cursor TEXT NOT NULL, sessions TEXT NOT NULL)');
      if (state) db.prepare('INSERT OR REPLACE INTO saved VALUES (1, ?, ?)').run(state.cursor, JSON.stringify([...state.rows]));
      const record = db.prepare('SELECT cursor, sessions FROM saved WHERE id = 1').get();
      return { cursor: record.cursor, rows: new Map(JSON.parse(record.sessions)) };
    } finally { db.close(); }
  };
  const first = await f.stream(), a = local('a', start(await first.next())), older = a.cursor;
  await first.close();
  await f.set([row(keyA, '2'), row(keyB, '1')]);
  const second = await f.stream({ headers: bearer(patB) });
  let b = local('b', start(await second.next()));
  await second.close();
  await f.set([row(keyA, '3'), row(keyB, '1')]);
  const aLive = await f.stream({ cursor: a.cursor }), bLive = await f.stream({ cursor: b.cursor, headers: bearer(patB) });
  await f.set([row(keyA, '3')]); // deletion while catch-up frames are unread
  assert.equal(apply(a, await aLive.next()).upserts[0].revision, '2');
  assert.equal(apply(a, await aLive.next()).upserts[0].revision, '3');
  assert.equal(apply(b, await bLive.next()).upserts[0].revision, '3');
  assert.deepEqual(apply(a, await aLive.next()).removals, [keyB]);
  local('b', b);
  const notSaved = await bLive.next();
  await bLive.close();
  b = local('b');
  const bResumed = await f.stream({ cursor: b.cursor, headers: bearer(patB) });
  const replay = await bResumed.next();
  assert.deepEqual(replay, notSaved);
  apply(b, replay);
  assert.deepEqual(local('a', a), local('b', b));
  await f.set([row(keyA, '4')]);
  const reset = await f.stream({ cursor: older });
  assert.deepEqual(await reset.next(), { event: 'reset', data: { reason: 'cursor-unavailable' } });
  const fresh = start(await reset.next());
  assert.equal(fresh.rows.get(keyA).title, 'Title 4');
  const resume = await f.stream({ cursor: fresh.cursor });
  await f.set([row(keyA, '5')]);
  assert.equal(apply(fresh, await resume.next()).upserts[0].revision, '5');
});

test('browser and sync streams enforce PAT revocation and explicitly reset after a module outage', async t => {
  const f = await fixture(t);
  for (const path of ['/sessions', '/assets/session-detail.js', '/api/pi-sessions', '/api/pi-sessions/events', '/api/sync']) {
    assert.equal((await f.get(path, {})).status, 401);
    assert.equal((await f.get(path, bearer('invalid'))).status, 401);
  }
  assert.equal((await f.get(`/api/sync?cursor=${patA}`, bearer(patB))).status, 401);
  const cookie = await f.login(patA);
  const revoked = await f.stream({ path: '/api/pi-sessions/events', headers: cookie });
  assert.equal((await revoked.next()).event, 'snapshot');
  const revokedBearer = await f.stream(), retained = await f.stream({ headers: bearer(patB) });
  assert.equal((await revokedBearer.next()).event, 'snapshot');
  const b = start(await retained.next());
  await f.revoke();
  assert.equal(await revoked.next(), null);
  assert.equal(await revokedBearer.next(), null);
  assert.equal((await f.get('/api/pi-sessions', cookie)).status, 401);
  // Reuse fixture operations with the surviving token.
  await f.set([row(keyB, '2')]);
  apply(b, await retained.next());
  assert.deepEqual([...b.rows.keys()], [keyB]);
  await f.set(null);
  assert.equal(await retained.next(), null);
  assert.equal((await f.get('/api/sync', bearer(patB))).status, 503);
  await f.set([row(keyA, '3')]);
  const reconnect = await f.stream({ cursor: b.cursor, headers: bearer(patB) });
  assert.equal((await reconnect.next()).event, 'reset');
  assert.deepEqual([...start(await reconnect.next()).rows.keys()], [keyA]);
});
