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
  const cursor = (n = seq) => `${epoch}:${n}`;
  const snapshot = () => ({ cursor: cursor(), sessions: [...current.rows.values()], requests: current.requests });

  function write(client, text) {
    if (!client.authenticate() || client.res.writableNeedDrain) { client.res.destroy(); return false; }
    if (client.res.writableEnded || client.res.destroyed) return false;
    client.res.write(text);
    return true;
  }
  function revoke() {
    for (const client of clients) if (!client.authenticate()) client.res.end();
  }
  function reset() {
    generation++;
    current = undefined;
    epoch = randomUUID();
    seq = bytes = entries.length = 0;
  }
  function unavailable() {
    reset();
    for (const client of clients) client.res.end();
  }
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
  }
  function commit({ rows, requests }) {
    const next = new Map(rows.map(row => [row.session.key, row]));
    if (!current) { current = { rows: next, requests }; return; }
    const upserts = [...next.values()].filter(row => row.revision !== current.rows.get(row.session.key)?.revision);
    const removals = [...current.rows.keys()].filter(key => !next.has(key));
    const queue = JSON.stringify(current.requests) !== JSON.stringify(requests);
    current = { rows: next, requests };
    if (!upserts.length && !removals.length && !queue) return;
    let wire;
    if (syncStarted) {
      const change = { cursor: cursor(++seq), upserts, removals, ...(queue && { requests }) };
      wire = frame('change', change);
      const size = Buffer.byteLength(wire);
      entries.push({ seq, wire, size });
      bytes += size;
      while (entries.length && (entries.length > history || bytes > 16 * 1024 * 1024)) bytes -= entries.shift().size;
    }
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
    }
  }
  function refresh() {
    if (stopped) return Promise.resolve(false);
    if (pending) return pending;
    pendingGeneration = generation;
    return pending = (async () => {
      try {
        const { result } = await hub.call('floor.sessionSnapshot');
        if (stopped || pendingGeneration !== generation) return false;
        if ((hub.floorConnected && !hub.floorConnected()) || !Array.isArray(result?.rows) || !Array.isArray(result.requests)) {
          unavailable(); return false;
        }
        commit(result);
        return true;
      } catch {
        if (!stopped && pendingGeneration === generation) unavailable();
        return false;
      }
    })().finally(() => {
      pending = undefined;
      if (dirty && timer) { dirty = false; void refresh(); }
    });
  }
  const unsubscribe = hub.onFloorChange?.(kind => {
    if (kind === 'disconnect') { unavailable(); return; }
    if (!timer) return;
    if (kind === 'connect') void hub.setSessionMonitoring?.(true);
    if (pending) dirty = true;
    else void refresh();
  });
  const unsubPats = pats.onChange?.(revoke);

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
  const keepAlive = setInterval(() => {
    for (const client of clients) write(client, ': heartbeat\n\n');
  }, 4000).unref();
  return {
    async list() {
      if (!await load() || !current) return undefined;
      return { sessions: [...current.rows.values()].map(row => row.session) };
    },
    async connect(res, authenticate, { kind, key, saved }) {
      if (clients.size >= 64 || !await load()) return 503;
      if (!current || clients.size >= 64 || stopped) return 503;
      if (!authenticate()) return 401;
      if (res.destroyed) return;
      const client = { res, authenticate, kind, key };
      clients.add(client);
      if (kind === 'sync') syncStarted = true;
      res.on('close', () => { clients.delete(client); updateMonitoring(); });
      updateMonitoring();
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no' });
      let initial = 'retry: 2000\n\n';
      if (kind === 'sync') {
        const [generation, n] = saved?.split(':') ?? [];
        const sequence = Number(n);
        if (generation === epoch && sequence >= (entries[0]?.seq ?? seq + 1) - 1 && sequence <= seq) {
          initial += entries.filter(entry => entry.seq > sequence).map(entry => entry.wire).join('');
        } else {
          if (saved) initial += frame('reset', { reason: 'cursor-unavailable' });
          initial += frame('snapshot', snapshot());
        }
      } else if (key) initial += frame('session', { available: current.rows.has(key) });
      else initial += frame('snapshot', { sessions: [...current.rows.values()].map(row => row.session), requests: current.requests });
      // Replay and live registration are synchronous: no commit can interleave.
      write(client, initial);
    },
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
