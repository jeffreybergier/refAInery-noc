export const docFormat = 'doc-v1';
const profile = 'rf-md-1';
const documentLimit = 2 * 1024 * 1024, pageLimit = 64 * 1024, jsonLimit = 1024 * 1024;
const uint = (value, max) => Number.isSafeInteger(value) && value >= 0 && value <= max;
export const hexID = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const decimal = (value, max) => typeof value === 'string' && /^(0|[1-9]\d{0,8})$/u.test(value) && uint(Number(value), max);
const opaque = (value, max = 512) => typeof value === 'string' && value.length > 0 && value.length <= max &&
  value.isWellFormed() && !/[\x00-\x1f\x7f]/u.test(value);
const matrixEvent = value => /^\$[^\s/\x00-\x1f\x7f]{1,499}$/u.test(value);
const scopeKeys = ['revision','offset'];
const floorLocator = ['line','card','piece'];
// FLOOR transcript cursor, not NOC's /api/sync SSE cursor.
const floorCursor = /^\d{1,12}\.\d{1,9}\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/u;
const mailBase = '/api/mess/mail/';
export const documentQueries = new Map([
  ['/api/rec/sync',['format']], ['/api/rec/bodies',['format',...scopeKeys]], ['/api/rec/media',['format','ref']],
  [mailBase+'read',['format']], [mailBase+'thread',['format']], [mailBase+'sync',['format']], [mailBase+'content',['revision']],
  ['/api/mess/history',['format']], ['/api/mess/event',['format','part',...scopeKeys]], ['/api/mess/relations',['format']],
  ['detail',[...floorLocator,'revision']],
]);
const optional = (value, test) => value === undefined || test(value);
const paired = ({ revision, offset }) => revision === undefined ? offset === undefined : hexID(revision) && decimal(offset,documentLimit);
const list = (value, unique = false) => {
  if (typeof value !== 'string') return false;
  const refs = value.split(',');
  return refs.length <= 16 && refs.every(hexID) && (!unique || refs.length === new Set(refs).size);
};
const chatOwner = (id, event) => opaque(id,501) && (!id.startsWith('!') || /^![^\s/]{1,500}$/u.test(id)) &&
  (event === undefined || opaque(event,500) && (!id.startsWith('!') || matrixEvent(event)));

// @relation(RF-SW-DOC-006, RF-SW-DOC-007, scope=range_start, role=Implementation)
// Legacy routes keep their existing validators. Never treat a new locator as
// a hint on a legacy read: an older peer might ignore the extra fields.
export function selectorsOK(route, p) {
  const v1 = p.format === docFormat;
  if (route === '/api/rec/media') return optional(p.format, f => f === docFormat) &&
    (p.ref === undefined ? !v1 : hexID(p.ref));
  if (!v1) {
    if (route === mailBase+'content') return p.format === 'text' && /^\d{1,8}$/u.test(p.offset ?? '') && p.revision === undefined;
    if (route === 'detail') return optional(p.format, f => f === 'text') && ![...floorLocator,'revision'].some(k => p[k] !== undefined);
    return p.format === undefined && !['part',...scopeKeys].some(k => p[k] !== undefined);
  }
  switch (route) {
    case '/api/rec/sync': return true; // REC's cursor validator also applies to V1.
    case '/api/rec/bodies': return list(p.refs) && paired(p) && (p.revision === undefined || !p.refs.includes(','));
    case mailBase+'sync': return ['since','page','bodies'].filter(k => p[k] !== undefined).length <= 1 &&
      optional(p.since,hexID) && optional(p.page,hexID) && optional(p.bodies, v => list(v,true));
    case mailBase+'thread': return opaque(p.account) && opaque(p.id);
    case mailBase+'read': return opaque(p.account) && opaque(p.mailbox) && opaque(p.id);
    case mailBase+'content': return opaque(p.account) && opaque(p.mailbox) && opaque(p.id) && paired(p);
    case '/api/mess/history': return chatOwner(p.id) && optional(p.from, v => opaque(v,1024));
    case '/api/mess/relations': return p.event !== undefined && chatOwner(p.id,p.event) &&
      ['thread','reactions'].includes(p.kind) && optional(p.from, v => opaque(v,1024));
    case '/api/mess/event': return p.event !== undefined && chatOwner(p.id,p.event) && paired(p) && optional(p.part, v => decimal(v,63));
    case 'detail': {
      if (!optional(p.tip, v => /^[1-9]\d{0,8}$/u.test(v)) || !optional(p.tier, v => /^[1-4]$/u.test(v)) ||
          !optional(p.order, v => v === 'asc' || v === 'desc') || ![p.errors,p.usage].every(v => optional(v, s => /^[01]$/u.test(s)))) return false;
      if ([...floorLocator,'revision'].some(k => p[k] !== undefined)) return p.after === undefined && p.revision !== undefined &&
        paired(p) && /^[1-9]\d{0,8}$/u.test(p.line ?? '') && [p.card,p.piece].every(v => decimal(v,999999999));
      return optional(p.offset, v => /^\d{1,9}$/u.test(v)) &&
        (p.after === undefined || p.offset === undefined && floorCursor.test(p.after));
    }
    default: return false;
  }
}
// @relation(RF-SW-DOC-006, RF-SW-DOC-007, scope=range_end)

const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
const fields = (value, allowed) => Object.keys(value).every(key => allowed.includes(key));
const pageFields = ['offset','nextOffset','markdown'];
const descriptorFields = ['profile','state','bytes','revision','assets'];

// @relation(RF-SW-DOC-007, scope=range_start, role=Implementation)
export function documentOK(doc, owner) {
  if (!object(doc) || doc.profile !== profile) return false;
  if (doc.state !== 'ready') return fields(doc,['profile','state']) &&
    (['pending','unavailable','oversized'].includes(doc.state) || owner === 'mail' && doc.state === 'attachment-only');
  if (!hexID(doc.revision) || !uint(doc.bytes,documentLimit) || !Array.isArray(doc.assets) ||
      (owner === 'rec' ? !doc.assets.every((id,i) => hexID(id) && (!i || doc.assets[i-1] < id)) : doc.assets.length !== 0)) return false;
  if (!pageFields.some(key => Object.hasOwn(doc,key))) return fields(doc,descriptorFields);
  if (!fields(doc,[...descriptorFields,...pageFields]) || !uint(doc.offset, doc.bytes) || typeof doc.markdown !== 'string' ||
      doc.markdown.length > pageLimit || !doc.markdown.isWellFormed() || /[\0\r]/u.test(doc.markdown)) return false;
  const bytes = Buffer.byteLength(doc.markdown), end = doc.offset + bytes;
  return bytes <= pageLimit && end <= doc.bytes &&
    (end === doc.bytes ? doc.nextOffset === null : bytes > 0 && end === doc.nextOffset);
}
// @relation(RF-SW-DOC-007, scope=range_end)

const rowsOK = (rows, test, max = Infinity) => Array.isArray(rows) && rows.length <= max && rows.every(test);
const initialDoc = (doc, owner) => documentOK(doc,owner) && (doc.offset === undefined || doc.offset === 0);
const mailSlot = slot => object(slot) && !['text','body','markdown'].some(key => Object.hasOwn(slot,key)) && initialDoc(slot.document,'mail');
const chatSlot = slot => object(slot) && initialDoc(slot.document) && !Object.hasOwn(slot,'body') &&
  (slot.parts === undefined || rowsOK(slot.parts, part => object(part) && !Object.hasOwn(part,'text') &&
    (Object.hasOwn(part,'document') ? initialDoc(part.document) : typeof part.emoji === 'string' && typeof part.available === 'boolean'),64));
const floorSlot = slot => object(slot) && (slot.format === 'document' && fields(slot,['format','document']) && initialDoc(slot.document) ||
  slot.format === 'image' && !['data','bytes','src','url','html','document'].some(key => Object.hasOwn(slot,key)));
const exactRefs = (rows, refs, test) => rowsOK(rows,test,refs.length) && rows.length === refs.length && rows.every((r,i) => r.ref === refs[i]);
const htmlAlternative = key => ['html','hashtml','htmlonly','formatted_body'].includes(key.toLowerCase());

// @relation(RF-SW-MAIL-DOC-001, scope=line, role=Implementation)
export const withoutMailHTML = (key,value) => htmlAlternative(key) ? undefined : value;

function initialResult(route, result, p) {
  switch (route) {
    case '/api/rec/sync': return rowsOK(result.rows, row => object(row) && (row.type !== 'item' ||
      !Object.hasOwn(row,'body') && initialDoc(row.document,'rec')),100);
    case '/api/rec/bodies': return exactRefs(result.bodies,p.refs.split(','), r => object(r) && fields(r,['ref','document']) && initialDoc(r.document,'rec'));
    case mailBase+'read': return result.id === p.id && mailSlot(result);
    case mailBase+'thread': return rowsOK(result.messages, r => mailSlot(r) && (r.document.state === 'unavailable' ||
      opaque(r.id) && opaque(r.mailbox)),100);
    case mailBase+'sync':
      if (p.bodies !== undefined) return exactRefs(result.bodies,p.bodies.split(','), r => mailSlot(r) && fields(r,['ref','document']));
      if (p.page !== undefined) return rowsOK(result.messages, r => object(r) && !Object.hasOwn(r,'body') && !Object.hasOwn(r,'text'),100);
      return result.unchanged === true || result.profile === profile && Array.isArray(result.accounts) && hexID(result.revision);
    case '/api/mess/history': return rowsOK(result.messages,chatSlot,30) && (result.document === undefined || documentOK(result.document));
    case '/api/mess/relations': return rowsOK(result.items,p.kind === 'reactions' ? r => object(r) && !Object.hasOwn(r,'document') &&
      typeof r.key === 'string' : chatSlot,30) && (result.document === undefined || documentOK(result.document));
    case '/api/mess/event': return chatSlot(result) && (result.event !== undefined ? result.event === p.event && result.id === p.id :
      result.id !== undefined ? result.id === p.event : fields(result,['document']));
    case 'detail': return rowsOK(result.entries, r => object(r) && rowsOK(r.body,floorSlot));
    default: return false;
  }
}

// @relation(RF-SW-DOC-006, RF-SW-DOC-007, scope=range_start, role=Implementation)
export function documentResponse(route, result, p) {
  const bad = {status:502};
  if (!object(result)) return bad;
  let hasAlternative = false;
  const mail = route.startsWith(mailBase);
  const json = JSON.stringify(result, (key,value) => {
    if (htmlAlternative(key)) hasAlternative = true;
    return value;
  });
  if (hasAlternative || Buffer.byteLength(json) > jsonLimit) return bad;

  // On-demand responses must contain the requested page, not a descriptor
  // masquerading as progress. Offset continuity between requests is the
  // reader's job; the peer validates that the requested start is a scalar.
  const rec = route === '/api/rec/bodies';
  if (p.revision !== undefined && rec && !exactRefs(result.bodies,p.refs.split(','),
      r => object(r) && fields(r,['ref','document']))) return bad;
  const single = route === mailBase+'content' || route === '/api/mess/event' && (p.part !== undefined || p.revision !== undefined) ||
    route === 'detail' && p.revision !== undefined;
  if (single || p.revision !== undefined) {
    if (single && !fields(result,['document'])) return bad;
    const doc = rec ? result.bodies[0].document : result.document;
    if (!documentOK(doc,rec ? 'rec' : mail ? 'mail' : undefined)) return bad;
    if (p.revision !== undefined && p.revision !== doc.revision) return {status:409};
    if (doc.state === 'ready' && doc.offset !== Number(p.offset ?? 0)) return bad;
  } else if (!initialResult(route,result,p)) return bad;
  return {json};
}
// @relation(RF-SW-DOC-006, RF-SW-DOC-007, scope=range_end)
