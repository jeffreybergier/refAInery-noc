// Local-only UI preview: no FLOOR daemon, provider bridge, or real credentials.
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createPatStore } from '../source/pats.js';
import { listenForWebListeners } from '../source/web.js';

const [dir, port = '18080', localPort = '18081'] = process.argv.slice(2);
if (!dir || !dir.startsWith('/')) throw new Error('Provide a new absolute directory for the preview PAT.');
await mkdir(dir, { mode: 0o700 });
const tokenFile = join(dir, 'preview-pat');
await writeFile(tokenFile, `rfn_${randomBytes(32).toString('hex')}\n`, { mode: 0o600, flag: 'wx' });
const pats = createPatStore(async () => [(await readFile(tokenFile, 'utf8')).trim()]);
await pats.refresh();
const hub = {
  floorConnected: () => true,
  status: async () => ({ available: true }),
  call: async method => method === 'floor.sessionSnapshot' ? { result: { rows: [], requests: [] } } :
    ['floor.roots', 'floor.requests'].includes(method) ? { result: [] } : { status: 503 },
};
const preview = await listenForWebListeners({ hub, pats, port: Number(port), localPort: Number(localPort), messPreview: true });
console.log(`NOC preview: 127.0.0.1:${preview.local.port} (only MESS requires sign-in); PAT-protected listener: 127.0.0.1:${preview.web.port}`);
console.log(`Preview PAT file: ${tokenFile}`);
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => { pats.close(); await preview.close(); });
