import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPatStore } from '../source/pats.js';
import { listenForWebListeners } from '../source/web.js';

const pat = `rfn_${'f'.repeat(64)}`;

test('HELM shares one SDL bundle across the trusted-local and protected NOC listeners', async t => {
  const helmDirectory = await mkdtemp(join(tmpdir(), 'refainery-helm-'));
  t.after(() => rm(helmDirectory, { recursive: true, force: true }));
  for (const name of ['index.html', 'boot.js', 'foundry.css', 'foundry.js', 'foundry.wasm',
    'noc-worker.mjs', 'noc-protocol.mjs', 'workspace.mjs']) {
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
  const redirect = await fetch(`${origin}/helm`, { redirect: 'manual' });
  assert.equal(redirect.status, 308);
  assert.equal(redirect.headers.get('location'), '/helm/');
  const localRedirect = await fetch(`${local}/helm`, { redirect: 'manual' });
  assert.equal(localRedirect.status, 308);
  assert.equal(localRedirect.headers.get('location'), '/helm/');
  const localPage = await fetch(`${local}/helm/`);
  assert.equal(localPage.status, 200);
  assert.equal(await localPage.text(), 'index.html');
  assert.equal(localPage.headers.get('cross-origin-embedder-policy'), 'require-corp');
  assert.equal(localPage.headers.get('cross-origin-opener-policy'), 'same-origin');
  assert.equal((await fetch(`${local}/helm/foundry.wasm`)).headers.get('content-type'), 'application/wasm');
  const localContext = await fetch(`${local}/helm/context`);
  assert.equal(localContext.status, 200);
  const { cacheScope: localScope } = await localContext.json();
  assert.match(localScope, /^[a-f0-9]{64}$/);
  for (const route of ['/helm', '/helm/', '/helm/context', '/helm/foundry.wasm']) {
    assert.equal((await fetch(local + route, {
      redirect: 'manual', headers: { Origin: 'https://example.test', 'Sec-Fetch-Site': 'cross-site' },
    })).status, 403);
  }
  assert.equal((await fetch(`${origin}/helm/`)).status, 401);
  assert.equal((await fetch(`${origin}/helm/foundry.wasm`)).status, 401);
  assert.equal((await fetch(`${origin}/helm/context`)).status, 401);
  const login = await fetch(`${origin}/helm/`, { method: 'POST', redirect: 'manual',
    headers: { Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ pat }) });
  assert.equal(login.status, 303);
  assert.equal(login.headers.get('location'), '/helm/');
  const headers = { Cookie: login.headers.get('set-cookie').split(';')[0] };
  const protectedContext = await fetch(`${origin}/helm/context`, { headers });
  assert.equal(protectedContext.status, 200);
  assert.notEqual((await protectedContext.json()).cacheScope, localScope);
  const page = await fetch(`${origin}/helm/`, { headers });
  assert.equal(page.status, 200);
  assert.equal(await page.text(), 'index.html');
  assert.equal(page.headers.get('cross-origin-opener-policy'), 'same-origin');
  assert.equal(page.headers.get('cross-origin-embedder-policy'), 'require-corp');
  const asset = await fetch(`${origin}/helm/foundry.wasm`, { headers });
  assert.equal(asset.headers.get('content-type'), 'application/wasm');
  assert.equal((await fetch(`${origin}/helm/workspace.mjs`, { headers })).status, 404);
  assert.equal((await fetch(`${origin}/foundry/`, { headers })).status, 404);
  assert.equal((await fetch(`${origin}/`, { headers })).status, 200);
});
