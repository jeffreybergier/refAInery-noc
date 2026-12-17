import test from 'node:test';
import assert from 'node:assert/strict';
import { createPatStore } from '../source/pats.js';
import { listenForWebListeners } from '../source/web.js';

// @relation(RF-SW-MAIL-003, scope=line, role=Test)
test('mail has its own authenticated page and bounded reads and mutations', async t => {
  const calls = [];
  const pat = `rfn_${'9'.repeat(64)}`;
  const pats = createPatStore(() => [pat]);
  await pats.refresh();
  t.after(pats.close);
  const hub = { async callModule(role, method, args) {
    calls.push([role, method, args]);
    return { result: { status: 'fixture' } };
  } };
  const app = await listenForWebListeners({ hub, pats, port: 0, localPort: 0 });
  t.after(app.close);
  const local = `http://127.0.0.1:${app.local.port}`, remote = `http://127.0.0.1:${app.web.port}`;
  const path = '/api/mess/mail';
  const url = local + path;
  assert.equal((await fetch(remote + path + '/accounts')).status, 401);
  assert.equal((await fetch(remote + '/mess/mail')).status, 401);
  assert.equal((await fetch(url + '/accounts?account=wrong')).status, 401);
  const write = (headers, body = JSON.stringify({ action: 'queue', token: 'fixture' })) => fetch(url, {
    method: 'POST', headers: { Origin: local, 'Content-Type': 'application/json', ...headers }, body,
  });
  assert.equal((await write({})).status, 403);
  assert.equal((await write({ Origin: 'https://other.test', 'X-refAInery-request': 'mess-mail' })).status, 403);
  const intent = { 'X-refAInery-request': 'mess-mail' };
  assert.equal((await write(intent, '{')).status, 400);
  assert.equal((await write(intent, JSON.stringify({ action: 'review', body: 'x'.repeat(13 * 1024) }))).status, 413);
  assert.equal(calls.length, 0);
  assert.equal((await write(intent)).status, 200);
  assert.equal((await fetch(url + '/list?account=two&mailbox=native%2FInbox&page=cursor')).status, 200);
  assert.deepEqual(calls, [['mess', 'mess.mail', { action: 'queue', input: { token: 'fixture' } }],
    ['mess', 'mess.mail', { action: 'list', input: { account: 'two', mailbox: 'native/Inbox', page: 'cursor' } }]]);
  assert.match(await (await fetch(local + '/mess/mail')).text(), /Mailboxes/);
  const preview = await listenForWebListeners({ hub, pats, port: 0, localPort: 0, messPreview: true });
  t.after(preview.close);
  assert.equal((await fetch(`http://127.0.0.1:${preview.local.port}${path}/accounts`)).status, 403);
  assert.equal(calls.length, 2);
});
