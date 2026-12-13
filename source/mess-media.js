const passive = new Map([
  ['image', new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif'])],
  ['video', new Set(['video/mp4', 'video/webm', 'video/ogg'])],
  ['audio', new Set(['audio/mp4', 'audio/mpeg', 'audio/ogg', 'audio/wav', 'audio/webm', 'audio/flac'])],
]);
const limit = 8 * 1024 * 1024;

// @relation(RF-SW-MESS-014, scope=range_start, role=Implementation)
export function messMediaResponse(result, download) {
  if (typeof result?.data !== 'string' || result.data.length > 4 * Math.ceil(limit / 3)) return;
  const bytes = Buffer.from(result.data, 'base64');
  if (bytes.length > limit || bytes.toString('base64') !== result.data) return;
  const mime = typeof result.mime === 'string' ? result.mime.split(';')[0].trim().toLowerCase() : '';
  const inline = !download && passive.get(result.kind === 'sticker' ? 'image' : result.kind)?.has(mime);
  const filename = (typeof result.name === 'string' ? result.name : '').slice(0, 180).toWellFormed()
    .replace(/[\x00-\x1f\x7f/\\]/gu, '_').trim() || 'attachment';
  const encoded = encodeURIComponent(filename).replace(/['()*]/g, ch => `%${ch.charCodeAt(0).toString(16)}`);
  return { bytes, mime: inline ? mime : 'application/octet-stream',
    disposition: inline ? 'inline' : `attachment; filename="attachment"; filename*=UTF-8''${encoded}` };
}
// @relation(RF-SW-MESS-014, scope=range_end)
