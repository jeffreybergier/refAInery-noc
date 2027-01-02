import { chmod, lstat, mkdir } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, isAbsolute } from 'node:path';
import { bodyLimit, failure, intake, submitDeadlineMs } from './intake.js';

export async function listenForControl({ path, hub, pats }) {
  // @relation(RF-SW-NOC-004, scope=range_start, role=Implementation)
  if (!isAbsolute(path)) throw new Error('NOC control socket path must be absolute.');
  const dir = dirname(path);
  await mkdir(dir, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
  const stat = await lstat(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw new Error('Unsafe NOC control directory.');
  // @relation(RF-SW-NOC-004, scope=range_end)
  const sockets = new Set();
  // @relation(RF-SW-NOC-004, RF-SW-NOC-005, scope=range_start, role=Implementation)
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.setTimeout(5000, () => socket.destroy());
    let bytes = 0;
    const chunks = [];
    const reply = result => socket.end(`${JSON.stringify(result)}\n`);
    socket.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > bodyLimit) { socket.destroy(); return; }
      const end = chunk.indexOf(10);
      if (end < 0) { chunks.push(chunk); return; }
      socket.pause();
      if (end !== chunk.length - 1) { reply(failure(400)); return; }
      chunks.push(chunk.subarray(0, end));
      let message;
      try { message = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { reply(failure(401)); return; }
      if (!pats.authenticate(message?.pat)) { reply(failure(401)); return; }
      if (message.type === 'submit') socket.setTimeout(submitDeadlineMs + 1000);
      void intake(hub, message.type, message, 'cli').then(reply, () => reply(failure(500)));
    });
  // @relation(RF-SW-NOC-004, RF-SW-NOC-005, scope=range_end)
  });
  server.maxConnections = 64;
  // @relation(RF-SW-NOC-004, scope=range_start, role=Implementation)
  // Refuse any existing path, including a stale socket. Never replace a live socket or file.
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(path, resolve); });
  try { await chmod(path, 0o600); }
  // @relation(RF-SW-NOC-004, scope=range_end)
  catch (error) { await new Promise(resolve => server.close(resolve)); throw error; }
  return { async close() {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
    // Node unlinks the bound socket on close. Do not delete a replacement path.
  } };
}
