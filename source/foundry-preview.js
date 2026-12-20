import { open } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

const page = '/foundry/';
const files = new Map([
  [page, ['index.html', 'text/html; charset=utf-8']],
  [`${page}foundry.js`, ['foundry.js', 'text/javascript; charset=utf-8']],
  [`${page}boot.js`, ['boot.js', 'text/javascript; charset=utf-8']],
  [`${page}foundry.css`, ['foundry.css', 'text/css; charset=utf-8']],
  [`${page}foundry.wasm`, ['foundry.wasm', 'application/wasm']],
  ...['noc-worker', 'noc-protocol', 'noc-actions', 'workspace', 'workspace-model', 'workspace-ui',
    'floor-workspace', 'mess-workspace', 'mail-workspace'].map(name =>
    [`${page}${name}.mjs`, [`${name}.mjs`, 'text/javascript; charset=utf-8']]),
]);
const maxAsset = 16 * 1024 * 1024;

export async function loadFoundry(directory) {
  if (directory === undefined) return new Map();
  if (!isAbsolute(directory)) throw new Error('Foundry needs an absolute bundle directory.');
  return new Map(await Promise.all([...files].map(async ([route, [file, mime]]) => {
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
