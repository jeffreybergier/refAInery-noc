// Durable NOC commands and client-visible reconciliation across a FLOOR outage.
//
// NOC relays a user's durable command (HELM, PAT web API, CLI
// control socket) to FLOOR and is the only place a client can observe FLOOR's
// state. These scenarios run the real module hub, the real web/CLI surfaces and
// a wire-level FLOOR fixture, so they assert NOC's own promises:
//   * a retry keeps the caller's operation identity byte-identical on the wire,
//     which is what lets FLOOR resolve it to the original acceptance once;
//   * a durable command is acknowledged only by FLOOR's application receipt — a
//     lost reply stays unknown instead of being resolved by NOC;
//   * while FLOOR is disconnected NOC reports unavailable state rather than an
//     empty list, and republishes only authoritative state after reconnect.
// Correctness never waits on a timer: reads block on the stream or the request
// itself, and the bounded polls only re-read state NOC publishes asynchronously.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import WebSocket from 'ws';
import { listenForFloor } from '../source/floor-hub.js';
import { listenForControl } from '../source/control.js';
import { listenForWeb } from '../source/web.js';
import { createPatStore } from '../source/pats.js';

const hubKey = '9'.repeat(64);
const pat = `rfn_${'9'.repeat(64)}`;
const bearer = value => ({ Authorization: `Bearer ${value}` });
const sessionKey = 'c'.repeat(64);
const row = (key, revision, title = `Title ${revision}`) => ({ session: { key, title }, revision });
const receiptFor = (method, params) => method === 'floor.submit'
  ? { requestId: 'request-durable', runId: null, status: 'queued' }
  : method === 'floor.cancel'
    ? { requestId: params.requestId, cancellationAccepted: true }
    // @relation(RF-SWT-FLOOR-173, scope=line, role=Test)
    : { requestId: params.requestId, operationId: params.operationId, kind: params.kind,
        ...(params.kind === 'steer' ? { agentInstanceId: params.agentInstanceId } : {}), steeringAccepted: true };
const unknownError = 'Command outcome unknown. Retry with the same operation ID and unchanged content.';

/** A module peer that answers NOC the way FLOOR does, already registered. */
async function connectFloor(t, h, view) {
  const ws = new WebSocket(`ws://127.0.0.1:${h.port}/modules/floor`, 'refainery.module.v2',
    { headers: { Authorization: `Bearer ${hubKey}` } });
  t.after(() => ws.terminate());
  ws.on('error', () => {}); // A torn-down fixture peer is asserted through NOC's answers.
  const buffered = [], waiting = [], durable = [], ledger = new Map();
  const quiet = { durable: false, snapshot: false };
  let idempotent = false, applied = 0;
  let closed = false;
  const send = frame => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ jsonrpc: '2.0', ...frame })); };
  ws.on('message', raw => {
    const message = JSON.parse(raw.toString());
    const { id, method, params } = message;
    if (method === 'floor.sessionMonitor') send({ id, result: { active: true } });
    else if (method === 'floor.sessionSnapshot') { if (!quiet.snapshot) send({ id, result: view() }); }
    else if (method === 'floor.status') send({ id, result: { enabled: true, busy: false, halted: false } });
    else if (['floor.submit', 'floor.cancel', 'floor.steer'].includes(method)) {
      durable.push([method, params]);
      const earlier = ledger.get(params.operationId);
      if (idempotent && earlier !== undefined) {
        // Models FLOOR's retry contract: the original acceptance for identical
        // content, and a rejection when the identifier is reused for new work.
        if (earlier.content === JSON.stringify(params)) send({ id, result: earlier.receipt });
        else send({ id, error: { code: -32000, message: 'Identifier reused.', data: { status: 409 } } });
      } else {
        const receipt = receiptFor(method, params);
        ledger.set(params.operationId, { content: JSON.stringify(params), receipt });
        applied += 1;
        if (!quiet.durable) send({ id, result: receipt });
      }
    }
    else if (typeof method === 'string') send({ id, error: { code: -32601, message: 'Method not found' } });
    if (waiting.length) waiting.shift()(message); else buffered.push(message);
  });
  ws.on('close', () => { closed = true; for (const wake of waiting.splice(0)) wake(null); });
  const next = () => buffered.length ? Promise.resolve(buffered.shift())
    : closed ? Promise.resolve(null) : new Promise(resolve => waiting.push(resolve));
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  send({ id: 'peer-register', method: 'noc.register' });
  assert.deepEqual((await next())?.result, { registered: true, notifications: true },
    'NOC registers the fixture FLOOR before applying any command');
  return {
    ws, next, durable, send,
    /** Withhold answers: the connection stays open but nothing comes back. */
    silence: what => { quiet[what] = true; },
    /** Resolve repeated operation identifiers the way RF-SYS-049 obliges FLOOR to. */
    resolveRetries: () => { idempotent = true; },
    applications: () => applied,
  };
}

/** A NOC web listener, a module hub and a live fixture FLOOR wired together. */
async function webFixture(t, view = () => ({ rows: [], requests: [] })) {
  const h = await listenForFloor({ port: 0, key: hubKey, heartbeat: 100 });
  t.after(() => h.close());
  const pats = createPatStore(() => [pat]);
  await pats.refresh();
  t.after(pats.close);
  const hub = {
    floorConnected: () => h.floorConnected(),
    call: (method, params) => h.call(method, params),
    setSessionMonitoring: active => h.call('floor.sessionMonitor', { active }),
  };
  const web = await listenForWeb({ hub, pats, port: 0, feedOptions: { history: 8, interval: 60 } });
  t.after(web.close);
  const base = `http://127.0.0.1:${web.port}`;
  const peer = await connectFloor(t, h, view);
  // The first snapshot publishes the feed, so a later reconnect can wait on frames.
  const warm = await fetch(`${base}/api/pi-sessions`, { headers: bearer(pat), signal: AbortSignal.timeout(4000) });
  assert.equal(warm.status, 200, 'the fixture FLOOR serves a baseline before the scenario starts');
  await warm.json();
  return { base, peer, floorHub: h, floorConnected: () => h.floorConnected() };
}

const post = (url, type, body, headers = {}) => fetch(url, {
  method: 'POST',
  headers: { ...bearer(pat), Origin: new URL(url).origin, 'Content-Type': 'application/json',
    'X-RefAInery-Request': type, ...headers },
  body: typeof body === 'string' ? body : JSON.stringify(body),
}).then(async response => ({ status: response.status, body: await response.json().catch(() => null) }));

/** An open SSE stream whose frames are read on demand; nothing is timed. */
const openStream = async (base, path = '/api/sync', cursor) => {
  const response = await fetch(base + path + (cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''),
    { headers: bearer(pat), signal: AbortSignal.timeout(6000) });
  assert.equal(response.status, 200, `${path} opens for an authenticated client`);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  return { close: () => reader.cancel(), async next() {
    for (;;) {
      const end = buffer.indexOf('\n\n');
      if (end !== -1) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const match = /^event: (\w+)\ndata: (.*)$/s.exec(frame);
        if (match) return { event: match[1], data: JSON.parse(match[2]) };
        continue; // `retry:` directives and heartbeat comments carry no state.
      }
      const chunk = await reader.read();
      if (chunk.done) return null;
      buffer += chunk.value;
    }
  } };
};

/** Wait for state NOC publishes asynchronously; each poll only re-reads. */
const until = async (read, settled, tries = 400) => {
  for (let triesLeft = 0; triesLeft < tries; triesLeft += 1) {
    const value = await read();
    if (settled(value)) return value;
    await delay(5);
  }
  assert.fail('NOC never reached the expected state');
};

const durableTypes = [
  { type: 'submit', path: '/api/requests', method: 'floor.submit',
    body: { goal: '  Deliver the 📋 report  \nverbatim', root: 'root', priority: 'background', timeBound: '4h' } },
  { type: 'cancel', path: '/api/requests/request-target/cancel', method: 'floor.cancel', body: {} },
  // @relation(RF-SWT-FLOOR-173, scope=line, role=Test)
  { type: 'steer', path: '/api/requests/request-target/agents/agent-002/steer', method: 'floor.steer',
    body: { message: '  Turn left, then 📋 hold.  ' } },
  { type: 'wrap-up', path: '/api/requests/request-target/wrap-up', method: 'floor.steer', body: {} },
];

// @relation(RF-SWT-NOC-007, RF-SYST-026, scope=line, role=Test)
test('every NOC intake relay preserves the durable operation identity byte-for-byte across retries', async t => {
  const f = await webFixture(t);
  for (const { type, path, method, body } of durableTypes) {
    const operationId = `retry-${type}`;
    const payload = { ...body, operationId };
    const first = await post(f.base + path, type, payload);
    assert.equal(first.status, 202, `${type} is accepted with the caller's operation id`);
    const [wireMethod, dispatched] = f.peer.durable[0];
    assert.equal(wireMethod, method, `${type} is dispatched as the FLOOR durable command`);
    assert.equal(dispatched.operationId, operationId, `${type} carries the caller's id, never a NOC-generated one`);
    assert.deepEqual(Object.keys(dispatched).filter(name => ['nonce', 'attempt', 'timestamp', 'retryCount'].includes(name)), [],
      `${type} carries no NOC-side per-attempt field that would make a retry look like new work`);

    const retry = await post(f.base + path, type, payload);
    assert.equal(retry.status, 202, 'an identical retry is accepted from the same identifier');
    assert.deepEqual(retry.body, first.body, 'the retry returns the same acceptance to the client');
    assert.deepEqual(f.peer.durable[1], f.peer.durable[0],
      `the ${type} retry reaches FLOOR with byte-identical content, so it resolves to the original acceptance`);
    f.peer.durable.length = 0;
  }
});

// @relation(RF-SWT-NOC-007, RF-SYST-026, scope=line, role=Test)
test('NOC relays the original acceptance for an identical retry and the rejection for a reused identifier', async t => {
  const f = await webFixture(t);
  f.peer.resolveRetries(); // FLOOR answers repeated identifiers the way RF-SYS-049 obliges.
  const payload = { goal: 'Applied exactly once 📋', root: 'root', operationId: 'dedup-submit' };

  const first = await post(`${f.base}/api/requests`, 'submit', payload);
  assert.equal(first.status, 202);
  const applied = f.peer.applications();

  const retry = await post(`${f.base}/api/requests`, 'submit', payload);
  assert.equal(retry.status, 202, 'an identical retry resolves to the original acceptance');
  assert.deepEqual(retry.body, first.body, 'the client receives the original acceptance, not a second one');
  assert.equal(f.peer.applications(), applied, 'the identical retry applied no new work downstream');

  const reused = await post(`${f.base}/api/requests`, 'submit', { ...payload, goal: 'Different work, same identifier' });
  assert.equal(reused.status, 409, 'reusing the identifier for different content is rejected, never accepted');
  assert.deepEqual(reused.body, { error: 'Operation identifier conflicts with earlier work, or the request is no longer active.' },
    'NOC reports the identifier conflict to the client in its own words');
  assert.equal(f.peer.applications(), applied, 'the rejected reuse applied nothing either');

  const stillResolves = await post(`${f.base}/api/requests`, 'submit', payload);
  assert.deepEqual(stillResolves, retry, 'the durable command keeps resolving to its original acceptance after a rejected reuse');
});

// @relation(RF-SWT-NOC-007, RF-SYST-026, scope=line, role=Test)
test('a retry after a FLOOR outage keeps the same operation id and NOC acknowledges nothing without a receipt', async t => {
  const f = await webFixture(t);
  const payload = { goal: 'Reconcile after the 📋 outage', operationId: 'outage-submit' };

  // The command reached FLOOR's wire but the answer never arrives.
  f.peer.silence('durable');
  const lost = post(`${f.base}/api/requests`, 'submit', payload);
  await until(() => Promise.resolve(f.peer.durable.length), dispatched => dispatched === 1);
  f.peer.ws.terminate();
  assert.deepEqual(await lost, { status: 504, body: { error: unknownError } },
    'the client is told the outcome is unknown instead of accepted or rejected');

  // NOC notices the loss; while it has no module, a retry is refused outright.
  await until(() => Promise.resolve(f.floorConnected()), connected => connected === false);
  const blind = await post(`${f.base}/api/requests`, 'submit', payload);
  assert.equal(blind.status, 503, 'nothing is dispatched with no module, so nothing is acknowledged');
  assert.deepEqual(blind.body, { error: 'FLOOR is unavailable or not ready.' });

  // A replacement peer reconnects and the identical retry resolves the acceptance.
  const replacement = await connectFloor(t, f.floorHub, () => ({ rows: [], requests: [] }));
  const retry = await post(`${f.base}/api/requests`, 'submit', payload);
  assert.equal(retry.status, 202, 'the retry after reconnect is acknowledged by the new peer');
  assert.deepEqual(retry.body, { requestId: 'request-durable', runId: null, status: 'queued' });
  assert.deepEqual(replacement.durable, f.peer.durable,
    'the retry is dispatched unchanged with the original operation identifier, so FLOOR resolves it once');
});

// @relation(RF-SWT-FLOOR-188, scope=line, role=Test)
test('submit allows a slow preflight and relays its safe rejection without a receipt', async t => {
  const f = await webFixture(t);
  f.peer.silence('durable');
  const response = post(`${f.base}/api/requests`, 'submit', { goal: 'Configured goal', operationId: 'preflight' });
  let request;
  do { request = await f.peer.next(); } while (request && request.method !== 'floor.submit');
  assert.ok(request?.id);
  await delay(2300); // Longer than the ordinary FLOOR module deadline.
  const detail = 'worker: unavailable configured tool: gufo_video.';
  f.peer.send({ id: request.id, error: { code: -32602, message: 'FLOOR operation failed', data: { status: 400, detail } } });
  assert.deepEqual(await response, { status: 400, body: { error: detail } });
  assert.equal(f.floorConnected(), true);
  assert.equal(f.peer.durable.length, 1);
});

// @relation(RF-SWT-NOC-008, RF-SYST-027, scope=line, role=Test)
test('a durable command whose answer never arrives stays unknown and is dispatched only once', async t => {
  const f = await webFixture(t);
  f.peer.silence('durable'); // Connection open, peer alive, no receipt is ever sent.
  const response = await post(`${f.base}/api/requests`, 'submit',
    { goal: 'Never answered', operationId: 'silent-submit' });
  assert.equal(response.status, 504, 'an unanswered command is outcome-unknown, not accepted');
  assert.deepEqual(response.body, { error: unknownError },
    'the client is told to retry with the same identifier and unchanged content');
  assert.equal(f.peer.durable.length, 1, 'the unanswered command was dispatched exactly once');
  await until(() => Promise.resolve(f.floorConnected()), connected => connected === false, 100);
  assert.equal(f.peer.durable.length, 1, 'giving up on the silent peer does not re-dispatch the command');
});

// @relation(RF-SWT-NOC-008, RF-SYST-027, scope=line, role=Test)
test('the web API answers every durable type with the same unknown outcome, never a receipt', async t => {
  const dispatched = [];
  const pats = createPatStore(() => [pat]);
  await pats.refresh();
  t.after(pats.close);
  const hub = { floorConnected: () => true, call: async method => {
    dispatched.push(method);
    return { status: 504 }; // NOC waited for FLOOR's application receipt and never got one.
  } };
  const web = await listenForWeb({ hub, pats, port: 0, feedOptions: { history: 4, interval: 60 } });
  t.after(web.close);
  const base = `http://127.0.0.1:${web.port}`;
  const bodies = { submit: { goal: 'Unanswered goal', operationId: 'u-submit' },
    cancel: { operationId: 'u-cancel' }, steer: { operationId: 'u-steer', message: 'Unanswered steer.' },
    'wrap-up': { operationId: 'u-wrap' } };
  // @relation(RF-SWT-FLOOR-173, scope=line, role=Test)
  const paths = { submit: '/api/requests', cancel: '/api/requests/request-target/cancel',
    steer: '/api/requests/request-target/agents/agent-002/steer', 'wrap-up': '/api/requests/request-target/wrap-up' };
  for (const type of ['submit', 'cancel', 'steer', 'wrap-up']) {
    assert.deepEqual(await post(base + paths[type], type, bodies[type]), { status: 504, body: { error: unknownError } },
      `${type} reports an unknown outcome instead of acceptance or rejection`);
  }
  assert.deepEqual(await post(`${base}/api/pi-sessions/${sessionKey}/prompt`, 'submit', { prompt: 'Unanswered follow-up.' }),
    { status: 504, body: { error: 'Follow-up outcome unknown. Check the transcript before sending again.' } },
    'a session follow-up is unknown too, so the client never assumes it landed');
  assert.deepEqual(dispatched, ['floor.submit', 'floor.cancel', 'floor.steer', 'floor.steer', 'floor.sessionOperation']);
});

// @relation(RF-SWT-NOC-007, RF-SYST-026, RF-SWT-NOC-008, RF-SYST-027, scope=line, role=Test)
test('the CLI keeps one operation id across a lost outcome and retries the exact goal bytes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'noc-durable-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const socketPath = join(dir, 'private', 'control.sock');
  const h = await listenForFloor({ port: 0, key: hubKey, heartbeat: 100 });
  t.after(() => h.close());
  const pats = createPatStore(() => [pat]);
  await pats.refresh();
  t.after(pats.close);
  const hub = { floorConnected: () => h.floorConnected(), call: (method, params) => h.call(method, params) };
  const control = await listenForControl({ path: socketPath, hub, pats });
  t.after(control.close);
  const patFile = join(dir, 'client-token'), goalFile = join(dir, 'goal.txt');
  const goal = '  Keep the 📋 bytes identical on retry  \n';
  await writeFile(patFile, `${pat}\n`, { mode: 0o600 });
  await writeFile(goalFile, goal, 'utf8');
  const peer = await connectFloor(t, h, () => ({ rows: [], requests: [] }));
  const cli = () => new Promise(resolve => execFile(process.execPath,
    [fileURLToPath(new URL('../source/cli.js', import.meta.url)), 'submit', '--pat-file', patFile,
      '--operation-id', 'cli-retry', '--goal-file', goalFile],
    { env: { ...process.env, REFAINERY_NOC_CONTROL_SOCKET: socketPath }, timeout: 20000 },
    (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr })));

  peer.silence('durable');
  const first = cli();
  await until(() => Promise.resolve(peer.durable.length), dispatched => dispatched === 1);
  assert.deepEqual(peer.durable[0], ['floor.submit', { goal, operationId: 'cli-retry', source: 'cli' }],
    'the control socket relays the goal text and the caller operation id verbatim');
  peer.ws.terminate(); // the acceptance reply is lost together with the connection
  const lost = await first;
  assert.equal(lost.code, 1, 'the CLI does not exit successfully on an unresolved command');
  assert.deepEqual(JSON.parse(lost.stdout), { error: unknownError },
    "the CLI hands the operator NOC's unknown outcome with the same-identifier retry instruction");

  const replacement = await connectFloor(t, h, () => ({ rows: [], requests: [] }));
  const retry = await cli();
  assert.equal(retry.code, 0, retry.stderr);
  assert.deepEqual(JSON.parse(retry.stdout), { requestId: 'request-durable', runId: null, status: 'queued' });
  assert.deepEqual(replacement.durable, peer.durable,
    'the retried CLI command carries the identical operation id and goal bytes, so FLOOR resolves the original acceptance');
});

// @relation(RF-SWT-NOC-009, RF-SYST-028, scope=line, role=Test)
test('a lost FLOOR ends live client state and is reported unavailable, never as an empty list', async t => {
  let view = { rows: [row('a'.repeat(64), '1')], requests: [{ id: 'request-live', status: 'running', title: 'Live goal' }] };
  const f = await webFixture(t, () => view);
  const list = async () => {
    const response = await fetch(`${f.base}/api/pi-sessions`, { headers: bearer(pat), signal: AbortSignal.timeout(4000) });
    return { status: response.status, body: await response.json() };
  };
  const head = async () => {
    const response = await fetch(`${f.base}/api/pi-sessions/events`,
      { method: 'HEAD', headers: bearer(pat), signal: AbortSignal.timeout(4000) });
    await response.text();
    return response.status;
  };

  const viewer = await openStream(f.base, '/api/pi-sessions/events');
  const baseline = await viewer.next();
  assert.equal(baseline.event, 'snapshot');
  assert.deepEqual(baseline.data.sessions, [{ key: 'a'.repeat(64), title: 'Title 1' }], 'the connected baseline is real state');
  assert.equal((await list()).status, 200);
  assert.equal(await head(), 200, 'the live surface is offered while FLOOR is connected');

  // NOC loses FLOOR while the module's state moves on; nothing can be delivered live.
  view = { rows: [row('a'.repeat(64), '2'), row('b'.repeat(64), '1')], requests: [] };
  f.peer.ws.terminate();
  assert.equal(await viewer.next(), null,
    'the open stream ends at the outage instead of going on to present last known state as current');
  const blind = await until(list, answer => answer.status === 503);
  assert.deepEqual(blind.body, { error: 'No headless FLOOR is connected to NOC. Sessions and goals are unavailable until FLOOR connects.' },
    'a disconnected module is named as unavailable, not as empty or not-found');
  assert.equal(await head(), 503, 'the live surface is withdrawn while the module is disconnected');
  assert.notDeepEqual(await list(), { status: 200, body: { sessions: [] } }, 'no empty projection is offered during the outage');
});

// @relation(RF-SWT-NOC-009, RF-SYST-028, scope=line, role=Test)
test('clients reconcile to the authoritative post-outage state and stale cursors reset explicitly', async t => {
  let view = { rows: [row('a'.repeat(64), '1'), row('b'.repeat(64), '1')], requests: [] };
  const f = await webFixture(t, () => view);
  const list = async () => {
    const response = await fetch(`${f.base}/api/pi-sessions`, { headers: bearer(pat), signal: AbortSignal.timeout(4000) });
    return { status: response.status, body: await response.json() };
  };
  const titles = entries => entries.map(({ session }) => session.title);

  const detached = await openStream(f.base);
  const snapshot = await detached.next();
  assert.equal(snapshot.event, 'snapshot');
  const stale = snapshot.data.cursor;
  assert.deepEqual(titles(snapshot.data.sessions), ['Title 1', 'Title 1']);

  // The outage: FLOOR is lost, its state moves on, and the replacement peer
  // carries changes this client never saw live.
  f.peer.ws.terminate();
  await until(() => Promise.resolve(f.floorConnected()), connected => connected === false);
  view = { rows: [row('a'.repeat(64), '2'), row('c'.repeat(64), '1')],
    requests: [{ id: 'request-late', status: 'running', title: 'Accepted while NOC was blind' }] };
  assert.equal(await detached.next(), null, 'the pre-outage sync stream ended at the outage');
  await connectFloor(t, f.floorHub, () => view);
  const reconciled = await until(list, answer => answer.status === 200);
  assert.deepEqual(reconciled.body.sessions.map(session => session.title), ['Title 2', 'Title 1'],
    'the read view is FLOOR\'s authoritative post-outage state, not a merge with last known rows');

  // A cursor from before the outage cannot resume, so NOC requires a replacement.
  const resumed = await openStream(f.base, '/api/sync', stale);
  assert.deepEqual(await resumed.next(), { event: 'reset', data: { reason: 'cursor-unavailable' } },
    'an unresumable cursor is an explicit reset, never a silent skip of the missed changes');
  const fresh = await resumed.next();
  assert.equal(fresh.event, 'snapshot');
  assert.deepEqual(titles(fresh.data.sessions), ['Title 2', 'Title 1'],
    'the reset snapshot carries the state that changed while the client was detached');
  assert.deepEqual(fresh.data.requests, [{ id: 'request-late', status: 'running', title: 'Accepted while NOC was blind' }],
    'the active-queue projection reconciles too');

  // The reconciled cursor resumes ordered live delivery on the replacement peer.
  view = { rows: [row('a'.repeat(64), '3'), row('c'.repeat(64), '1')], requests: fresh.data.requests };
  const changed = await resumed.next();
  assert.equal(changed.event, 'change', 'the feed is live again after reconciliation');
  assert.deepEqual(changed.data.upserts.map(entry => entry.revision), ['3']);
  assert.equal(changed.data.cursor.split(':')[0], fresh.data.cursor.split(':')[0],
    'live changes continue in order on the epoch of the snapshot NOC just reconciled');
});
