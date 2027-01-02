import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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
  const operations=[];
  const hub = { setSessionMonitoring(active) { monitoring.push(active); }, call: async (method,input) => {
    if (method==='floor.sessionOperation') { operations.push(input); return {result:{marked:2}}; }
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
  const change = (rows, requests = [], flags = {}) => { view = rows ? { rows, requests, ...flags } : undefined; };
  return { get, stream, change, monitoring, operations, port: web.port, scans: () => scans, async set(rows, requests = []) {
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

/** Open a stream and return a reader that reports whether the feed wrote
 * anything: parsed frames are queued as they arrive, so `next` can answer
 * `silent` — no frame within the window — without taking the frame a later read
 * would otherwise have to wait for. */
async function watchStream(f, t, path) {
  const response = await f.get(path);
  assert.equal(response.status, 200, `the ${path} stream is admitted`);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  t.after(() => reader.cancel().catch(() => {}));
  const frames = [], awake = [];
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
        if (match) frames.push({ event: match[1], data: JSON.parse(match[2]) });
      }
      while (awake.length) awake.shift()();
    }
  })().catch(() => {}); // A torn-down fixture stream is asserted through other answers.
  const silent = {};
  return { silent,
    /** The next frame, or `silent` when the feed wrote none within the window. */
    async next(window = 200) {
      for (;;) {
        if (frames.length) return frames.shift();
        const arrival = new Promise(resolve => awake.push(resolve));
        if (await Promise.race([arrival, delay(window).then(() => silent)]) !== silent) continue;
        return silent;
      }
    } };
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

// @relation(RF-SWT-NOC-003, scope=line, role=Test)
test('goal reads require the observed sync cursor and forward only its trusted group revision',async t=>{
  const f=await fixture(t), goalRevision='b'.repeat(64);
  f.change([{...row(keyA,'1'),goalRevision},row(keyB,'1')]);
  const stream=await f.stream({path:'/api/sync?once=1'});
  const {cursor}=(await stream.next()).data;
  const base=`http://127.0.0.1:${f.port}`;
  const read=(key,query=`goal=${cursor}`)=>fetch(`${base}/api/pi-sessions/${key}/read?${query}`,{
    method:'POST',headers:{...bearer(patA),Origin:base,'X-Refainery-Request':'read'}});
  assert.equal((await read(keyA,'goal=bad')).status,400);
  assert.equal((await read(keyB)).status,409);
  assert.equal((await read(keyA)).status,200);
  const unread=`unreadGoal=${cursor}`;
  assert.equal((await read(keyA,`${unread}&goal=${cursor}`)).status,400);
  assert.equal((await read(keyA,unread)).status,200);
  // A receipt on B advances the feed, but not the revision observed for A.
  const changedB={...row(keyB,'2'),goalRevision:'a'.repeat(64)};
  await f.set([{...row(keyA,'1'),goalRevision},changedB]);
  assert.equal((await read(keyA,unread)).status,200);
  assert.equal((await read(keyB,unread)).status,409);
  assert.equal((await read(keyA,`goal=${cursor.split(':')[0]}:999`)).status,409);
  await f.set([{...row(keyA,'2'),goalRevision:'c'.repeat(64)},changedB]);
  assert.equal((await read(keyA)).status,409);
  assert.equal((await read(keyA,unread)).status,409);
  // Returning to the old token must not make a stale selection valid again.
  await f.set([{...row(keyA,'3'),goalRevision},changedB]);
  assert.equal((await read(keyA,unread)).status,409);
  assert.deepEqual(f.operations,['read-goal','unread-goal','unread-goal'].map(op=>({op,key:keyA,query:`at=${goalRevision}`})));
});

test('a one-shot FLOOR sync closes after the initial reset, snapshot and ready cursor', async t => {
  const f = await fixture(t);
  const stale = '00000000-0000-0000-0000-000000000000:0';
  const first = await f.stream({ path: `/api/sync?once=1&cursor=${encodeURIComponent(stale)}` });
  assert.equal((await first.next()).event, 'reset');
  const {cursor, rows} = start(await first.next());
  assert.equal(rows.size, 2);
  assert.deepEqual(await first.next(), {event: 'ready', data: {cursor}});
  assert.equal(await first.next(), null);
  const next = await f.stream({ path: `/api/sync?once=1&cursor=${encodeURIComponent(cursor)}` });
  assert.deepEqual(await next.next(), {event: 'ready', data: {cursor}});
  assert.equal(await next.next(), null);
  assert.equal((await f.get('/api/sync?once=0')).status, 400);
  assert.equal((await f.get('/api/sync?once=1', {})).status, 401);
});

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

// @relation(RF-SWT-NOC-035, scope=line, role=Test)
test('a partial or ambiguous FLOOR result is not an authoritative deletion', async t => {
  const f=await fixture(t);
  for (const flags of [{more:true},{complete:false},{filtered:true}]) {
    f.change([],[],flags);
    assert.equal((await f.get('/api/pi-sessions')).status,503);
  }
  f.change([row(keyA,'1'),row(keyA,'2')]);
  assert.equal((await f.get('/api/pi-sessions')).status,503);
});

// @relation(RF-SWT-NOC-035, scope=line, role=Test)
test('a saved cursor cannot replay a purged preview', async t => {
  const f = await fixture(t), stream = await f.stream(), {cursor} = start(await stream.next());
  await f.set([row(keyA,'2')]); assert.equal((await stream.next()).event,'change');
  await f.set([]); assert.deepEqual((await stream.next()).data.removals,[keyA]);
  const again = await f.stream({cursor});
  assert.equal((await again.next()).event,'reset'); assert.deepEqual((await again.next()).data.sessions,[]);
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
  for (const path of ['/', '/boot.js', '/api/pi-sessions', '/api/pi-sessions/events', '/api/sync']) {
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

  // The keyed stream opens on its selected session's availability, not on the
  // list baseline an unkeyed browser viewer is given.
  const detail = await watchStream(f, t, events(keyA));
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
  assert.equal(await detail.next(), detail.silent, 'an unrelated session upsert emits no frame on the keyed stream');

  await f.set([row(keyA, '2'), row(keyB, '2')]);
  assert.deepEqual(await detail.next(), { event: 'session', data: { available: true } },
    'a change to the selected session signals its availability');
  assert.equal(await detail.next(), detail.silent, 'one change to the selected session signals once and not again');
  assert.deepEqual(await list.next(), { event: 'sessions', data: { upserts: [row(keyA, '2').session], removals: [] } },
    'the same change still patches the unkeyed viewer, so the feed is not quiesced');

  // Removing an unrelated session is silent too; removing the selected one
  // reports its disappearance instead of leaving a view of a gone session.
  await f.set([row(keyA, '2')]);
  assert.equal(await detail.next(), detail.silent, 'an unrelated session removal emits no frame on the keyed stream');
  assert.deepEqual(await list.next(), { event: 'sessions', data: { upserts: [], removals: [keyB] } },
    'the unkeyed browser viewer is patched for the unrelated removal');
  await f.set([]);
  assert.deepEqual(await detail.next(), { event: 'session', data: { available: false } },
    'removing the selected session signals that it is no longer available');
  assert.deepEqual(await list.next(), { event: 'sessions', data: { upserts: [], removals: [keyA] } },
    'the unkeyed browser viewer is patched for the selected session removal');
});

// @relation(RF-SYST-043, scope=line, role=Test)
test('a queue-only change emits a queue frame to the browser viewer and silence everywhere else', async t => {
  const f = await fixture(t);
  const events = key => `/api/pi-sessions/events${key === undefined ? '' : `?key=${key}`}`;
  // FLOOR's active-request projection, in the slim row the browser queue renders.
  const active = id => ({ id, title: `Redesign the sessions page ${id}`, rootAgent: 'agent-001',
    priority: 'background', status: 'running', runId: 'run-1', cancelRequested: false });
  const rows = [row(keyA, '1'), row(keyB, '1')];

  const browser = await watchStream(f, t, events());
  assert.deepEqual(await browser.next(), { event: 'snapshot', data: { sessions: rows.map(({ session }) => session), requests: [] } },
    'the unkeyed browser viewer opens on the sessions and on the request list it starts from');
  const detail = await watchStream(f, t, events(keyA));
  assert.deepEqual(await detail.next(), { event: 'session', data: { available: true } },
    'the keyed detail viewer opens on its selected session availability');

  // The session rows do not move at all here, so the only thing a frame can be
  // carrying is the request list: the queue half of the browser patch, alone.
  await f.set(rows, [active('request-1')]);
  assert.deepEqual(await browser.next(), { event: 'queue', data: [active('request-1')] },
    'a change to the active-request list alone reaches the browser viewer as a queue frame');
  assert.equal(await browser.next(), browser.silent,
    'the same change bundles no sessions frame, so the two frame kinds are emitted independently');
  assert.equal(await detail.next(), detail.silent,
    'the keyed branch only ever emits a session frame, so a queue change is silent on a detail viewer');

  // A viewer that connects after the queue moved is baselined on the moved list
  // rather than on the one the feed started with.
  const late = await watchStream(f, t, events());
  assert.deepEqual(await late.next(),
    { event: 'snapshot', data: { sessions: rows.map(({ session }) => session), requests: [active('request-1')] } },
    'a viewer connecting after the queue moved receives the current sessions and the moved request list');

  // The feed compares the request list by inequality rather than latching the
  // first movement, so putting the list back is a change of the same kind.
  await f.set(rows, []);
  assert.deepEqual(await browser.next(), { event: 'queue', data: [] },
    'reverting the request list emits a queue frame again, so the branch is not one-shot');
  assert.equal(await detail.next(), detail.silent, 'the revert is silent on the keyed detail stream too');

  // Neither projection moves from here. The feed keeps polling on its interval
  // and its early return holds, which is what makes the frame above attributable
  // to the queue change rather than to the polling.
  const polls = f.scans();
  await f.set(rows, []);
  assert.equal(await browser.next(600), browser.silent,
    'a change with no session and no request movement emits nothing across several polling cycles');
  assert.ok(f.scans() > polls,
    `the feed polled the module ${f.scans() - polls} more times while that viewer stayed quiet`);
  assert.equal(await detail.next(), detail.silent, 'the idle feed is silent on the keyed detail stream as well');
});
