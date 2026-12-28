// NOC's internal module listener: the versioned FLOOR handshake, credential and
// protocol gating, requests in both directions while another request is
// outstanding, and unavailable-not-empty reporting when the peer is lost.
// These exercise the NOC boundary only; the hub deliberately exposes no client route.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { listenForFloor } from '../source/floor-hub.js';

const protocol = 'refainery.module.v2';
const key = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const status = { enabled: true, busy: false, halted: false };
const available = { available: true, ...status };

async function hub(t, options = {}) {
  const h = await listenForFloor({ port: 0, key, heartbeat: 100, ...options });
  t.after(() => h.close());
  return h;
}

/** A module peer. Its reader is the only consumer of the socket; use serve() for a fake FLOOR. */
export async function openPeer(t, h, { protocol: offered = protocol, authorization = `Bearer ${key}`, origin, role = 'floor' } = {}) {
  const headers = {};
  if (authorization !== null) headers.Authorization = authorization;
  if (origin !== undefined) headers.Origin = origin;
  const ws = new WebSocket(`ws://127.0.0.1:${h.port}/modules/${role}`, offered, { headers });
  t.after(() => ws.terminate());
  const buffered = [], waiting = [];
  let closed = false;
  ws.on('error', () => {}); // A refused or torn-down peer is asserted through its events.
  ws.on('message', raw => {
    const message = JSON.parse(raw.toString());
    if (waiting.length) waiting.shift()(message); else buffered.push(message);
  });
  ws.on('close', () => { closed = true; for (const wake of waiting.splice(0)) wake(null); });
  const peer = {
    ws,
    send: value => ws.send(JSON.stringify(value)),
    next: () => buffered.length ? Promise.resolve(buffered.shift())
      : closed ? Promise.resolve(null) : new Promise(resolve => waiting.push(resolve)),
  };
  const outcome = await Promise.race([
    new Promise(resolve => ws.once('open', () => resolve('open'))),
    new Promise(resolve => ws.once('unexpected-response', (request, response) => {
      request.destroy(); resolve(response.statusCode);
    })),
  ]);
  return outcome === 'open' ? peer : { refused: outcome };
}

/** Complete the handshake required before any module operation is applied. */
async function register(t, h, options) {
  const peer = await openPeer(t, h, options);
  if (peer.refused) throw new Error(`peer was refused with HTTP ${peer.refused}`);
  peer.send({ jsonrpc: '2.0', id: 'module-register', method: 'noc.register' });
  assert.deepEqual(await peer.next(),
    { jsonrpc: '2.0', id: 'module-register', result: { registered: true, notifications: true } },
    'NOC acknowledges the module protocol before applying operations');
  return peer;
}

/** Fake FLOOR: answers NOC requests, optionally withholding floor.status, and records its own replies. */
function serve(peer, { withhold = false, result = status } = {}) {
  const served = [], responses = [], held = [];
  let paused = withhold;
  (async () => {
    for (;;) {
      const message = await peer.next();
      if (!message) return;
      if (message.method === 'floor.status') {
        served.push(message.method);
        if (paused) held.push(message.id); else peer.send({ jsonrpc: '2.0', id: message.id, result });
      } else if (typeof message.method === 'string') {
        peer.send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } });
      } else if (message.result || message.error) responses.push(message);
    }
  })();
  return { served, responses,
    withhold: () => { paused = true; },
    release: () => { paused = false; for (const id of held.splice(0)) peer.send({ jsonrpc: '2.0', id, result }); } };
}

// @relation(RF-SYST-032, scope=range_start, role=Test)
test('NOC registers a module over the versioned protocol and round-trips its status', async t => {
  const h = await hub(t);
  const peer = await register(t, h);
  serve(peer);
  assert.deepEqual(await h.status(), available);
  // Concurrent callers share one in-flight request rather than duplicating work downstream.
  assert.deepEqual(await Promise.all([h.status(), h.status()]), [available, available]);
});

test('NOC answers a request with no params and reports a defined error for the rest', async t => {
  const h = await hub(t);
  const peer = await register(t, h);
  // A minimal JSON-RPC 2.0 request: the interface contract must answer it.
  peer.send({ jsonrpc: '2.0', id: 'plain', method: 'noc.ping' });
  assert.deepEqual(await peer.next(), { jsonrpc: '2.0', id: 'plain', result: { pong: true } });
  // A request must carry a result or an error under its own id, never both.
  peer.send({ jsonrpc: '2.0', id: 'params', method: 'noc.ping', params: {} });
  assert.deepEqual(await peer.next(), { jsonrpc: '2.0', id: 'params', error: { code: -32602, message: 'Invalid params' } });
  peer.send({ jsonrpc: '2.0', id: 'unknown', method: 'floor.not-a-contract-method' });
  assert.deepEqual(await peer.next(), { jsonrpc: '2.0', id: 'unknown', error: { code: -32601, message: 'Method not found' } });
  // A defined error leaves the channel usable for the operations FLOOR serves.
  const readiness = h.status();
  const request = await peer.next();
  assert.equal(request.method, 'floor.status');
  peer.send({ jsonrpc: '2.0', id: request.id, result: status });
  assert.deepEqual(await readiness, available);
});

// @relation(RF-SWT-NOC-016, scope=line, role=Test)
test('NOC negotiates the module protocol from the offered versions and requires one', async t => {
  const alpha = 'a'.repeat(64), beta = 'b'.repeat(64);
  const h = await hub(t, { modules: { alpha, beta } });
  const offer = (role, credential, versions) => new Promise(resolve => {
    const ws = new WebSocket(`ws://127.0.0.1:${h.port}/modules/${role}`, versions,
      { headers: { Authorization: `Bearer ${credential}` } });
    t.after(() => ws.terminate());
    ws.on('error', () => {}); // A refused upgrade is asserted through its status code.
    ws.once('open', () => resolve({ negotiated: ws.protocol }));
    ws.once('unexpected-response', (request, response) => {
      request.destroy();
      resolve({ refused: response.statusCode });
    });
  });
  // A client that supports several subprotocols still reaches the module contract.
  assert.deepEqual(await offer('floor', key, ['chat', protocol]), { negotiated: protocol },
    'NOC names the module protocol version it selected');
  assert.deepEqual(await offer('alpha', alpha, [protocol]), { negotiated: protocol });
  // An upgrade that names no version cannot be checked against the contract.
  assert.deepEqual(await offer('beta', beta, undefined), { refused: 400 },
    'an unversioned upgrade is refused before any module operation');
  assert.deepEqual(await h.status(), { available: false }, 'no refused upgrade became a module');
});
// @relation(RF-SYST-032, scope=range_end)

test('a dispatched submit without a reply has unknown outcome, unlike a submit never sent', async t => {
  const h = await hub(t);
  const params = { goal: 'fixture', operationId: 'same-id', source: 'web' };
  assert.deepEqual(await h.call('floor.submit', params), { status: 503 });
  const peer = await register(t, h);
  const accepted = h.call('floor.submit', params);
  const request = await peer.next();
  assert.equal(request.method, 'floor.submit');
  assert.deepEqual(request.params, params);
  peer.ws.terminate();
  assert.deepEqual(await accepted, { status: 504 });
  assert.deepEqual(await h.call('floor.submit', params), { status: 503 });
});

test('a cancellation without a valid application receipt is not acknowledged', async t => {
  const h = await hub(t);
  const params = { requestId: 'request-target', operationId: 'cancel-id' };
  assert.deepEqual(await h.call('floor.cancel', params), { status: 503 });
  const peer = await register(t, h);
  const pending = h.call('floor.cancel', params);
  const request = await peer.next();
  assert.deepEqual(request.params, params);
  peer.send({ jsonrpc: '2.0', id: request.id, result: { requestId: 'request-other', cancellationAccepted: true } });
  assert.deepEqual(await pending, { status: 504 });
});

// @relation(RF-SYST-032, RF-SWT-NOC-016, scope=line, role=Test)
test('NOC rejects an absent, wrong, browser-origin, or wrong-protocol peer before any operation', async t => {
  const h = await hub(t);
  assert.equal((await openPeer(t, h, { authorization: null })).refused, 401, 'no credential');
  assert.equal((await openPeer(t, h, { authorization: 'Bearer nope' })).refused, 401, 'wrong credential');
  assert.equal((await openPeer(t, h, { origin: 'http://127.0.0.1:8000' })).refused, 401,
    'a browser origin is not a module peer');
  assert.equal((await openPeer(t, h, { protocol: 'refainery.module.v1' })).refused, 400,
    'an incompatible protocol version is rejected');
  assert.equal((await openPeer(t, h, { protocol: 'chat' })).refused, 400,
    'a foreign subprotocol is not the module contract');
  assert.deepEqual(await h.status(), { available: false }, 'no rejected peer became a module');
});

// @relation(RF-SWT-NOC-016, scope=line, role=Test)
test('NOC refuses a second module claiming the FLOOR role', async t => {
  const h = await hub(t);
  const incumbent = await register(t, h);
  serve(incumbent);
  assert.equal((await openPeer(t, h)).refused, 409, 'one authoritative FLOOR peer at a time');
  assert.deepEqual(await h.status(), available, 'the incumbent keeps serving');
});

test('NOC reports a missing or lost module as unavailable, never as empty state', async t => {
  const h = await hub(t);
  assert.deepEqual(await h.status(), { available: false }, 'nothing is connected yet');
  const peer = await register(t, h);
  serve(peer, { withhold: true });
  const inFlight = h.status();
  peer.ws.terminate();
  assert.deepEqual(await inFlight, { available: false }, 'a lost reply resolves instead of hanging');
  assert.deepEqual(await h.status(), { available: false }, 'last known state is not presented as current');
});

// @relation(RF-SYST-033, scope=range_start, role=Test)
test('either peer can send while a request is outstanding', async t => {
  const h = await hub(t);
  const peer = await register(t, h);
  const floor = serve(peer, { withhold: true });
  const held = h.status();
  peer.send({ jsonrpc: '2.0', id: 'floor-1', method: 'noc.ping' });
  for (let waits = 0; floor.responses.length === 0 && waits < 100; waits += 1) await delay(10);
  assert.deepEqual(floor.responses[0], { jsonrpc: '2.0', id: 'floor-1', result: { pong: true } },
    'the module-initiated request completes while NOC waits for its own reply');
  floor.release();
  assert.deepEqual(await held, available);
  assert.deepEqual(floor.served, ['floor.status'], 'the outstanding request is answered exactly once');
});

test('the module keeps both directions open while it holds a NOC reply', async t => {
  const h = await hub(t);
  const floor = await register(t, h);
  // Observe NOC's own frames before anything is sent, so nothing is missed.
  const events = [];
  floor.ws.on('message', raw => {
    const message = JSON.parse(raw.toString());
    if (message.method === 'noc.event') events.push(message);
  });
  const invalidated = new Promise(resolve => {
    const stop = h.onFloorChange(kind => { if (kind !== 'connect') { stop(); resolve(kind); } });
  });
  // NOC's request is on the wire and unanswered; the module uses the same
  // connection for its own request and for live updates in both directions.
  const held = h.status();
  const fromNoc = await floor.next();
  assert.equal(fromNoc.method, 'floor.status');

  floor.send({ jsonrpc: '2.0', id: 'reverse-ping', method: 'noc.ping' });
  assert.deepEqual(await floor.next(), { jsonrpc: '2.0', id: 'reverse-ping', result: { pong: true } },
    'a module-initiated request completes while NOC waits for its reply');
  floor.send({ jsonrpc: '2.0', method: 'floor.sessionsChanged' });
  assert.equal(await Promise.race([invalidated, delay(2000).then(() => 'timeout')]), 'invalidate',
    'a module-initiated live update reaches NOC while the reply is held');
  h.notify('floor', 'noc.changed', 1);
  assert.deepEqual(await Promise.race([delay(2000).then(() => []), (async () => {
    for (let waits = 0; events.length === 0 && waits < 200; waits += 1) await delay(5);
    return events;
  })()]), [{ jsonrpc: '2.0', method: 'noc.event', params: { from: 'noc', name: 'noc.changed', data: 1 } }],
    'NOC delivers its own live update on the same connection');

  floor.send({ jsonrpc: '2.0', id: fromNoc.id, result: status });
  assert.deepEqual(await held, available, 'the held NOC reply still resolves once the module answers');
});
// @relation(RF-SYST-033, scope=range_end)

// @relation(RF-SYST-031, RF-SWT-NOC-017, scope=line, role=Test)
test('NOC mediates two modules and passes requests, replies and updates while a reply is held', { timeout: 5000 }, async t => {
  const fixtureKey = '2'.repeat(64);
  const h = await hub(t, { modules: { fixture: fixtureKey }, routes: [
    { from: 'floor', to: 'fixture', methods: ['fixture.lookup'], events: ['floor.changed'] },
    { from: 'fixture', to: 'floor', events: ['fixture.changed'] },
  ] });
  assert.deepEqual(await openPeer(t, h, { role: 'fixture' }), { refused: 401 });
  const other = { role: 'fixture', authorization: `Bearer ${fixtureKey}` };
  assert.deepEqual(await openPeer(t, h, { ...other, protocol: 'refainery.module.v1' }), { refused: 400 });
  const floor = await register(t, h), fixture = await register(t, h, other);
  const send = (peer, data) => peer.send({ jsonrpc: '2.0', ...data });
  const held = h.status();
  const pending = await floor.next();
  assert.equal(pending.method, 'floor.status');
  send(floor, { id: 'reverse', method: 'noc.call', params: { to: 'fixture', method: 'fixture.lookup', params: { id: 3 } } });
  const relayed = await fixture.next();
  assert.equal(relayed.method, 'fixture.lookup');
  assert.deepEqual(relayed.params, { id: 3 });
  send(fixture, { id: relayed.id, result: { value: 7 } });
  assert.deepEqual(await floor.next(), { jsonrpc: '2.0', id: 'reverse', result: { value: 7 } });
  send(floor, { method: 'noc.publish', params: { to: 'fixture', name: 'floor.changed', data: 1 } });
  send(fixture, { method: 'noc.publish', params: { to: 'floor', name: 'fixture.changed', data: 2 } });
  assert.deepEqual(await fixture.next(), { jsonrpc: '2.0', method: 'noc.event', params: { from: 'floor', name: 'floor.changed', data: 1 } });
  assert.deepEqual(await floor.next(), { jsonrpc: '2.0', method: 'noc.event', params: { from: 'fixture', name: 'fixture.changed', data: 2 } });
  assert(h.notify('floor', 'noc.changed', 3));
  assert.deepEqual(await floor.next(), { jsonrpc: '2.0', method: 'noc.event', params: { from: 'noc', name: 'noc.changed', data: 3 } });
  send(floor, { id: pending.id, result: status });
  assert.deepEqual(await held, available);
  send(fixture, { id: 'denied', method: 'noc.call', params: { to: 'floor', method: 'floor.status' } });
  assert.equal((await fixture.next()).error.data.status, 403);
  await h.close();
  assert.equal(await floor.next(), null);
  assert.equal(await fixture.next(), null);
  assert.deepEqual(await h.callModule('fixture', 'fixture.lookup'), { status: 503 });
});

// @relation(RF-SYST-032, scope=line, role=Test)
test('NOC drops a peer that breaks the framing or handshake contract', async t => {
  const h = await hub(t);
  const peer = await register(t, h);
  peer.ws.send('not json');
  await new Promise(resolve => peer.ws.once('close', resolve));
  assert.equal(await peer.next(), null, 'a malformed frame is dropped without a reply, not answered');
  assert.deepEqual(await h.status(), { available: false });

  const rude = await openPeer(t, h);
  if (rude.refused) throw new Error(`peer was refused with HTTP ${rude.refused}`);
  rude.send({ jsonrpc: '2.0', id: 'early', method: 'noc.ping' });
  await new Promise(resolve => rude.ws.once('close', resolve));
  assert.equal(await rude.next(), null, 'an unregistered peer is dropped before its frame is answered');
  assert.deepEqual(await h.status(), { available: false }, 'an unregistered peer applied no operation');
});

test('NOC keeps the module connection live with periodic pings', async t => {
  const h = await hub(t);
  const peer = await register(t, h);
  const pings = [];
  peer.ws.on('ping', () => pings.push(1));
  for (let waits = 0; pings.length < 2 && waits < 100; waits += 1) await delay(10);
  assert.ok(pings.length >= 2, `observed ${pings.length} keepalive pings`);
});

// @relation(RF-SYST-042, scope=line, role=Test)
test('NOC serves no user-facing HTTP route', async t => {
  const h = await hub(t);
  for (const path of ['/', '/api/status', '/api/requests', '/sessions', '/modules/floor']) {
    const response = await fetch(`http://127.0.0.1:${h.port}${path}`);
    assert.equal(response.status, 404, `${path} is not a NOC client surface`);
    await response.text();
  }
});

test('NOC refuses to start without a usable module key', async () => {
  for (const bad of ['short', '', 'z'.repeat(64), 'A'.repeat(64)]) {
    await assert.rejects(listenForFloor({ port: 0, key: bad }), /module key/);
  }
});

const closeOf = async (h, peer) => {
  peer.ws.terminate();
  for (let tries = 0; h.floorConnected() && tries < 100; tries++) await delay(10);
};

// One authoritative FLOOR peer at a time: retire the current peer before the next connects.
const replace = async (t, h, peer) => {
  if (peer) await closeOf(h, peer);
  return register(t, h);
};

const durableCommands = [
  {
    method: 'floor.cancel',
    params: { requestId: 'request-target', operationId: 'cancel-1' },
    receipt: () => ({ requestId: 'request-target', cancellationAccepted: true }),
    forged: [
      ['a receipt naming another request', () => ({ requestId: 'request-other', cancellationAccepted: true })],
      ['a receipt that was not accepted', () => ({ requestId: 'request-target', cancellationAccepted: false })],
    ],
  },
  {
    // @relation(RF-SWT-FLOOR-173, scope=line, role=Test)
    method: 'floor.steer',
    params: { requestId: 'request-target', operationId: 'steer-1', kind: 'steer', message: 'Turn left.',
      agentInstanceId: 'agent-002' },
    receipt: () => ({ requestId: 'request-target', operationId: 'steer-1', kind: 'steer', agentInstanceId: 'agent-002',
      steeringAccepted: true }),
    forged: [
      ['a receipt naming another operation', () => ({ requestId: 'request-target', operationId: 'steer-other', kind: 'steer', agentInstanceId: 'agent-002', steeringAccepted: true })],
      ['a receipt that was not accepted', () => ({ requestId: 'request-target', operationId: 'steer-1', kind: 'steer', agentInstanceId: 'agent-002', steeringAccepted: false })],
      ['a receipt addressing another agent', () => ({ requestId: 'request-target', operationId: 'steer-1', kind: 'steer', agentInstanceId: 'agent-003', steeringAccepted: true })],
    ],
  },
];

for (const command of durableCommands) {
  // @relation(RF-SWT-NOC-006, RF-SYST-025, scope=line, role=Test)
  test(`a durable ${command.method} is acknowledged only by a matching application receipt`, async t => {
    const h = await hub(t);
    assert.deepEqual(await h.call(command.method, command.params), { status: 503 },
      'with no module connected the command is never sent, so nothing is acknowledged');

    // A command that reached FLOOR but whose reply never arrives stays unknown.
    let peer = await register(t, h);
    const lost = h.call(command.method, command.params);
    const dispatched = await peer.next();
    assert.deepEqual(dispatched.params, command.params);
    peer.ws.terminate();
    assert.deepEqual(await lost, { status: 504 }, 'a dispatched command without a reply is outcome-unknown');
    for (let tries = 0; h.floorConnected() && tries < 100; tries++) await delay(10);
    assert.deepEqual(await h.status(), { available: false }, 'the lost module is reported unavailable, not still connected');

    // A replacement peer reconnects and the identical command resolves from its receipt.
    let replacement = await replace(t, h, peer);
    const retry = h.call(command.method, command.params);
    const replayed = await replacement.next();
    assert.deepEqual(replayed.params, command.params, 'the retry carries the same operation identifier');
    replacement.send({ jsonrpc: '2.0', id: replayed.id, result: command.receipt() });
    assert.deepEqual(await retry, { result: command.receipt() }, 'a matching application receipt acknowledges the command');

    for (const [label, forged] of command.forged) {
      const liar = await replace(t, h, replacement);
      const refused = h.call(command.method, command.params);
      const request = await liar.next();
      liar.send({ jsonrpc: '2.0', id: request.id, result: forged() });
      assert.deepEqual(await refused, { status: 504 }, `${label} is not an acknowledgment`);
      await closeOf(h, liar);
      assert.notEqual(liar.ws.readyState, WebSocket.OPEN, `${label} drops the peer`);
      assert.deepEqual(await h.status(), { available: false }, `${label} leaves no module behind`);
      const honest = await register(t, h);
      const accepted = h.call(command.method, command.params);
      const next = await honest.next();
      honest.send({ jsonrpc: '2.0', id: next.id, result: command.receipt() });
      assert.deepEqual(await accepted, { result: command.receipt() }, 'a later peer with a valid receipt is accepted again');
      replacement = honest;
    }
  });
}

// @relation(RF-SWT-NOC-030, scope=line, role=Test)
test('a submitted goal is acknowledged only by a queued acceptance receipt', async t => {
  const h = await hub(t);
  const params = { goal: 'fixture', operationId: 'submit-receipt-1', source: 'web' };
  assert.deepEqual(await h.call('floor.submit', params), { status: 503 },
    'with no module connected the submission is never sent, so nothing is acknowledged');

  // A submission that reached FLOOR but whose reply never arrives stays outcome-unknown.
  const lostPeer = await register(t, h);
  const lost = h.call('floor.submit', params);
  const dispatched = await lostPeer.next();
  assert.equal(dispatched.method, 'floor.submit');
  assert.deepEqual(dispatched.params, params);
  lostPeer.ws.terminate();
  assert.deepEqual(await lost, { status: 504 }, 'a dispatched submission without a reply is outcome-unknown');
  await closeOf(h, lostPeer);
  assert.deepEqual(await h.status(), { available: false }, 'the lost module is reported unavailable, not still connected');

  // A replacement peer's valid queued acceptance is the acknowledgment, relayed verbatim.
  const acceptance = { requestId: 'request-queued', runId: null, status: 'queued' };
  let peer = await register(t, h);
  const acknowledged = h.call('floor.submit', params);
  const requested = await peer.next();
  peer.send({ jsonrpc: '2.0', id: requested.id, result: acceptance });
  assert.deepEqual(await acknowledged, { result: acceptance },
    'the acceptance FLOOR reports is passed through unchanged, never rewritten or synthesised');

  // Every other answer to the submission is not an acknowledgment: the caller
  // learns nothing was accepted, the lying peer is dropped, and NOC has no module.
  const replies = [
    ['a receipt claiming a run has already started', { requestId: 'request-queued', runId: 'run-1', status: 'queued' }],
    ['a receipt reporting a state other than queued', { requestId: 'request-queued', runId: null, status: 'running' }],
    ['a receipt with a malformed request id', { requestId: 'req-1', runId: null, status: 'queued' }],
    ['a receipt naming a run instead of a request', { requestId: 'run-7', runId: null, status: 'queued' }],
    ['an empty receipt object', {}],
    ['a null receipt', null],
  ];
  for (const [label, receipt] of replies) {
    const refused = h.call('floor.submit', params);
    const request = await peer.next();
    const closed = new Promise(resolve => peer.ws.once('close', resolve));
    peer.send({ jsonrpc: '2.0', id: request.id, result: receipt });
    assert.deepEqual(await refused, { status: 504 }, `${label} is not an acknowledgment`);
    await closed;
    assert.notEqual(peer.ws.readyState, WebSocket.OPEN, `${label} drops the peer`);
    assert.equal(h.floorConnected(), false, `${label} leaves the module disconnected`);
    assert.deepEqual(await h.status(), { available: false }, `${label} leaves no module behind`);
    peer = await register(t, h);
  }
  const final = h.call('floor.submit', params);
  const last = await peer.next();
  peer.send({ jsonrpc: '2.0', id: last.id, result: acceptance });
  assert.deepEqual(await final, { result: acceptance }, 'a later peer with a valid receipt is accepted again');
});
