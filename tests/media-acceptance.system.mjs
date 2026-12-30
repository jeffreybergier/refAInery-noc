import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { request } from 'node:https';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startFixture } from '../scripts/media-acceptance.mjs';

async function eventually(probe) {
  for (let i = 0; i < 120; i++) {
    const result = await probe();
    if (result) return result;
    await delay(50);
  }
  assert.fail('fixture condition did not become true');
}

async function open(t) {
  const f = await startFixture();
  t.after(f.close);
  const ca = await readFile(f.info.ca);
  async function client(profile) {
    const authorization = profile ? (await readFile(f.info.profiles[profile].headers, 'utf8')).trim().slice(15) : undefined;
    return (path, { body, headers = {} } = {}) => new Promise((resolve, reject) => {
      const req = request(f.info.origin, { path: path.startsWith('/') ? path : '/api/' + path, ca, method: body ? 'POST' : 'GET', headers: {
        ...(authorization && { authorization }),
        ...(body && { origin: f.info.origin, 'content-type': 'application/json', 'x-refainery-request': 'rec-control' }),
        ...headers,
      } }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, bytes: Buffer.concat(chunks) }));
      });
      req.setTimeout(7000, () => req.destroy(Error('fixture request timed out')));
      req.on('error', reject);
      req.end(body && JSON.stringify(body));
    });
  }
  const [a, b, anonymous] = await Promise.all(['a', 'b', null].map(client));
  const json = async (client, path, options, status = 200) => {
    const response = await client(path, options);
    assert.equal(response.status, status, `${path}: ${response.bytes}`);
    return JSON.parse(response.bytes);
  };
  const page = (client, next) => json(client, 'rec/catalog' + (next ? '?cursor=' + encodeURIComponent(next) : ''));
  const control = (client, body, status) => json(client, 'rec/control', { body }, status);
  assert.equal((await control(a, command('refresh', null), 400)).error, 'invalid_request');
  const seed = await eventually(async () => {
    const snapshot = await page(b);
    return snapshot.rows.some(r => r.type === 'video') && snapshot;
  });
  return { ...f, a, b, anonymous, page, control, json, seed };
}

const command = (action, id, extra) => ({ operationId: randomUUID(), action, id, ...extra });
const video = (page, title = 'Fixture Test Pattern') => page.rows.find(row => row.type === 'video' && row.title === title);
const filePath = file => `rec/file?id=${file.id}&revision=${file.revision}`;
const history = page => page.rows.filter(row => row.kind === 'history');
const sync = page => page.rows[0];

async function completed(f, job) {
  return eventually(async () => {
    const page = await f.page(f.b);
    const file = video(page)?.file;
    const status = page.rows.find(r => r.id === job);
    assert.notEqual(status?.state, 'failed', JSON.stringify(status));
    return file;
  });
}

// Service-side stimulus/oracle only for these system cases; platform cells are separate.
// @relation(RF-SYST-MEDIA-REC-014, RF-SYST-MEDIA-REC-017, scope=line, role=Test)
test('authenticated peers page the same catalog, recover an interrupted acquisition and replay its receipt', { timeout: 30000 }, async t => {
  const f = await open(t);
  assert.ok(f.seed.next);
  const continuation = await f.page(f.b, f.seed.next);
  assert.ok(continuation.rows.length > 0);
  assert.ok(continuation.rows.every(row => row.type === 'entry'));
  const original = video(f.seed);
  assert.ok(original);
  assert.equal(original.file, null);
  const rss = await f.json(f.b, 'rec/sync');
  assert.equal(rss.snapshot, true);
  assert.ok(rss.rows.some(row => row.title === 'Fixture headline'));
  assert.equal((await f.act({ op: 'status' })).provider.download, undefined);

  const download = command('download', original.id);
  assert.equal((await f.anonymous('rec/control', { body: download })).status, 401);
  await f.act({ op: 'provider', fault: 'hold-download' });
  await f.act({ op: 'drop-ack' });
  await assert.rejects(f.a('rec/control', { body: download }));
  assert.equal((await f.act({ op: 'status' })).traffic.droppedAck, 1);
  const receipt = await f.control(f.b, download);
  assert.equal(receipt.outcome, 'accepted');
  assert.ok(receipt.jobId);
  const duplicate = await f.control(f.b, command('download', original.id));
  assert.equal(duplicate.jobId, receipt.jobId);
  assert.equal(duplicate.outcome, 'unchanged');
  assert.deepEqual(await f.page(f.a, f.seed.next), continuation);
  await eventually(async () => (await f.act({ op: 'status' })).provider.download === 1);
  assert.equal(video(await f.page(f.b)).file, null);
  await f.act({ op: 'crash' });
  assert.equal((await f.b('rec/catalog')).status, 503);
  await f.act({ op: 'provider', fault: 'none' });
  await f.act({ op: 'start' });
  assert.deepEqual(await f.control(f.a, download), receipt);
  assert.equal((await f.control(f.b, { ...download, action: 'clear', id: null, historyEpoch: 0 }, 409)).error, 'operation_conflict');
  const file = await completed(f, receipt.jobId);
  assert.ok(file.total > 65537);
  assert.deepEqual(await f.json(f.b, `rec/catalog?cursor=${encodeURIComponent(f.seed.next)}`, undefined, 409), { error: 'snapshot_expired' });
  assert.equal((await f.act({ op: 'status' })).provider.download, 2);
});

// @relation(RF-SYST-MEDIA-REC-027, scope=line, role=Test)
test('history version and epoch converge across two authenticated clients and survive REC restart', { timeout: 30000 }, async t => {
  const f = await open(t);
  const id = video(f.seed).id;
  const epoch = sync(f.seed).historyEpoch;
  const start = command('view', id, { event: 'start', baseVersion: 0, historyEpoch: epoch, positionMs: 0, durationMs: null });
  start.playId = start.operationId;
  const played = await f.control(f.a, start);
  const observed = await f.page(f.b);
  assert.equal(video(observed).view.viewed, true);
  assert.equal(video(observed).view.version, played.viewVersion);
  assert.equal(history(observed).length, 1);
  const forgotten = await f.control(f.b, command('forget', history(observed)[0].id, { historyEpoch: epoch }));
  assert.equal(forgotten.historyEpoch, epoch + 1);
  await f.act({ op: 'restart' });
  assert.deepEqual(await f.control(f.a, start), played);
  const late = command('view', id, { event: 'progress', playId: start.playId, baseVersion: played.viewVersion,
    historyEpoch: epoch, positionMs: 1000, durationMs: null });
  assert.equal((await f.a('rec/control', { body: late })).status, 409);
  const fresh = await f.page(f.a);
  assert.equal(sync(fresh).historyEpoch, forgotten.historyEpoch);
  assert.deepEqual(history(fresh), []);

  const long = video(fresh, 'Fixture Long Pattern');
  assert.equal(long.durationMs, 600000);
  const longStart = command('view', long.id, { event: 'start', baseVersion: 0, historyEpoch: forgotten.historyEpoch,
    positionMs: 0, durationMs: null });
  longStart.playId = longStart.operationId;
  const longPlayed = await f.control(f.b, longStart);
  const progress = command('view', long.id, { event: 'progress', playId: longStart.playId,
    baseVersion: longPlayed.viewVersion, historyEpoch: forgotten.historyEpoch, positionMs: 61000, durationMs: 600000 });
  await f.control(f.b, progress);
  assert.equal(video(await f.page(f.a), long.title).view.positionMs, 61000);
  const cleared = await f.control(f.a, command('clear', null, { historyEpoch: forgotten.historyEpoch }));
  assert.equal(cleared.historyEpoch, forgotten.historyEpoch + 1);
  const clearedOnPeer = await f.page(f.b);
  assert.deepEqual(history(clearedOnPeer), []);
  assert.equal(video(clearedOnPeer, long.title).view.positionMs, 61000);
  assert.equal((await f.act({ op: 'status' })).provider.download, undefined);
});

// Backend slice: real authenticated listeners/module and validated MP4; not a HELM playback result.
// @relation(RF-SYST-MEDIA-NOC-001, RF-SYST-MEDIA-NOC-004, RF-SYST-MEDIA-NOC-005, scope=range_start, role=Test)
test('real REC file pulls return exact closed ranges and revocation stops a held transfer', { timeout: 30000 }, async t => {
  const f = await open(t);
  const pending = await f.control(f.a, command('download', video(f.seed).id));
  const file = await completed(f, pending.jobId);
  const path = filePath(file);
  const { total, revision } = file;
  const completedBytes = await f.readCompleted(revision);
  assert.equal(completedBytes.length, total);
  assert.equal(completedBytes.subarray(4, 8).toString(), 'ftyp');
  for (const [start, end] of [[0, 0], [19, 19 + 65536], [total - 1, total - 1]]) {
    const result = await f.a(path, { headers: { Range: `bytes=${start}-${end}`, 'If-Range': `"${revision}"` } });
    assert.equal(result.status, 206);
    assert.equal(result.headers['content-range'], `bytes ${start}-${end}/${total}`);
    assert.equal(result.headers['content-length'], String(end - start + 1));
    assert.equal(result.headers.etag, `"${revision}"`);
    assert.deepEqual(result.bytes, completedBytes.subarray(start, end + 1));
  }
  const trustedLocal = await fetch(`${f.info.local}/api/${path}`, { headers: { Range: 'bytes=0-0' } });
  assert.equal(trustedLocal.status, 206);
  assert.deepEqual(Buffer.from(await trustedLocal.arrayBuffer()), completedBytes.subarray(0, 1));
  const headers = { Range: 'bytes=0-0' };
  const before = (await f.act({ op: 'status' })).hub['rec.file'];
  assert.equal((await f.anonymous(path, { headers })).status, 401);
  const urlCredential = (await readFile(f.info.profiles.a.pat, 'utf8')).trim();
  assert.equal((await f.anonymous(`${path}&token=${urlCredential}`, { headers })).status, 401);
  assert.equal((await f.act({ op: 'status' })).hub['rec.file'], before);
  for (const range of [undefined, 'bytes=1-', 'bytes=-2', 'bytes=0-0,1-1', 'bytes=9-8', 'bytes=0-9007199254740992']) {
    const rejected = await f.a(path, { headers: range ? { Range: range } : {} });
    assert.equal(rejected.status, 416);
    assert.deepEqual(JSON.parse(rejected.bytes), { error: 'invalid_range' });
  }
  assert.equal((await f.act({ op: 'status' })).hub['rec.file'], before);
  const invalid = await f.a(path, { headers: { Range: `bytes=0-${total}` } });
  assert.equal(invalid.status, 416);
  assert.equal(invalid.headers['content-range'], `bytes */${total}`);
  assert.deepEqual(JSON.parse(invalid.bytes), { error: 'invalid_range' });

  await f.act({ op: 'pull', mode: 'hold' });
  const held = f.a(path, { headers });
  // Ensure a failure before the await below cannot become an unhandled rejection.
  void held.catch(() => {});
  await eventually(async () => (await f.act({ op: 'status' })).held === 1);
  await f.act({ op: 'revoke', profile: 'a' });
  assert.equal((await held).status, 401);
  assert.equal((await f.a(path, { headers })).status, 401);
  await eventually(async () => (await f.act({ op: 'status' })).held === 0);
  await f.act({ op: 'pull', mode: 'normal' });
  const survivor = await f.b(path, { headers });
  assert.equal(survivor.status, 206);
  assert.deepEqual(survivor.bytes, completedBytes.subarray(0, 1));
  const resumed = await f.b(path, { headers: { Range: `bytes=1-${total - 1}`, 'If-Range': `"${revision}"` } });
  assert.equal(resumed.status, 206);
  assert.deepEqual(Buffer.concat([survivor.bytes, resumed.bytes]), completedBytes);
  await f.act({ op: 'restore', profile: 'a' });
  assert.equal((await f.a(path, { headers })).status, 206);
});
// @relation(RF-SYST-MEDIA-NOC-001, RF-SYST-MEDIA-NOC-004, RF-SYST-MEDIA-NOC-005, scope=range_end)

// @relation(RF-SYST-MEDIA-REC-016, scope=line, role=Test)
test('corrupt bytes and mismatched timelines never publish a representation; explicit retry succeeds', { timeout: 30000 }, async t => {
  const f = await open(t);
  await f.act({ op: 'provider', fault: 'corrupt-download' });
  const job = await f.control(f.a, command('download', video(f.seed).id));
  const rejected = await eventually(async () => {
    const page = await f.page(f.b);
    return page.rows.find(row => row.id === job.jobId)?.state === 'failed' && page;
  });
  assert.equal(video(rejected).file, null);
  assert.equal(sync(rejected).completeBytes, 0);
  assert.equal((await f.act({ op: 'status' })).provider.download, 1);
  await f.act({ op: 'restart' });
  assert.equal(video(await f.page(f.b)).file, null);
  await f.act({ op: 'provider', fault: 'mismatched-timeline' });
  assert.equal((await f.control(f.b, command('retry', job.jobId))).jobId, job.jobId);
  const misaligned = await eventually(async () => {
    const page = await f.page(f.b);
    const state = page.rows.find(row => row.id === job.jobId)?.state;
    const attempted = (await f.act({ op: 'status' })).provider.download === 2;
    return attempted && (state === 'failed' || video(page).file) && { state, page };
  });
  assert.equal(misaligned.state, 'failed');
  assert.equal(video(misaligned.page).file, null);
  assert.equal(sync(misaligned.page).completeBytes, 0);
  await f.act({ op: 'provider', fault: 'none' });
  assert.equal((await f.control(f.b, command('retry', job.jobId))).jobId, job.jobId);
  const ready = await completed(f, job.jobId);
  assert.equal((await f.readCompleted(ready.revision)).length, ready.total);
  assert.equal((await f.act({ op: 'status' })).provider.download, 3);
});

// @relation(RF-SYST-MEDIA-REC-007, scope=line, role=Test)
test('failed provider continuation preserves confirmed membership; clock, network gate and seed reset are isolated', { timeout: 30000 }, async t => {
  const f = await open(t);
  const last = await f.page(f.b, f.seed.next);
  await f.act({ op: 'provider', fault: 'incomplete', variant: 'reordered' });
  await f.act({ op: 'advance', ms: 4 * 3600000 });
  const failed = await eventually(async () => {
    const page = await f.page(f.b);
    return sync(page).failure === 'pagination' && page;
  });
  assert.equal(sync(failed).state, 'backoff');
  assert.equal(sync(failed).nextEligibleAt, '2026-12-28T16:05:00.000Z');
  assert.equal(video(failed).id, video(f.seed).id);
  assert.deepEqual((await f.page(f.b, failed.next)).rows, last.rows);
  assert.equal((await f.b(`rec/catalog?cursor=${encodeURIComponent(f.seed.next)}`)).status, 409);
  await f.act({ op: 'network', mode: 'shell' });
  const dispatched = (await f.act({ op: 'status' })).hub['rec.catalog'];
  assert.equal((await f.b('rec/catalog')).status, 503);
  assert.equal((await f.b('/shell/../api/rec/catalog')).status, 503);
  assert.equal((await fetch(`${f.info.local}/api/rec/catalog`)).status, 503);
  assert.equal((await f.act({ op: 'status' })).hub['rec.catalog'], dispatched);
  await f.act({ op: 'network', mode: 'cut' });
  await assert.rejects(f.b('rec/catalog'));
  await f.act({ op: 'reset' });
  const reset = await eventually(async () => {
    const page = await f.page(f.b);
    return sync(page).state === 'current' && page;
  });
  assert.equal(sync(reset).lastSuccessAt, '2026-12-28T12:00:00.000Z');
  assert.equal(video(reset).id, video(f.seed).id);
  assert.deepEqual((await f.page(f.b, reset.next)).rows, last.rows);
  assert.equal((await f.act({ op: 'status' })).provider.index, 1);
});
