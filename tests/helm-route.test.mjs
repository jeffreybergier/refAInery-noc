import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPatStore } from '../source/pats.js';
import { listenForWebListeners } from '../source/web.js';

const pat = `rfn_${'f'.repeat(64)}`;

// @relation(RF-SWT-NOC-021, RF-SYST-040, RF-SYST-042, scope=line, role=Test)
test('HELM shares one SDL bundle across the trusted-local and protected NOC listeners', async t => {
  const helmDirectory = await mkdtemp(join(tmpdir(), 'refainery-helm-'));
  t.after(() => rm(helmDirectory, { recursive: true, force: true }));
  for (const name of ['index.html', 'boot.js', 'helm.css', 'helm.js', 'helm.wasm',
    'noc-worker.mjs', 'noc-protocol.mjs', 'noc-storage.mjs', 'workspace.mjs',
    'media-bridge.mjs', 'media-http.mjs', 'media-player.mjs', 'media-storage.mjs']) {
    await writeFile(join(helmDirectory, name), name);
  }
  const pats = createPatStore(() => [pat]);
  await pats.refresh();
  t.after(pats.close);
  const hub = { floorConnected: () => true };
  const opened = await listenForWebListeners({ hub, pats, port: 0, localPort: 0, helmDirectory });
  t.after(opened.close);
  const origin = `http://127.0.0.1:${opened.web.port}`;
  const local = `http://127.0.0.1:${opened.local.port}`;
  for (const path of ['/helm', '/helm/', '/helm/context', '/helm/boot.js', '/floor', '/sessions',
    `/sessions/${'a'.repeat(64)}`, '/goals', '/config', '/mess', '/mess/mail', '/assets/desk.js', '/api/mess/preview']) {
    for (const base of [local, origin]) {
      const response = await fetch(base + path, { redirect: 'manual', headers: { Authorization: `Bearer ${pat}` } });
      assert.equal(response.status, 404, path);
    }
  }
  const localPage = await fetch(local, { redirect: 'manual' });
  assert.equal(localPage.status, 200);
  assert.equal(localPage.headers.get('cache-control'), 'no-store');
  const head = await fetch(local, { method: 'HEAD', redirect: 'manual' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  assert.equal(await localPage.text(), 'index.html');
  assert.equal(localPage.headers.get('cross-origin-embedder-policy'), 'require-corp');
  assert.equal(localPage.headers.get('cross-origin-opener-policy'), 'same-origin');
  assert.equal((await fetch(`${local}/helm.wasm`)).headers.get('content-type'), 'application/wasm');
  const localContext = await fetch(`${local}/api/context`);
  assert.equal(localContext.status, 200);
  const { cacheScope: localScope } = await localContext.json();
  assert.match(localScope, /^[a-f0-9]{64}$/);
  for (const route of ['/', '/api/context', '/helm.wasm']) {
    assert.equal((await fetch(local + route, {
      redirect: 'manual', headers: { Origin: 'https://example.test', 'Sec-Fetch-Site': 'cross-site' },
    })).status, 403);
  }
  assert.equal((await fetch(`${origin}/`)).status, 401);
  assert.equal((await fetch(`${origin}/helm.wasm`)).status, 401);
  assert.equal((await fetch(`${origin}/api/context`)).status, 401);
  const login = await fetch(`${origin}/`, { method: 'POST', redirect: 'manual',
    headers: { Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ pat }) });
  assert.equal(login.status, 303);
  assert.equal(login.headers.get('location'), '/');
  const headers = { Cookie: login.headers.get('set-cookie').split(';')[0] };
  const protectedContext = await fetch(`${origin}/api/context`, { headers });
  assert.equal(protectedContext.status, 200);
  assert.notEqual((await protectedContext.json()).cacheScope, localScope);
  const page = await fetch(`${origin}/`, { headers });
  assert.equal(page.status, 200);
  assert.equal(await page.text(), 'index.html');
  assert.equal(page.headers.get('cross-origin-opener-policy'), 'same-origin');
  assert.equal(page.headers.get('cross-origin-embedder-policy'), 'require-corp');
  const asset = await fetch(`${origin}/helm.wasm`, { headers });
  assert.equal(asset.headers.get('content-type'), 'application/wasm');
  assert.equal(asset.headers.get('cache-control'), 'no-store');
  assert.equal(protectedContext.headers.get('cache-control'), 'no-store');
  assert.equal((await fetch(`${origin}/workspace.mjs`, { headers })).status, 404);
  assert.equal((await fetch(`${origin}/foundry/`, { headers })).status, 404);
  assert.equal((await fetch(`${origin}/`, { headers })).status, 200);
});
