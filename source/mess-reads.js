import { docFormat, selectorsOK } from './document-wire.js';

const conversationPath = '/api/mess/conversations';
export const sendPath = '/api/mess/send';
export const imagePath = '/api/mess/send-image';
export const receiptPath = '/api/mess/read';
export const statusPath = '/api/mess/send-status';
export const mediaPath = '/api/mess/media';
export const packsPath = '/api/mess/line-packs';
export const packMediaPath = `${packsPath}/media`;
const richReads = new Map([[mediaPath, 'mess.media'], ['/api/mess/event', 'mess.event'], ['/api/mess/relations', 'mess.relations']]);
export const messReadQueries = [[conversationPath, ['after']], ['/api/mess/history', ['id', 'from']], [statusPath, ['operationId']],
  [packsPath, ['id', 'pack']], [packMediaPath, ['id', 'pack', 'asset', 'rendition']], [mediaPath, ['id', 'event', 'download', 'part', 'rendition']], ['/api/mess/event', ['id', 'event']], ['/api/mess/relations', ['id', 'event', 'kind', 'from']]];
const matrixRoom = value => typeof value === 'string' && /^![^\s/]{1,500}$/u.test(value);
const cursorOK = value => typeof value === 'string' && value.length > 0 && value.length <= 1024 && !/[\x00-\x1f\x7f]/u.test(value);
const operationOK = value => typeof value === 'string' && /^[0-9]{13}-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value);

export async function markMessRead(hub, message) {
  const { id, event } = message ?? {};
  if (!matrixRoom(id) || !id.isWellFormed() || typeof event !== 'string' || !event.isWellFormed() ||
      !/^\$[^\s/\x00-\x1f\x7f]{1,499}$/u.test(event) || Object.keys(message).length !== 2) return { status: 400 };
  return await hub.callModule?.('mess', 'mess.read', { id, event }) ?? { status: 503 };
}

// @relation(RF-SW-NOC-033, RF-SW-NOC-034, scope=range_start, role=Implementation)
export function imageSender(hub) {
  let active = 0;
  return async (body, authorized) => {
    if (active >= 2) return { status:503 };
    active++;
    try {
      let message;
      try { message = JSON.parse(await body(12 * 1024 * 1024)); }
      catch (error) { return {status:error.status ?? 400}; }
      if (!authorized()) return {status:401};
      const { id, operationId, image } = message ?? {};
      if (!matrixRoom(id) || !id.isWellFormed() || !operationOK(operationId) || typeof image !== 'string' ||
          !image || Object.keys(message).length !== 3) return {status:400};
      const limit = 8 * 1024 * 1024;
      if (image.length > Math.ceil(limit / 3) * 4) return {status:413};
      const data = Buffer.from(image,'base64');
      if (data.length > limit) return {status:413};
      if (data.toString('base64') !== image) return {status:400};
      return await hub.callModule?.('mess','mess.sendImage',{ id, operationId, image }) ?? {status:503};
    } finally { active--; }
  };
}
// @relation(RF-SW-NOC-033, RF-SW-NOC-034, scope=range_end)

export async function sendMess(hub, message) {
  if (Object.hasOwn(message ?? {}, 'image')) return {status:400};
  const { id, text, operationId, provider, account, artwork } = message ?? {};
  if (!matrixRoom(id) || !operationOK(operationId) || typeof text !== 'string' || (!text.trim() && artwork === undefined) ||
      (artwork !== undefined && (!Array.isArray(artwork) || !artwork.length || artwork.length > 16)) ||
      !text.isWellFormed() || Buffer.byteLength(text) > 3000 ||
      ![provider, account].every(key => typeof key === 'string' && key.length > 0 && key.length <= 256)) return { status: 400 };
  return await hub.callModule?.('mess', 'mess.send', { id, text, operationId, provider, account, ...(artwork !== undefined && { artwork }) }) ?? { status: 503 };
}

export async function packMess(hub, action, { id, pack, asset } = {}, rendition) {
  const account = typeof id === 'string' && /^line-[a-f0-9]{64}$/u.test(id);
  if ((!matrixRoom(id) && (!account || action === 'import')) || (action !== 'list' && (typeof pack !== 'string' ||
      !/^(?:sticker-[0-9]{1,20}|emoji-[a-zA-Z0-9]{1,64})$/u.test(pack))) ||
      (action === 'media' && (typeof asset !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/u.test(asset)))) return { status: 400 };
  return await hub.callModule?.('mess', 'mess.packs', { action, id, pack, asset, ...(rendition && { rendition }) }) ?? { status: 503 };
}

export async function readMess(hub, path, params) {
  const rendition = params.get('rendition');
  if (rendition !== null && (rendition !== 'helm-v1' || params.has('download') ||
      (path !== mediaPath && path !== packMediaPath))) return { status: 400 };
  if (path === packsPath || path === packMediaPath) {
    const pack = params.get('pack');
    return packMess(hub, path === packMediaPath ? 'media' : pack === null ? 'list' : 'assets',
      { id: params.get('id'), pack, asset: params.get('asset') }, rendition);
  }
  if (path === statusPath) {
    const operationId = params.get('operationId');
    if (!operationOK(operationId)) return { status: 400 };
    return await hub.callModule?.('mess', 'mess.sendStatus', { operationId }) ?? { status: 503 };
  }
  const list = path === conversationPath;
  const id = params.get('id'), after = params.get('after'), from = params.get('from');
  const rich = richReads.get(path);
  // @relation(RF-SW-DOC-006, scope=range_start, role=Implementation)
  if (params.get('format') === docFormat) {
    const input = Object.fromEntries(params);
    if (!selectorsOK(path,input)) return {status:400};
    // Owner IDs are opaque outside Matrix. MESS decides which adapter owns
    // them and rechecks its grants; NOC never routes to a provider directly.
    if (input.part !== undefined) input.part = Number(input.part);
    return await hub.callModule?.('mess', rich ?? 'mess.history', input) ?? {status:503};
  }
  // @relation(RF-SW-DOC-006, scope=range_end)
  if (rich) {
    const event = params.get('event'), kind = params.get('kind'), part = params.get('part');
    if (!matrixRoom(id) || !/^\$[^\s/\x00-\x1f\x7f]{1,499}$/u.test(event ?? '') || (from !== null && !cursorOK(from)) ||
        (rich === 'mess.relations' && !['thread', 'reactions'].includes(kind)) ||
        (part !== null && (!/^(0|[1-9]\d?)$/u.test(part) || Number(part) >= 64)) ||
        (params.has('download') && params.get('download') !== '1')) return { status: 400 };
    return await hub.callModule?.('mess', rich, { id, event, ...(kind ? { kind } : {}), ...(from ? { from } : {}),
      ...(rendition && { rendition }), ...(part !== null ? { part: Number(part) } : {}) }) ?? { status: 503 };
  }
  if (list ? after !== null && !matrixRoom(after) : !matrixRoom(id) || (from !== null && !cursorOK(from))) return { status: 400 };
  return await hub.callModule?.('mess', list ? 'mess.conversations' : 'mess.history',
    list ? (after ? { after } : {}) : { id, ...(from ? { from } : {}) }) ?? { status: 503 };
}
