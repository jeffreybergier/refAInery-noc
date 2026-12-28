import { open } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

// @relation(RF-SW-NOC-018, scope=range_start, role=Implementation)
const files = [
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/foundry.js', ['foundry.js', 'text/javascript; charset=utf-8']],
  ['/boot.js', ['boot.js', 'text/javascript; charset=utf-8']],
  ['/foundry.css', ['foundry.css', 'text/css; charset=utf-8']],
  ['/foundry.wasm', ['foundry.wasm', 'application/wasm']],
  ['/noc-storage.mjs', ['noc-storage.mjs', 'text/javascript; charset=utf-8']],
  ['/noc-worker.mjs', ['noc-worker.mjs', 'text/javascript; charset=utf-8']],
  ['/noc-protocol.mjs', ['noc-protocol.mjs', 'text/javascript; charset=utf-8']],
];
// @relation(RF-SW-NOC-018, scope=range_end)
const maxAsset = 16 * 1024 * 1024;

export async function loadFoundry(directory) {
  if (directory === undefined) return new Map();
  if (!isAbsolute(directory)) throw new Error('Foundry needs an absolute bundle directory.');
  return new Map(await Promise.all(files.map(async ([route, [file, mime]]) => {
    const fd = await open(join(directory, file), 'r');
    try {
      const info = await fd.stat();
      if (!info.isFile() || info.size < 1 || info.size > maxAsset) {
        throw new Error(`Invalid Foundry asset: ${file}`);
      }
      const content = Buffer.alloc(info.size);
      const { bytesRead } = await fd.read(content);
      if (bytesRead !== content.length) throw new Error(`Incomplete Foundry asset: ${file}`);
      return [route, { mime, content }];
    } finally { await fd.close(); }
  })));
}

export function foundryHeaders(res) {
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'; img-src 'self' data:; media-src 'self'; frame-ancestors 'none'; base-uri 'none'");
}
