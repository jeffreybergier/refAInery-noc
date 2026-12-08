// NOC startup preconditions and the internal module listener's bind boundary:
// main.js must refuse an incomplete or inconsistent listener configuration,
// and the module hub must bind only to the IPv4 loopback interface. Every
// scenario here fails startup before any vault read or external contact; the
// synthetic environment never names a real vault, item or credential.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { listenForFloor } from '../source/floor-hub.js';
import { listenForWebListeners } from '../source/web.js';

const run = promisify(execFile);
const main = fileURLToPath(new URL('../source/main.js', import.meta.url));
const key = '3'.repeat(64);

async function sandbox(t) {
  const dir = await mkdtemp(join(tmpdir(), 'noc-startup-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A module key file loadKey() accepts: private, owned, and 64 lowercase hex digits. */
async function keyFile(t, dir, content = key) {
  const path = join(dir, 'module.key');
  await writeFile(path, content);
  await chmod(path, 0o600);
  return path;
}

/** Run main.js with an explicit synthetic environment; nothing real is inherited. */
function startMain(env) {
  return run(process.execPath, [main], { env, timeout: 15000 }).then(
    () => ({ code: 0, output: '' }),
    error => ({ code: error.code, output: `${error.stderr ?? ''}` }));
}

// A complete configuration whose ports are valid and distinct. Each case
// below changes exactly one precondition, and every case fails before the
// vault, TLS files or listeners are touched.
const configuredEnv = async t => {
  const dir = await sandbox(t);
  return {
    REFAINERY_FLOOR_MODULE_KEY_FILE: await keyFile(t, dir),
    REFAINERY_NOC_MODULE_PORT: '8121',
    REFAINERY_OP_VAULT: 'synthetic-vault',
    REFAINERY_OP_ITEM: 'synthetic-item',
    CREDENTIALS_DIRECTORY: '/nonexistent-credentials',
    REFAINERY_NOC_CONTROL_SOCKET: '/nonexistent-control.sock',
    REFAINERY_NOC_WEB_PORT: '8122',
    REFAINERY_NOC_LOCAL_WEB_PORT: '8123',
  };
};

// @relation(RF-SWT-NOC-018, scope=range_start, role=Test)
test('main.js refuses to start on an incomplete or inconsistent listener configuration', async t => {
  const base = await configuredEnv(t);

  const missingKey = await startMain({ ...base, REFAINERY_FLOOR_MODULE_KEY_FILE: undefined });
  assert.equal(missingKey.code, 1, 'a missing module key file refuses startup');
  assert.match(missingKey.output, /module key file and a valid module port/);

  for (const port of ['70000', 'not-a-port', '']) {
    const badPort = await startMain({ ...base, REFAINERY_NOC_MODULE_PORT: port });
    assert.equal(badPort.code, 1, `module port ${JSON.stringify(port)} refuses startup`);
    assert.match(badPort.output, /module key file and a valid module port/);
  }

  const missingVault = await startMain({ ...base, REFAINERY_OP_VAULT: undefined });
  assert.equal(missingVault.code, 1, 'a missing vault configuration refuses startup');
  assert.match(missingVault.output, /Invalid NOC web, control socket, TLS, or vault configuration/);

  const unpairedTls = await startMain({ ...base, REFAINERY_NOC_TLS_KEY_FILE: '/nonexistent-key.pem' });
  assert.equal(unpairedTls.code, 1, 'a TLS key without its certificate refuses startup');
  assert.match(unpairedTls.output, /Invalid NOC web, control socket, TLS, or vault configuration/);

  const sharedPort = await startMain({ ...base, REFAINERY_NOC_LOCAL_WEB_PORT: '8122' });
  assert.equal(sharedPort.code, 1, 'a local web port shared with the PAT web listener refuses startup');
  assert.match(sharedPort.output, /distinct valid ports/);
});

test('the local web listener insists on its own port before binding anything', async () => {
  await assert.rejects(listenForWebListeners({ port: 8122, localPort: 8122 }), /own port/);
});

/** Listening IPv4 sockets on a port, from the kernel's own table. */
async function listeningV4Addresses(port) {
  const hex = port.toString(16).toUpperCase().padStart(4, '0');
  const table = await readFile('/proc/net/tcp', 'utf8');
  return table.split('\n').slice(1)
    .map(line => line.trim().split(/\s+/))
    .filter(([, local, , state]) => local?.split(':')[1] === hex && state === '0A')
    .map(([, local]) => local.split(':')[0]);
}

test('the internal module hub binds only to the IPv4 loopback interface', async t => {
  const h = await listenForFloor({ port: 0, key, heartbeat: 100 });
  t.after(() => h.close());
  const addresses = await listeningV4Addresses(h.port);
  assert.deepEqual(addresses, ['0100007F'], 'the hub listens on 127.0.0.1 only, never on a wildcard or another interface');
  // The loopback endpoint answers, so the bind above is the live listener.
  const response = await fetch(`http://127.0.0.1:${h.port}/modules/floor`);
  assert.equal(response.status, 404, 'the plain HTTP surface of the hub is inert');
  await response.text();
});
// @relation(RF-SWT-NOC-018, scope=range_end, role=Test)
