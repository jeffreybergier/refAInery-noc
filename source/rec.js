// @relation(RF-SW-REC-007, scope=range_start, role=Implementation)
export const recQueries = new Map([
  ['/api/rec/sync',['cursor']], ['/api/rec/item',['id']], ['/api/rec/bodies',['refs']],
  ['/api/rec/media',['id','asset']], ['/api/rec/receipt',['operationId']],
]);
const key = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const op = v => typeof v === 'string' && /^[\w-]{8,128}$/.test(v);
const cursor = v => typeof v === 'string' && /^[\da-f-]{36}:\d{1,15}(:\d{1,15})?$/.test(v);

export async function recRequest(hub, path, input) {
  const method = path.slice('/api/'.length).replace('/','.');
  const invalid = { status: 400 };
  if (!input || typeof input !== 'object' || Array.isArray(input)) return invalid;
  switch (method) {
    case 'rec.sync': if (input.cursor !== undefined && !cursor(input.cursor)) return invalid; break;
    case 'rec.bodies': {
      const refs = input.refs?.split(',');
      if (!refs || refs.length > 16 || !refs.every(key)) return invalid;
      input = { refs }; break;
    }
    case 'rec.media': if (!key(input.id) || !key(input.asset)) return invalid; break;
    case 'rec.item': if (!key(input.id)) return invalid; break;
    case 'rec.receipt': if (!op(input.operationId)) return invalid; break;
    case 'rec.read': {
      const size = Object.keys(input).length;
      if (!op(input.operationId) || typeof input.read !== 'boolean' ||
        !(size === 3 && key(input.id) || size === 4 && key(input.scope) && cursor(input.cursor) && input.read)) return invalid;
      break;
    }
    default: return invalid;
  }
  if (hub.moduleConfigured?.('rec') === false) return { status: 404 };
  const answer = await hub.callModule?.('rec', method, input) ?? { status: 503 };
  const value = answer.result;
  if (!value) return { status: answer.status ?? 502 };
  if (method === 'rec.read' || method === 'rec.receipt') {
    if (value.accepted !== true || value.operationId !== input.operationId || !key(value.id) ||
      typeof value.read !== 'boolean' || typeof value.cursor !== 'string' ||
      method === 'rec.read' && (value.id !== (input.id ?? input.scope) || value.read !== input.read)) return { status: 502 };
  }
  if (method === 'rec.media') {
    if (!['image/png','image/jpeg'].includes(value.mime) || typeof value.data !== 'string' ||
        value.data.length > 2796204 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value.data)) return { status: 502 };
    const bytes = Buffer.from(value.data,'base64');
    if (bytes.length > 2097152 || bytes.toString('base64') !== value.data) return { status: 502 };
    return { result: bytes, mime: value.mime };
  }
  return answer;
}
// @relation(RF-SW-REC-007, scope=range_end)
