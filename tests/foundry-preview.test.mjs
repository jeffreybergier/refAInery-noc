import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPatStore } from '../source/pats.js';
import { listenForWebListeners } from '../source/web.js';

const pat = `rfn_${'f'.repeat(64)}`;
const bearer = { Authorization: `Bearer ${pat}` };

async function fixture(t, foundryDirectory, foundryWrites = false) {
  const pats = createPatStore(() => [pat]);
  await pats.refresh();
  t.after(pats.close);
  const hub = { floorConnected: () => true, call: async () => ({ result: { rows: [], requests: [] } }) };
  const opened = await listenForWebListeners({ hub, pats, port: 0, localPort: 0, foundryDirectory, foundryWrites });
  t.after(opened.close);
  return { local: `http://127.0.0.1:${opened.local.port}`,
    protected: `http://127.0.0.1:${opened.web.port}` };
}

async function bundle(t) {
  const dir = await mkdtemp(join(tmpdir(), 'refainery-foundry-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const name of ['index.html', 'boot.js', 'foundry.css', 'foundry.js', 'foundry.wasm', 'noc-worker.mjs', 'noc-protocol.mjs', 'noc-actions.mjs', 'workspace.mjs', 'workspace-model.mjs', 'workspace-ui.mjs', 'floor-workspace.mjs', 'mess-workspace.mjs', 'mail-workspace.mjs', 'private.txt']) {
    await writeFile(join(dir, name), `fixture:${name}`);
  }
  return dir;
}

test('Foundry is opt-in and keeps the shell and WASM within the protected surface', async t => {
  const absent = await fixture(t);
  assert.equal((await fetch(`${absent.protected}/foundry/`, { headers: bearer })).status, 404);
  const live = await fixture(t, await bundle(t));
  for (const route of ['/', '/foundry.wasm', '/boot.js']) {
    assert.equal((await fetch(`${live.protected}/foundry${route}`)).status, 401);
    assert.equal((await fetch(`${live.local}/foundry${route}`)).status, 404);
  }
  const auth = await fetch(`${live.protected}/foundry/`, { method: 'POST', redirect: 'manual',
    headers: { Origin: live.protected, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ pat }) });
  assert.equal(auth.status, 303);
  assert.equal(auth.headers.get('location'), '/foundry/');
  const headers = { Cookie: auth.headers.get('set-cookie').split(';')[0] };
  const page = await fetch(`${live.protected}/foundry/`, { headers });
  assert.equal(page.status, 200);
  assert.equal(await page.text(), 'fixture:index.html');
  assert.equal(page.headers.get('cross-origin-opener-policy'), 'same-origin');
  assert.equal(page.headers.get('cross-origin-embedder-policy'), 'require-corp');
  assert.match(page.headers.get('content-security-policy'), /'wasm-unsafe-eval'/);
  assert.doesNotMatch(page.headers.get('content-security-policy'), /'unsafe-eval'|'unsafe-inline'/);
  const context = `${live.protected}/foundry/context`;
  assert.equal((await fetch(context)).status, 401);
  assert.equal((await fetch(`${live.local}/foundry/context`)).status, 404);
  const settings = await (await fetch(context, { headers })).json();
  assert.equal(settings.writes, false);
  const scope = settings.cacheScope;
  assert.match(scope, /^[\da-f]{64}$/);
  assert.equal((await (await fetch(context, { headers: bearer })).json()).cacheScope, scope);
  const api = `${live.protected}/api/sync?ready=1`;
  assert.equal((await fetch(api, { headers: { ...headers, 'X-RefAInery-Cache-Scope': 'a'.repeat(64) } })).status, 401);
  assert.equal((await fetch(`${live.protected}/api/requests`, { method: 'POST',
    headers: { ...headers, 'X-RefAInery-Cache-Scope': scope, Origin: live.protected, 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
  const worker = await fetch(`${live.protected}/foundry/noc-worker.mjs`, { headers });
  assert.match(worker.headers.get('content-type'), /^text\/javascript/);
  const stream = await fetch(api, { headers: { ...headers, 'X-RefAInery-Cache-Scope': scope } });
  const reader = stream.body.getReader();
  try {
    assert.match(new TextDecoder().decode((await reader.read()).value), /event: snapshot\n.*\n\nevent: ready\n/s);
  } finally { await reader.cancel(); }
  const wasm = await fetch(`${live.protected}/foundry/foundry.wasm`, { headers });
  assert.equal(wasm.status, 200);
  assert.equal(wasm.headers.get('content-type'), 'application/wasm');
  assert.equal(wasm.headers.get('cache-control'), 'no-store');
  assert.equal(await wasm.text(), 'fixture:foundry.wasm');
  assert.equal((await fetch(`${live.protected}/foundry/private.txt`, { headers })).status, 404);
  assert.equal((await fetch(`${live.protected}/foundry/foundry.wasm`, {
    headers: { ...headers, Origin: 'https://example.test' },
  })).status, 403);
});

test('HELM advertises browser writes only on explicit opt-in', async t => {
  const live = await fixture(t, await bundle(t), true);
  const answer = await fetch(`${live.protected}/foundry/context`, { headers: bearer });
  assert.equal((await answer.json()).writes, true);
});

test('an explicitly configured but incomplete Foundry bundle prevents startup', async t => {
  const dir = await bundle(t);
  await rm(join(dir, 'foundry.wasm'));
  await assert.rejects(fixture(t, dir), /foundry\.wasm/);
});
