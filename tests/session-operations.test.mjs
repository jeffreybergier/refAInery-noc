// NOC's session web surface: the follow-up prompt route with the same
// request-integrity guards as goal submission and cancellation, the read-only
// session operations (detail, statistics, response pages, read receipts and the
// settings view), verbatim relay to FLOOR, honest outcome reporting for
// conflicts and unknown results, and the credential boundary on every one of
// those routes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { createPatStore } from '../source/pats.js';
import { listenForWeb } from '../source/web.js';

const pat = `rfn_${'4'.repeat(64)}`;
const bearer = value => ({ Authorization: `Bearer ${value}` });
const sessionKey = 'a'.repeat(64);
const route = `/api/pi-sessions/${sessionKey}/prompt`;

// @relation(RF-SWT-NOC-035, scope=line, role=Test)
test('retention is an authorized explicit setting, not a toggle or delete command', async t => {
  const f = await webFixture(t), url = `/api/pi-sessions/${sessionKey}/retention`;
  const send = (data, extra={}) => f.ask(url,{ method:'POST', headers:{...bearer(pat), Origin:f.base,
    'Content-Type':'application/json','X-RefAInery-Request':'retention',...extra},body:JSON.stringify(data) });
  assert.equal((await send({keepForever:true},{Authorization:''})).status,401);
  assert.equal((await send({keepForever:true},{Origin:'https://other.example'})).status,403);
  assert.equal((await send({keepForever:'false'})).status,400);
  assert.equal((await send({keepForever:false,delete:true})).status,400);
  assert.equal(f.calls.length,0);
  f.setReply(() => ({result:{keepForever:true}}));
  assert.equal((await send({keepForever:true})).body.keepForever,true);
  assert.deepEqual(f.calls[0],['floor.sessionOperation',{op:'retention',key:sessionKey,keepForever:true}]);
  f.setReply(() => ({status:503})); assert.equal((await send({keepForever:false})).status,503);
});

async function webFixture(t, { connected = true } = {}) {
  const calls = [];
  let handler = () => ({ result: { accepted: true } });
  let reachable = connected;
  let tokens = [pat];
  const pats = createPatStore(() => tokens);
  await pats.refresh();
  t.after(pats.close);
  const hub = {
    floorConnected: () => reachable,
    call: async (method, params) => {
      calls.push([method, params]);
      return handler(method, params);
    },
  };
  const setReply = next => { handler = next; };
  const web = await listenForWeb({ hub, pats, port: 0, feedOptions: { history: 3, interval: 100 } });
  t.after(web.close);
  const base = `http://127.0.0.1:${web.port}`;
  const ask = async (path, { method = 'GET', headers, body } = {}) => {
    const response = await fetch(base + path, { method, headers: { ...headers }, body });
    const text = await response.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* A non-JSON answer is asserted as text. */ }
    return { status: response.status, body: parsed, text, headers: response.headers };
  };
  const send = (body, overrides = {}, credentials = bearer(pat)) => fetch(base + route, {
    method: 'POST',
    headers: { ...credentials, Origin: base, 'Content-Type': 'application/json', 'X-RefAInery-Request': 'submit', ...overrides },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }).then(async response => ({ status: response.status, body: await response.json().catch(() => null) }));
  // A same-origin read-receipt POST: the guard names the operation, not the body.
  const post = (path, integrity = 'read', overrides = {}, credentials = bearer(pat)) => ask(path, {
    method: 'POST',
    headers: { ...credentials, Origin: base, 'X-RefAInery-Request': integrity, ...overrides },
    body: '',
  });
  const read = (path, overrides = {}, credentials = bearer(pat)) =>
    ask(path, { headers: { ...credentials, ...overrides } });
  return { ask, base, calls, pats, port: web.port, post, read, send,
    revoke: () => { tokens = []; }, setConnected: value => { reachable = value; }, setReply };
}

// @relation(RF-SWT-NOC-005, RF-SYST-036, scope=line, role=Test)
test('the follow-up prompt route guards the POST and reports the relayed outcome', async t => {
  const unknown = 'Follow-up outcome unknown. Check the transcript before sending again.';
  const { calls, send, setReply } = await webFixture(t);

  assert.deepEqual(await send({ prompt: 'no credentials' }, {}, {}), { status: 401, body: { error: 'A valid PAT is required.' } });
  assert.deepEqual(await send({ prompt: 'elsewhere' }, { Origin: 'http://elsewhere.test' }), { status: 403, body: { error: 'Request failed.' } });
  assert.deepEqual(await send({ prompt: 'cross site' }, { 'Sec-Fetch-Site': 'cross-site' }), { status: 403, body: { error: 'Request failed.' } });
  assert.deepEqual(await send({ prompt: 'wrong header' }, { 'X-RefAInery-Request': 'read' }), { status: 403, body: { error: 'Request failed.' } });
  assert.deepEqual(await send({ prompt: 'empty header' }, { 'X-RefAInery-Request': '' }), { status: 403, body: { error: 'Request failed.' } });
  assert.deepEqual(await send('plain text body', { 'Content-Type': 'text/plain' }), { status: 415, body: { error: 'Request failed.' } });
  for (const body of ['{"prompt":', '{"prompt":7}', '{"prompt":"x","extra":1}', '{}']) {
    assert.deepEqual(await send(body), { status: 400, body: { error: 'Invalid request or ineligible root.' } }, body);
  }
  assert.deepEqual(calls, [], 'no guarded request reaches the module hub');

  const prompt = '  Ship the 📋 follow-up  ';
  const accepted = await send({ prompt });
  assert.equal(accepted.status, 202);
  assert.deepEqual(accepted.body, { accepted: true });
  assert.deepEqual(calls, [['floor.sessionOperation', { op: 'prompt', key: sessionKey, query: '', prompt }]],
    'the prompt text is relayed verbatim as a session operation');

  setReply(() => ({ status: 409, detail: 'This session already has an active follow-up.' }));
  assert.deepEqual(await send({ prompt: 'second send' }), { status: 409, body: { error: 'This session already has an active follow-up.' } },
    'the conflict detail from FLOOR is passed through');

  setReply(() => ({ status: 504 }));
  assert.deepEqual(await send({ prompt: 'lost reply' }), { status: 504, body: { error: unknown } });
  setReply(() => ({ status: 502 }));
  assert.deepEqual(await send({ prompt: 'bad gateway' }), { status: 504, body: { error: unknown } },
    'a lost relay is reported as an unknown outcome, never as a rejection');

  setReply(() => ({ status: 404 }));
  assert.deepEqual(await send({ prompt: 'gone' }), { status: 404, body: { error: 'Not found.' } });
  assert.equal(calls.length, 5, 'only the relayed follow-ups reached FLOOR');
});

// @relation(RF-SYST-037, scope=range_start, role=Test)
test('the read-only session operations relay their operation, key and query to FLOOR', async t => {
  const { calls, read, setReply } = await webFixture(t);
  const detail = { entries: [{ id: 1 }], cursor: 'branch:7' };
  setReply(() => ({ result: detail }));
  setReply(() => ({ result: detail }));

  const first = await read(`/api/pi-sessions/${sessionKey}`);
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, detail, 'the transcript page is relayed unchanged');
  assert.deepEqual(calls.at(-1), ['floor.sessionOperation', { op: 'detail', key: sessionKey, query: '', prompt: undefined }]);

  assert.equal((await read(`/api/pi-sessions/${sessionKey}?tier=activity&after=12&format=text`)).status, 200);
  assert.deepEqual(calls.at(-1)[1], { op: 'detail', key: sessionKey, query: 'tier=activity&after=12&format=text', prompt: undefined },
    'the transcript view parameters reach FLOOR unchanged, so NOC cannot widen a tier by accident');

  assert.equal((await read(`/api/pi-sessions/${sessionKey}/statistics`)).status, 200);
  assert.deepEqual(calls.at(-1)[1], { op: 'statistics', key: sessionKey, query: '', prompt: undefined });

  assert.equal((await read(`/api/pi-sessions/${sessionKey}/statistics/responses?offset=2`)).status, 200);
  assert.deepEqual(calls.at(-1)[1], { op: 'responses', key: sessionKey, query: 'offset=2', prompt: undefined });

  setReply(() => ({ status: 404, detail: 'That session is no longer saved.' }));
  const missing = await read(`/api/pi-sessions/${sessionKey}`);
  assert.equal(missing.status, 404);
  assert.deepEqual(missing.body, { error: 'That session is no longer saved.' },
    'FLOOR keeps the wording of its session errors and NOC relays it under the same status');

  setReply(() => ({ status: 503 }));
  const blind = await read(`/api/pi-sessions/${sessionKey}/statistics`);
  assert.deepEqual(blind.body, { error: 'FLOOR is unavailable or not ready.' },
    'an unavailable module is named, not answered with an empty transcript or statistics page');
});

test('read receipts mark one session or every listed session and keep the mutation guards', async t => {
  const { calls, post, read } = await webFixture(t);

  const receipt = await post(`/api/pi-sessions/${sessionKey}/read`);
  assert.equal(receipt.status, 200);
  assert.deepEqual(receipt.body, { accepted: true });
  assert.deepEqual(calls, [['floor.sessionOperation', { op: 'read', key: sessionKey, query: '', prompt: undefined }]]);

  assert.equal((await post('/api/pi-sessions/read')).status, 200, 'marking every listed session is the same operation without a key');
  assert.deepEqual(calls.at(-1)[1], { op: 'read', key: undefined, query: '', prompt: undefined });

  assert.equal((await post(`/api/pi-sessions/${sessionKey}/read`, 'submit')).status, 403, 'the integrity header must name a read');
  assert.equal((await post(`/api/pi-sessions/${sessionKey}/read`, 'read', { Origin: 'http://elsewhere.test' })).status, 403);
  assert.equal((await post(`/api/pi-sessions/${sessionKey}/read`, 'read', { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await post(`/api/pi-sessions/${sessionKey}/read`, '', {})).status, 403, 'an empty integrity header is no receipt');
  const anonymous = await post(`/api/pi-sessions/${sessionKey}/read`, 'read', {}, {});
  assert.equal(anonymous.status, 401);
  assert.deepEqual(anonymous.body, { error: 'A valid PAT is required.' });
  assert.equal(calls.length, 2, 'no guarded read receipt reached FLOOR');
  const at='a'.repeat(43);
  assert.equal((await post(`/api/pi-sessions/${sessionKey}/read?at=${at}`)).status,200);
  assert.equal(calls.at(-1)[1].query, `at=${at}`);
  assert.equal((await post(`/api/pi-sessions/${sessionKey}/read?at=bad`)).status,400);

  assert.equal((await read(`/api/pi-sessions/${sessionKey}/read`)).status, 404, 'a read receipt is not a read-only route');
  assert.equal(calls.length, 3, 'and it still dispatches nothing');
});

test('the settings view probes FLOOR availability and relays the live configuration', async t => {
  const { ask, calls, read, setConnected, setReply } = await webFixture(t);
  const view = { root: '/home/me/Developer', agents: [{ name: 'strappy', model: 'fixture' }] };
  setReply(() => ({ result: view }));

  assert.equal((await ask('/api/config', { method: 'HEAD', headers: bearer(pat) })).status, 200);
  assert.deepEqual(calls, [], 'a HEAD probe answers headers only, without asking FLOOR for anything');

  setConnected(false);
  assert.equal((await ask('/api/config', { method: 'HEAD', headers: bearer(pat) })).status, 503,
    'an absent module is reported before any settings body');

  setConnected(true);
  const config = await read('/api/config');
  assert.equal(config.status, 200);
  assert.deepEqual(config.body, view);
  assert.deepEqual(calls, [['floor.sessionOperation', { op: 'config', key: undefined, query: '', prompt: undefined }]]);
  assert.equal(config.headers.get('cache-control'), 'no-store', 'the live configuration is never cached');
});
// @relation(RF-SYST-037, scope=range_end)

// @relation(RF-SWT-NOC-013, scope=line, role=Test)
test('every session route answers an absent or unknown credential before any content or dispatch', async t => {
  const { calls, read, send } = await webFixture(t);
  for (const path of [`/api/pi-sessions/${sessionKey}`, `/api/pi-sessions/${sessionKey}/statistics`,
    `/api/pi-sessions/${sessionKey}/statistics/responses`, '/api/config', '/api/pi-sessions', '/sessions',
    '/assets/sessions.js', '/api/pi-sessions/events', '/api/sync']) {
    for (const credentials of [{}, bearer(`rfn_${'7'.repeat(64)}`)]) {
      const response = await read(path, {}, credentials);
      assert.equal(response.status, 401, `${path} with ${Object.keys(credentials).length ? 'an unknown PAT' : 'no credential'}`);
      assert.equal(response.headers.get('www-authenticate'), 'Bearer');
    }
  }
  // A credential carried in the URL is refused before the route is even considered.
  assert.equal((await read(`/api/pi-sessions/${sessionKey}?tier=${pat}`)).status, 401, 'no PAT is accepted in a query string');
  assert.equal((await read(`/api/pi-sessions/${sessionKey}?bogus=1`)).status, 401, 'an unknown parameter is not a transcript view');
  assert.equal((await read(`/api/pi-sessions/${sessionKey}?tier=activity&tier=thinking`)).status, 400,
    'a repeated view parameter is refused rather than resolved to a wider tier');
  assert.equal((await read('/api/pi-sessions/not-a-session-key')).status, 404, 'a malformed session key is not a session route');
  assert.equal((await read('/api/unknown')).status, 404);
  assert.deepEqual(calls, [], 'none of the refused session reads dispatched to FLOOR');
  assert.equal((await send({ prompt: 'the one admitted mutation' })).status, 202, 'the admitted route still works');
});

// @relation(RF-SWT-NOC-029, scope=range_start, role=Test)
test('a session operation answered after its PAT was revoked mid-call is refused with the challenge and nothing of the reply', async t => {
  const { calls, read, setReply, pats, revoke } = await webFixture(t);
  const detail = { entries: [{ id: 1 }], cursor: 'branch:7' };
  setReply(() => ({ result: detail }));
  const admitted = await read(`/api/pi-sessions/${sessionKey}`);
  assert.equal(admitted.status, 200);
  assert.deepEqual(admitted.body, detail, 'the same route serves a PAT that is never revoked');

  let entered, release;
  const arrived = new Promise(resolve => { entered = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  setReply(() => { entered(); return held; });
  const pending = read(`/api/pi-sessions/${sessionKey}`);
  await arrived; // the operation is outstanding at the hub: both pre-checks passed

  revoke();
  await pats.refresh();
  release({ result: { entries: ['SECRET-TRANSCRIPT-mid-call'], cursor: 'SECRET-CURSOR' } });

  const refused = await pending;
  assert.equal(refused.status, 401);
  assert.equal(refused.headers.get('www-authenticate'), 'Bearer');
  assert.deepEqual(refused.body, { error: 'A valid PAT is required.' });
  assert.doesNotMatch(refused.text, /SECRET-/, 'the withheld reply is never written to the revoked caller');
  assert.equal(calls.length, 2, 'the control read and the withheld operation are the only dispatches');
  assert.deepEqual(calls[1], ['floor.sessionOperation', { op: 'detail', key: sessionKey, query: '', prompt: undefined }],
    'the in-flight operation was relayed to FLOOR; only its reply is refused');
});

test('a mutation whose PAT is revoked while its body is arriving is refused before dispatch, and the same mutation with a valid PAT is relayed', async t => {
  const { calls, pats, port, base, revoke } = await webFixture(t);
  const body = JSON.stringify({ goal: 'Deliver the SECRET-GOAL report', operationId: 'mid-body-1' });
  // One raw request whose headers and first body chunk are written together once the
  // connection is up, so the server passes its pre-checks and parks inside the body
  // read while the test holds the rest of the body back.
  const rawSubmit = firstChunk => {
    const socket = connect(port);
    let text = '';
    socket.setEncoding('utf8');
    const done = new Promise((resolve, reject) => {
      socket.on('data', chunk => { text += chunk; });
      socket.on('end', () => resolve(text));
      socket.on('error', reject);
    });
    const connected = new Promise((resolve, reject) => {
      socket.once('connect', () => {
        socket.write('POST /api/requests HTTP/1.1\r\n' +
          `Host: 127.0.0.1:${port}\r\n` +
          `Authorization: Bearer ${pat}\r\n` +
          `Origin: ${base}\r\n` +
          'Content-Type: application/json\r\n' +
          'X-RefAInery-Request: submit\r\n' +
          `Content-Length: ${Buffer.byteLength(body)}\r\n` +
          'Connection: close\r\n\r\n' + firstChunk);
        resolve();
      });
      socket.once('error', reject);
    });
    return { connected, done, socket };
  };

  const control = rawSubmit(body);
  await control.connected;
  control.socket.end();
  const served = await control.done;
  assert.match(served, /^HTTP\/1\.1 202/, 'the same mutation with a PAT that is never revoked is accepted');
  assert.deepEqual(calls, [['floor.submit', { goal: 'Deliver the SECRET-GOAL report', root: undefined,
    priority: undefined, timeBound: undefined, thinkingLevels: undefined, operationId: 'mid-body-1', source: 'web' }]],
    'and it is relayed to FLOOR verbatim with the web intake source');

  // The test and the server share one event loop: after the connection is up and the
  // first write is out, immediate drains let the server parse the headers, pass the
  // pre-checks while the snapshot is still valid, and park inside the body read.
  // No timer is involved.
  const midBody = rawSubmit(body.slice(0, 24));
  await midBody.connected;
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  revoke();
  await pats.refresh();
  midBody.socket.end(body.slice(24));
  const refused = await midBody.done;

  const [head, framed] = refused.split('\r\n\r\n');
  assert.match(head, /^HTTP\/1\.1 401/, 'a PAT revoked while the body is arriving loses the request');
  assert.match(head, /^WWW-Authenticate: Bearer$/m);
  // The refusal is written chunked, like every other NOC JSON answer.
  const start = framed.indexOf('\r\n') + 2;
  assert.deepEqual(JSON.parse(framed.slice(start, start + parseInt(framed, 16))),
    { error: 'A valid PAT is required.' });
  assert.doesNotMatch(refused, /SECRET-GOAL/, 'no part of the revoked caller’s mutation is echoed');
  assert.equal(calls.length, 1, 'the refused mutation never reached FLOOR');
});
// @relation(RF-SWT-NOC-029, scope=range_end, role=Test)
