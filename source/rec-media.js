import { once } from 'node:events';
import { decodeMediaBytes, mediaErrors, mediaFailure, mediaInput, mediaResponse, positive, uint } from './rec-media-wire.js';

const chunkSize = 65536;
// Four streaming responses plus one retiring pull and two metadata/control
// calls use at most seven of REC's eight peer dispatch slots.
export const mediaCapacity = Object.freeze({ downloads: 4, retiringPulls: 1, other: 2 });
const badResponse = () => ({ error: 'bad_module_response' });
const invalidRange = total => ({ error: 'invalid_range', total });
const etag = revision => `"${revision}"`;

// @relation(RF-SW-MEDIA-NOC-004, scope=range_start, role=Implementation)
function closedRange(values) {
  if (values?.length !== 1) return null;
  const match = /^bytes=(\d+)-(\d+)$/.exec(values[0]);
  if (!match) return null;
  const [start, end] = match.slice(1).map(Number);
  return uint(start) && uint(end) && start <= end ? { start, end } : null;
}
// @relation(RF-SW-MEDIA-NOC-004, scope=range_end)

// @relation(RF-SW-MEDIA-NOC-005, scope=range_start, role=Implementation)
export function abortable(signal, run) {
  signal.throwIfAborted();
  let cancelled;
  return new Promise((resolve, reject) => {
    cancelled = () => reject(signal.reason);
    signal.addEventListener('abort', cancelled, { once: true });
    Promise.resolve().then(() => { signal.throwIfAborted(); return run(); }).then(resolve, reject);
  }).finally(() => signal.removeEventListener('abort', cancelled));
}
// @relation(RF-SW-MEDIA-NOC-005, scope=range_end)

// @relation(RF-SW-MEDIA-NOC-003, RF-SW-MEDIA-NOC-004, scope=range_start, role=Implementation)
function checkPull(answer, request, total) {
  const error = mediaFailure(answer);
  const value = answer?.result;
  if (error === 'invalid_range') {
    return positive(value.total) && request.length > value.total - request.offset ? invalidRange(value.total) : badResponse();
  }
  if (error) return { error };
  if (value?.id !== request.id || value.revision !== request.revision || value.offset !== request.offset ||
      !positive(value.total) || total !== undefined && value.total !== total || request.length > value.total - request.offset) {
    return badResponse();
  }
  const bytes = decodeMediaBytes(value.data, request.length, request.length);
  return bytes ? { bytes, total: value.total } : badResponse();
}
// @relation(RF-SW-MEDIA-NOC-003, RF-SW-MEDIA-NOC-004, scope=range_end)

// @relation(RF-SW-MEDIA-NOC-002, RF-SW-MEDIA-NOC-003, RF-SW-MEDIA-NOC-004, RF-SW-MEDIA-NOC-005, scope=range_start, role=Implementation)
export async function serveMediaFile({ res, input, range, signal, pull, checkAuthorization = () => {},
  deliveryTimeout = 15_000 }) {
  const deliverySignal = () => AbortSignal.any([signal, AbortSignal.timeout(deliveryTimeout)]);
  let total;
  const { start, end } = range;
  try {
    for (let offset = start; offset <= end;) {
      const length = Math.min(chunkSize, end - offset + 1);
      const request = { ...input, offset, length };
      checkAuthorization();
      const reply = checkPull(await abortable(signal, () => pull(request)), request, total);
      checkAuthorization();
      signal.throwIfAborted();
      if (reply.error) {
        if (!res.headersSent) return reply;
        res.destroy();
        return;
      }
      if (total === undefined) {
        total = reply.total;
        if (end >= total) return invalidRange(total);
        res.writeHead(206, { 'Content-Range': `bytes ${start}-${end}/${total}`, 'Content-Length': end - start + 1,
          'Accept-Ranges': 'bytes', 'Content-Type': 'video/mp4', ETag: etag(input.revision) });
      }
      if (!res.write(reply.bytes)) await once(res, 'drain', { signal: deliverySignal() });
      offset += length;
    }
    checkAuthorization();
    signal.throwIfAborted();
    const flushed = once(res, 'finish', { signal: deliverySignal() });
    res.end();
    await flushed;
  } catch (error) {
    if (!res.headersSent) throw error;
    res.destroy();
  }
}
// @relation(RF-SW-MEDIA-NOC-002, RF-SW-MEDIA-NOC-003, RF-SW-MEDIA-NOC-004, RF-SW-MEDIA-NOC-005, scope=range_end)

// @relation(RF-SW-MEDIA-NOC-005, RF-SW-MEDIA-NOC-001, scope=range_start, role=Implementation)
export function watchDelivery(res, authenticate, pats, hub, watchRec, canWrite) {
  const controller = new AbortController();
  function stop(reason) {
    controller.abort(reason);
    if (res.headersSent && !res.writableFinished) res.destroy();
  }
  const closed = () => controller.abort('closed');
  function checkAuthorization() {
    if (!authenticate()) stop('unauthorized');
    else if (canWrite && !canWrite()) stop('forbidden');
  }
  res.once('close', closed);
  const unsubscribe = pats.onChange?.(checkAuthorization);
  const unsubscribeSource = watchRec && hub.onRecDisconnect?.(() => stop('rec_unavailable'));
  // PAT removal wakes the listener immediately; session expiry needs no vault refresh.
  const timer = setInterval(checkAuthorization, 1000).unref();
  return { signal: controller.signal, checkAuthorization, close() {
    clearInterval(timer);
    unsubscribe?.();
    if (unsubscribeSource) unsubscribeSource();
    res.off('close', closed);
  } };
}
// @relation(RF-SW-MEDIA-NOC-005, RF-SW-MEDIA-NOC-001, scope=range_end)

// @relation(RF-SW-MEDIA-NOC-001, RF-SW-MEDIA-NOC-002, RF-SW-MEDIA-NOC-006, scope=range_start, role=Implementation)
export function createMediaHandler(hub, pats) {
  let files = 0, others = 0;
  return async ({ route, req, res, params, sameOrigin, authenticate, canWrite, readBody, send }) => {
    const { method, rpc } = route;
    const isFile = rpc === 'rec.file', isControl = rpc === 'rec.control';
    const fail = ({ error, total }) => {
      if (error === 'invalid_range' && total !== undefined) res.setHeader('Content-Range', `bytes */${total}`);
      return send(mediaErrors.get(error), { error });
    };
    if (req.method !== method) {
      res.setHeader('Allow', method);
      return fail({ error: 'method_not_allowed' });
    }
    if (isControl) {
      if (!sameOrigin || !canWrite() || req.headers['x-refainery-request'] !== 'rec-control') return fail({ error: 'forbidden' });
      const contentType = req.headersDistinct['content-type'];
      if (contentType?.length !== 1 || contentType[0] !== 'application/json') return fail({ error: 'unsupported_content_type' });
    } else if (req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length']) > 0) {
      return fail({ error: 'invalid_request' });
    }
    let input, range;
    if (!isControl) {
      input = mediaInput(rpc, params);
      if (!input) return fail({ error: 'invalid_request' });
    }
    if (isFile) {
      range = closedRange(req.headersDistinct.range);
      if (!range) return fail(invalidRange());
      const validator = req.headersDistinct['if-range'];
      if (validator && (validator.length !== 1 || validator[0] !== etag(input.revision))) return fail({ error: 'stale_revision' });
    }
    if (isFile ? files >= mediaCapacity.downloads : others >= mediaCapacity.other) return fail({ error: 'rec_unavailable' });
    if (isFile) files++; else others++;
    const delivery = watchDelivery(res, authenticate, pats, hub, isFile);
    const { signal, checkAuthorization } = delivery;
    const call = payload => hub.callModule?.('rec', rpc, payload, { signal }) ?? { status: 503 };
    try {
      if (isControl) {
        const bytes = await abortable(signal, readBody);
        input = mediaInput(rpc, params, bytes);
        if (!input) return fail({ error: 'invalid_request' });
      }
      checkAuthorization();
      signal.throwIfAborted();
      if (isControl && !canWrite()) return fail({ error: 'forbidden' });
      if (isFile) {
        const failure = await serveMediaFile({ res, input, range, signal, pull: call, checkAuthorization });
        if (failure) return fail(failure);
        return;
      }
      const answer = await abortable(signal, () => call(input));
      checkAuthorization();
      signal.throwIfAborted();
      if (isControl && !canWrite()) return fail({ error: 'forbidden' });
      const error = mediaFailure(answer);
      if (error) return fail({ error });
      const value = mediaResponse(rpc, answer.result, input);
      if (!value) return fail(badResponse());
      const flushed = once(res, 'finish', { signal });
      if (rpc === 'rec.artwork') {
        res.setHeader('Content-Length', value.bytes.length);
        send(200, value.bytes, value.mime);
      } else send(200, value);
      await flushed;
    } catch (error) {
      if (res.destroyed) return;
      if (res.headersSent) { res.destroy(); return; }
      if (signal.reason === 'unauthorized') {
        if (isControl && !req.complete) res.setHeader('Connection', 'close');
        return fail({ error: 'unauthorized' });
      }
      if (error?.status === 413) return fail({ error: 'too_large' });
      return fail({ error: 'rec_unavailable' });
    } finally {
      delivery.close();
      if (isFile) files--; else others--;
    }
  };
}
// @relation(RF-SW-MEDIA-NOC-001, RF-SW-MEDIA-NOC-002, RF-SW-MEDIA-NOC-006, scope=range_end)
