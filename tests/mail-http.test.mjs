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
  assert.equal((await write(intent, JSON.stringify({ action: 'review', body: 'x'.repeat(17 * 1024 * 1024) }))).status, 413);
  assert.equal(calls.length, 0);
  assert.equal((await write(intent)).status, 200);
  assert.equal((await fetch(url + '/list?account=two&mailbox=native%2FInbox&page=cursor')).status, 200);
  assert.deepEqual(calls, [['mess', 'mess.mail', { action: 'queue', input: { token: 'fixture' } }],
    ['mess', 'mess.mail', { action: 'list', input: { account: 'two', mailbox: 'native/Inbox', page: 'cursor' } }]]);
  assert.equal((await fetch(remote + path + '/sync')).status, 401);
  assert.equal((await fetch(local + path + '/sync?since=cursor')).status, 200);
  assert.deepEqual(calls.at(-1), ['mess','mess.mail',{action:'sync',input:{since:'cursor'}}]);
  assert.match(await (await fetch(local + '/mess/mail')).text(), /Mailboxes/);
  const preview = await listenForWebListeners({ hub, pats, port: 0, localPort: 0, messPreview: true });
  t.after(preview.close);
  assert.equal((await fetch(`http://127.0.0.1:${preview.local.port}${path}/accounts`)).status, 403);
  assert.equal((await fetch(`http://127.0.0.1:${preview.local.port}${path}/sync`)).status, 403);
  assert.equal(calls.length, 3);
});

// @relation(RF-SW-MAIL-005, RF-SW-MAIL-006, scope=line, role=Test)
test('mail attachments are authorized binary downloads and triage requires same-origin intent', async t => {
  const calls = [];
  const pats = createPatStore(() => []);
  await pats.refresh();
  t.after(pats.close);
  const hub = { async callModule(role, method, args) {
    calls.push(args);
    return { result: args.action === 'attachment' ? { name: 'unsafe.html\r\nInjected: yes', data: 'AAEC' } : { status: 'queued' } };
  } };
  const app = await listenForWebListeners({ hub, pats, port: 0, localPort: 0 });
  t.after(app.close);
  const origin = `http://127.0.0.1:${app.local.port}`, remote = `http://127.0.0.1:${app.web.port}`;
  const path = '/api/mess/mail', download = `${path}/attachment?account=a&mailbox=m&id=i&part=2`;
  assert.equal((await fetch(remote + download)).status, 401);
  const write = value => fetch(origin + path, { method: 'POST', headers: { Origin: value,
    'Content-Type': 'application/json', 'X-refAInery-request': 'mess-mail' }, body: JSON.stringify({ action: 'flag' }) });
  assert.equal((await write('https://other.test')).status, 403);
  assert.equal(calls.length, 0);
  const res = await fetch(origin + download);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/octet-stream');
  assert.match(res.headers.get('content-disposition'), /^attachment; filename=/);
  assert.equal(res.headers.get('injected'), null);
  assert.deepEqual([...new Uint8Array(await res.arrayBuffer())], [0, 1, 2]);
  assert.deepEqual(calls[0], { action: 'attachment', input: { account: 'a', mailbox: 'm', id: 'i', part: '2' } });
  assert.equal((await write(origin)).status, 200);
});

// @relation(RF-SW-MAIL-007, scope=line, role=Test)
test('the outbox route is read-only within the mail action scope', async t => {
  const calls = [];
  const pats = createPatStore(() => [`rfn_${'9'.repeat(64)}`]);
  await pats.refresh();
  t.after(pats.close);
  const hub = { async callModule(role, method, args) {
    if (!args.input?.account) return { status: 400 };
    calls.push([role, method, args]);
    return { result: { rows: [], refused: [], errorCount: 0 } };
  } };
  const app = await listenForWebListeners({ hub, pats, port: 0, localPort: 0 });
  t.after(app.close);
  const local = `http://127.0.0.1:${app.local.port}`, remote = `http://127.0.0.1:${app.web.port}`;
  assert.equal((await fetch(remote + '/api/mess/mail/outbox?account=a')).status, 401);
  assert.equal((await fetch(local + '/api/mess/mail/outbox?account=a&evil=b')).status, 401);
  assert.equal((await fetch(local + '/api/mess/mail/outbox?account=')).status, 400); // module contract: empty account is rejected
  const res = await fetch(local + '/api/mess/mail/outbox?account=a');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { rows: [], refused: [], errorCount: 0 });
  assert.deepEqual(calls, [['mess', 'mess.mail', { action: 'outbox', input: { account: 'a' } }]]);
  const write = fetch(local + '/api/mess/mail/outbox', { method: 'POST', headers: { Origin: local, 'Content-Type': 'application/json', 'X-refAInery-request': 'mess-mail' }, body: JSON.stringify({ action: 'outbox', account: 'a' }) });
  assert.equal((await write).status, 404);
});

// @relation(RF-SW-MAIL-008, scope=line, role=Test)
test('a review with attachments is forwarded to the MESS hub with its payload bound', async t => {
  const calls = [];
  const pats = createPatStore(() => [`rfn_${'9'.repeat(64)}`]);
  await pats.refresh();
  t.after(pats.close);
  const hub = { async callModule(role, method, args) {
    calls.push([role, method, args]);
    return { result: { token: 't1', preview: { from: { email: 'me@example.test' }, to: [], cc: [], bcc: [], subject: 's', body: 'b', attachments: [] } } };
  } };
  const app = await listenForWebListeners({ hub, pats, port: 0, localPort: 0 });
  t.after(app.close);
  const local = `http://127.0.0.1:${app.local.port}`;
  const attachments = [{ name: 'a.txt', mime: 'text/plain', data: Buffer.from('content').toString('base64') }];
  const res = await fetch(local + '/api/mess/mail', { method: 'POST', headers: { Origin: local, 'Content-Type': 'application/json', 'X-refAInery-request': 'mess-mail' },
    body: JSON.stringify({ action: 'review', account: 'a', to: 'alice@example.test', subject: 's', body: 'b', attachments }) });
  assert.equal(res.status, 200);
  assert.deepEqual(calls, [['mess', 'mess.mail', { action: 'review', input: {
    account: 'a', to: 'alice@example.test', subject: 's', body: 'b', attachments,
  } }]]);
});
