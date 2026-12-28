// NOC startup preconditions and the internal module listener's bind boundary:
// main.js must refuse an incomplete or inconsistent listener configuration,
// and the module hub must bind only to the IPv4 loopback interface. Every
// scenario here fails startup before any vault read or external contact; the
// synthetic environment never names a real vault, item or credential.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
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
async function keyFile(dir) {
  const path = join(dir, 'module.key');
  await writeFile(path, key);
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
    REFAINERY_FLOOR_MODULE_KEY_FILE: await keyFile(dir),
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

/** An ephemeral loopback port the kernel has just offered and released for reuse. */
async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

// @relation(RF-SWT-NOC-018, scope=line, role=Test)
test('main.js starts fully offline on a complete synthetic configuration and shuts down cleanly', async t => {
  const dir = await sandbox(t);
  const [modulePort, webPort, localPort] = await Promise.all([freePort(), freePort(), freePort()]);
  assert.equal(new Set([modulePort, webPort, localPort]).size, 3, 'three distinct ephemeral ports');
  for (const port of [modulePort, webPort, localPort]) {
    assert.ok(port !== 8000 && port !== 8001 && port !== 8012,
      'the production ports may belong to a live service and are never bound here');
  }
  const socketPath = join(dir, 'run', 'control.sock');
  // Exercise real startup without relying on a built HELM sibling or mutating one.
  const noc = join(dir, 'refAInery-noc');
  const bundle = join(dir, 'refAInery-helm', 'build', 'noc-helm');
  await mkdir(bundle, { recursive: true });
  await cp(new URL('../source/', import.meta.url), join(noc, 'source'), { recursive: true });
  await cp(new URL('../package.json', import.meta.url), join(noc, 'package.json'));
  await symlink(fileURLToPath(new URL('../node_modules/', import.meta.url)), join(noc, 'node_modules'));
  for (const asset of ['index.html', 'helm.js', 'boot.js', 'helm.css', 'helm.wasm',
    'noc-storage.mjs', 'noc-worker.mjs', 'noc-protocol.mjs',
    'media-bridge.mjs', 'media-http.mjs', 'media-player.mjs', 'media-storage.mjs']) await writeFile(join(bundle, asset), 'synthetic');
  const child = spawn(process.execPath, [join(noc, 'source', 'main.js')], { env: {
    REFAINERY_FLOOR_MODULE_KEY_FILE: await keyFile(dir),
    REFAINERY_NOC_MODULE_PORT: String(modulePort),
    REFAINERY_NOC_WEB_PORT: String(webPort),
    REFAINERY_NOC_LOCAL_WEB_PORT: String(localPort),
    REFAINERY_OP_VAULT: 'synthetic-vault',
    REFAINERY_OP_ITEM: 'synthetic-item',
    // A nonexistent credentials directory fails the vault read before /usr/bin/op can run.
    CREDENTIALS_DIRECTORY: join(dir, 'no-credentials'),
    REFAINERY_NOC_CONTROL_SOCKET: socketPath,
  } });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  const listening = await Promise.race([
    (async () => {
      for (let waits = 0; !stdout.includes('local web on') && waits < 500; waits += 1) await delay(20);
      return stdout.includes('local web on');
    })(),
    exited.then(() => false),
  ]);
  assert.ok(listening, `NOC never reported its listeners (exit: ${JSON.stringify(child.exitCode)}, stderr: ${stderr})`);
  assert.match(stdout, new RegExp(
    `internal module listener on 127\\.0\\.0\\.1:${modulePort}; PAT web on 127\\.0\\.0\\.1:${webPort}; local web on 127\\.0\\.0\\.1:${localPort}`),
    'the listener line names the configured ephemeral loopback ports');
  assert.match(stderr, /PAT refresh failed; retaining the last successful snapshot/,
    'the vault read failed on the nonexistent credentials directory, so no external credential store was contacted');

  const hubResponse = await fetch(`http://127.0.0.1:${modulePort}/api/status`);
  assert.equal(hubResponse.status, 404, 'the module hub exposes no client route');
  await hubResponse.text();
  const localResponse = await fetch(`http://127.0.0.1:${localPort}/`);
  assert.equal(localResponse.status, 200, 'the PAT-free local listener serves its page without a credential');
  assert.match(localResponse.headers.get('content-type'), /text\/html/);
  await localResponse.text();
  const protectedResponse = await fetch(`http://127.0.0.1:${webPort}/api/status`);
  assert.equal(protectedResponse.status, 401, 'the protected listener refuses an absent credential');
  assert.equal(protectedResponse.headers.get('www-authenticate'), 'Bearer');
  await protectedResponse.text();

  const socketStat = await lstat(socketPath);
  assert.ok(socketStat.isSocket(), 'the control socket exists at the configured path');
  assert.equal(socketStat.mode & 0o777, 0o600, 'the control socket is private');
  const dirStat = await stat(join(dir, 'run'));
  assert.equal(dirStat.mode & 0o777, 0o700, 'the control socket directory is private');

  child.kill('SIGTERM');
  assert.deepEqual(await Promise.race([exited, delay(5000).then(() => 'timeout')]),
    { code: 0, signal: null }, 'SIGTERM shuts NOC down cleanly');
});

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

// The module key file's privacy clauses. main.js exports nothing, so loadKey()
// is reachable only by starting it, and every fixture below lives in its own
// mkdtemp sandbox under a synthetic environment that names no real vault,
// item, credential directory, control socket or port.
// @relation(RF-SWT-NOC-031, scope=range_start, role=Test)
test('main.js refuses a module key file that is not private and holds exactly 64 lowercase hex digits', async t => {
  const base = await configuredEnv(t);
  const dir = await sandbox(t);
  // The control socket belongs to the sandbox, so its absence after a refusal
  // is a statement about this run and not about the host.
  const env = { ...base, REFAINERY_FLOOR_MODULE_KEY_FILE: undefined, REFAINERY_NOC_CONTROL_SOCKET: join(dir, 'control.sock') };
  const socketPath = join(dir, 'control.sock');

  const privateFile = async (path, content) => { await writeFile(path, content); await chmod(path, 0o600); };
  // The shared key is all digits, so the case clause needs a key that has letters.
  const lettered = 'abcdef0123456789'.repeat(4);
  // One refused fixture per clause, each a private file of the right size and
  // owner so that only the clause named here can produce the refusal.
  const refusals = [
    ['a group-readable key file', 'group.key', async path => { await writeFile(path, key); await chmod(path, 0o640); }],
    ['a world-readable key file', 'world.key', async path => { await writeFile(path, key); await chmod(path, 0o644); }],
    ['a key file executable to others', 'other-exec.key', async path => { await writeFile(path, key); await chmod(path, 0o601); }],
    ['a symlink to a perfectly private key file', 'link.key', async path => {
      const target = join(dir, 'target.key');
      await privateFile(target, key);
      await symlink(target, path);
    }],
    ['a directory', 'directory.key', async path => { await mkdir(path); }],
    ['an empty key file', 'empty.key', path => privateFile(path, '')],
    ['a key file of 63 hexadecimal digits', 'short.key', path => privateFile(path, key.slice(0, 63))],
    ['a key file of 64 upper-case digits', 'upper.key', path => privateFile(path, lettered.toUpperCase())],
    ['a key file holding a digit that is not hexadecimal', 'nonhex.key', path => privateFile(path, `${'3'.repeat(63)}g`)],
    ['a key file whose digits end in a bare carriage return', 'cr.key', path => privateFile(path, `${key}\r`)],
    ['a key file of 66 bytes, one past the size bound', 'oversize.key', path => privateFile(path, `${key}\nx`)],
  ];

  for (const [description, name, prepare] of refusals) {
    const path = join(dir, name);
    await prepare(path);
    const { code, stdout, stderr } = await run(process.execPath, [main], { env: { ...env, REFAINERY_FLOOR_MODULE_KEY_FILE: path }, timeout: 15000 })
      .then(() => ({ code: 0, stdout: '', stderr: '' }),
        error => ({ code: error.code, stdout: `${error.stdout ?? ''}`, stderr: `${error.stderr ?? ''}` }));
    assert.equal(code, 1, `${description} refuses startup`);
    assert.match(stderr, /FLOOR module key must be a private, owned file containing 64 lowercase hex digits\./,
      `${description} is refused by the fixed key failure and not merely by an exit status`);
    assert.equal(stdout, '', `${description} is refused before the listener line is printed`);
    await assert.rejects(lstat(socketPath), { code: 'ENOENT' },
      `${description} is refused before the control socket is created`);
  }
});

/** Start main.js fully offline on explicit ephemeral ports and wait for its listener line. */
async function startOfflineNoc(t, keyPath) {
  const dir = await sandbox(t);
  const [modulePort, webPort, localPort] = await Promise.all([freePort(), freePort(), freePort()]);
  assert.equal(new Set([modulePort, webPort, localPort]).size, 3, 'three distinct ephemeral ports');
  for (const port of [modulePort, webPort, localPort]) {
    assert.ok(port !== 8000 && port !== 8001 && port !== 8012,
      'the production ports may belong to a live service and are never bound here');
  }
  const socketPath = join(dir, 'run', 'control.sock');
  const child = spawn(process.execPath, [main], { env: {
    REFAINERY_FLOOR_MODULE_KEY_FILE: keyPath,
    REFAINERY_NOC_MODULE_PORT: String(modulePort),
    REFAINERY_NOC_WEB_PORT: String(webPort),
    REFAINERY_NOC_LOCAL_WEB_PORT: String(localPort),
    REFAINERY_OP_VAULT: 'synthetic-vault',
    REFAINERY_OP_ITEM: 'synthetic-item',
    // A nonexistent credentials directory fails the vault read before /usr/bin/op can run.
    CREDENTIALS_DIRECTORY: join(dir, 'no-credentials'),
    REFAINERY_NOC_CONTROL_SOCKET: socketPath,
  } });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  let stdout = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', () => {});
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  const started = await Promise.race([
    (async () => {
      for (let waits = 0; !stdout.includes('local web on') && waits < 500; waits += 1) await delay(20);
      return stdout.includes('local web on');
    })(),
    exited.then(() => false),
  ]);
  assert.ok(started, `NOC never reported its listeners (exit: ${JSON.stringify(child.exitCode)})`);
  return { child, exited, stdout, socketPath, modulePort, webPort, localPort };
}

test('main.js accepts a private module key file whose 64 digits end in one newline', async t => {
  const dir = await sandbox(t);
  const path = join(dir, 'module.key');
  // 65 bytes: a 64-digit key plus the one trailing newline the size bound allows.
  await writeFile(path, `${key}\n`);
  await chmod(path, 0o600);
  const started = await startOfflineNoc(t, path);
  assert.match(started.stdout, new RegExp(
    `internal module listener on 127\\.0\\.0\\.1:${started.modulePort}; PAT web on 127\\.0\\.0\\.1:${started.webPort}; local web on 127\\.0\\.0\\.1:${started.localPort}`),
    'the private key file is accepted and the listeners bind on the configured ephemeral ports');
  const socketStat = await lstat(started.socketPath);
  assert.ok(socketStat.isSocket(), 'the accepted key file carries startup through to the control socket');
  started.child.kill('SIGTERM');
  assert.deepEqual(await Promise.race([started.exited, delay(5000).then(() => 'timeout')]),
    { code: 0, signal: null }, 'the accepted key file shuts NOC down cleanly');
});
// @relation(RF-SWT-NOC-031, scope=range_end, role=Test)
