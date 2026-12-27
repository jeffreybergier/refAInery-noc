// @relation(RF-SW-REC-007, scope=range_start, role=Implementation)
export const recQueries = new Map([
  ['/api/rec/sync',['cursor']], ['/api/rec/item',['id']], ['/api/rec/bodies',['refs']],
  ['/api/rec/media',['id','asset']], ['/api/rec/receipt',['operationId']],
]);
const key = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const op = v => typeof v === 'string' && /^[\w-]{8,128}$/.test(v);
const cursor = v => typeof v === 'string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}:\d{1,15}(:\d{1,15})?$/.test(v);
const committed = v => cursor(v) && !v.includes(':',37);
const text = (v,n) => typeof v==='string' && !v.includes('\0') && Buffer.byteLength(v)<=n;
function validRow(row) {
  if (row?.type==='config') return row.id==='config' && ['setup','configured','invalid'].includes(row.status);
  if (!key(row?.id) || !text(row.title,1024)) return false;
  if (row.type==='source') return typeof row.active==='boolean' && typeof row.failed==='boolean' &&
    Number.isSafeInteger(row.success) && Array.isArray(row.folders) && row.folders.length<=384 &&
    row.folders.every(f=>key(f?.id) && text(f.title,384) && (f.parent==='' || key(f.parent)));
  return row.type==='item' && key(row.source) && key(row.ref) && typeof row.read==='boolean' &&
    Number.isSafeInteger(row.published) && Number.isSafeInteger(row.received) && text(row.url,2048) &&
    text(row.summary,720) && text(row.author,384) && ['link','full','summary'].includes(row.kind) &&
    !('body' in row || 'images' in row);
}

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
        !(size === 3 && key(input.id) || size === 4 && key(input.scope) && committed(input.cursor) && input.read)) return invalid;
      break;
    }
    default: return invalid;
  }
  // Only a registered REC may say an operation is absent. A 404 on a
  // receipt permits replay, whereas a missing module must pause dispatch.
  if (hub.moduleConfigured?.('rec') === false) return { status: method==='rec.sync' ? 404 : 503 };
  const answer = await hub.callModule?.('rec', method, input) ?? { status: 503 };
  if (method==='rec.read' && answer.status===404) return { status: 409 };
  const value = answer.result;
  if (!value) return { status: answer.status >= 400 && answer.status < 600 ? answer.status : 502 };
  if (method === 'rec.sync' && (!cursor(value.cursor) || typeof value.snapshot!=='boolean' ||
    typeof value.reset!=='boolean' || typeof value.more!=='boolean' || (value.reset && !value.snapshot) ||
    committed(value.cursor)===!!(value.snapshot && value.more) || !Array.isArray(value.rows) ||
    value.rows.length>100 || !value.rows.every(validRow) || (value.more && !value.rows.length))) return { status: 502 };
  if (method === 'rec.item' && (value.id!==input.id || value.type!=='item' || !validRow(value))) return { status: 502 };
  if (method === 'rec.bodies' && (!Array.isArray(value.bodies) || !value.bodies.length ||
    value.bodies.length>input.refs.length || !value.bodies.every((b,i)=>b?.ref===input.refs[i] && text(b.body,262144)))) return { status: 502 };
  if (method === 'rec.read' || method === 'rec.receipt') {
    if (value.accepted !== true || value.operationId !== input.operationId || !key(value.id) ||
      typeof value.read !== 'boolean' || !committed(value.cursor) ||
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
