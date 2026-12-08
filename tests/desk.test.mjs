import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import test from 'node:test';

const script = await readFile(new URL('../source/public/desk.js', import.meta.url), 'utf8');

function loadDesk(storage, post, { active, watched, agents, roots } = {}) {
  const element = () => ({ value: '', children: [], addEventListener(name, callback) { this[name === 'close' ? 'closeCallback' : name] = callback; },
    append(...nodes) { this.children.push(...nodes); }, replaceChildren(...nodes) { this.children = nodes; },
    querySelectorAll() { return this.children.flatMap(node => node?.type === 'button' ? [node] : node?.querySelectorAll?.() ?? []); },
    showModal() { this.open = true; }, close() { this.open = false; this['closeCallback']?.(); }, focus() {}, setAttribute() {} });
  const form = element(), requests = element(), receipt = element();
  const button = element();
  form.querySelector = () => button;
  form.elements = { goal: element(), root: element(), priority: { value: 'background' }, timeBound: { value: '8h' } };
  const dom = { '#intake': form, '#requests': requests, '#receipt': receipt, '#status': element(), '#request-state': element(),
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
  runInNewContext(script, { document: { querySelector: id => dom[id], createElement: element }, crypto: { randomUUID },
    sessionStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key) }, fetch, window: { confirm: () => true },
    setInterval() {}, Option: function (text, value) { Object.assign(this, { text, value }); } });
  return { form, button, receipt, dom, action: title => requests.querySelectorAll().find(control => control.textContent === title).click(),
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
test('the Goal Desk no longer offers a job-wide steer: only a pointer to the agent timeline pages', async () => {
  const desk = loadDesk(new Map(), () => { throw new Error('not used'); });
  await setImmediate();
  const row = desk.dom['#requests'].children[0];
  const texts = node => [node.textContent ?? '', ...(node.children ?? []).flatMap(texts)];
  const labels = texts(row);
  assert.ok(!labels.includes('Steer'), 'the broadcast Steer dialog is gone from the Desk');
  assert.ok(labels.includes('Wrap up') && labels.includes('Cancel'));
  assert.ok(labels.some(text => /Steer individual agents from their timeline pages\./.test(text)),
    'the row points the operator at the per-agent entry point');
});
// @relation(RF-SWT-FLOOR-174, scope=range_end, role=Test)

for (const [type, action, retry] of [['submit', null, 'Retry same goal'], ['cancel', 'Cancel', 'Retry cancellation'],
  ['wrap-up', 'Wrap up', 'Retry Wrap up']]) {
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
    } else first.action(action);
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
test('goal desk submits the selected time bound and shows the remaining budget on rows', async () => {
  const storage = new Map(), attempts = [];
  const desk = loadDesk(storage, (path, options) => {
    attempts.push({ path, body: JSON.parse(options.body) });
    return { ok: true, status: 202, json: async () => ({ requestId: 'request-bounded' }) };
  });
  await setImmediate();
  const row = desk.dom['#requests'].children[0];
  assert.match(row.children[1].textContent, /4 hours bound · 1h 30m left/);
  assert.doesNotMatch(row.children[1].textContent, /expired/);
  desk.form.elements.goal.value = 'Bounded goal';
  desk.form.elements.timeBound.value = '4h';
  desk.submit();
  await setImmediate();
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].body.timeBound, '4h');
  assert.match(desk.receipt.textContent, /accepted: request-bounded/);
});
test('goal desk distinguishes soft Wrap up, grace countdown, and time-bound cancellation', async () => {
  const storage = new Map([['refainery.noc.watching', 'request-live']]);
  const row = { id: 'request-live', status: 'running', title: 'Running', timeBound: '2h' };
  const desk = loadDesk(storage, null, {
    active: [{ ...row, timeBoundStage: 'warning', timeBoundRemainingMs: 29 * 60_000 },
      { ...row, id: 'request-grace', timeBoundStage: 'grace', timeBoundRemainingMs: 0, timeBoundCancelRemainingMs: 10 * 60_000 }],
    watched: { ...row, status: 'cancelled', cancelRequested: true, cancellationReason: 'time-bound' },
  });
  await setImmediate();
  const [warning, grace] = desk.dom['#requests'].children;
  assert.match(warning.children[1].textContent, /29m left · soft Wrap up/);
  assert.match(grace.children[1].textContent, /hard Wrap up · forced cancellation: 10m left/);
  assert.match(desk.dom['#request-state'].textContent, /cancelled after time bound/);
});
// @relation(RF-SWT-FLOOR-122, scope=range_end, role=Test)
