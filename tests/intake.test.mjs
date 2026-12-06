import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request } from 'node:https';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkServerIdentity } from 'node:tls';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { listenForControl } from '../source/control.js';
import { intake } from '../source/intake.js';
import { createPatStore } from '../source/pats.js';
import { listenForWeb, listenForWebListeners } from '../source/web.js';

const first = `rfn_${'1'.repeat(64)}`, second = `rfn_${'2'.repeat(64)}`;
const bearer = pat => ({ Authorization: `Bearer ${pat}` });
async function sandbox(t) {
  const dir = await mkdtemp(join(tmpdir(), 'noc-intake-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// @relation(RF-SWT-FLOOR-122, scope=range_start, role=Test)
test('submit validates and forwards the optional goal time bound to FLOOR', async () => {
  const calls = [];
  const hub = { async call(method, payload) {
    assert.equal(method, 'floor.submit');
    calls.push(payload);
    return { result: { requestId: 'request-1', runId: null, status: 'queued' } };
  } };
  for (const timeBound of ['2h', '4h', '8h', 'unbound']) {
    const result = await intake(hub, 'submit', { goal: 'Bounded goal', operationId: `op-${timeBound}`, timeBound }, 'web');
    assert.equal(result.status, 202);
  }
  assert.deepEqual(calls.map(call => call.timeBound), ['2h', '4h', '8h', 'unbound']);
  for (const timeBound of ['1h', '6h', '8 ', 8, null, {}]) {
    assert.equal((await intake(hub, 'submit', { goal: 'g', operationId: 'op-bad', timeBound }, 'web')).status, 400,
      `time bound ${JSON.stringify(timeBound)} is rejected without dispatch`);
  }
  assert.equal(calls.length, 4, 'rejected submissions never reach FLOOR');
  const omitted = await intake(hub, 'submit', { goal: 'g', operationId: 'op-default' }, 'web');
  assert.equal(omitted.status, 202);
  assert.equal(calls.at(-1).timeBound, undefined, 'an omitted bound is defaulted by FLOOR, not NOC');
});
// @relation(RF-SWT-FLOOR-122, scope=range_end, role=Test)

// @relation(RF-SWT-NOC-001, RF-SYST-020, scope=line, role=Test)
test('the PAT-free local listener lists and submits while the protected listener dispatches nothing', async t => {
  const rows = [{ id: 'request-local', status: 'running', title: 'Local goal' }];
  const accepted = { requestId: 'request-submitted', runId: null, status: 'queued' };
  const dispatched = [];
  const hub = { call: async (method, params) => {
    dispatched.push([method, params]);
    return { result: method === 'floor.requests' ? rows : accepted };
  } };
  const pats = createPatStore(() => [first]);
  t.after(pats.close);
  await pats.refresh();
  const listeners = await listenForWebListeners({ hub, pats, port: 0, localPort: 0 });
  t.after(listeners.close);
  assert.notEqual(listeners.local.port, listeners.web.port, 'the PAT-free listener owns its own port');
  const local = `http://127.0.0.1:${listeners.local.port}`;
  const guarded = `http://127.0.0.1:${listeners.web.port}`;
  const mutation = { Origin: local, 'Content-Type': 'application/json', 'X-RefAInery-Request': 'submit' };
  const submission = { goal: '  Deliver the report  \nwith the 📋 appendix', operationId: 'local-submit' };

  const listed = await fetch(`${local}/api/requests`);
  assert.equal(listed.status, 200, 'the loopback listener lists active goals without a PAT');
  assert.deepEqual(await listed.json(), rows);
  const submitted = await fetch(`${local}/api/requests`, { method: 'POST', headers: mutation, body: JSON.stringify(submission) });
  assert.equal(submitted.status, 202);
  assert.deepEqual(await submitted.json(), accepted);
  assert.deepEqual(dispatched, [
    ['floor.requests', { id: undefined }],
    ['floor.submit', { ...submission, root: undefined, priority: undefined, timeBound: undefined, source: 'web' }],
  ], 'the local listener relays the goal text verbatim with the web intake source');

  const refusedList = await fetch(`${guarded}/api/requests`);
  assert.equal(refusedList.status, 401);
  assert.equal(refusedList.headers.get('www-authenticate'), 'Bearer');
  assert.deepEqual(await refusedList.json(), { error: 'A valid PAT is required.' });
  const refusedSubmit = await fetch(`${guarded}/api/requests`, { method: 'POST',
    headers: { ...mutation, Origin: guarded }, body: JSON.stringify(submission) });
  assert.equal(refusedSubmit.status, 401);
  assert.equal(refusedSubmit.headers.get('www-authenticate'), 'Bearer');
  assert.deepEqual(await refusedSubmit.json(), { error: 'A valid PAT is required.' });
  assert.equal(dispatched.length, 2, 'the protected listener dispatches nothing for an unauthenticated caller');
});

test('browser login, assets, mutation checks and revocation use the same PAT snapshot', async t => {
  let reads = 0, tokens = [first, second], dispatched = 0;
  const pats = createPatStore(() => { reads++; if (!tokens) throw new Error('offline'); return tokens; });
  t.after(pats.close);
  await pats.refresh();
  const hub = {
    status: async () => ({ available: false }),
    async call(method, body) {
      dispatched++;
      assert.equal(method, 'floor.submit');
      assert.equal(body.source, 'web');
      return { status: 504 };
    },
  };
  const web = await listenForWeb({ port: 0, hub, pats });
  t.after(web.close);
  const base = `http://127.0.0.1:${web.port}`;
  for (const [path, htmlPage] of [['/', true], ['/api/unknown', false], ['/assets/desk.js', false],
    ['/api/status', false], ['/api/roots', false], ['/api/requests', false]]) {
    for (const headers of [{}, bearer('bad')]) {
      const response = await fetch(base + path, { headers });
      assert.equal(response.status, 401);
      assert.equal(response.headers.get('www-authenticate'), 'Bearer');
      assert.equal(response.headers.get('referrer-policy'), htmlPage ? 'same-origin' : 'no-referrer');
      assert.equal(/<h1[^>]*>Goal Desk<\/h1>/.test(await response.text()), false, 'the Goal Desk page no longer exists');
    }
  }
  assert.equal((await fetch(`${base}/api/status?token=${first}`)).status, 401);
  const signIn = (origin, pat = first) => fetch(base + '/login', { method: 'POST', headers: { Origin: origin,
    'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' }, body: new URLSearchParams({ pat }), redirect: 'manual' });
  const signInPage = await fetch(base);
  const markup = await signInPage.text();
  assert.match(markup, /data-bs-theme="dark"/);
  assert.match(markup, /<label for="pat">Personal access token<\/label>/);
  assert.match(signInPage.headers.get('content-security-policy'), /style-src 'sha256-[A-Za-z0-9+/]+=*'/);
  assert.doesNotMatch(markup, /wasn’t accepted/);
  assert.equal((await fetch(base + '/assets/refainery.css')).status, 401);
  const invalid = await signIn(base, 'do-not-echo-this');
  assert.equal(invalid.status, 401);
  const rejected = await invalid.text();
  assert.match(rejected, /role="alert">That token wasn’t accepted/);
  assert.doesNotMatch(rejected, /do-not-echo-this/);
  assert.equal((await signIn('null')).status, 403, 'opaque origins cannot sign in');
  const login = await signIn(base);
  assert.equal(login.status, 303);
  const cookie = login.headers.get('set-cookie');
  assert.match(cookie, /HttpOnly; SameSite=Strict/);
  assert.ok(!cookie.includes(first));
  const headers = { Cookie: cookie.split(';')[0] };
  assert.equal(login.headers.get('location'), '/');
  const home = await fetch(base, { headers });
  assert.equal(home.status, 200);
  assert.equal(home.headers.get('referrer-policy'), 'same-origin');
  const homePage = await home.text();
  assert.match(homePage, /<h1[^>]*>Pi sessions<\/h1>/);
  assert.match(homePage, /data-view="desk"[^>]*>Goal Desk<\/button>/);
  assert.match(homePage, /<h2 id="goal-desk-title"[^>]*>Goal Desk<\/h2>/);
  assert.match(homePage, /<form id="intake"/);
  assert.match(homePage, /href="\/assets\/bootstrap\.min\.css\?v=[0-9a-f]{64}"/);
  assert.doesNotMatch(homePage, /href="\/goals">Goal Desk/);
  const desk = await fetch(base + '/goals', { headers, redirect: 'manual' });
  assert.equal(desk.status, 303);
  assert.equal(desk.headers.get('location'), '/');
  assert.equal((await fetch(base + '/goals', { headers })).url, `${base}/`);
  assert.equal((await fetch(`${base}/?tab=desk`, { headers })).status, 200, 'the tab parameter is allowed on pages');
  assert.equal((await fetch(`${base}/sessions?tab=desk`, { headers })).status, 200);
  assert.equal((await fetch(`${base}/?tab=desk&tab=pi`, { headers })).status, 400);
  assert.equal((await fetch(`${base}/?tab=${'x'.repeat(200)}`, { headers })).status, 200, 'unknown values are still the plain page');
  assert.equal((await fetch(base + '/assets/desk.js', { headers })).status, 200);
  assert.equal((await fetch(base + '/api/status', { headers })).status, 503);
  const mutation = { ...headers, Origin: base, 'Content-Type': 'application/json', 'X-Refainery-Request': 'submit' };
  const send = headers => fetch(base + '/api/requests', { method: 'POST', headers,
    body: JSON.stringify({ goal: '  Do it\n', root: 'root', operationId: 'stable-1' }) });
  assert.equal((await send({})).status, 401);
  assert.equal((await send({ ...mutation, Origin: 'https://wrong.test' })).status, 403);
  assert.equal((await send({ ...mutation, 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await send({ ...mutation, 'X-Refainery-Request': '' })).status, 403);
  assert.equal((await send({ ...mutation, 'Content-Type': 'text/plain' })).status, 415);
  assert.equal(dispatched, 0);
  const unknown = await send(mutation);
  assert.equal(unknown.status, 504);
  assert.match((await unknown.json()).error, /outcome unknown/);
  assert.equal(reads, 1);
  tokens = null;
  await pats.refresh();
  assert.equal((await fetch(base, { headers })).status, 200);
  tokens = [second];
  await pats.refresh();
  assert.equal((await fetch(base, { headers })).status, 401);
  assert.equal((await fetch(base, { headers: bearer(first) })).status, 401);
  assert.equal((await fetch(base, { headers: bearer(second) })).status, 200);
});

// @relation(RF-SYST-024, scope=line, role=Test)
test('web cancellation is PAT-gated and requires same-origin JSON and an operation ID', async t => {
  const pats = createPatStore(() => [first]);
  t.after(pats.close);
  await pats.refresh();
  const calls = [];
  const hub = { call(method, params) {
    calls.push([method, params]);
    return { result: { requestId: params.requestId, cancellationAccepted: true } };
  } };
  const web = await listenForWeb({ hub, pats, port: 0 });
  t.after(web.close);
  const base = `http://127.0.0.1:${web.port}`;
  const valid = { ...bearer(first), Origin: base, 'X-RefAInery-Request': 'cancel', 'Content-Type': 'application/json' };
  const cancel = (headers, operationId = 'cancel-1') => new Promise((resolve, reject) => {
    httpRequest(`${base}/api/requests/request-test/cancel`, { method: 'POST', headers }, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
      res.on('error', reject);
    }).on('error', reject).end(JSON.stringify({ operationId }));
  });
  assert.equal((await cancel({ ...valid, Authorization: '' })).status, 401);
  for (const headers of [{ Host: 'bad.test' }, { Origin: 'http://bad.test' },
    { 'X-RefAInery-Request': 'submit' }, { 'Sec-Fetch-Site': 'cross-site' }]) {
    assert.equal((await cancel({ ...valid, ...headers })).status, 403, Object.keys(headers)[0]);
  }
  assert.equal((await cancel({ ...valid, 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await cancel(valid, '')).status, 400);
  assert.deepEqual(calls, []);
  const accepted = await cancel(valid);
  assert.equal(accepted.status, 202);
  assert.deepEqual(accepted.body, { requestId: 'request-test', cancellationAccepted: true });
  assert.deepEqual(calls, [['floor.cancel', { requestId: 'request-test', operationId: 'cancel-1' }]]);
});

test('steering and wrap-up are protected mutations with bounded input', async t => {
  const pats = createPatStore(() => [first]);
  t.after(pats.close);
  await pats.refresh();
  const forwarded = [];
  const web = await listenForWeb({ pats, port: 0, hub: { call(method, payload) {
    forwarded.push([method, payload]);
    return { result: { ...payload, steeringAccepted: true } };
  } } });
  t.after(web.close);
  const base = `http://127.0.0.1:${web.port}`;
  const send = (action, body, overrides) => fetch(`${base}/api/requests/request-test/${action}`, {
    method: 'POST', headers: { ...bearer(first), Origin: base, 'Content-Type': 'application/json',
      'X-RefAInery-Request': action, ...overrides }, body: JSON.stringify(body),
  });
  const input = { operationId: 'change', message: '  Change direction.  ' };
  assert.equal((await send('steer', input, { Authorization: '' })).status, 401);
  assert.equal((await send('steer', input, { Origin: 'http://elsewhere.test' })).status, 403);
  assert.equal((await send('wrap-up', { operationId: 'wrap' }, { 'X-RefAInery-Request': 'steer' })).status, 403);
  for (const message of [undefined, '', '  ', 'x'.repeat(4097)]) {
    assert.equal((await send('steer', { ...input, message })).status, 400);
  }
  assert.equal((await send('wrap-up', input)).status, 400);
  assert.equal(forwarded.length, 0);
  assert.equal((await send('steer', input)).status, 202);
  assert.equal((await send('wrap-up', { operationId: 'wrap' })).status, 202);
  assert.deepEqual(forwarded, [
    ['floor.steer', { requestId: 'request-test', kind: 'steer', ...input }],
    ['floor.steer', { requestId: 'request-test', kind: 'wrap-up', operationId: 'wrap', message: undefined }],
  ]);
});

// @relation(RF-SWT-NOC-002, RF-SYST-021, scope=line, role=Test)
test('CLI requires a PAT and refuses unsafe control paths', async t => {
  const dir = await sandbox(t), path = join(dir, 'private', 'control.sock');
  const pats = createPatStore(() => [first]);
  t.after(pats.close);
  await pats.refresh();
  let calls = 0;
  const hub = { status() { calls++; return { available: true }; }, call(method, params) {
    calls++;
    assert.equal(method, 'floor.cancel');
    assert.deepEqual(params, { requestId: 'request-test', operationId: 'cancel-1' });
    return { result: { requestId: params.requestId, cancellationAccepted: true } };
  } };
  const control = await listenForControl({ path, hub, pats });
  t.after(control.close);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal((await stat(join(dir, 'private'))).mode & 0o777, 0o700);
  const cli = pat => new Promise((resolve, reject) => {
    const socket = connect(path, () => socket.write(`${JSON.stringify({ type: 'status', pat })}\n`));
    socket.setEncoding('utf8').setTimeout(3000, () => socket.destroy(new Error('Timeout')));
    let reply = '';
    socket.on('data', chunk => { reply += chunk; }).on('error', reject).on('end', () => resolve(JSON.parse(reply)));
  });
  assert.equal((await cli()).status, 401);
  assert.equal((await cli(second)).status, 401);
  assert.equal(calls, 0);
  assert.equal((await cli(first)).status, 200);
  assert.equal(calls, 1);
  const patFile = join(dir, 'client-token');
  await writeFile(patFile, `${first}\n`, { mode: 0o600 });
  const { stdout } = await promisify(execFile)(process.execPath,
    [fileURLToPath(new URL('../source/cli.js', import.meta.url)), 'status', '--pat-file', patFile],
    { env: { ...process.env, REFAINERY_NOC_CONTROL_SOCKET: path }, timeout: 5000 });
  assert.deepEqual(JSON.parse(stdout), { available: true });
  assert.equal(calls, 2);
  const cancelled = await promisify(execFile)(process.execPath,
    [fileURLToPath(new URL('../source/cli.js', import.meta.url)), 'cancel', '--pat-file', patFile,
      '--id', 'request-test', '--operation-id', 'cancel-1'],
    { env: { ...process.env, REFAINERY_NOC_CONTROL_SOCKET: path }, timeout: 5000 });
  assert.deepEqual(JSON.parse(cancelled.stdout), { requestId: 'request-test', cancellationAccepted: true });
  assert.equal(calls, 3);
  await mkdir(join(dir, 'unsafe'), { mode: 0o755 });
  await assert.rejects(listenForControl({ path: join(dir, 'unsafe', 'control.sock'), hub, pats }), /Unsafe NOC/);
  const file = join(dir, 'private', 'occupied');
  await writeFile(file, 'do not replace');
  await assert.rejects(listenForControl({ path: file, hub, pats }), { code: 'EADDRINUSE' });
  assert.equal(await readFile(file, 'utf8'), 'do not replace');
});

// @relation(RF-SWT-NOC-002, RF-SYST-021, scope=line, role=Test)
test('the CLI control channel preserves goal bytes and refuses invalid input before dispatch', async t => {
  const dir = await sandbox(t), path = join(dir, 'private', 'control.sock');
  const pats = createPatStore(() => [first]);
  t.after(pats.close);
  await pats.refresh();
  const calls = [];
  const hub = { call: async (method, params) => {
    calls.push([method, params]);
    return method === 'floor.submit'
      ? { result: { requestId: 'request-cli', runId: null, status: 'queued' } }
      : { status: 503 };
  } };
  const control = await listenForControl({ path, hub, pats });
  t.after(control.close);
  const patFile = join(dir, 'client-token');
  await writeFile(patFile, `${first}\n`, { mode: 0o600 });
  const script = fileURLToPath(new URL('../source/cli.js', import.meta.url));
  let goals = 0;
  // `socket` is the control destination: the live socket for accepted input, a
  // connection-counting listener for input that must fail inside the CLI.
  const cli = async (socket, args, goal) => {
    const argv = [script, ...args];
    if (goal !== undefined) {
      const goalFile = join(dir, `goal-${++goals}.txt`);
      await writeFile(goalFile, goal, 'utf8');
      argv.push('--goal-file', goalFile);
    }
    return new Promise(resolve => execFile(process.execPath, argv,
      { env: { ...process.env, REFAINERY_NOC_CONTROL_SOCKET: socket }, timeout: 10000 },
      (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr })));
  };

  const goal = '  Keep every byte  \nof this 📋 goal exactly as written\n';
  const written = await cli(path, ['submit', '--pat-file', patFile, '--operation-id', 'cli-submit'], goal);
  assert.equal(written.code, 0, written.stderr);
  assert.deepEqual(JSON.parse(written.stdout), { requestId: 'request-cli', runId: null, status: 'queued' });
  assert.deepEqual(calls, [['floor.submit', { goal, root: undefined, priority: undefined, timeBound: undefined,
    operationId: 'cli-submit', source: 'cli' }]], 'the goal survives the CLI and control channel verbatim');

  const boundary = await cli(path, ['submit', '--pat-file', patFile, '--operation-id', 'cli-boundary'], 'x'.repeat(65536));
  assert.equal(boundary.code, 0, boundary.stderr);
  assert.equal(calls.at(-1)[1].goal.length, 65536, 'a nonblank goal at the boundary is eligible for intake');

  // Invalid input must fail before the CLI opens any control connection.
  const blind = join(dir, 'blind.sock');
  let attempts = 0;
  const counter = createServer(socket => { attempts++; socket.destroy(); });
  await new Promise(resolve => counter.listen(blind, resolve));
  t.after(() => new Promise(resolve => { counter.once('close', resolve); counter.close(); }));
  const oversized = await cli(blind, ['submit', '--pat-file', patFile, '--operation-id', 'cli-too-long'], 'x'.repeat(65537));
  assert.equal(oversized.code, 1);
  assert.match(oversized.stderr, /65,536 UTF-16 code units/);
  const missingFlag = await cli(blind, ['submit', '--pat-file', patFile], 'short enough');
  assert.equal(missingFlag.code, 1);
  assert.match(missingFlag.stderr, /Usage: node source\/cli\.js/);
  assert.equal(attempts, 0, 'invalid input is refused locally without contacting the control socket');

  const blank = await cli(path, ['submit', '--pat-file', patFile, '--operation-id', 'cli-blank'], '\n   \t  ');
  assert.equal(blank.code, 1);
  assert.deepEqual(JSON.parse(blank.stdout), { error: 'Invalid request or ineligible root.' });
  assert.equal(calls.length, 2, 'a whitespace-only goal never dispatches to FLOOR');
});

test('loopback proxy upstream uses the external HTTPS origin and still requires a PAT', async t => {
  const pats = createPatStore(() => [first]);
  t.after(pats.close);
  await pats.refresh();
  const origin = 'https://noc.example.test';
  const hub = { status: () => ({ available: true }) };
  const listeners = await listenForWebListeners({ hub, pats, port: 0, localPort: 0, publicOrigin: origin });
  t.after(listeners.close);
  const upstream = `http://127.0.0.1:${listeners.web.port}`;
  const throughProxy = (path, headers, body) => new Promise((resolve, reject) => {
    httpRequest(upstream + path, { method: body ? 'POST' : 'GET',
      headers: { Host: new URL(origin).host, ...headers } }, res => {
      res.resume();
      res.on('end', () => resolve(res));
    }).on('error', reject).end(body);
  });
  assert.equal((await throughProxy('/api/status')).statusCode, 401);
  const loginHeaders = { Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded' };
  const credentials = new URLSearchParams({ pat: first }).toString();
  assert.equal((await throughProxy('/login', { ...loginHeaders, Origin: upstream }, credentials)).statusCode, 403);
  const login = await throughProxy('/login', loginHeaders, credentials);
  assert.equal(login.statusCode, 303);
  const [cookie] = login.headers['set-cookie'];
  assert.match(cookie, /; Secure(?:;|$)/);
  assert.equal((await throughProxy('/api/status', { Cookie: cookie.split(';')[0] })).statusCode, 200);
});

// @relation(RF-SWT-NOC-001, RF-SYST-020, scope=line, role=Test)
test('PAT-free loopback and PAT-protected network listeners enforce separate access policies', async t => {
  const dir = await sandbox(t);
  const key = join(dir, 'key'), cert = join(dir, 'cert');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-noenc',
    '-subj', '/CN=127.0.0.2', '-addext', 'subjectAltName=IP:127.0.0.2', '-keyout', key, '-out', cert], { stdio: 'ignore' });
  const tls = { key: await readFile(key), cert: await readFile(cert) };
  const pats = createPatStore(() => [first]);
  t.after(pats.close);
  await pats.refresh();
  let cancelled = 0;
  const hub = { status: () => ({ available: true }), async call(method, params) {
    if (method === 'floor.sessionSnapshot') return { result: { rows: [], requests: [] } };
    assert.equal(method, 'floor.cancel');
    cancelled++;
    return { result: { requestId: params.requestId, cancellationAccepted: true } };
  } };
  await assert.rejects(listenForWeb({ hub, pats, port: 0, host: '0.0.0.0' }), /requires TLS/);
  const local = await listenForWeb({ hub, pats, port: 0, host: 'localhost' });
  assert.equal(local.host, '127.0.0.1');
  t.after(local.close);
  await assert.rejects(fetch(`http://127.0.0.2:${local.port}`));
  const origin = 'https://127.0.0.2';
  const listeners = await listenForWebListeners({ hub, pats, port: 0, localPort: 0, host: '0.0.0.0', publicOrigin: origin, tls });
  t.after(listeners.close);
  const localURL = `http://127.0.0.1:${listeners.local.port}`;
  const networkPort = listeners.web.port;
  const cancelPath = '/api/requests/request-test/cancel', body = JSON.stringify({ operationId: 'local-cancel' });
  const mutation = { 'Content-Type': 'application/json', 'X-RefAInery-Request': 'cancel' };
  const network = ({ path = '/api/status', headers, data } = {}) => new Promise((resolve, reject) => {
    request({ hostname: '127.0.0.2', localAddress: '127.0.0.1', port: networkPort, path,
      method: data ? 'POST' : 'GET', ca: tls.cert, headers: { Host: '127.0.0.2', ...headers },
      checkServerIdentity: (_host, cert) => checkServerIdentity('127.0.0.2', cert) }, res => {
      res.resume(); res.on('end', () => resolve(res.statusCode));
    }).on('error', reject).end(data);
  });
  assert.equal(await network(), 401);
  assert.equal(await network({ headers: { ...bearer(first), Host: 'wrong.test' } }), 403);
  assert.equal(await network({ headers: bearer(first) }), 200);
  assert.equal(await network({ path: cancelPath, headers: { ...mutation, Origin: origin }, data: body }), 401);
  assert.equal(cancelled, 0);

  assert.notEqual(listeners.local.port, networkPort);
  await assert.rejects(fetch(`http://127.0.0.2:${listeners.local.port}/goals`));
  assert.equal((await fetch(`${localURL}/goals`)).status, 200);
  assert.equal((await fetch(`${localURL}/api/status`)).status, 200);
  const stream = await fetch(`${localURL}/api/pi-sessions/events`);
  assert.equal(stream.status, 200);
  const reader = stream.body.getReader();
  assert.match(Buffer.from((await reader.read()).value).toString(), /event: snapshot/);
  await reader.cancel();
  const cancel = (headers = {}) => fetch(localURL + cancelPath, { method: 'POST',
    headers: { ...mutation, Origin: localURL, ...headers }, body });
  const wrongHost = await new Promise((resolve, reject) => {
    httpRequest(localURL + cancelPath, { method: 'POST', headers: { ...mutation, Host: 'wrong.test', Origin: localURL } }, res => {
      res.resume(); res.on('end', () => resolve(res.statusCode));
    }).on('error', reject).end(body);
  });
  assert.equal(wrongHost, 403);
  assert.equal((await cancel({ Origin: 'http://wrong.test' })).status, 403);
  assert.equal((await cancel({ 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await cancel({ 'X-RefAInery-Request': 'submit' })).status, 403);
  assert.equal((await cancel({ 'Content-Type': 'text/plain' })).status, 415);
  assert.equal(cancelled, 0);
  assert.equal((await cancel()).status, 202);
  assert.equal(cancelled, 1);
});
