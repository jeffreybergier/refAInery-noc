import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { createPatStore } from '../source/pats.js';
import { listenForFloor } from '../source/floor-hub.js';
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
  return { get, stream, change, monitoring, port: web.port, scans: () => scans, async set(rows, requests = []) {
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

/** Open a live stream and return its first event, or the refused response. */
async function openStream(base, headers = bearer(patA)) {
  const response = await fetch(base + '/api/pi-sessions/events', { headers, signal: AbortSignal.timeout(4000) });
  if (response.status !== 200) return response;
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  for (;;) {
    const match = /^event: (\w+)\ndata: (.*)$/m.exec(buffer);
    if (match) return { status: 200, event: match[1], data: JSON.parse(match[2]), close: () => reader.cancel() };
    const chunk = await reader.read();
    if (chunk.done) return { status: 200, event: undefined };
    buffer += chunk.value;
  }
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

// @relation(RF-SYST-038, scope=line, role=Test)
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

// @relation(RF-SWT-NOC-003, RF-SYST-022, scope=line, role=Test)
test('the sixty-fifth live stream is refused until a viewer leaves', async t => {
  const f = await fixture(t);
  const base = `http://127.0.0.1:${f.port}`;
  const viewers = [];
  for (let index = 0; index < 64; index++) {
    const viewer = await openStream(base);
    assert.equal(viewer.status, 200, `viewer ${index} is admitted`);
    assert.equal(viewer.event, 'snapshot', `viewer ${index} receives its baseline frame`);
    t.after(() => viewer.close().catch(() => {}));
    viewers.push(viewer);
  }
  assert.deepEqual(f.monitoring, [true], 'one monitoring switch covers all 64 registered viewers');
  const refused = await openStream(base);
  assert.equal(refused.status, 503, 'the sixty-fifth simultaneous stream is refused instead of started');
  assert.equal(refused.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.deepEqual(await refused.json(), { error: 'FLOOR is unavailable or not ready.' }, 'a refused stream carries no event body');
  await viewers.pop().close();
  let admitted;
  for (let tries = 0; !admitted && tries < 100; tries++) {
    const retry = await openStream(base);
    if (retry.status === 200 && retry.event === 'snapshot') admitted = retry;
    else await delay(10);
  }
  assert.ok(admitted, 'a slot is granted again once a viewer disconnects');
  t.after(() => admitted.close().catch(() => {}));
  assert.deepEqual(f.monitoring, [true], 'releasing one viewer of many stops no monitoring');
});

// @relation(RF-SWT-NOC-004, RF-SYST-023, scope=line, role=Test)
test('unavailable FLOOR state is reported instead of an empty session list', async t => {
  let connected = true, scanFails = false, rows = [];
  const pats = createPatStore(() => [patA]);
  await pats.refresh();
  t.after(pats.close);
  const hub = {
    floorConnected: () => connected,
    setSessionMonitoring() {},
    call: async () => {
      if (!connected || scanFails) throw new Error('the module scan failed');
      return { result: { rows, requests: [] } };
    },
  };
  const web = await listenForWeb({ hub, pats, port: 0, feedOptions: { history: 3, interval: 100 } });
  t.after(web.close);
  const base = `http://127.0.0.1:${web.port}`;
  const call = async (method, path) => {
    const response = await fetch(base + path, { method, headers: bearer(patA), signal: AbortSignal.timeout(4000) });
    const text = await response.text();
    return { status: response.status, text, json: () => JSON.parse(text) };
  };
  const empty = await call('GET', '/api/pi-sessions');
  assert.deepEqual({ status: empty.status, text: empty.text }, { status: 200, text: '{"sessions":[]}' },
    'a connected FLOOR with no transcripts is a genuine empty list');
  assert.equal((await call('HEAD', '/api/pi-sessions/events')).status, 200);

  connected = false;
  const disconnected = await call('GET', '/api/pi-sessions');
  assert.equal(disconnected.status, 503);
  assert.match(disconnected.json().error, /No headless FLOOR is connected to NOC/);
  assert.equal((await call('HEAD', '/api/pi-sessions/events')).status, 503, 'the stream route is not offered either');
  assert.doesNotMatch(disconnected.text, /"sessions"/, 'unavailability is not disguised as an empty list');

  connected = true;
  scanFails = true;
  const failed = await call('GET', '/api/pi-sessions');
  assert.equal(failed.status, 503);
  assert.match(failed.json().error, /NOC could not load session data from FLOOR/);
  assert.notEqual(failed.text, disconnected.text, 'a lost FLOOR and a failed scan are distinct outcomes');

  scanFails = false;
  rows = [row(keyA, '1')];
  assert.deepEqual((await call('GET', '/api/pi-sessions')).json(), { sessions: [row(keyA, '1').session] });
});

// @relation(RF-SYST-034, scope=line, role=Test)
test('a stream reopened after a module outage presents the authoritative state at rest', async t => {
  const hubKey = '3'.repeat(64);
  const h = await listenForFloor({ port: 0, key: hubKey, heartbeat: 100 });
  t.after(h.close);
  const pats = createPatStore(() => [patA]);
  await pats.refresh();
  t.after(pats.close);
  const listeners = new Set();
  const hub = {
    floorConnected: () => h.floorConnected(),
    call: (method, params) => h.call(method, params),
    setSessionMonitoring: active => h.call('floor.sessionMonitor', { active }),
    onFloorChange: handler => {
      listeners.add(handler);
      return () => listeners.delete(handler);
    },
  };
  const web = await listenForWeb({ hub, pats, port: 0, feedOptions: { history: 3, interval: 100 } });
  t.after(web.close);
  const base = `http://127.0.0.1:${web.port}`;
  const connectPeer = async view => {
    const ws = new WebSocket(`ws://127.0.0.1:${h.port}/modules/floor`, 'refainery.module.v2',
      { headers: { Authorization: `Bearer ${hubKey}` } });
    t.after(() => ws.terminate());
    ws.on('error', () => {}); // A torn-down fixture peer is asserted through NOC's answers.
    const buffered = [], waiting = [];
    let closed = false;
    ws.on('message', raw => {
      const message = JSON.parse(raw.toString());
      if (message.method === 'floor.sessionMonitor') ws.send(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { active: true } }));
      else if (message.method === 'floor.sessionSnapshot') {
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: view() }));
      } else if (typeof message.method === 'string') {
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } }));
      }
      if (waiting.length) waiting.shift()(message); else buffered.push(message);
    });
    ws.on('close', () => { closed = true; for (const wake of waiting.splice(0)) wake(null); });
    const next = () => buffered.length ? Promise.resolve(buffered.shift())
      : closed ? Promise.resolve(null) : new Promise(resolve => waiting.push(resolve));
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    ws.send(JSON.stringify({ jsonrpc: '2.0', id: 'peer-register', method: 'noc.register' }));
    assert.deepEqual((await next())?.result, { registered: true, notifications: true },
      'NOC registers the fixture FLOOR before applying operations');
    return { ws, next };
  };
  const list = async () => {
    const response = await fetch(`${base}/api/pi-sessions`, { headers: bearer(patA), signal: AbortSignal.timeout(4000) });
    return { status: response.status, text: await response.text() };
  };

  let view = { rows: [row(keyA, '1')], requests: [] };
  const first = await connectPeer(() => view);
  const viewer = await openStream(base);
  assert.equal(viewer.event, 'snapshot');
  assert.deepEqual(viewer.data.sessions, [row(keyA, '1').session]);

  // NOC loses FLOOR while the module's state moves on; the change is never delivered live.
  view = { rows: [row(keyA, '2'), row(keyB, '1')], requests: [] };
  first.ws.terminate();
  let blind;
  for (let tries = 0; !blind && tries < 100; tries++) {
    const answer = await list();
    if (answer.status === 503) blind = answer;
    else await delay(10);
  }
  assert.ok(blind, 'the disconnected window reports unavailability');
  assert.match(blind.text, /No headless FLOOR is connected to NOC/);
  assert.doesNotMatch(blind.text, /"sessions"/, 'a lost module is never substituted with an empty list');

  await connectPeer(() => view);
  let reconnected;
  for (let tries = 0; !reconnected && tries < 100; tries++) {
    const answer = await list();
    if (answer.status === 200) reconnected = answer;
    else await delay(10);
  }
  assert.ok(reconnected, 'the reopened view is served once the module is back');
  assert.deepEqual(JSON.parse(reconnected.text).sessions.map(session => session.title), ['Title 2', 'Title 1']);
  const reopened = await openStream(base);
  assert.equal(reopened.event, 'snapshot', 'the first frame after reconnect is a fresh baseline, not a replay');
  assert.deepEqual(reopened.data.sessions, [row(keyA, '2').session, row(keyB, '1').session],
    'the snapshot carries the authoritative post-outage state without missed live updates');
  t.after(() => reopened.close().catch(() => {}));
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

// @relation(RF-SYST-035, RF-SWT-NOC-012, scope=line, role=Test)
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

// @relation(RF-SWT-NOC-010, scope=line, role=Test)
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

// @relation(RF-SYST-043, scope=line, role=Test)
test('a keyed detail stream signals only its selected session and refuses a malformed key', async t => {
  const f = await fixture(t);
  const events = key => `/api/pi-sessions/events${key === undefined ? '' : `?key=${key}`}`;
  // A detail view addresses the one session it shows. The key grammar is the
  // router's, so a malformed key is refused before the feed is ever reached.
  for (const bad of ['zz', keyA.slice(0, 63), `${keyA}z`, 'A'.repeat(64)]) {
    const refused = await f.get(events(bad));
    assert.equal(refused.status, 400, `the malformed key ${JSON.stringify(bad)} is refused`);
    assert.deepEqual(await refused.json(), { error: 'Invalid request or ineligible root.' });
  }
  assert.deepEqual(f.monitoring, [], 'a refused key registers no viewer and switches no monitoring');

  // A reader that can be asked whether the feed wrote anything without taking
  // the frame a later read waits for: parsed frames are queued as they arrive.
  const silent = {};
  const watch = async path => {
    const response = await f.get(path);
    assert.equal(response.status, 200, `the ${path} stream is admitted`);
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    t.after(() => reader.cancel().catch(() => {}));
    const queue = [], awake = [];
    let buffer = '';
    (async () => {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) return;
        buffer += chunk.value;
        let cut;
        while ((cut = buffer.indexOf('\n\n')) !== -1) {
          const match = /^event: (\w+)\ndata: (.*)$/s.exec(buffer.slice(0, cut));
          buffer = buffer.slice(cut + 2);
          if (match) queue.push({ event: match[1], data: JSON.parse(match[2]) });
        }
        while (awake.length) awake.shift()();
      }
    })().catch(() => {}); // A torn-down fixture stream is asserted through other answers.
    return {
      /** The next frame, or `silent` when the feed wrote none within the window. */
      async next(window = 200) {
        for (;;) {
          if (queue.length) return queue.shift();
          const arrival = new Promise(resolve => awake.push(resolve));
          if (await Promise.race([arrival, delay(window).then(() => silent)]) !== silent) continue;
          return silent;
        }
      },
    };
  };

  // The keyed stream opens on its selected session's availability, not on the
  // list baseline an unkeyed browser viewer is given.
  const detail = await watch(events(keyA));
  assert.deepEqual(await detail.next(), { event: 'session', data: { available: true } },
    'a keyed detail stream opens with its selected session availability, not a list snapshot');
  assert.deepEqual(f.monitoring, [true], 'the admitted keyed viewer is the viewer that switches monitoring on');
  const list = await f.stream({ path: events() });
  assert.equal((await list.next()).event, 'snapshot', 'an unkeyed browser viewer keeps the list baseline');

  // The unrelated session moving is the whole point of the keyed branch: the
  // unkeyed viewer is patched for it while the keyed viewer hears nothing.
  await f.set([row(keyA, '1'), row(keyB, '2')]);
  assert.deepEqual(await list.next(), { event: 'sessions', data: { upserts: [row(keyB, '2').session], removals: [] } },
    'the unkeyed browser viewer on the same feed is patched for the unrelated session');
  assert.equal(await detail.next(), silent, 'an unrelated session upsert emits no frame on the keyed stream');

  await f.set([row(keyA, '2'), row(keyB, '2')]);
  assert.deepEqual(await detail.next(), { event: 'session', data: { available: true } },
    'a change to the selected session signals its availability');
  assert.equal(await detail.next(), silent, 'one change to the selected session signals once and not again');
  assert.deepEqual(await list.next(), { event: 'sessions', data: { upserts: [row(keyA, '2').session], removals: [] } },
    'the same change still patches the unkeyed viewer, so the feed is not quiesced');

  // Removing an unrelated session is silent too; removing the selected one
  // reports its disappearance instead of leaving a view of a gone session.
  await f.set([row(keyA, '2')]);
  assert.equal(await detail.next(), silent, 'an unrelated session removal emits no frame on the keyed stream');
  assert.deepEqual(await list.next(), { event: 'sessions', data: { upserts: [], removals: [keyB] } },
    'the unkeyed browser viewer is patched for the unrelated removal');
  await f.set([]);
  assert.deepEqual(await detail.next(), { event: 'session', data: { available: false } },
    'removing the selected session signals that it is no longer available');
  assert.deepEqual(await list.next(), { event: 'sessions', data: { upserts: [], removals: [keyA] } },
    'the unkeyed browser viewer is patched for the selected session removal');
});
