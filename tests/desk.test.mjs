import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import test from 'node:test';

// The desk.js under test shares its status, budget and delivery wording with the
// run rows through session-ui.js, so the harness loads both — the page does.
const script = (await readFile(new URL('../source/public/session-ui.js', import.meta.url), 'utf8'))
  + '\n' + (await readFile(new URL('../source/public/desk.js', import.meta.url), 'utf8'));

function loadDesk(storage, post, { active, watched, agents, roots, confirm = () => true } = {}) {
  const element = () => ({ value: '', children: [], addEventListener(name, callback) { this[name === 'close' ? 'closeCallback' : name] = callback; },
    append(...nodes) { this.children.push(...nodes); }, replaceChildren(...nodes) { this.children = nodes; },
    querySelectorAll() { return this.children.flatMap(node => node?.type === 'button' ? [node] : node?.querySelectorAll?.() ?? []); },
    showModal() { this.open = true; }, close() { this.open = false; this['closeCallback']?.(); }, focus() {}, setAttribute() {} });
  const form = element(), receipt = element();
  const button = element();
  form.querySelector = () => button;
  form.elements = { goal: element(), root: element(), priority: { value: 'background' }, timeBound: { value: '8h' } };
  // The active-goals panel is gone: the desk no longer owns a #requests list. Its
  // health sentence moved to the toolbar chip, and its Wrap up/Cancel reach the
  // command machine through the refainery-desk-command event the run rows send.
  const dom = { '#intake': form, '#receipt': receipt, '#desk-health': element(), '#request-state': element(),
    '#steering-state': element(),
    '#agent-levels': element(), '#agent-level-rows': element()
  };
  const response = body => ({ ok: true, status: 200, json: async () => body });
  const fetch = async (path, options) => {
    if (options?.method === 'POST') {
      assert.ok(storage.has('refainery.noc.pending.v2'), 'the command is saved before network dispatch');
      return post(path, structuredClone(options));
    }
    if (path === '/api/status') return response({ enabled: true });
    if (path === '/api/roots') return response({ defaultRoot: roots?.defaultRoot ?? 'root',
      roots: roots?.roots ?? ['root'],
      ...(agents ? { agents } : {}) });
    if (path === '/api/requests') return response(active ?? [{ id: 'request-live', status: 'running', title: 'Running', canSteer: true, canWrapUp: true, timeBound: '4h', timeBoundRemainingMs: 5_400_000, timeBoundTriggered: false }]);
    return response(watched ?? { status: 'running', steering: [{ kind: 'wrap-up', targets: [{ id: 'agent-002', title: 'Child',
      state: 'not-delivered', skipped: true }] }] });
  };
  const confirms = [];
  const windowListeners = {};
  const published = [];
  const windowStub = {
    addEventListener(name, handler) { (windowListeners[name] ??= []).push(handler); },
    // Fire an event the way the run rows do: one dispatch per click.
    dispatch(name, detail) { for (const handler of windowListeners[name] ?? []) handler({ type: name, detail }); },
    dispatchEvent(event) { published.push(event); for (const handler of windowListeners[event.type] ?? []) handler(event); },
    confirm: text => { confirms.push(text); return confirm(text); },
  };
  runInNewContext(script, { document: { querySelector: id => dom[id], createElement: element }, crypto: { randomUUID },
    sessionStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key) }, fetch, window: windowStub,
    CustomEvent: class CustomEvent { constructor(type, options = {}) { this.type = type; this.detail = options.detail; } },
    setInterval() {}, Option: function (text, value) { Object.assign(this, { text, value }); } });
  return { form, button, receipt, dom, confirms, published, window: windowStub,
    act: (type, id = 'request-live') => windowStub.dispatch('refainery-desk-command', { type, id }),
    submit: () => form.submit({ preventDefault() {} }) };
}

test('the Goal Desk offers one thinking dropdown per reachable agent and submits the choices', async () => {
  const settle = async () => { for (let i = 0; i < 6; i++) await setImmediate(); };
  const agents = [
    { id: 'orchestrator', name: 'Orchestrator', model: { provider: 'gufo', model: 'qwen4-35b-a3b-q4' },
      thinkingLevels: ['off', 'medium', 'high'], defaultThinkingLevel: 'medium', allowedAgents: ['programmer', 'worker'] },
    { id: 'programmer', name: 'Programmer', model: { provider: 'gufo', model: 'qwen4-35b-a3b-q4' },
      thinkingLevels: ['off', 'low', 'high', 'xhigh'], allowedAgents: ['worker'] },
    { id: 'worker', name: 'Worker', model: { provider: 'gufo', model: 'qwen4-35b-a3b-q4' },
      thinkingLevels: ['off', 'high'], allowedAgents: [] },
    { id: 'finisher', name: 'Finisher', model: { provider: 'gufo', model: 'qwen4-35b-a3b-q4' },
      thinkingLevels: ['off', 'max'], allowedAgents: [] },
  ];
  const attempts = [];
  const desk = loadDesk(new Map(), (path, options) => {
    attempts.push({ path, ...options });
    return { ok: true, status: 202, json: async () => ({ requestId: 'request-levels', runId: null }) };
  }, { agents, active: [], roots: { defaultRoot: 'orchestrator', roots: ['orchestrator', 'programmer'] } });
  await settle();
  const rows = desk.dom['#agent-level-rows'].children;
  // Only the spawn tree below the selected root is offered, in catalog order.
  assert.deepEqual(rows.map(row => row.children[0].children[0]), ['Orchestrator', 'Programmer', 'Worker']);
  assert.equal(desk.dom['#agent-levels'].hidden, false);
  // Configured/default levels win; unknown defaults settle on medium when offered,
  // otherwise the strongest level that model gives.
  assert.deepEqual(rows.map(row => row.children[1].value), ['medium', 'xhigh', 'high']);
  assert.equal(rows[0].children[1].children.length, 3, 'each dropdown lists exactly the model’s levels');
  // The operator’s choices ride along on submit.
  rows[1].children[1].value = 'xhigh';
  rows[2].children[1].value = 'off';
  desk.form.elements.goal.value = 'Choose levels';
  desk.submit();
  await settle();
  assert.deepEqual(JSON.parse(attempts[0].body).thinkingLevels,
    { orchestrator: 'medium', programmer: 'xhigh', worker: 'off' });
  // Switching the root re-derives the tree: unreachable kinds drop out, and the
  // operator’s choices survive for the kinds that stay reachable.
  desk.form.elements.root.value = 'programmer';
  desk.form.elements.root.onchange();
  const rebased = desk.dom['#agent-level-rows'].children;
  assert.deepEqual(rebased.map(row => row.children[0].children[0]), ['Programmer', 'Worker']);
  assert.deepEqual(rebased.map(row => row.children[1].value), ['xhigh', 'off']);
});

// @relation(RF-SWT-NOC-019, scope=range_start, role=Test)
test('the Goal Desk restores thinking choices for a submit retry after a lost response', async () => {
  const settle = async () => { for (let i = 0; i < 6; i++) await setImmediate(); };
  const agents = [
    { id: 'root', name: 'Root', model: { provider: 'gufo', model: 'qwen4-35b-a3b-q4' },
      thinkingLevels: ['off', 'medium', 'high'], defaultThinkingLevel: 'medium', allowedAgents: [] },
  ];
  const storage = new Map();
  const lost = loadDesk(storage, () => { throw new Error('lost reply'); }, { agents, active: [] });
  await settle();
  lost.form.elements.goal.value = 'Retry levels';
  lost.dom['#agent-level-rows'].children[0].children[1].value = 'high';
  lost.submit();
  await settle();
  const saved = JSON.parse(storage.get('refainery.noc.pending.v2'));
  assert.deepEqual(saved.body.thinkingLevels, { root: 'high' });
  const recovered = loadDesk(storage, async (path, options) => ({ ok: true, status: 202,
    json: async () => ({ requestId: 'request-recovered', runId: null }) }), { agents, active: [] });
  await settle();
  assert.equal(recovered.dom['#agent-level-rows'].children[0].children[1].value, 'high',
    'the lost request retries with the operator’s chosen level');
});
// @relation(RF-SWT-NOC-019, scope=range_end)

// @relation(RF-SWT-FLOOR-174, scope=range_start, role=Test)
test('the Goal Desk offers no job-wide steer: it publishes the rows and leaves the actions to them', async () => {
  const storage = new Map();
  const desk = loadDesk(storage, () => { throw new Error('not used'); });
  const rows = [];
  desk.window.addEventListener('refainery-request-rows', event => rows.push(event.detail));
  await setImmediate();
  // The mandatory refresh publishes what it fetched: the run rows join against
  // exactly these rows, and the desk renders no active-goal list of its own.
  assert.equal(rows.length, 1, 'one publish per successful refresh');
  assert.deepEqual(rows[0].rows.map(row => row.id), ['request-live']);
  assert.equal(desk.dom['#desk-health'].textContent, 'FLOOR is ready.');
  // A steer is still not a desk command: the run rows carry Wrap up and Cancel
  // only, and a steer event sends nothing.
  desk.act('steer');
  await setImmediate();
  assert.equal(desk.confirms.length, 0, 'a steer never reaches the confirmations');
  assert.equal(storage.has('refainery.noc.pending.v2'), false, 'a steer saves no retry');
});
// @relation(RF-SWT-FLOOR-174, scope=range_end, role=Test)

for (const [type, retry] of [['submit', 'Retry same goal'], ['cancel', 'Retry cancellation'], ['wrap-up', 'Retry Wrap up']]) {
  test(`browser ${type} retries the exact saved command after reload`, async () => {
    const storage = new Map(), attempts = [];
    const first = loadDesk(storage, (path, options) => {
      attempts.push({ path, ...options });
      throw new Error('lost reply');
    });
    await setImmediate();
    if (type === 'submit') {
      first.form.elements.goal.value = '  Exact goal\n🎯  ';
      first.submit();
    } else first.act(type);
    await setImmediate();
    assert.match(first.receipt.textContent, /outcome unknown/);
    assert.equal(attempts.length, 1);
    const payload = JSON.parse(attempts[0].body);
    assert.ok(payload.operationId);
    if (type === 'submit') assert.equal(payload.goal, '  Exact goal\n🎯  ');
    else assert.equal(attempts[0].path, `/api/requests/request-live/${type}`);

    const reloaded = loadDesk(storage, (path, options) => {
      attempts.push({ path, ...options });
      return { ok: true, status: 202, json: async () => ({ requestId: 'request-live', cancellationAccepted: true,
        steeringAccepted: true, kind: type, operationId: payload.operationId }) };
    });
    assert.equal(reloaded.button.textContent, retry);
    reloaded.submit();
    await setImmediate();
    assert.deepEqual(attempts, [attempts[0], attempts[0]]);
    assert.match(reloaded.receipt.textContent, /accepted: request-live/);
    assert.equal(storage.has('refainery.noc.pending.v2'), false);
    assert.equal(storage.get('refainery.noc.watching'), 'request-live');
    assert.match(reloaded.dom['#steering-state'].children[0].children[1], /Child .*skipped before start/);
  });
}

test('the run-row actions confirm before sending, and send nothing when declined', async () => {
  const storage = new Map(), attempts = [];
  let accepted = false;
  const desk = loadDesk(storage, (path, options) => {
    attempts.push({ path, ...options });
    return { ok: true, status: 202, json: async () => ({ requestId: 'request-live', cancellationAccepted: true,
      steeringAccepted: true, kind: 'cancel', operationId: JSON.parse(options.body).operationId }) };
  }, { confirm: () => accepted });
  await setImmediate();
  // Wrap up keeps the confirmation it already asked; Cancel now asks too.
  desk.act('wrap-up');
  desk.act('cancel');
  await setImmediate();
  assert.equal(attempts.length, 0, 'a declined confirmation sends nothing');
  assert.deepEqual(desk.confirms, [
    'Ask this job to submit early? Running tools can finish, but unstarted subagents will be skipped.',
    'Cancel this job? The run will be stopped and unfinished work will not be submitted.',
  ]);
  assert.equal(storage.has('refainery.noc.pending.v2'), false, 'nothing is saved either');
  accepted = true;
  desk.act('cancel');
  await setImmediate();
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].path, '/api/requests/request-live/cancel');
  assert.match(desk.receipt.textContent, /accepted: request-live/);
});

test('the desk publishes its busy state on change so the run rows lock with it', async () => {
  const storage = new Map();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const desk = loadDesk(storage, async () => {
    await gate;
    return { ok: true, status: 202, json: async () => ({ requestId: 'request-live', cancellationAccepted: true }) };
  });
  const busy = [];
  desk.window.addEventListener('refainery-desk-busy', event => busy.push(event.detail));
  await setImmediate();
  desk.act('cancel');
  await setImmediate();
  assert.deepEqual(busy, [true], 'the rows lock while the cancel command is in flight');
  release();
  await setImmediate();
  assert.deepEqual(busy, [true, false], 'the rows unlock once the outcome is confirmed');
});

// @relation(RF-SWT-FLOOR-174, scope=range_start, role=Test)
test('the Desk shows a steer delivery as its single addressed target', async () => {
  const desk = loadDesk(new Map([['refainery.noc.watching', 'request-live']]), null, {
    watched: { status: 'running', steering: [{ kind: 'steer', targets: [{ id: 'agent-002', title: 'Child',
      state: 'pending', skipped: false }] }] },
  });
  await setImmediate();
  const line = desk.dom['#steering-state'].children[0];
  assert.match(line.children[0].textContent, /^Steering: /);
  assert.equal(line.children[1], 'to Child (agent-002): pending');
});
// @relation(RF-SWT-FLOOR-174, scope=range_end, role=Test)

// @relation(RF-SWT-FLOOR-122, scope=range_start, role=Test)
test('the toolbar submits the selected time bound and carries it into the saved retry', async () => {
  const storage = new Map(), attempts = [];
  const desk = loadDesk(storage, (path, options) => {
    attempts.push({ path, body: JSON.parse(options.body) });
    throw new Error('lost reply');
  });
  await setImmediate();
  desk.form.elements.goal.value = 'Bounded goal';
  desk.form.elements.timeBound.value = '4h';
  desk.submit();
  await setImmediate();
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].body.timeBound, '4h');
  // The bound rides the saved retry, and the row's budget wording is rendered
  // from the published rows by the run rows (browser-sessions-toolbar.test.mjs).
  const saved = JSON.parse(storage.get('refainery.noc.pending.v2'));
  assert.equal(saved.body.timeBound, '4h');
  const rows = desk.published.filter(event => event.type === 'refainery-request-rows').at(-1);
  assert.deepEqual(rows.detail.rows.map(row => row.id), ['request-live']);
});
test('the toolbar distinguishes time-bound cancellation on the watched request', async () => {
  const storage = new Map([['refainery.noc.watching', 'request-live']]);
  const row = { id: 'request-live', status: 'running', title: 'Running', timeBound: '2h' };
  const desk = loadDesk(storage, null, {
    active: [{ ...row, timeBoundStage: 'warning', timeBoundRemainingMs: 29 * 60_000 },
      { ...row, id: 'request-grace', timeBoundStage: 'grace', timeBoundRemainingMs: 0, timeBoundCancelRemainingMs: 10 * 60_000 }],
    watched: { ...row, status: 'cancelled', cancelRequested: true, cancellationReason: 'time-bound' },
  });
  await setImmediate();
  assert.match(desk.dom['#request-state'].textContent, /cancelled after time bound/);
});
// @relation(RF-SWT-FLOOR-122, scope=range_end, role=Test)
