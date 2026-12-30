import { docFormat, documentResponse, hexID as key } from './document-wire.js';
import { committedCursor as committed, configStatus, foldersOK, operationKey as op, podcastReceipt,
  podcastRowOK, recCursor as cursor } from './rec-podcast-wire.js';

// @relation(RF-SW-REC-007, scope=range_start, role=Implementation)
export const recQueries = new Map([
  ['/api/rec/storage',[]], ['/api/rec/sync',['cursor']], ['/api/rec/item',['id']], ['/api/rec/bodies',['refs']],
  ['/api/rec/media',['id','asset']], ['/api/rec/receipt',['operationId']],
]);
const collection = v => key(v) || ['news-all','podcast-all','podcast-progress'].includes(v);
const text = (v,n) => typeof v==='string' && !v.includes('\0') && Buffer.byteLength(v)<=n;
// @relation(RF-SW-NOC-POD-001, scope=range_start, role=Implementation)
const configFields = ['type','id','status'];
const sourceFields = ['type','id','title','active','failed','success','folders'];
const itemFields = ['type','id','title','source','ref','read','published','received','url','summary','author','kind'];
const documentItemFields = [...itemFields,'document'];
const syncFields = ['cursor','snapshot','reset','more','rows'];
function validRow(row, v1) {
  if (row?.type==='config') return row.id==='config' && configStatus(row.status) && podcastRowOK(row,configFields);
  if (!key(row?.id) || !text(row.title,1024)) return false;
  if (row.type==='source') return typeof row.active==='boolean' && typeof row.failed==='boolean' &&
    Number.isSafeInteger(row.success) && foldersOK(row.folders) && podcastRowOK(row,sourceFields);
  return row.type==='item' && key(row.source) && key(row.ref) && typeof row.read==='boolean' &&
    Number.isSafeInteger(row.published) && Number.isSafeInteger(row.received) && text(row.url,2048) &&
    text(row.summary,720) && text(row.author,384) && ['link','full','summary'].includes(row.kind) &&
    podcastRowOK(row,v1 ? documentItemFields : itemFields);
}
// @relation(RF-SW-NOC-POD-001, scope=range_end)

export async function recRequest(hub, path, input, authorized = () => true) {
  const method = path.slice('/api/'.length).replace('/','.');
  const invalid = { status: 400 };
  if (!input || typeof input !== 'object' || Array.isArray(input)) return invalid;
  const v1 = input.format === docFormat;
  switch (method) {
    case 'rec.sync': if (input.cursor !== undefined && !cursor(input.cursor)) return invalid; break;
    case 'rec.bodies': {
      const refs = input.refs?.split(',');
      if (!refs || refs.length > 16 || !refs.every(key)) return invalid;
      input = v1 ? { ...input, refs } : { refs }; break;
    }
    case 'rec.media': if (!key(input.id) || !key(input.asset)) return invalid; break;
    case 'rec.item': if (!key(input.id)) return invalid; break;
    case 'rec.receipt': if (!op(input.operationId)) return invalid; break;
    case 'rec.storage': if (Object.keys(input).length) return invalid; break;
    case 'rec.purge':
      if (Object.keys(input).length!==2 || !['podcasts','youtube'].includes(input.category) || !key(input.basis)) return invalid;
      break;
    case 'rec.read': {
      const size = Object.keys(input).length;
      if (!op(input.operationId) || typeof input.read !== 'boolean' ||
        !(size === 3 && key(input.id) || size === 4 && collection(input.scope) && committed(input.cursor))) return invalid;
      break;
    }
    default: return invalid;
  }
  // Only a registered REC may say an operation is absent. A 404 on a
  // receipt permits replay, whereas a missing module must pause dispatch.
  if (hub.moduleConfigured?.('rec') === false) return { status: method==='rec.sync' ? 404 : 503 };
  if (method === 'rec.media' && input.ref !== undefined) {
    const status = await mediaScope(hub,input,authorized);
    if (status) return { status };
  }
  const answer = await hub.callModule?.('rec', method, input) ?? { status: 503 };
  if (method==='rec.read' && answer.status===404) return { status: 409 };
  const value = answer.result;
  if (!value) return { status: answer.status >= 400 && answer.status < 600 ? answer.status : 502 };
  if (method === 'rec.sync' && (!cursor(value.cursor) || typeof value.snapshot!=='boolean' ||
    typeof value.reset!=='boolean' || typeof value.more!=='boolean' || (value.reset && !value.snapshot) ||
    committed(value.cursor)===!!(value.snapshot && value.more) || !Array.isArray(value.rows) ||
    value.rows.length>100 || !value.rows.every(row => validRow(row,v1)) || (value.more && !value.rows.length) ||
    !Object.keys(value).every(key => syncFields.includes(key)) ||
    (!v1 && Buffer.byteLength(JSON.stringify(value)) > 1024 * 1024))) return { status: 502 };
  if (method === 'rec.storage' || method === 'rec.purge') {
    const {news,podcasts,youtube,audioBasis,videoBasis}=value;
    if (![news,podcasts,youtube].every(n=>Number.isSafeInteger(n) && n>=0) || !key(audioBasis) || !key(videoBasis))
      return {status:502};
    return {result:{news,podcasts,youtube,audioBasis,videoBasis}};
  }
  if (method === 'rec.item' && (value.id!==input.id || value.type!=='item' || !validRow(value))) return { status: 502 };
  if (method === 'rec.bodies' && !v1 && (!Array.isArray(value.bodies) || !value.bodies.length ||
    value.bodies.length>input.refs.length || !value.bodies.every((b,i)=>b?.ref===input.refs[i] && text(b.body,262144)))) return { status: 502 };
  // @relation(RF-SW-NOC-POD-001, scope=line, role=Implementation)
  if (method === 'rec.receipt' && (Object.hasOwn(value,'action') || Object.hasOwn(value,'queueVersion'))) {
    if (!podcastReceipt(value,input)) return { status: 502 };
  } else if (method === 'rec.read' || method === 'rec.receipt') {
    if (value.accepted !== true || value.operationId !== input.operationId || !collection(value.id) ||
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

// @relation(RF-SW-DOC-006, RF-SW-REC-DOC-002, scope=range_start, role=Implementation)
async function mediaScope(hub, {id,ref,asset}, authorized) {
  const item = await recRequest(hub,'/api/rec/item',{id});
  if (!authorized()) return 401;
  if (item.status) return item.status;
  if (item.result.ref !== ref) return 404;
  // Old REC peers ignore ref on media. Require a V1 declaration before
  // attempting a proxy request. The current producer verifies membership
  // again at the binary route, including changes during the download.
  const path = '/api/rec/bodies';
  const body = await recRequest(hub,path,{refs:ref,format:docFormat});
  if (!authorized()) return 401;
  if (body.status) return body.status;
  const {status} = documentResponse(path,body.result,{refs:ref});
  return status ?? (body.result.bodies[0].document.assets?.includes(asset) ? undefined : 404);
}
// @relation(RF-SW-DOC-006, RF-SW-REC-DOC-002, scope=range_end)
