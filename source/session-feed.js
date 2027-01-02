import { randomUUID } from 'node:crypto';

const frame = (name, value) => `event: ${name}\ndata: ${JSON.stringify(value)}\n\n`;
export const sessionKey = /^[a-f0-9]{64}$/;
export const cursorPattern = /^[a-f0-9-]{36}:\d{1,15}$/;

/** One ordered feed of observed list, revision and active-queue projections.
 * An observation gap or process restart invalidates prior cursors. */
export function createSessionFeed(hub, pats, { interval = 5000, history = 256 } = {}) {
  let epoch = randomUUID(), seq = 0, current, pending, timer, stopped = false, dirty = false;
  let generation = 0, pendingGeneration, idleGeneration, syncStarted = false;
  let bytes = 0;
  const entries = [], clients = new Set();
  // @relation(RF-SW-NOC-009, RF-SW-NOC-010, scope=range_start, role=Implementation)
  const cursor = (n = seq) => `${epoch}:${n}`;
  // @relation(RF-SW-NOC-010, scope=line, role=Implementation)
  const snapshot = () => ({ cursor: cursor(), sessions: [...current.rows.values()], requests: current.requests });

  // @relation(RF-SW-NOC-009, RF-SW-NOC-010, scope=range_end)
  // @relation(RF-SW-NOC-002, scope=range_start, role=Implementation)
  function write(client, text) {
    if (!client.authenticate() || client.res.writableNeedDrain) { client.res.destroy(); return false; }
    if (client.res.writableEnded || client.res.destroyed) return false;
    client.res.write(text);
    return true;
  }
  function revoke() {
    for (const client of clients) if (!client.authenticate()) client.res.end();
  // @relation(RF-SW-NOC-002, scope=range_end)
  }
  // @relation(RF-SW-NOC-009, scope=range_start, role=Implementation)
  function reset() {
    generation++;
    current = undefined;
    epoch = randomUUID();
    seq = bytes = entries.length = 0;
  }
  function unavailable() {
    reset();
    for (const client of clients) client.res.end();
  // @relation(RF-SW-NOC-009, scope=range_end)
  }
  // @relation(RF-SW-NOC-011, scope=range_start, role=Implementation)
  function updateMonitoring() {
    const needed = !stopped && (syncStarted || clients.size > 0);
    if (needed === !!timer) return;
    if (needed) timer = setInterval(() => { revoke(); void refresh(); }, interval).unref();
    else {
      clearInterval(timer);
      timer = undefined;
      dirty = false;
      reset();
      idleGeneration = generation;
    }
    void hub.setSessionMonitoring?.(needed);
  // @relation(RF-SW-NOC-011, scope=range_end)
  }
  // @relation(RF-SW-NOC-009, RF-SW-NOC-010, scope=range_start, role=Implementation)
  function commit({ rows, requests }) {
    const next = new Map();
    for (const row of rows) {
      const key = row?.session?.key;
      if (typeof key !== 'string' || !sessionKey.test(key) || next.has(key) || !row.revision) {
        throw Error('Invalid FLOOR snapshot');
      }
      next.set(key, row);
    }
    // @relation(RF-SW-NOC-009, scope=line, role=Implementation)
    if (!current) { current = { rows: next, requests }; return; }
    const upserts = [...next.values()].filter(row => row.revision !== current.rows.get(row.session.key)?.revision);
    const removals = [...current.rows.keys()].filter(key => !next.has(key));
    // Keep only keys, not old receipts. A queued read can cross unrelated
    // feed updates, but never a change to its observed group or membership.
    const changedGoals = new Set(upserts.filter(row =>
      row.goalRevision !== current.rows.get(row.session.key)?.goalRevision).map(row => row.session.key));
    const queue = JSON.stringify(current.requests) !== JSON.stringify(requests);
    const retired = queue && current.requests.some(old => !requests.some(job => job.id === old.id));
    current = { rows: next, requests };
    if (!upserts.length && !removals.length && !queue) return;
    // @relation(RF-SW-NOC-010, scope=range_start, role=Implementation)
    let wire;
    if (syncStarted) {
      // @relation(RF-SW-NOC-031, scope=range_start, role=Implementation)
      // A previous delta can carry the deleted preview or goal. Older cursors
      // must reset; the immediately preceding cursor can still apply this delta.
      if (removals.length || retired) bytes = entries.length = 0;
      // @relation(RF-SW-NOC-031, scope=range_end)
      const change = { cursor: cursor(++seq), upserts, removals, ...(queue && { requests }) };
      wire = frame('change', change);
      const size = Buffer.byteLength(wire);
      entries.push({ seq, wire, size, changedGoals });
      bytes += size;
      while (entries.length && (entries.length > history || bytes > 16 * 1024 * 1024)) bytes -= entries.shift().size;
    // @relation(RF-SW-NOC-010, scope=range_end)
    }
    // @relation(RF-SW-NOC-010, scope=range_start, role=Implementation)
    let browserPatch;
    for (const client of clients) {
      if (client.kind === 'sync') write(client, wire);
      else if (client.key) {
        if (removals.includes(client.key) || upserts.some(row => row.session.key === client.key)) {
          write(client, frame('session', { available: next.has(client.key) }));
        }
      } else {
        browserPatch ??= (upserts.length || removals.length ? frame('sessions', { upserts: upserts.map(row => row.session), removals }) : '') +
          (queue ? frame('queue', requests) : '');
        if (browserPatch) write(client, browserPatch);
      }
    // @relation(RF-SW-NOC-010, scope=range_end)
    }
  // @relation(RF-SW-NOC-009, RF-SW-NOC-010, scope=range_end)
  }
  // @relation(RF-SW-NOC-009, scope=range_start, role=Implementation)
  function refresh() {
    if (stopped) return Promise.resolve(false);
    if (pending) return pending;
    pendingGeneration = generation;
    return pending = (async () => {
      try {
        // @relation(RF-SW-NOC-009, scope=line, role=Implementation)
        const { result } = await hub.call('floor.sessionSnapshot');
        if (stopped || pendingGeneration !== generation) return false;
        // @relation(RF-SW-NOC-008, scope=range_start, role=Implementation)
        if ((hub.floorConnected && !hub.floorConnected()) || !Array.isArray(result?.rows) || !Array.isArray(result.requests) ||
            result.more || result.filtered || result.partial || result.complete === false) {
          unavailable(); return false;
        // @relation(RF-SW-NOC-008, scope=range_end)
        }
        commit(result);
        return true;
      } catch {
        // @relation(RF-SW-NOC-008, scope=line, role=Implementation)
        if (!stopped && pendingGeneration === generation) unavailable();
        return false;
      // @relation(RF-SW-NOC-009, scope=range_end)
      }
    })().finally(() => {
      pending = undefined;
      if (dirty && timer) { dirty = false; void refresh(); }
    });
  }
  // @relation(RF-SW-NOC-008, RF-SW-NOC-009, RF-SW-NOC-011, scope=range_start, role=Implementation)
  const unsubscribe = hub.onFloorChange?.(kind => {
    if (kind === 'disconnect') { unavailable(); return; }
    if (!timer) return;
    if (kind === 'connect') void hub.setSessionMonitoring?.(true);
    if (pending) dirty = true;
    else void refresh();
  // @relation(RF-SW-NOC-008, RF-SW-NOC-009, RF-SW-NOC-011, scope=range_end)
  });
  // @relation(RF-SW-NOC-002, scope=line, role=Implementation)
  const unsubPats = pats.onChange?.(revoke);

  // @relation(RF-SW-NOC-009, scope=range_start, role=Implementation)
  async function load() {
    // If an idle transition invalidated an old scan, let it finish before
    // asking FLOOR for a new baseline; its index coalesces concurrent scans.
    if (pending && pendingGeneration !== generation) await pending;
    const started = generation;
    if (await refresh() && current) return current;
    // An explicit request can race the last viewer closing. The discarded
    // viewer scan says nothing about FLOOR's availability; re-read once.
    if (generation !== started && generation === idleGeneration) return await refresh() && current;
    return undefined;
  }
  // @relation(RF-SW-NOC-009, scope=range_end)
  const keepAlive = setInterval(() => {
    for (const client of clients) write(client, ': heartbeat\n\n');
  }, 4000).unref();
  return {
    // @relation(RF-SW-NOC-008, scope=range_start, role=Implementation)
    goalRevision(key, saved) {
      if (!syncStarted || !current) return;
      const n = Number(saved?.split(':')[1]);
      if (!Number.isSafeInteger(n) || saved !== cursor(n) || n > seq || n < (entries[0]?.seq ?? seq + 1) - 1 ||
          entries.some(entry => entry.seq > n && entry.changedGoals.has(key))) return;
      const token = current.rows.get(key)?.goalRevision;
      if (typeof token === 'string' && sessionKey.test(token)) return token;
    },
    async list() {
      if (!await load() || !current) return undefined;
      return { sessions: [...current.rows.values()].map(row => row.session) };
    // @relation(RF-SW-NOC-008, scope=range_end)
    },
    // @relation(RF-SW-NOC-002, RF-SW-NOC-008, RF-SW-NOC-011, scope=range_start, role=Implementation)
    async connect(res, authenticate, { kind, key, saved, ready, once }) {
      if (clients.size >= 64 || !await load()) return 503;
      if (!current || clients.size >= 64 || stopped) return 503;
      // @relation(RF-SW-NOC-002, scope=line, role=Implementation)
      if (!authenticate()) return 401;
      if (res.destroyed) return;
      // @relation(RF-SW-NOC-011, scope=line, role=Implementation)
      const client = { res, authenticate, kind, key };
      if (!once) clients.add(client);
      if (kind === 'sync') syncStarted = true;
      // @relation(RF-SW-NOC-011, scope=line, role=Implementation)
      if (!once) res.on('close', () => { clients.delete(client); updateMonitoring(); });
      updateMonitoring();
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no' });
      let initial = 'retry: 2000\n\n';
      // @relation(RF-SW-NOC-009, RF-SW-NOC-010, scope=range_start, role=Implementation)
      if (kind === 'sync') {
        const [generation, n] = saved?.split(':') ?? [];
        const sequence = Number(n);
        if (generation === epoch && sequence >= (entries[0]?.seq ?? seq + 1) - 1 && sequence <= seq) {
          // @relation(RF-SW-NOC-010, scope=line, role=Implementation)
          initial += entries.filter(entry => entry.seq > sequence).map(entry => entry.wire).join('');
        } else {
          // @relation(RF-SW-NOC-009, RF-SW-NOC-010, scope=line, role=Implementation)
          if (saved) initial += frame('reset', { reason: 'cursor-unavailable' });
          initial += frame('snapshot', snapshot());
        // @relation(RF-SW-NOC-009, RF-SW-NOC-010, scope=range_end)
        }
        if (ready || once) initial += frame('ready', { cursor: cursor() });
      } else if (key) initial += frame('session', { available: current.rows.has(key) });
      // @relation(RF-SW-NOC-008, scope=line, role=Implementation)
      else initial += frame('snapshot', { sessions: [...current.rows.values()].map(row => row.session), requests: current.requests });
      // Replay and live registration are synchronous: no commit can interleave.
      // @relation(RF-SW-NOC-010, scope=line, role=Implementation)
      if (once) res.end(initial);
      else write(client, initial);
    },
    // @relation(RF-SW-NOC-002, RF-SW-NOC-008, RF-SW-NOC-011, scope=range_end)
    close() {
      stopped = true;
      updateMonitoring();
      clearInterval(keepAlive);
      unsubscribe?.();
      unsubPats?.();
      for (const client of clients) client.res.end();
      clients.clear();
    },
  };
}
