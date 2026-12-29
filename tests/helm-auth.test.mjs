import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPatStore } from '../source/pats.js';
import { listenForWebListeners } from '../source/web.js';

const pat = `rfn_${'f'.repeat(64)}`;
const bearer = { Authorization: `Bearer ${pat}` };
const otherPat = `rfn_${'e'.repeat(64)}`;
const otherBearer = { Authorization: `Bearer ${otherPat}` };
const mediaModules = ['media-bridge.mjs', 'media-http.mjs', 'media-player.mjs', 'media-storage.mjs'];

async function fixture(t, helmDirectory, bunk) {
  const pats = createPatStore(() => [pat, otherPat]);
  await pats.refresh();
  t.after(pats.close);
  const hub = { floorConnected: () => true, call: async () => ({ result: { rows: [], requests: [] } }) };
  const opened = await listenForWebListeners({ hub, pats, bunk, port: 0, localPort: 0, helmDirectory });
  t.after(opened.close);
  return { local: `http://127.0.0.1:${opened.local.port}`,
    protected: `http://127.0.0.1:${opened.web.port}` };
}

async function bundle(t) {
  const dir = await mkdtemp(join(tmpdir(), 'refainery-helm-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const name of ['index.html', 'boot.js', 'helm.css', 'helm.js', 'helm.wasm', 'noc-worker.mjs', 'noc-protocol.mjs', 'noc-storage.mjs', ...mediaModules, 'media-private.mjs', 'private.txt']) {
    await writeFile(join(dir, name), `fixture:${name}`);
  }
  return dir;
}

// @relation(RF-SWT-BUNK-NOC, scope=line, role=Test)
test('enabled BUNK has local and PAT session parity with separate cache scopes', async t => {
  const live = await fixture(t, await bundle(t), {
    store: '/synthetic/pim', myCard: 'a'.repeat(64), readBunk: async () => [],
  });
  const context = async (origin, headers) => {
    const response = await fetch(origin + '/api/context', { headers });
    assert.equal(response.status, 200);
    return response.json();
  };
  const local = await context(live.local);
  assert.equal(local.bunk, true);
  assert.deepEqual(await context(live.local, bearer), local);
  const route = '/api/bunk/sync?from=2027-02-28&until=2030-03-01&zone=UTC';
  const scope = ctx => ({ 'X-RefAInery-Cache-Scope': ctx.cacheScope });
  assert.equal((await fetch(live.local + route, { headers: scope(local) })).status, 200);
  const login = await fetch(live.protected + '/', { method: 'POST', redirect: 'manual',
    headers: { Origin: live.protected, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ pat }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const session = await context(live.protected, { cookie });
  assert.equal(session.bunk, true);
  assert.equal((await fetch(live.local + route, { headers: scope(session) })).status, 401);
  assert.deepEqual(await context(live.protected, bearer), session);
  assert.equal((await fetch(live.protected + route, { headers: { cookie, ...scope(session) } })).status, 200);
  assert.equal((await fetch(live.protected + route, { headers: { cookie, ...scope(local) } })).status, 401);
});

test('HELM only serves bundled assets and requires authentication on the protected listener', async t => {
  const absent = await fixture(t);
  assert.equal((await fetch(`${absent.protected}/`, { headers: bearer })).status, 503);
  assert.equal((await fetch(`${absent.local}/`)).status, 503);
  const live = await fixture(t, await bundle(t));
  for (const route of ['/', '/helm.wasm', '/boot.js', ...mediaModules.map(name => `/${name}`)]) {
    assert.equal((await fetch(`${live.protected}${route}`)).status, 401);
  }
  const auth = await fetch(`${live.protected}/`, { method: 'POST', redirect: 'manual',
    headers: { Origin: live.protected, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ pat }) });
  assert.equal(auth.status, 303);
  assert.equal(auth.headers.get('location'), '/');
  const headers = { Cookie: auth.headers.get('set-cookie').split(';')[0] };
  const page = await fetch(`${live.protected}/`, { headers });
  assert.equal(page.status, 200);
  assert.equal(await page.text(), 'fixture:index.html');
  assert.equal(page.headers.get('cross-origin-opener-policy'), 'same-origin');
  assert.equal(page.headers.get('cross-origin-embedder-policy'), 'require-corp');
  assert.match(page.headers.get('content-security-policy'), /'wasm-unsafe-eval'/);
  assert.doesNotMatch(page.headers.get('content-security-policy'), /'unsafe-eval'|'unsafe-inline'/);
  const directives = page.headers.get('content-security-policy').split('; ');
  assert.deepEqual(directives.filter(value => value.includes('blob:')), ["media-src 'self' blob:"]);
  for (const name of mediaModules) {
    for (const [origin, options] of [[live.protected, { headers }], [live.local, {}]]) {
      const asset = await fetch(`${origin}/${name}`, options);
      assert.equal(asset.status, 200, name);
      assert.equal(asset.headers.get('content-type'), 'text/javascript; charset=utf-8');
      assert.equal(await asset.text(), `fixture:${name}`);
    }
  }
  assert.equal((await fetch(`${live.protected}/media-private.mjs`, { headers })).status, 404);
  const context = `${live.protected}/api/context`;
  assert.equal((await fetch(context)).status, 401);
  const session = await (await fetch(context, { headers })).json();
  assert.deepEqual(Object.keys(session), ['cacheScope']);
  const scope = session.cacheScope;
  const scoped = { ...headers, 'X-RefAInery-Cache-Scope': scope };
  assert.equal((await fetch(`${live.protected}/api/status`, {
    headers: { ...scoped, 'X-RefAInery-Cache-Scope': 'a'.repeat(64) },
  })).status, 401);
  assert.equal((await fetch(`${live.protected}/api/requests`, { method: 'POST',
    headers: { ...scoped, Origin: live.protected, 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
  assert.match(scope, /^[\da-f]{64}$/);
  assert.equal((await (await fetch(context, { headers: bearer })).json()).cacheScope, scope);
  const worker = await fetch(`${live.protected}/noc-worker.mjs`, { headers });
  assert.match(worker.headers.get('content-type'), /^text\/javascript/);
  for (const [origin, options] of [[live.protected, { headers }], [live.local, {}]]) {
    const stream = await fetch(`${origin}/api/sync?ready=1`, options);
    assert.equal(stream.status, 200);
    const reader = stream.body.getReader();
    try {
      assert.match(new TextDecoder().decode((await reader.read()).value), /event: snapshot\n.*\n\nevent: ready\n/s);
    } finally { await reader.cancel(); }
  }
  const wasm = await fetch(`${live.protected}/helm.wasm`, { headers });
  assert.equal(wasm.status, 200);
  assert.equal(wasm.headers.get('content-type'), 'application/wasm');
  assert.equal(wasm.headers.get('cache-control'), 'no-store');
  assert.equal(await wasm.text(), 'fixture:helm.wasm');
  assert.equal((await fetch(`${live.protected}/private.txt`, { headers })).status, 404);
  assert.equal((await fetch(`${live.local}/private.txt`)).status, 404);
  assert.equal((await fetch(`${live.protected}/helm.wasm`, {
    headers: { ...headers, Origin: 'https://example.test' },
  })).status, 403);
});

test('both HELM listeners enforce request integrity and ignore retired workspace assets', async t => {
  const dir = await bundle(t);
  await writeFile(join(dir, 'workspace.html'), 'obsolete');
  const live = await fixture(t, dir);
  for (const [origin, auth] of [[live.local, {}], [live.protected, bearer]]) {
    const context = await (await fetch(`${origin}/api/context`, {headers: auth})).json();
    assert.deepEqual(Object.keys(context), ['cacheScope']);
    const { cacheScope } = context;
    assert.equal((await fetch(`${origin}/workspace.html`, {headers: auth})).status, 404);
    const headers = {...auth, Origin: origin, 'X-RefAInery-Cache-Scope': cacheScope,
      'Content-Type': 'application/json', 'X-RefAInery-Request': 'mess-send'};
    const post = h => fetch(`${origin}/api/mess/send`, {method:'POST', headers:h, body:'{}'});
    assert.equal((await post(headers)).status, 400);
    assert.equal((await post({...headers, 'X-RefAInery-Cache-Scope': 'wrong'})).status, 401);
    assert.equal((await post({...headers, Origin:'https://other.test'})).status, 403);
  }
});

test('podcast requests cannot reuse another PAT or listener’s HELM cache scope', async t => {
  const live = await fixture(t, await bundle(t));
  const clients = await Promise.all([[live.protected, bearer], [live.protected, otherBearer], [live.local, {}]]
    .map(async ([origin, headers]) => {
      const response = await fetch(`${origin}/api/context`, { headers });
      assert.equal(response.status, 200);
      const context = await response.json();
      assert.deepEqual(Object.keys(context), ['cacheScope']);
      assert.match(context.cacheScope, /^[\da-f]{64}$/);
      return { origin, headers, scope: context.cacheScope };
    }));
  assert.equal(new Set(clients.map(client => client.scope)).size, clients.length);
  for (const client of clients) {
    for (const identity of clients) {
      const response = await fetch(`${client.origin}/api/rec/podcast`, { method: 'POST', body: '{}',
        headers: { ...client.headers, Origin: client.origin, 'Content-Type': 'application/json',
          'X-RefAInery-Request': 'rec-podcast', 'X-RefAInery-Cache-Scope': identity.scope } });
      // Only the matching scope reaches podcast input validation.
      assert.equal(response.status, client === identity ? 400 : 401);
    }
  }
});

test('an explicitly configured but incomplete HELM bundle prevents startup', async t => {
  const dir = await bundle(t);
  await rm(join(dir, 'helm.wasm'));
  await assert.rejects(fixture(t, dir), /helm\.wasm/);
});
