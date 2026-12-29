import { hexID as key } from './document-wire.js';
import { decodeMediaBytes, uint } from './rec-media-wire.js';

// @relation(RF-SW-NOC-POD-001, scope=range_start, role=Implementation)
const chunkFields = ['id', 'ref', 'offset', 'length', 'version'];
export const podcastRoutes = new Map([
  ['/api/rec/audio', { method: 'GET', rpc: 'rec.audio', keys: chunkFields }],
  ['/api/rec/play', { method: 'POST', rpc: 'rec.play', keys: [], intent: 'rec-play' }],
  ['/api/rec/podcast', { method: 'POST', rpc: 'rec.podcast', keys: [], intent: 'rec-podcast' }],
]);
export const podcastMethods = new Set([...podcastRoutes.values()].map(route => route.rpc));
export const podcastStatus = (method, status) => (method === 'rec.podcast'
  ? [400, 403, 404, 409, 503, 504] : [404, 409, 416, 503]).includes(status);

const chunkLimit = 196608, audioLimit = 536870912;
export const podcastReplyLimit = chunk => (chunk ? 4 * Math.ceil(chunkLimit / 3) : 0) + 1024;
const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
const fields = (value, keys) => object(value) && Object.keys(value).length === keys.length &&
  keys.every(key => Object.hasOwn(value, key));
const choice = (...values) => value => values.includes(value);
const bool = value => typeof value === 'boolean';
const optionalKey = value => value === '' || key(value);
export const operationKey = value => typeof value === 'string' && /^[A-Za-z0-9_-]{8,128}$/.test(value);
export const recCursor = value => typeof value === 'string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}:\d{1,15}(:\d{1,15})?$/.test(value);
export const committedCursor = value => recCursor(value) && !value.includes(':', 37);
const decimal = value => typeof value === 'string' && /^(0|[1-9]\d{0,15})$/.test(value) ? Number(value) : NaN;
const mimeOK = choice('audio/mpeg', 'audio/mp3', 'audio/mp4', 'audio/aac', 'audio/ogg', 'audio/opus', 'audio/wav',
  'audio/x-wav', 'audio/flac', 'audio/x-flac', 'audio/x-m4a', 'audio/webm');
const actions = new Map([
  ['checkpoint', { positionMs: uint }], ['complete', {}], ['enqueue', { queueVersion: uint }],
  ['remove', { queueVersion: uint }], ['move', { queueVersion: uint, beforeId: optionalKey }],
]);

function flatJSON(bytes) {
  const wire = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const input = JSON.parse(wire);
  if (!object(input) || Object.values(input).some(v => v !== null && typeof v === 'object')) return null;
  // Count property tokens, not quoted colons inside values. The flat schema
  // makes this sufficient to catch escaped as well as literal duplicate keys.
  const tokens = [...wire.matchAll(/"(?:[^"\\]|\\.)*"([ \t\r\n]*:)?/g)].filter(match => match[1]);
  return tokens.length === Object.keys(input).length ? input : null;
}

export function podcastInput(rpc, params, bytes) {
  let input;
  if (rpc === 'rec.audio') {
    input = Object.fromEntries(params);
    input.offset = decimal(input.offset);
    input.length = decimal(input.length);
  } else {
    try { input = flatJSON(bytes); } catch { return null; }
  }
  if (!key(input?.id)) return null;
  if (rpc === 'rec.podcast') {
    const extra = input.action === 'checkpoint' && Object.hasOwn(input, 'durationMs')
      ? { positionMs: uint, durationMs: n => uint(n) && n > 0 && input.positionMs <= n }
      : actions.get(input.action);
    return extra && operationKey(input.operationId) && fields(input, ['operationId', 'id', 'action', ...Object.keys(extra)]) &&
      Object.entries(extra).every(([name, check]) => check(input[name])) ? input : null;
  }
  if (!key(input.ref) || rpc === 'rec.play' && !operationKey(input.session)) return null;
  if (rpc === 'rec.play' && input.release === true) return fields(input, ['id', 'ref', 'session', 'release']) ? input : null;
  return fields(input, rpc === 'rec.play' ? [...chunkFields, 'session'] : chunkFields) && uint(input.offset) && uint(input.length) &&
    input.length >= 1 && input.length <= chunkLimit && (key(input.version) || input.version === '' && input.offset === 0) ? input : null;
}

export function podcastReceipt(value, input) {
  return fields(value, ['accepted', 'id', 'operationId', 'action', 'cursor', 'queueVersion']) && value.accepted === true &&
    value.operationId === input.operationId && key(value.id) && actions.has(value.action) && committedCursor(value.cursor) &&
    uint(value.queueVersion) && (input.action === undefined || value.action === input.action && value.id === input.id);
}

export function podcastReply(rpc, input, answer) {
  if (answer?.status !== undefined) {
    if (podcastStatus(rpc, answer.status)) return { status: answer.status };
    return { status: 502 };
  }
  const value = answer?.result, bad = { status: 502 };
  if (rpc === 'rec.podcast') return podcastReceipt(value, input) ? { result: value } : bad;
  if (!object(value) || value.id !== input.id || value.ref !== input.ref) return bad;
  if (input.release) return fields(value, ['id', 'ref', 'session', 'released']) && value.session === input.session &&
    value.released === true ? { result: value } : bad;
  if (value.pending === true) return fields(value, ['id', 'ref', 'pending']) ? { result: value } : bad;
  if (!fields(value, ['id', 'ref', 'offset', 'total', 'version', 'mime', 'data']) || value.offset !== input.offset ||
      !uint(value.total) || value.total > audioLimit || value.total <= input.offset || !mimeOK(value.mime) ||
      !key(value.version) || input.version !== '' && value.version !== input.version) return bad;
  const size = Math.min(input.length, value.total - input.offset);
  return decodeMediaBytes(value.data, size, size) ? { result: value } : bad;
}

export const configStatus = choice('setup', 'configured', 'invalid');
const text = (value, limit) => typeof value === 'string' && value.isWellFormed() && !value.includes('\0') &&
  Buffer.byteLength(value) <= limit;
const folderOK = value => fields(value, ['id', 'title', 'parent']) && key(value.id) &&
  text(value.title, 384) && optionalKey(value.parent);
export const foldersOK = value => Array.isArray(value) && value.length <= 384 && value.every(folderOK);
const extensions = {
  config: { newsStatus: configStatus, podcastStatus: configStatus, queueVersion: uint },
  source: { newsActive: bool, newsKnown: bool, podcastActive: bool, podcastKnown: bool,
    podcastTitle: v => text(v, 1024), podcastFolders: foldersOK },
  item: { audioRef: optionalKey, audioMime: v => v === '' || mimeOK(v), audioBytes: uint, durationMs: uint,
    artwork: optionalKey, season: uint, episode: uint, readAt: uint, expiresAt: uint, eligible: bool, positionMs: uint,
    listenedAt: uint, completedAt: uint, queueIndex: uint },
};

export function podcastRowOK(row, legacyFields) {
  const extension = extensions[row.type];
  const keys = Object.keys(extension);
  if (!Object.keys(row).every(key => legacyFields.includes(key) || Object.hasOwn(extension, key))) return false;
  // An older REC can still serve News. Once it advertises part of a podcast
  // row, require the complete typed extension rather than mixing generations.
  if (!keys.some(key => Object.hasOwn(row, key))) return true;
  if (!keys.every(key => extension[key](row[key]))) return false;
  if (row.type === 'source') return row.active === (row.newsActive || row.podcastActive) &&
    (!row.newsActive || row.newsKnown) && (!row.podcastActive || row.podcastKnown);
  if (row.type === 'item') return row.audioRef === '' ? row.audioMime === '' && row.audioBytes === 0 && !row.eligible : row.audioMime !== '';
  const statuses = [row.newsStatus, row.podcastStatus];
  return row.status === (statuses.includes('invalid') ? 'invalid' : statuses.includes('configured') ? 'configured' : 'setup');
}
// @relation(RF-SW-NOC-POD-001, scope=range_end)
