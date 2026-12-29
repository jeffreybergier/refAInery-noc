import { once } from 'node:events';
import { abortable, watchDelivery } from './rec-media.js';
import { podcastInput, podcastReply } from './rec-podcast-wire.js';

// @relation(RF-SW-NOC-POD-001, scope=range_start, role=Implementation)
export function createPodcastHandler(hub, pats) {
  let active = 0;
  return async ({ route, req, res, params, sameOrigin, authenticate, canWrite, readBody, send, reject }) => {
    const { method, rpc, intent } = route;
    if (req.method !== method) {
      res.setHeader('Allow', method);
      return reject(405);
    }
    if (intent) {
      if (!sameOrigin || !canWrite() || req.headers['x-refainery-request'] !== intent) return reject(403);
      const contentType = req.headersDistinct['content-type'];
      if (contentType?.length !== 1 || contentType[0] !== 'application/json') return reject(415);
    } else if (req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length']) > 0) {
      return reject(400);
    }
    // One chunk per HTTP request. Share admission across the two listeners and
    // hold the reservation until the reply is flushed, not just read from REC.
    const unavailable = () => send(503, { error: 'REC is unavailable or not ready.' });
    if (active >= 4) return unavailable();
    active++;
    const delivery = watchDelivery(res, authenticate, pats, hub, true, intent ? canWrite : undefined);
    const { signal, checkAuthorization } = delivery;
    let dispatched = false;
    try {
      const bytes = intent ? await abortable(signal, readBody) : undefined;
      const input = podcastInput(rpc, params, bytes);
      if (!input) return reject(400);
      checkAuthorization();
      const answer = await abortable(signal, () => {
        dispatched = true;
        return hub.callModule?.('rec', rpc, input, { signal });
      });
      checkAuthorization();
      signal.throwIfAborted();
      const reply = answer === undefined ? { status: 503 } : podcastReply(rpc, input, answer);
      if (reply.status) return reply.status === 503 ? unavailable() : reject(reply.status);
      const flushed = once(res, 'finish', { signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) });
      send(200, reply.result);
      await flushed;
    } catch (error) {
      if (res.destroyed) return;
      if (res.headersSent) { res.destroy(); return; }
      if (signal.reason === 'unauthorized' || signal.reason === 'forbidden') {
        if (intent && !req.complete) res.setHeader('Connection', 'close');
        return reject(signal.reason === 'unauthorized' ? 401 : 403);
      }
      if (error?.status === 413) return reject(413);
      if (dispatched && rpc === 'rec.podcast') return reject(504);
      return unavailable();
    } finally {
      delivery.close();
      active--;
    }
  };
}
// @relation(RF-SW-NOC-POD-001, scope=range_end)
