import { constants } from 'node:fs';
import { open, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listenForFloor } from './floor-hub.js';
import { listenForControl } from './control.js';
import { createPatStore, readVaultPats } from './pats.js';
import { listenForWebListeners } from './web.js';
import { bunkConfig } from './bunk.js';

// @relation(RF-SW-NOC-015, scope=range_start, role=Implementation)
async function loadKey(path) {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || stat.size > 65) throw new Error();
      const buffer = Buffer.alloc(66);
      const { bytesRead } = await file.read(buffer);
      const key = buffer.subarray(0, bytesRead).toString('utf8').replace(/\n$/, '');
      if (!/^[a-f0-9]{64}$/.test(key)) throw new Error();
      return key;
    } finally { await file.close(); }
  } catch { throw new Error('FLOOR module key must be a private, owned file containing 64 lowercase hex digits.'); }
}
// @relation(RF-SW-NOC-015, scope=range_end)

const close = [];
async function stop() { await Promise.allSettled(close.map(fn => fn())); }

try {
  // @relation(RF-SW-NOC-015, scope=range_start, role=Implementation)
  const path = process.env.REFAINERY_FLOOR_MODULE_KEY_FILE;
  const port = Number(process.env.REFAINERY_NOC_MODULE_PORT ?? 8001);
  if (!path || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('NOC requires a FLOOR module key file and a valid module port.');
  }
  const { REFAINERY_OP_VAULT: vault, REFAINERY_OP_ITEM: item, CREDENTIALS_DIRECTORY: credentialDir,
    REFAINERY_NOC_TLS_KEY_FILE: keyFile, REFAINERY_NOC_TLS_CERT_FILE: certFile, XDG_RUNTIME_DIR: runtimeDir } = process.env;
  const webPort = Number(process.env.REFAINERY_NOC_WEB_PORT ?? 8012);
  const localPort = Number(process.env.REFAINERY_NOC_LOCAL_WEB_PORT ?? 8000);
  const host = process.env.REFAINERY_NOC_WEB_BIND ?? '127.0.0.1';
  const socket = process.env.REFAINERY_NOC_CONTROL_SOCKET ?? (runtimeDir && join(runtimeDir, 'refainery-noc', 'control.sock'));
  if (!vault || !item || !credentialDir || !socket || !Number.isInteger(webPort) || webPort < 1 || webPort > 65535 ||
      Boolean(keyFile) !== Boolean(certFile)) throw new Error('Invalid NOC web, control socket, TLS, or vault configuration.');
  // @relation(RF-SW-NOC-001, scope=range_start, role=Implementation)
  if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535 || new Set([localPort, webPort, port]).size !== 3) {
    throw new Error('NOC requires distinct valid ports for the local web, PAT-protected web, and module listeners.');
  }
  // @relation(RF-SW-NOC-001, scope=range_end)
  // @relation(RF-SW-NOC-015, scope=range_end)
  // @relation(RF-SW-BUNK-NOC, scope=line, role=Implementation)
  const bunk = bunkConfig(process.env);
  const tls = keyFile && { key: await readFile(keyFile), cert: await readFile(certFile) };
  // @relation(RF-SW-NOC-002, scope=range_start, role=Implementation)
  const pats = createPatStore(() => readVaultPats(vault, item, credentialDir), {
    onError: () => console.error('refAInery NOC: PAT refresh failed; retaining the last successful snapshot.'),
  });
  close.push(pats.close);
  await pats.refresh();
  // @relation(RF-SW-NOC-002, scope=range_end)
  const routingFile = process.env.REFAINERY_NOC_MODULE_ROUTES_FILE;
  const routing = routingFile ? JSON.parse(await readFile(routingFile, 'utf8')) : {};
  const modules = Object.fromEntries(await Promise.all(Object.entries(routing.moduleKeyFiles ?? {})
    .map(async ([role, file]) => [role, await loadKey(file)])));
  const hub = await listenForFloor({ port, key: await loadKey(path), modules, routes: routing.routes });
  close.push(hub.close);
  // Builds for the normal NOC listener are installed alongside the HELM checkout.
  const bundle = fileURLToPath(new URL('../../refAInery-helm/build/noc-helm/', import.meta.url));
  const helmDirectory = await stat(bundle).then(info => info.isDirectory() ? bundle : undefined, error => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  // @relation(RF-SW-NOC-001, scope=line, role=Implementation)
  const listeners = await listenForWebListeners({ hub, pats, port: webPort, localPort, host, tls,
    publicOrigin: process.env.REFAINERY_NOC_PUBLIC_ORIGIN,
    helmDirectory, bunk });
  close.push(listeners.close);
  // @relation(RF-SW-NOC-004, RF-SW-NOC-005, scope=line, role=Implementation)
  const control = await listenForControl({ path: socket, hub, pats });
  close.push(control.close);
  const { web, local } = listeners;
  console.log(`refAInery NOC: internal module listener on 127.0.0.1:${hub.port}; PAT web on ${web.host}:${web.port}; local web on ${local.host}:${local.port}`);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void stop());
} catch (error) {
  await stop();
  console.error(error instanceof Error ? error.message : 'NOC startup failed.');
  process.exitCode = 1;
}
