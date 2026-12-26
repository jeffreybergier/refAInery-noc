import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPatStore } from '../source/pats.js';
import { listenForWebListeners } from '../source/web.js';

const pat = `rfn_${'f'.repeat(64)}`;
const bearer = { Authorization: `Bearer ${pat}` };

async function fixture(t, helmDirectory) {
  const pats = createPatStore(() => [pat]);
  await pats.refresh();
  t.after(pats.close);
  const hub = { floorConnected: () => true, call: async () => ({ result: { rows: [], requests: [] } }) };
  const opened = await listenForWebListeners({ hub, pats, port: 0, localPort: 0, helmDirectory });
  t.after(opened.close);
  return { local: `http://127.0.0.1:${opened.local.port}`,
    protected: `http://127.0.0.1:${opened.web.port}` };
}

async function bundle(t) {
  const dir = await mkdtemp(join(tmpdir(), 'refainery-foundry-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const name of ['index.html', 'boot.js', 'foundry.css', 'foundry.js', 'foundry.wasm', 'noc-worker.mjs', 'noc-protocol.mjs', 'private.txt']) {
    await writeFile(join(dir, name), `fixture:${name}`);
  }
  return dir;
}

test('HELM only serves bundled assets and requires authentication on the protected listener', async t => {
  const absent = await fixture(t);
  assert.equal((await fetch(`${absent.protected}/helm/`, { headers: bearer })).status, 404);
  assert.equal((await fetch(`${absent.local}/helm/`)).status, 404);
  const live = await fixture(t, await bundle(t));
  for (const route of ['/', '/foundry.wasm', '/boot.js']) {
    assert.equal((await fetch(`${live.protected}/helm${route}`)).status, 401);
  }
  const auth = await fetch(`${live.protected}/helm/`, { method: 'POST', redirect: 'manual',
    headers: { Origin: live.protected, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ pat }) });
  assert.equal(auth.status, 303);
  assert.equal(auth.headers.get('location'), '/helm/');
  const headers = { Cookie: auth.headers.get('set-cookie').split(';')[0] };
  const page = await fetch(`${live.protected}/helm/`, { headers });
  assert.equal(page.status, 200);
  assert.equal(await page.text(), 'fixture:index.html');
  assert.equal(page.headers.get('cross-origin-opener-policy'), 'same-origin');
  assert.equal(page.headers.get('cross-origin-embedder-policy'), 'require-corp');
  assert.match(page.headers.get('content-security-policy'), /'wasm-unsafe-eval'/);
  assert.doesNotMatch(page.headers.get('content-security-policy'), /'unsafe-eval'|'unsafe-inline'/);
  const context = `${live.protected}/helm/context`;
  assert.equal((await fetch(context)).status, 401);
  const { cacheScope: scope, writes } = await (await fetch(context, { headers })).json();
  assert.equal(writes, true);
  const scoped = { ...headers, 'X-RefAInery-Cache-Scope': scope };
  assert.equal((await fetch(`${live.protected}/api/status`, {
    headers: { ...scoped, 'X-RefAInery-Cache-Scope': 'a'.repeat(64) },
  })).status, 401);
  assert.equal((await fetch(`${live.protected}/api/requests`, { method: 'POST',
    headers: { ...scoped, Origin: live.protected, 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
  assert.match(scope, /^[\da-f]{64}$/);
  assert.equal((await (await fetch(context, { headers: bearer })).json()).cacheScope, scope);
  const worker = await fetch(`${live.protected}/helm/noc-worker.mjs`, { headers });
  assert.match(worker.headers.get('content-type'), /^text\/javascript/);
  for (const [origin, options] of [[live.protected, { headers }], [live.local, {}]]) {
    const stream = await fetch(`${origin}/api/sync?ready=1`, options);
    assert.equal(stream.status, 200);
    const reader = stream.body.getReader();
    try {
      assert.match(new TextDecoder().decode((await reader.read()).value), /event: snapshot\n.*\n\nevent: ready\n/s);
    } finally { await reader.cancel(); }
  }
  const wasm = await fetch(`${live.protected}/helm/foundry.wasm`, { headers });
  assert.equal(wasm.status, 200);
  assert.equal(wasm.headers.get('content-type'), 'application/wasm');
  assert.equal(wasm.headers.get('cache-control'), 'no-store');
  assert.equal(await wasm.text(), 'fixture:foundry.wasm');
  assert.equal((await fetch(`${live.protected}/helm/private.txt`, { headers })).status, 404);
  assert.equal((await fetch(`${live.local}/helm/private.txt`)).status, 404);
  assert.equal((await fetch(`${live.protected}/helm/foundry.wasm`, {
    headers: { ...headers, Origin: 'https://example.test' },
  })).status, 403);
});

test('both HELM listeners use normal NOC write authorization and ignore retired workspace assets', async t => {
  const dir = await bundle(t);
  await writeFile(join(dir, 'workspace.html'), 'obsolete');
  const live = await fixture(t, dir);
  for (const [origin, auth] of [[live.local, {}], [live.protected, bearer]]) {
    const { cacheScope, writes } = await (await fetch(`${origin}/helm/context`, {headers: auth})).json();
    assert.equal(writes, true);
    assert.equal((await fetch(`${origin}/helm/workspace.html`, {headers: auth})).status, 404);
    const headers = {...auth, Origin: origin, 'X-RefAInery-Cache-Scope': cacheScope,
      'Content-Type': 'application/json', 'X-RefAInery-Request': 'mess-send'};
    const post = h => fetch(`${origin}/api/mess/send`, {method:'POST', headers:h, body:'{}'});
    assert.equal((await post(headers)).status, 400);
    assert.equal((await post({...headers, 'X-RefAInery-Cache-Scope': 'wrong'})).status, 401);
    assert.equal((await post({...headers, Origin:'https://other.test'})).status, 403);
  }
});

test('an explicitly configured but incomplete Foundry bundle prevents startup', async t => {
  const dir = await bundle(t);
  await rm(join(dir, 'foundry.wasm'));
  await assert.rejects(fixture(t, dir), /foundry\.wasm/);
});
