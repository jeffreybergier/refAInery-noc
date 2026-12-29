// @relation(RF-SW-BUNK-PIM, scope=range_start, role=Implementation)
import { DatabaseSync } from 'node:sqlite';
import { constants } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

export function check(condition) {
  if (!condition) throw new Error();
}

// io-pimdir opens SQLite read/write even for listings. Never open the
// original with SQLite (even mode=ro can touch -shm), or pass it to a CLI.
async function stamp(file) {
  const stat = await lstat(file, { bigint: true }).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!stat) return '';
  check(stat.isFile());
  return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(':');
}

async function copy(source, target) {
  await copyFile(source, target, constants.COPYFILE_FICLONE);
  await chmod(target, 0o600);
}

async function inventory(store, root) {
  const dbName = 'pimdir.db';
  const files = [dbName, dbName + '-wal', dbName + '-journal'];
  const stamps = () => Promise.all(files.map(file => stamp(join(store, file))));
  const before = await stamps();
  check(before[0] && !before[2]);
  for (const [i, file] of files.entries()) {
    if (before[i]) await copy(join(store, file), join(root, file));
  }
  const after = await stamps();
  check(before.every((s, i) => s === after[i]));

  // Missing CLI capabilities: enumerate accounts and verify completeness
  // (including items with a missing body and no searchable summary).
  const db = new DatabaseSync(join(root, dbName), { readOnly: true });
  try {
    const collections = db.prepare(`SELECT account, id, kind FROM collections
      WHERE kind IN ('text/vcard','text/calendar') ORDER BY account,id`).all();
    const records = db.prepare(`SELECT CAST(seq AS TEXT) AS id, object_hash AS hash
      FROM items WHERE collection=? AND deleted=0`);
    for (const collection of collections) {
      collection.items = new Map();
      for (const { id, hash } of records.all(collection.id)) {
        check(/^[a-z2-7]{52}$/.test(hash) && !collection.items.has(id));
        collection.items.set(id, hash);
      }
    }
    return collections;
  } finally {
    db.close();
  }
}

export function objectPath(root, hash) {
  return join(root, 'objects', hash.slice(0, 2), hash);
}

async function copyObjects(store, root, collections) {
  const hashes = new Set(collections.flatMap(c => [...c.items.values()]));
  const shards = new Set();
  for (const hash of hashes) {
    const shard = hash.slice(0, 2);
    if (!shards.has(shard)) {
      const path = join(store, 'objects', shard);
      check(await realpath(path) === path);
      await mkdir(join(root, 'objects', shard), { mode: 0o700, recursive: true });
      shards.add(shard);
    }
    const source = objectPath(store, hash);
    check(await stamp(source));
    await copy(source, objectPath(root, hash));
  }
}

export async function withSnapshot(store, zone, consume) {
  check(isAbsolute(store));
  store = await realpath(store);
  const home = await mkdtemp('/tmp/bunk-pim-');
  try {
    const root = join(home, 'store');
    await mkdir(root, { mode: 0o700 });
    const collections = await inventory(store, root);
    await copyObjects(store, root, collections);
    const env = { HOME: home, PATH: process.env.PATH, TZ: zone, TMPDIR: home,
      XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, XDG_CACHE_HOME: home,
      XDG_RUNTIME_DIR: home, XDG_STATE_HOME: home };
    const config = join(home, 'offline.toml');
    const args = ['--config', config, '--account', 'local', '--backend', 'pimdir', '--json'];
    async function* list(binary, command, key, ...options) {
      const tokens = new Set();
      let token = null;
      do {
        const page = token === null ? [] : ['--page-token', token];
        const { stdout } = await run(binary, [...args, command, 'list', ...options, ...page],
          { env, cwd: home, timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
        const result = JSON.parse(stdout);
        check(Array.isArray(result.errors) && !result.errors.length && Array.isArray(result[key]));
        yield* result[key];
        token = result.nextPage;
        if (token === undefined && ['calendar','addressbook'].includes(command)) break;
        if (token === null) break;
        check(typeof token === 'string' && token && !tokens.has(token) && result[key].length);
        tokens.add(token);
      } while (true);
    }
    const rows = [];
    // Even an empty store must pass the backend's schema checks.
    const accounts = new Set(collections.map(c => c.account));
    if (!accounts.size) accounts.add(null);
    for (const account of accounts) {
      const selector = account === null ? '' : 'pimdir.account = ' + JSON.stringify(account);
      await writeFile(config, `[accounts.local]\ndefault = true\npimdir.root = "${root}"\n${selector}\n`,
        { mode: 0o600 });
      await consume({ account, root, list, rows, collections: collections.filter(c => c.account === account) });
    }
    return rows;
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}
// @relation(RF-SW-BUNK-PIM, scope=range_end)
