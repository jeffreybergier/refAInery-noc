// NOC boundary contracts that no existing test record covers: goal-text
// validation at the HTTP intake interface (the CLI half of the same boundary
// is asserted in intake.test.mjs), route-table-only resolution on both web
// listeners, and the module hub's enforcement of its registration and framing
// contract. Everything here runs in-process against NOC's own listener code
// with a recording hub stub; nothing touches a live service or a real vault.
import test from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import WebSocket from 'ws';
import { createPatStore } from '../source/pats.js';
import { listenForFloor } from '../source/floor-hub.js';
import { listenForWebListeners } from '../source/web.js';

const pat = `rfn_${'5'.repeat(64)}`;
const bearer = value => ({ Authorization: `Bearer ${value}` });
const moduleHubKey = '6'.repeat(64);
const notFound = '{"error":"Not found."}';

/** Both web listeners on one recording hub, plus a submit helper per listener. */
async function intakeFixture(t) {
  const dispatched = [];
  const hub = { call: async (method, params) => {
    dispatched.push([method, params]);
    return { result: { requestId: 'request-guard', runId: null, status: 'queued' } };
  } };
  const pats = createPatStore(() => [pat]);
  await pats.refresh();
  t.after(pats.close);
  const opened = await listenForWebListeners({ hub, pats, port: 0, localPort: 0 });
  t.after(opened.close);
  const submit = (base, body, headers = {}) => fetch(`${base}/api/requests`, {
    method: 'POST',
    headers: { Origin: base, 'Content-Type': 'application/json', 'X-RefAInery-Request': 'submit', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }).then(async response => ({ status: response.status, body: await response.json().catch(() => null) }));
  return { dispatched, submit, targets: [
    { name: 'the PAT-free local listener', base: `http://127.0.0.1:${opened.local.port}`, headers: {} },
    { name: 'the PAT-protected listener', base: `http://127.0.0.1:${opened.web.port}`, headers: bearer(pat) },
  ] };
}

// @relation(RF-SWT-NOC-020, RF-SYST-039, scope=range_start, role=Test)
test('both web listeners validate goal text at the intake boundary and relay valid goals verbatim', async t => {
  const f = await intakeFixture(t);
  for (const { name, base, headers } of f.targets) {
    const rejected = async (body, label) => {
      const answer = await f.submit(base, body, headers);
      assert.equal(answer.status, 400, `${name}: ${label} is refused`);
      assert.deepEqual(answer.body, { error: 'Invalid request or ineligible root.' });
    };

    // Missing, non-string and whitespace-only goals never reach FLOOR.
    await rejected({ operationId: 'no-goal' }, 'a missing goal');
    await rejected({ goal: 7, operationId: 'numeric' }, 'a numeric goal');
    await rejected({ goal: null, operationId: 'null-goal' }, 'a null goal');
    await rejected({ goal: '', operationId: 'empty' }, 'an empty goal');
    await rejected({ goal: '  \n\t  ', operationId: 'blank' }, 'a whitespace-only goal');
    // The 65,536 UTF-16 code unit ceiling, counted the way the CLI counts it.
    await rejected({ goal: 'x'.repeat(65537), operationId: 'oversize' }, 'a goal one unit over the ceiling');
    await rejected({ goal: '📋'.repeat(32769), operationId: 'oversize-unicode' }, 'a supplementary goal over the ceiling');
    // Optional fields keep their shapes; the durable operation identifier stays mandatory.
    await rejected({ goal: 'g', operationId: 'op with space' }, 'a malformed operation id');
    await rejected({ goal: 'g' }, 'a submission without an operation id');
    await rejected({ goal: 'g', root: '../escape', operationId: 'bad-root' }, 'a root outside the identifier grammar');
    await rejected({ goal: 'g', root: 42, operationId: 'numeric-root' }, 'a numeric root');
    await rejected({ goal: 'g', priority: 'urgent', operationId: 'bad-priority' }, 'a priority outside the enum');
    assert.equal(f.dispatched.length, 0, `${name}: no invalid goal was dispatched to FLOOR`);

    // A multiline Unicode goal survives the HTTP boundary byte-for-byte.
    const goal = '  Deliver the 📋 report\nwith the appendix  ';
    const accepted = await f.submit(base, { goal, root: 'strappy-1_x', priority: 'background', operationId: 'guard-1' }, headers);
    assert.equal(accepted.status, 202, `${name}: a valid goal is accepted`);
    assert.deepEqual(accepted.body, { requestId: 'request-guard', runId: null, status: 'queued' });

    // A nonblank goal at the ceiling is eligible, supplementary units included.
    const boundary = 'x'.repeat(65536);
    assert.equal((await f.submit(base, { goal: boundary, operationId: 'guard-boundary' }, headers)).status, 202,
      `${name}: a goal at the ceiling is eligible for intake`);
    // A supplementary character is two UTF-16 code units, so 65,534 ASCII
    // units plus one 📋 sit exactly at the ceiling.
    const supplementary = 'a'.repeat(65534) + '📋';
    assert.equal(supplementary.length, 65536);
    assert.equal((await f.submit(base, { goal: supplementary, operationId: 'guard-unicode' }, headers)).status, 202,
      `${name}: a supplementary character counts as its UTF-16 code units`);

    // A body far past the intake ceiling is refused at the HTTP layer.
    const huge = await f.submit(base, JSON.stringify({ goal: 'x'.repeat(460 * 1024), operationId: 'guard-huge' }), headers);
    assert.equal(huge.status, 413, `${name}: an oversized request body is refused`);

    assert.deepEqual(f.dispatched.map(([method]) => method), ['floor.submit', 'floor.submit', 'floor.submit'],
      `${name}: only the three valid submissions were dispatched`);
    const [verbatim, atCeiling, atUnicode] = f.dispatched.map(([, payload]) => payload);
    assert.deepEqual({ goal: verbatim.goal, root: verbatim.root, priority: verbatim.priority, operationId: verbatim.operationId },
      { goal, root: 'strappy-1_x', priority: 'background', operationId: 'guard-1' },
      `${name}: the goal text, root and priority are relayed unchanged with the caller's operation id`);
    assert.equal(verbatim.source, 'web');
    assert.equal(atCeiling.goal, boundary);
    assert.equal(atUnicode.goal, supplementary);
    f.dispatched.length = 0;
  }
});
// @relation(RF-SWT-NOC-020, RF-SYST-039, scope=range_end, role=Test)

/** A request with a literal, un-normalized path, exactly as a hostile client sends it. */
const raw = (port, path, method, headers = {}) => new Promise((resolve, reject) => {
  const request = httpRequest({ host: '127.0.0.1', port, path, method, headers }, response => {
    let body = '';
    response.setEncoding('utf8');
    response.on('data', chunk => { body += chunk; });
    response.on('end', () => resolve({ status: response.statusCode, type: response.headers['content-type'], body }));
  });
  request.on('error', reject);
  request.end();
});

// @relation(RF-SWT-NOC-021, RF-SYST-040, scope=range_start, role=Test)
test('both web listeners serve only the defined routes and never expose application files', async t => {
  let statusCalls = 0;
  const pats = createPatStore(() => [pat]);
  await pats.refresh();
  t.after(pats.close);
  const hub = { status: async () => { statusCalls++; return { available: true }; } };
  const opened = await listenForWebListeners({ hub, pats, port: 0, localPort: 0 });
  t.after(opened.close);

  for (const { name, port, headers } of [
    { name: 'the PAT-free local listener', port: opened.local.port, headers: {} },
    { name: 'the PAT-protected listener', port: opened.web.port, headers: bearer(pat) },
  ]) {
    // Paths outside the route table resolve to nothing: unknown, retired and
    // traversal paths alike, including percent-encoded ones that a browser
    // would resolve against the public directory.
    for (const path of ['/api/unknown', '/../source/main.js', '/source/main.js',
      '/%2e%2e/source/web.js', '/assets/..%2fmain.js', '/assets/../main.js',
      '/public/desk.js', '/node_modules/ws/package.json', `/sessions/${'z'.repeat(64)}`]) {
      const answer = await raw(port, path, 'GET', headers);
      assert.equal(answer.status, 404, `${name}: ${path} is not a served route`);
      assert.equal(answer.body, notFound, `${name}: ${path} leaks no application or fixture content`);
    }
    // A method outside GET/HEAD/POST is not a route, and a POST to an
    // undefined route is a plain 404 rather than a method rejection.
    assert.equal((await raw(port, '/api/status', 'DELETE', headers)).status, 404,
      `${name}: DELETE is not a method on a defined route`);
    const post = await raw(port, '/api/unknown', 'POST', { ...headers, Origin: `http://127.0.0.1:${port}`,
      'Content-Type': 'application/json', 'X-RefAInery-Request': 'submit' });
    assert.equal(post.status, 404, `${name}: an undefined route is not a mutation target`);
    assert.equal((await raw(port, '/api/unknown', 'HEAD', headers)).status, 404,
      `${name}: a HEAD probe of an undefined route is a 404`);

    // The defined routes keep serving on the same listener.
    assert.equal((await raw(port, '/api/status', 'GET', headers)).status, 200,
      `${name}: a defined API route still answers`);
    const asset = await raw(port, '/assets/desk.js', 'GET', headers);
    assert.equal(asset.status, 200, `${name}: a defined asset still answers`);
    assert.match(asset.type, /javascript/);
  }
  assert.ok(statusCalls >= 2, 'only the defined route reached the hub for all the refused paths');
});
// @relation(RF-SWT-NOC-021, RF-SYST-040, scope=range_end, role=Test)

/** An upgraded WebSocket peer with buffered incoming frames, like a raw module. */
async function rawPeer(t, h) {
  const ws = new WebSocket(`ws://127.0.0.1:${h.port}/modules/floor`, 'refainery.module.v2',
    { headers: { Authorization: `Bearer ${moduleHubKey}` } });
  t.after(() => ws.terminate());
  ws.on('error', () => {}); // A refused peer is asserted through its close and the hub's status.
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  const buffered = [], waiting = [];
  let closed = false;
  ws.on('message', rawFrame => {
    const message = JSON.parse(rawFrame.toString());
    if (waiting.length) waiting.shift()(message); else buffered.push(message);
  });
  ws.on('close', () => { closed = true; for (const wake of waiting.splice(0)) wake(null); });
  const next = () => buffered.length ? Promise.resolve(buffered.shift())
    : closed ? Promise.resolve(null) : new Promise(resolve => waiting.push(resolve));
  return { ws, next, closed: () => closed,
    send: value => ws.send(JSON.stringify({ jsonrpc: '2.0', ...value })),
    closesWithin: ms => new Promise(resolve => {
      if (closed) return resolve(true);
      const timer = setTimeout(() => resolve(false), ms);
      ws.once('close', () => { clearTimeout(timer); resolve(true); });
    }) };
}

// @relation(RF-SWT-NOC-022, scope=range_start, role=Test)
test('the module hub enforces its registration and framing contract before any operation', { timeout: 15000 }, async t => {
  const h = await listenForFloor({ port: 0, key: moduleHubKey, heartbeat: 100 });
  t.after(() => h.close());

  // A registration that is not the bare contract request never registers the peer.
  for (const [label, frame] of [['a non-string id', { id: 42, method: 'noc.register' }],
    ['params', { id: 'register', method: 'noc.register', params: {} }]]) {
    const peer = await rawPeer(t, h);
    peer.send(frame);
    assert.equal(await peer.closesWithin(2000), true, `registration with ${label} is dropped`);
    assert.deepEqual(await h.status(), { available: false }, `registration with ${label} leaves no module`);
  }

  // A registered peer that answers a NOC request and then replays the same
  // response id breaks the reply contract and is dropped.
  const replay = await rawPeer(t, h);
  replay.send({ id: 'register', method: 'noc.register' });
  assert.deepEqual((await replay.next()).result, { registered: true, notifications: true });
  const statusRequest = h.status();
  const requested = await replay.next();
  assert.equal(requested.method, 'floor.status');
  replay.send({ id: requested.id, result: { enabled: true, busy: false, halted: false } });
  assert.deepEqual(await statusRequest, { available: true, enabled: true, busy: false, halted: false });
  replay.send({ id: requested.id, result: { enabled: true, busy: false, halted: false } });
  assert.equal(await replay.closesWithin(2000), true, 'a replayed response id is dropped');
  assert.deepEqual(await h.status(), { available: false }, 'the replayed peer applied nothing further');

  // A floor.status result that is not three booleans is not the contract's.
  const malformed = await rawPeer(t, h);
  malformed.send({ id: 'register', method: 'noc.register' });
  assert.deepEqual((await malformed.next()).result, { registered: true, notifications: true });
  const malformedStatus = h.status();
  const malformedRequest = await malformed.next();
  assert.equal(malformedRequest.method, 'floor.status');
  malformed.send({ id: malformedRequest.id, result: { enabled: 'yes', busy: false, halted: false } });
  assert.equal(await malformed.closesWithin(2000), true, 'a malformed floor.status result is dropped');
  assert.deepEqual(await malformedStatus, { available: false }, 'the malformed status is never presented as available');
  assert.deepEqual(await h.status(), { available: false }, 'no module survives the malformed reply');

  // An inbound frame over the peer's frame limit is dropped, not queued.
  const oversize = await rawPeer(t, h);
  oversize.send({ id: 'register', method: 'noc.register' });
  assert.deepEqual((await oversize.next()).result, { registered: true, notifications: true });
  oversize.ws.send(JSON.stringify({ jsonrpc: '2.0', id: 'big', method: 'noc.ping', junk: 'x'.repeat(520 * 1024) }));
  assert.equal(await oversize.closesWithin(2000), true, 'a frame over the peer limit is dropped');
  assert.deepEqual(await h.status(), { available: false }, 'the oversize frame applied nothing');

  // A peer that never completes registration is retired on its own, and no
  // operation exists to apply while it lingers.
  const silent = await rawPeer(t, h);
  assert.deepEqual(await h.status(), { available: false }, 'an unregistered peer is not a module');
  assert.equal(await silent.closesWithin(5000), true, 'a peer that never registers is disconnected');
});
// @relation(RF-SWT-NOC-022, scope=range_end, role=Test)