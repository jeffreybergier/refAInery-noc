import { messPreviewData } from './mess-preview.js';

const conversationPath = '/api/mess/conversations';
export const sendPath = '/api/mess/send';
export const receiptPath = '/api/mess/read';
export const statusPath = '/api/mess/send-status';
export const mediaPath = '/api/mess/media';
export const packsPath = '/api/mess/line-packs';
export const packMediaPath = `${packsPath}/media`;
const richReads = new Map([[mediaPath, 'mess.media'], ['/api/mess/event', 'mess.event'], ['/api/mess/relations', 'mess.relations']]);
export const messReadQueries = [[conversationPath, ['after']], ['/api/mess/history', ['id', 'from']], [statusPath, ['operationId']],
  [packsPath, ['id', 'pack']], [packMediaPath, ['id', 'pack', 'asset']], [mediaPath, ['id', 'event', 'download', 'part']], ['/api/mess/event', ['id', 'event']], ['/api/mess/relations', ['id', 'event', 'kind', 'from']]];
const matrixRoom = value => typeof value === 'string' && /^![^\s/]{1,500}$/u.test(value);
const cursorOK = value => typeof value === 'string' && value.length > 0 && value.length <= 1024 && !/[\x00-\x1f\x7f]/u.test(value);
const operationOK = value => typeof value === 'string' && /^[0-9]{13}-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value);

export async function markMessRead(hub, preview, message) {
  if (preview) return { status: 403 };
  const { id, event } = message ?? {};
  if (!matrixRoom(id) || !id.isWellFormed() || typeof event !== 'string' || !event.isWellFormed() ||
      !/^\$[^\s/\x00-\x1f\x7f]{1,499}$/u.test(event) || Object.keys(message).length !== 2) return { status: 400 };
  return await hub.callModule?.('mess', 'mess.read', { id, event }) ?? { status: 503 };
}

export async function sendMess(hub, preview, message) {
  if (preview) return { status: 403 };
  const { id, text, operationId, provider, account, artwork } = message ?? {};
  if (!matrixRoom(id) || !operationOK(operationId) || typeof text !== 'string' || (!text.trim() && artwork === undefined) ||
      (artwork !== undefined && (!Array.isArray(artwork) || !artwork.length || artwork.length > 16)) ||
      !text.isWellFormed() || Buffer.byteLength(text) > 3000 ||
      ![provider, account].every(key => typeof key === 'string' && key.length > 0 && key.length <= 256)) return { status: 400 };
  return await hub.callModule?.('mess', 'mess.send', { id, text, operationId, provider, account, ...(artwork !== undefined && { artwork }) }) ?? { status: 503 };
}

export async function packMess(hub, preview, action, { id, pack, asset } = {}) {
  if (preview) return { status: 403 };
  if (!matrixRoom(id) || (action !== 'list' && (typeof pack !== 'string' ||
      !/^(?:sticker-[0-9]{1,20}|emoji-[a-zA-Z0-9]{1,64})$/u.test(pack))) ||
      (action === 'media' && (typeof asset !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/u.test(asset)))) return { status: 400 };
  return await hub.callModule?.('mess', 'mess.packs', { action, id, pack, asset }) ?? { status: 503 };
}

export async function readMess(hub, preview, path, params) {
  if (path === packsPath || path === packMediaPath) {
    const pack = params.get('pack');
    return packMess(hub, preview, path === packMediaPath ? 'media' : pack === null ? 'list' : 'assets',
      { id: params.get('id'), pack, asset: params.get('asset') });
  }
  if (path === statusPath) {
    if (preview) return { status: 403 };
    const operationId = params.get('operationId');
    if (!operationOK(operationId)) return { status: 400 };
    return await hub.callModule?.('mess', 'mess.sendStatus', { operationId }) ?? { status: 503 };
  }
  const list = path === conversationPath;
  const id = params.get('id'), after = params.get('after'), from = params.get('from');
  const rich = richReads.get(path);
  if (rich) {
    if (preview) return { status: 404 };
    const event = params.get('event'), kind = params.get('kind'), part = params.get('part');
    if (!matrixRoom(id) || !/^\$[^\s/\x00-\x1f\x7f]{1,499}$/u.test(event ?? '') || (from !== null && !cursorOK(from)) ||
        (rich === 'mess.relations' && !['thread', 'reactions'].includes(kind)) ||
        (part !== null && (!/^(0|[1-9]\d?)$/u.test(part) || Number(part) >= 64)) ||
        (params.has('download') && params.get('download') !== '1')) return { status: 400 };
    return await hub.callModule?.('mess', rich, { id, event, ...(kind ? { kind } : {}), ...(from ? { from } : {}),
      ...(part !== null ? { part: Number(part) } : {}) }) ?? { status: 503 };
  }
  if (preview) {
    const rows = messPreviewData.conversations;
    if (list) return { result: { preview: true, next: null, conversations: rows.map(({ id: key, title, service }) =>
      ({ id: key, title, provider: service.split(' · ')[0].toLowerCase(), kind: service.split(' · ')[1], account: 'sample' })) } };
    const chat = rows.find(row => row.id === id);
    return chat ? { result: { messages: chat.messages.map((message, index) => ({ ...message, id: `sample-${index}` })),
      next: null, coverage: 'sample' } } : { status: 404 };
  }
  if (list ? after !== null && !matrixRoom(after) : !matrixRoom(id) || (from !== null && !cursorOK(from))) return { status: 400 };
  return await hub.callModule?.('mess', list ? 'mess.conversations' : 'mess.history',
    list ? (after ? { after } : {}) : { id, ...(from ? { from } : {}) }) ?? { status: 503 };
}
