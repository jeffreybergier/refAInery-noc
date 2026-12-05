import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { listenForFloor } from './floor-hub.js';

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

try {
  const path = process.env.REFAINERY_FLOOR_MODULE_KEY_FILE;
  const port = Number(process.env.REFAINERY_NOC_MODULE_PORT ?? 8011);
  if (!path || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('NOC requires a FLOOR module key file and a valid module port.');
  }
  const hub = await listenForFloor({ port, key: await loadKey(path) });
  console.log(`refAInery NOC: internal module listener on 127.0.0.1:${hub.port}`);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void hub.close());
} catch (error) {
  console.error(error instanceof Error ? error.message : 'NOC startup failed.');
  process.exitCode = 1;
}
