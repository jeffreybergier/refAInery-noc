import { randomBytes } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { encodeRow, hexID, pageLimit, syncQuery } from './bunk/wire.js';

// @relation(RF-SW-BUNK-NOC, scope=range_start, role=Implementation)
const historyLimit = 8;
const historyLifetime = 24 * 60 * 60_000;
const continuationLifetime = 10 * 60_000;
const newCursor = () => randomBytes(32).toString('hex');

// Load the provider only on an opted-in read; disabled and synthetic NOCs do
// not need the PIM backend. Import failures follow the same closed error path.
async function readProvider(input) {
  const { readBunk } = await import('./bunk/provider.js');
  return readBunk(input);
}

export function bunkConfig(env) {
  const { REFAINERY_NOC_BUNK_STORE: store, REFAINERY_NOC_BUNK_MY_CARD: myCard } = env;
  if (store === undefined && myCard === undefined) return;
  return validateOptions({ store, myCard });
}

function validateOptions(options) {
  if (!options || typeof options.store !== 'string' || !isAbsolute(options.store) || options.store.includes('\0') ||
      (options.myCard !== undefined && !hexID(options.myCard)) ||
      (options.readBunk !== undefined && typeof options.readBunk !== 'function')) {
    throw new Error('Invalid NOC BUNK configuration. Expected an absolute store path and optional lowercase hex My Card ID.');
  }
  return options;
}

function snapshot(raw, query) {
  if (!Array.isArray(raw) || raw.length > 50_000) throw new Error();
  const rows = new Map();
  let size = 0;
  for (const row of raw) {
    const value = encodeRow(row, query);
    value.bytes = Buffer.byteLength(value.json);
    size += value.bytes;
    if (rows.has(row.id) || size > 16 * pageLimit) throw new Error();
    rows.set(row.id, value);
  }
  for (const row of rows.values()) {
    if (row.parent && rows.get(row.parent)?.type !== (row.type === 'contact' ? 'book' : 'calendar')) throw new Error();
  }
  return rows;
}

function* changes(rows, prior) {
  for (const [id, row] of rows) {
    const old = prior?.get(id);
    if (old && row.type !== old.type) throw new Error();
    if (old?.json !== row.json) yield row;
  }
  if (prior) for (const [id, { type }] of prior) {
    if (!rows.has(id)) {
      const json = JSON.stringify({ type, id, deleted: true });
      yield { json, bytes: Buffer.byteLength(json) };
    }
  }
}

function paginate(window, rows, prior, final) {
  const emptyPage = (cursor, reset, more) => JSON.stringify({ ...window, cursor, reset, more, rows: [] });
  // Both booleans are widest as false. Include the entire wire overhead even
  // when partitioning the first page, which may have reset=true.
  const capacity = pageLimit - Buffer.byteLength(emptyPage(final, false, false));
  let size = 0, batch = [], previous, first;
  const continuations = new Map();
  const append = (cursor, more) => {
    const head = emptyPage(cursor, !first && !prior, more).slice(0, -2);
    const page = { head, batch, more };
    if (!first) first = page;
    else continuations.set(previous, page);
    previous = cursor;
    batch = [];
    size = 0;
  };
  for (const { json, bytes } of changes(rows, prior)) {
    if (bytes > capacity) throw new Error();
    if (batch.length === 100 || (batch.length && size + 1 + bytes > capacity)) append(newCursor(), true);
    size += bytes + Number(batch.length !== 0);
    batch.push(json);
  }
  append(final, false);
  return { first, continuations };
}

// HELM times out around 8s and normally retries after 30s. Do not turn fast
// reads into a cache: only a result withheld by the deadline can be picked up.
const readWait = 6_000;
const pickupLifetime = 90_000;
const readLimit = 2;
const busy = { status: 503 };

function sourceReads(now) {
  const active = new Map(), pickups = new Map();
  function forget(key) {
    clearTimeout(pickups.get(key).timer);
    pickups.delete(key);
  }
  return function read(key, build) {
    const pickup = pickups.get(key);
    if (pickup) {
      forget(key);
      if (now() < pickup.until) return pickup.result;
    }
    if (active.has(key)) return active.get(key);
    if (active.size >= readLimit) return busy;

    const { promise, resolve } = Promise.withResolvers();
    active.set(key, promise);
    const started = now();
    let deferred = false;
    const deadline = setTimeout(() => {
      deferred = true;
      resolve(busy);
    }, readWait).unref();
    void (async () => {
      try {
        const result = await build();
        const finished = now();
        // Also check elapsed time in case normalization delayed the timer.
        if (deferred || finished - started >= readWait) {
          if (pickups.size >= readLimit) forget(pickups.keys().next().value);
          pickups.set(key, { result, until: finished + pickupLifetime,
            timer: setTimeout(() => forget(key), pickupLifetime).unref() });
          resolve(busy);
        } else resolve(result);
      } catch {
        // Never forward provider errors or retain a failed snapshot for pickup.
        resolve({ status: 502 });
      } finally {
        clearTimeout(deadline);
        active.delete(key);
      }
    })();
    return promise;
  };
}

export function createBunk(options) {
  if (options === undefined) return;
  const { store, myCard, readBunk = readProvider, now = Date.now } = validateOptions(options);
  const history = new Map();
  const read = sourceReads(now);

  function serve(run, page) {
    if (!page.more) run.committed = true;
    return { json: `${page.head}${page.batch.join(',')}]}` };
  }

  return async function sync(params, identity, authorized) {
    if (!authorized()) return { status: 401 };
    const query = syncQuery(params);
    if (!query) return { status: 400 };
    const { window, cursor } = query;
    const windowKey = JSON.stringify(window);
    const started = now();
    for (const [key, run] of history) if (started - run.created >= historyLifetime) history.delete(key);
    if (cursor) for (const run of history.values()) {
      if (run.identity !== identity || started - run.created >= continuationLifetime ||
          run.windowKey !== windowKey) continue;
      const page = run.continuations.get(cursor);
      if (page) return serve(run, page);
    }
    const known = history.get(cursor);
    const prior = known?.identity === identity && known.committed ? known.rows : undefined;
    const key = JSON.stringify([identity, windowKey, cursor]);
    const result = await read(key, async () => {
      const raw = await readBunk({ store, myCard, ...window });
      const rows = snapshot(raw, query);
      const final = newCursor();
      const { first, continuations } = paginate(window, rows, prior, final);
      return { final, first, run: { continuations, rows, windowKey, identity, committed: false } };
    });
    // Each request must still be authorized, including pickup and shared work.
    if (!authorized()) return { status: 401 };
    if (result.status) return result;
    const { run, first, final } = result;
    if (!history.has(final)) {
      run.created = now();
      if (history.size >= historyLimit) history.delete(history.keys().next().value);
      history.set(final, run);
    }
    return serve(run, first);
  };
}
// @relation(RF-SW-BUNK-NOC, scope=range_end)
