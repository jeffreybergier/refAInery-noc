import { open } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

// @relation(RF-SW-NOC-018, scope=range_start, role=Implementation)
const files = [
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/helm.js', ['helm.js', 'text/javascript; charset=utf-8']],
  ['/boot.js', ['boot.js', 'text/javascript; charset=utf-8']],
  ['/helm.css', ['helm.css', 'text/css; charset=utf-8']],
  ['/helm.wasm', ['helm.wasm', 'application/wasm']],
  ['/noc-storage.mjs', ['noc-storage.mjs', 'text/javascript; charset=utf-8']],
  ['/noc-worker.mjs', ['noc-worker.mjs', 'text/javascript; charset=utf-8']],
  ['/noc-protocol.mjs', ['noc-protocol.mjs', 'text/javascript; charset=utf-8']],
  ['/media-bridge.mjs', ['media-bridge.mjs', 'text/javascript; charset=utf-8']],
  ['/media-http.mjs', ['media-http.mjs', 'text/javascript; charset=utf-8']],
  ['/media-player.mjs', ['media-player.mjs', 'text/javascript; charset=utf-8']],
  ['/media-storage.mjs', ['media-storage.mjs', 'text/javascript; charset=utf-8']],
];
// @relation(RF-SW-NOC-018, scope=range_end)
const maxAsset = 16 * 1024 * 1024;

export async function loadHelm(directory) {
  if (directory === undefined) return new Map();
  if (!isAbsolute(directory)) throw new Error('HELM needs an absolute bundle directory.');
  return new Map(await Promise.all(files.map(async ([route, [file, mime]]) => {
    const fd = await open(join(directory, file), 'r');
    try {
      const info = await fd.stat();
      if (!info.isFile() || info.size < 1 || info.size > maxAsset) {
        throw new Error(`Invalid HELM asset: ${file}`);
      }
      const content = Buffer.alloc(info.size);
      const { bytesRead } = await fd.read(content);
      if (bytesRead !== content.length) throw new Error(`Incomplete HELM asset: ${file}`);
      return [route, { mime, content }];
    } finally { await fd.close(); }
  })));
}

export function helmHeaders(res) {
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'; img-src 'self' data:; media-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'");
}
