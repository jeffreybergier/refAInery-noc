import { messPreviewData } from './mess-preview.js';

const conversationPath = '/api/mess/conversations';
export const messReadQueries = [[conversationPath, ['after']], ['/api/mess/history', ['id', 'from']]];
const matrixRoom = value => typeof value === 'string' && /^![^\s/]{1,500}$/u.test(value);
const cursorOK = value => typeof value === 'string' && value.length > 0 && value.length <= 1024 && !/[\x00-\x1f\x7f]/u.test(value);

export async function readMess(hub, preview, path, params) {
  const list = path === conversationPath;
  const id = params.get('id'), after = params.get('after'), from = params.get('from');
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
