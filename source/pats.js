import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const tokenPattern = /^rfn_[a-f0-9]{64}$/;
const digest = value => createHash('sha256').update(value).digest('hex');
const exec = promisify(execFile);

export async function readVaultPats(vault, item, credentialsDirectory) {
  const token = (await readFile(join(credentialsDirectory, 'op-service-account-token'), 'utf8')).trim();
  const env = { ...process.env, OP_SERVICE_ACCOUNT_TOKEN: token };
  delete env.OP_CONNECT_HOST;
  delete env.OP_CONNECT_TOKEN;
  const { stdout } = await exec('/usr/bin/op', ['item', 'get', '--vault', vault, '--format', 'json', '--', item],
    { env, timeout: 15000, maxBuffer: 1024 * 1024 });
  const { fields } = JSON.parse(stdout);
  if (!Array.isArray(fields)) throw new Error('Invalid PAT item.');
  return fields.filter(f => f.type === 'CONCEALED' && f.id !== 'password')
    .map(f => f.value).filter(value => typeof value === 'string' && tokenPattern.test(value));
}

export function createPatStore(load, { interval = 10 * 60_000, onError = () => {}, now = Date.now } = {}) {
  let pats = new Set(), pending, stopped = false;
  const sessions = new Map(), listeners = new Set();
  const changed = () => { for (const listener of listeners) listener(); };
  function refresh() {
    if (stopped) return Promise.resolve();
    // @relation(RF-SW-NOC-002, scope=range_start, role=Implementation)
    return pending ??= Promise.resolve().then(load).then(values => {
      const next = new Set(values.filter(v => typeof v === 'string' && tokenPattern.test(v)).map(digest));
      if (stopped) return;
      pats = next;
      for (const [id, session] of sessions) {
        if (!pats.has(session.pat) || session.until <= now()) sessions.delete(id);
      // @relation(RF-SW-NOC-002, scope=range_end)
      }
      changed();
    }).catch(() => { if (!stopped) onError(); }).finally(() => { pending = undefined; });
  }
  // @relation(RF-SW-NOC-002, scope=line, role=Implementation)
  const timer = setInterval(refresh, interval).unref();
  // @relation(RF-SW-NOC-002, RF-SW-NOC-004, scope=range_start, role=Implementation)
  function authenticate(value) {
    if (typeof value !== 'string' || !tokenPattern.test(value)) return undefined;
    const key = digest(value);
    return pats.has(key) ? key : undefined;
  // @relation(RF-SW-NOC-002, RF-SW-NOC-004, scope=range_end)
  }
  return {
    refresh, authenticate,
    // @relation(RF-SW-NOC-002, scope=line, role=Implementation)
    onChange(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    login(value) {
      const pat = authenticate(value);
      if (!pat) return undefined;
      if (sessions.size >= 256) sessions.delete(sessions.keys().next().value);
      const id = randomBytes(32).toString('hex');
      sessions.set(digest(id), { pat, until: now() + 8 * 3600_000 });
      return id;
    },
    // @relation(RF-SW-NOC-002, scope=range_start, role=Implementation)
    session(id) {
      if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) return undefined;
      const key = digest(id), session = sessions.get(key);
      if (session && session.until > now() && pats.has(session.pat)) return session.pat;
      sessions.delete(key);
    // @relation(RF-SW-NOC-002, scope=range_end)
    },
    close() { stopped = true; clearInterval(timer); pats.clear(); sessions.clear(); changed(); listeners.clear(); },
  };
}
