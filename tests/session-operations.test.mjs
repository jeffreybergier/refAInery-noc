// NOC's web follow-up prompt route: the same request-integrity guards as goal
// submission and cancellation, verbatim relay to FLOOR, and honest outcome
// reporting for conflicts and unknown results.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPatStore } from '../source/pats.js';
import { listenForWeb } from '../source/web.js';

const pat = `rfn_${'4'.repeat(64)}`;
const bearer = value => ({ Authorization: `Bearer ${value}` });
const sessionKey = 'a'.repeat(64);
const route = `/api/pi-sessions/${sessionKey}/prompt`;

async function webFixture(t) {
  const calls = [];
  let handler = () => ({ result: { accepted: true } });
  const pats = createPatStore(() => [pat]);
  await pats.refresh();
  t.after(pats.close);
  const hub = {
    floorConnected: () => true,
    call: async (method, params) => {
      calls.push([method, params]);
      return handler(method, params);
    },
  };
  const setReply = next => { handler = next; };
  const web = await listenForWeb({ hub, pats, port: 0, feedOptions: { history: 3, interval: 100 } });
  t.after(web.close);
  const base = `http://127.0.0.1:${web.port}`;
  const send = (body, overrides = {}, credentials = bearer(pat)) => fetch(base + route, {
    method: 'POST',
    headers: { ...credentials, Origin: base, 'Content-Type': 'application/json', 'X-RefAInery-Request': 'submit', ...overrides },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }).then(async response => ({ status: response.status, body: await response.json().catch(() => null) }));
  return { calls, send, setReply };
}

// @relation(RF-SWT-NOC-005, RF-SYST-024, scope=line, role=Test)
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
