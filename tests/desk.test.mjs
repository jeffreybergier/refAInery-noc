import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import test from 'node:test';

const script = await readFile(new URL('../source/public/desk.js', import.meta.url), 'utf8');

function loadDesk(storage, post) {
  const element = () => ({ value: '', children: [], addEventListener(name, callback) { this[name] = callback; },
    append(node) { this.children.push(node); }, replaceChildren(...nodes) { this.children = nodes; },
    querySelectorAll() { return this.children.flatMap(node => node.children); } });
  const form = element(), requests = element(), receipt = element();
  const button = element();
  form.querySelector = () => button;
  form.elements = { goal: element(), root: element(), priority: { value: 'background' } };
  const dom = { '#intake': form, '#requests': requests, '#receipt': receipt, '#status': element(), '#request-state': element() };
  const response = body => ({ ok: true, status: 200, json: async () => body });
  const fetch = async (path, options) => {
    if (options?.method === 'POST') {
      assert.equal(storage.size, 1, 'the command is saved before network dispatch');
      return post(path, structuredClone(options));
    }
    if (path === '/api/status') return response({ enabled: true });
    if (path === '/api/roots') return response({ defaultRoot: 'root', roots: ['root'] });
    if (path === '/api/requests') return response([{ id: 'request-live', status: 'running', title: 'Running' }]);
    return response({ status: 'cancelled' });
  };
  runInNewContext(script, { document: { querySelector: id => dom[id], createElement: element }, crypto: { randomUUID },
    sessionStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key) }, fetch, setInterval() {}, Option: function (text, value) { Object.assign(this, { text, value }); } });
  return { form, requests, button, receipt, submit: () => form.submit({ preventDefault() {} }) };
}

for (const type of ['submit', 'cancel']) {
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
    } else first.requests.children[0].children.find(control => control.type === 'button').click();
    await setImmediate();
    assert.match(first.receipt.textContent, /outcome unknown/);
    assert.equal(attempts.length, 1);
    const payload = JSON.parse(attempts[0].body);
    assert.ok(payload.operationId);
    if (type === 'submit') assert.equal(payload.goal, '  Exact goal\n🎯  ');
    else assert.equal(attempts[0].path, '/api/requests/request-live/cancel');

    const reloaded = loadDesk(storage, (path, options) => {
      attempts.push({ path, ...options });
      return { ok: true, status: 202, json: async () => ({ requestId: 'request-live', cancellationAccepted: true }) };
    });
    assert.equal(reloaded.button.textContent, type === 'submit' ? 'Retry same goal' : 'Retry cancellation');
    reloaded.submit();
    await setImmediate();
    assert.deepEqual(attempts, [attempts[0], attempts[0]]);
    assert.match(reloaded.receipt.textContent, /accepted: request-live/);
    assert.equal(storage.size, 0);
  });
}
