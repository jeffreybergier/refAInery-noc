// @relation(RF-SW-MEDIA-NOC-006, scope=range_start, role=Implementation)
export const mediaRoutes = new Map([
  ['/api/rec/catalog', { method: 'GET', rpc: 'rec.catalog', keys: ['cursor'] }],
  ['/api/rec/artwork', { method: 'GET', rpc: 'rec.artwork', keys: ['id'] }],
  ['/api/rec/control', { method: 'POST', rpc: 'rec.control', keys: [] }],
  ['/api/rec/file', { method: 'GET', rpc: 'rec.file', keys: ['id', 'revision'] }],
]);
export const mediaMethods = new Set([...mediaRoutes.values()].map(route => route.rpc));

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const token = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const id = prefix => value => token(value) && value.startsWith(prefix) && value.length > prefix.length;
const playlistId = id('ytp_'), videoId = id('ytv_'), entryId = id('yte_'), jobId = id('rcj_');
const fileId = id('rcf_'), artworkId = id('rca_'), historyId = id('rch_'), revision = id('rv_');
const cursor = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(value);
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
export const uint = value => Number.isSafeInteger(value) && value >= 0;
export const positive = value => uint(value) && value > 0;
const boolean = value => typeof value === 'boolean';
const text = value => typeof value === 'string' && value.isWellFormed() && Buffer.byteLength(value) <= 1024;
const time = value => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const publication = value => time(value) || typeof value === 'string' && /^\d{4}-\d\d-\d\d$/.test(value) && time(`${value}T00:00:00.000Z`);
const choice = (...values) => value => values.includes(value);
const nullable = check => value => value === null || check(value);

function project(shape, value) {
  if (!object(value)) return null;
  const clean = {};
  for (const [key, check] of Object.entries(shape)) {
    if (!Object.hasOwn(value, key) || !check(value[key])) return null;
    clean[key] = value[key];
  }
  return clean;
}

const events = choice('start', 'progress', 'complete');
const viewArguments = { event: events, playId: uuid, baseVersion: uint, historyEpoch: uint,
  positionMs: uint, durationMs: nullable(positive) };
const targets = new Map([
  ['refresh', { id: choice(null) }], ['download', { id: videoId }], ['playlist', { id: playlistId }],
  ...['pause', 'resume', 'cancel', 'retry'].map(action => [action, { id: jobId }]),
  ['remove', { id: fileId, revision }], ['view', { id: videoId, ...viewArguments }],
  ['forget', { id: historyId, historyEpoch: uint }], ['clear', { id: choice(null), historyEpoch: uint }],
]);

// Control has a flat scalar schema. JSON.parse checks syntax; only after schema
// validation, scan string tokens followed by a colon to detect even escaped duplicates.
function parseControl(bytes) {
  const wire = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const parsed = JSON.parse(wire);
  const target = targets.get(parsed?.action);
  if (!target) return null;
  const value = project({ operationId: uuid, action: choice(parsed.action), ...target }, parsed);
  if (!value || Object.keys(parsed).length !== Object.keys(value).length) return null;
  const keys = [...wire.matchAll(/"(?:[^"\\]|\\.)*"([ \t\r\n]*:)?/g)].filter(match => match[1]);
  if (keys.length !== Object.keys(value).length) return null;
  if (value.action === 'view' && (value.event === 'start' && value.playId !== value.operationId ||
      value.durationMs !== null && value.positionMs > value.durationMs)) return null;
  return value;
}

export function mediaInput(rpc, params, bytes) {
  const query = Object.fromEntries(params);
  switch (rpc) {
    case 'rec.catalog': return project({ cursor: nullable(cursor) }, { cursor: query.cursor ?? null });
    case 'rec.artwork': return project({ id: artworkId }, query);
    case 'rec.file': return project({ id: fileId, revision }, query);
    case 'rec.control':
      try { return parseControl(bytes); } catch { return null; }
  }
}

const availability = choice('available', 'private', 'deleted', 'restricted', 'unknown', 'unavailable');
const fileShape = { id: fileId, revision, total: positive, mime: choice('video/mp4') };
const viewShape = { version: uint, viewed: boolean, completed: boolean, positionMs: nullable(uint) };
const rowShapes = new Map([
  ['sync', { state: choice('never', 'refreshing', 'current', 'backoff', 'failed', 'blocked'),
    lastAttemptAt: nullable(time), lastSuccessAt: nullable(time), nextEligibleAt: nullable(time),
    failure: choice(null, 'missing_credentials', 'invalid_credentials', 'expired_credentials', 'rejected_credentials',
      'extractor_missing', 'extraction_failed', 'throttled', 'network', 'pagination'),
    historyEpoch: uint, completeBytes: uint, incompleteBytes: uint }],
  ['job', { id: jobId, videoId, state: choice('queued', 'downloading', 'processing', 'paused', 'completed', 'failed', 'cancelled'),
    bytes: uint, total: nullable(uint), etaSeconds: nullable(uint),
    failure: choice(null, 'unavailable', 'blocked', 'provider_failed', 'invalid_media', 'no_space', 'interrupted'), updatedAt: time }],
  ['history', { id: historyId, videoId, playedAt: time, completed: boolean }],
  ['playlist', { id: playlistId, kind: choice('watch-later', 'liked', 'playlist'), title: nullable(text),
    artworkId: nullable(artworkId), entryCount: uint, downloadedCount: uint, syncState: choice('current', 'stale', 'unconfirmed') }],
  ['video', { id: videoId, title: nullable(text), channel: nullable(text), durationMs: nullable(positive),
    publishedAt: nullable(publication), artworkId: nullable(artworkId), availability, file: nullable(object), view: object }],
  ['entry', { id: entryId, playlistId, ordinal: uint, videoId: nullable(videoId), availability, title: nullable(text) }],
]);
const rowOrder = [...rowShapes.keys()];
const rowKind = row => row.type === 'status' ? row.kind : row.type;
function catalogRow(raw) {
  if (!object(raw)) return null;
  const kind = rowKind(raw);
  const shape = rowShapes.get(kind);
  if (!shape || (raw.type === 'status') !== (rowOrder.indexOf(kind) < 3)) return null;
  const row = project({ type: choice(raw.type), ...(raw.type === 'status' && { kind: choice(kind) }), ...shape }, raw);
  if (!row || kind === 'playlist' && row.downloadedCount > row.entryCount) return null;
  if (kind === 'video') {
    row.view = project(viewShape, row.view);
    if (!row.view) return null;
    if (row.file !== null) {
      row.file = project(fileShape, row.file);
      if (!row.file) return null;
    }
  }
  return row;
}
function inOrder(a, b) {
  const left = rowOrder.indexOf(rowKind(a)), right = rowOrder.indexOf(rowKind(b));
  if (left !== right) return left < right;
  if (b.type === 'entry') return a.playlistId < b.playlistId || a.playlistId === b.playlistId && a.ordinal < b.ordinal;
  return a.id < b.id;
}
function catalogResponse(raw, input) {
  const value = project({ cursor: choice(input.cursor), next: nullable(cursor), rows: Array.isArray }, raw);
  if (!value || value.rows.length > 64 || Buffer.byteLength(JSON.stringify(raw)) > 262144 ||
      value.next !== null && (!value.rows.length || value.next === input.cursor)) return null;
  const rows = value.rows.map(catalogRow);
  if (rows.some(row => !row) || (input.cursor === null ? rows[0]?.kind !== 'sync' : rows.some(row => row.kind === 'sync')) ||
      rows.some((row, i) => i > 0 && !inOrder(rows[i - 1], row))) return null;
  const ids = rows.flatMap(row => row.id === undefined ? [] : [row.id]);
  return new Set(ids).size === ids.length ? { ...value, rows } : null;
}

export function decodeMediaBytes(data, max, exact) {
  if (typeof data !== 'string' || data.length > 4 * Math.ceil(max / 3) ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return null;
  const bytes = Buffer.from(data, 'base64');
  return bytes.length > 0 && bytes.length <= max && (exact === undefined || bytes.length === exact) &&
    bytes.toString('base64') === data ? bytes : null;
}

function controlResponse(raw, input) {
  const value = project({ operationId: choice(input.operationId), action: choice(input.action), id: choice(input.id),
    outcome: choice('accepted', 'unchanged', 'deferred'), jobId: nullable(jobId), viewVersion: nullable(uint),
    historyEpoch: nullable(uint) }, raw);
  if (!value) return null;
  const view = input.action === 'view', epoch = view || ['forget', 'clear'].includes(input.action);
  const job = ['download', 'pause', 'resume', 'cancel', 'retry'].includes(input.action);
  return (value.viewVersion !== null) === view && (value.historyEpoch !== null) === epoch &&
    (job || value.jobId === null) ? value : null;
}

export function mediaResponse(rpc, raw, input) {
  if (rpc === 'rec.catalog') return catalogResponse(raw, input);
  if (rpc === 'rec.control') return controlResponse(raw, input);
  if (rpc === 'rec.artwork') {
    const value = project({ id: choice(input.id), mime: choice('image/jpeg', 'image/png'), data: v => typeof v === 'string' }, raw);
    const bytes = value && decodeMediaBytes(value.data, 262144);
    return bytes ? { bytes, mime: value.mime } : null;
  }
}

export const mediaErrors = new Map(Object.entries({
  invalid_request: 400, unauthorized: 401, forbidden: 403, not_found: 404, method_not_allowed: 405,
  snapshot_expired: 409, operation_conflict: 409, stale_view: 409, stale_revision: 409, invalid_state: 409,
  too_large: 413, unsupported_content_type: 415, invalid_range: 416, bad_module_response: 502, rec_unavailable: 503,
}));

export function mediaFailure(answer) {
  if (object(answer?.result) && Object.hasOwn(answer.result, 'error')) {
    return mediaErrors.has(answer.result.error) ? answer.result.error : 'bad_module_response';
  }
  if (!Object.hasOwn(answer ?? {}, 'result')) {
    if ([503, 504].includes(answer?.status)) return 'rec_unavailable';
    return 'bad_module_response';
  }
  return null;
}
// @relation(RF-SW-MEDIA-NOC-006, scope=range_end)
