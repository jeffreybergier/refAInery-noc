import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { EventEmitter } from 'node:events';
import { WebSocketServer } from 'ws';
import { mediaMethods } from './rec-media-wire.js';
import { mediaCapacity } from './rec-media.js';
import { submitDeadlineMs } from './intake.js';
import { podcastMethods, podcastStatus, podcastReplyLimit } from './rec-podcast-wire.js';

// @relation(RF-SW-NOC-013, scope=line, role=Implementation)
const protocol = 'refainery.module.v2';
// @relation(RF-SW-NOC-006, RF-SW-NOC-007, scope=range_start, role=Implementation)
const validReceipt = {
  'floor.submit': result => typeof result?.requestId === 'string' && /^request-[\w-]+$/.test(result.requestId) &&
    result.runId === null && result.status === 'queued',
  'floor.cancel': (result, params) => typeof result?.requestId === 'string' && result.requestId === params?.requestId &&
    result.cancellationAccepted === true,
  // @relation(RF-SW-FLOOR-179, scope=line, role=Implementation)
  'floor.steer': (result, params) => result?.steeringAccepted === true && result.requestId === params?.requestId &&
    result.operationId === params?.operationId && result.kind === params?.kind &&
    (params?.kind !== 'steer' || result.agentInstanceId === params?.agentInstanceId),
// @relation(RF-SW-NOC-006, RF-SW-NOC-007, scope=range_end)
};
const unavailable = () => ({ available: false });
const error = (code, message, status) => ({ error: { code, message, ...(status && { data: { status } }) } });
const rolePattern = /^[a-z][a-z0-9-]{0,31}$/;
const namePattern = /^[a-zA-Z][a-zA-Z0-9.:-]{0,127}$/;
const statuses = [400, 403, 404, 409, 503, 504];
const mailStatuses = [...statuses, 413, 422];

// @relation(RF-SW-DOC-006, scope=range_start, role=Implementation)
function documentRead(role, method, params) {
  switch (role) {
    case 'mess': return method === 'mess.mail' ? ['read','thread','sync','content'].includes(params?.action) &&
      params?.input?.format === 'doc-v1' : ['mess.event','mess.history','mess.relations'].includes(method) && params?.format === 'doc-v1';
    case 'rec': return method === 'rec.media' ? params?.ref !== undefined :
      ['rec.sync','rec.bodies'].includes(method) && params?.format === 'doc-v1';
    case 'floor': return method === 'floor.sessionOperation' && params?.op === 'detail' && typeof params.query === 'string' &&
      new URLSearchParams(params.query).get('format') === 'doc-v1';
    default: return false;
  }
}
// @relation(RF-SW-DOC-006, scope=range_end)
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
const validReplyReceipt = result => result?.replyAccepted === true &&
  matches(/^request-[\w-]+$/, result.requestId) && matches(/^run-[\w-]+$/, result.runId);

/** Internal listener. Each module gets a distinct credential; inter-module routes default to deny. */
export async function listenForFloor({ port, key, heartbeat = 5000, mediaTimeout = 6000, imageTimeout = 32000, modules = {}, routes = [] }) {
  // @relation(RF-SW-NOC-015, scope=range_start, role=Implementation)
  const credentials = new Map(Object.entries({ floor: key, ...modules }).map(([role, credential]) => {
    // BUNK is in-process only and cannot participate in module RPC or grants.
    if (role === 'noc' || role === 'bunk' || !rolePattern.test(role) || typeof credential !== 'string' || !/^[a-f0-9]{64}$/.test(credential)) {
      throw new Error('Invalid module key or name.');
    }
    return [role, Buffer.from(`Bearer ${credential}`)];
  }));
  if (Object.hasOwn(modules, 'floor') || new Set([...credentials.values()].map(String)).size !== credentials.size) {
    throw new Error('Module keys must be distinct.');
  }
  // @relation(RF-SW-NOC-015, scope=range_end)
  // @relation(RF-SW-NOC-014, scope=range_start, role=Implementation)
  if (!Array.isArray(routes) || routes.some(rule => !rule || rule.from === rule.to ||
      !credentials.has(rule.from) || !credentials.has(rule.to) || ['methods', 'events'].some(kind =>
        rule[kind] !== undefined && (!Array.isArray(rule[kind]) || rule[kind].some(name => !matches(namePattern, name)))))) {
    throw new Error('Invalid module route grants.');
  }
  // @relation(RF-SW-NOC-014, scope=range_end)
  const server = createServer({ maxHeaderSize: 4096, requestTimeout: 5000, headersTimeout: 5000 },
    (_request, response) => response.writeHead(404, { Connection: 'close' }).end());
  server.setTimeout(5000, socket => socket.destroy());
  // Transcript pages can include inline media. Incoming operation params are much smaller.
  // A 25 MiB part expands to 33⅓ MiB in a base64 JSON reply.
  const normalFrame = 32 * 1024 * 1024, attachmentFrame = 34 * 1024 * 1024;
  const sockets = new WebSocketServer({ noServer: true, maxPayload: attachmentFrame, perMessageDeflate: false,
    handleProtocols: () => protocol });
  const peers = new Map(), events = new EventEmitter();
  let statusRequest, sequence = 0;

  // @relation(RF-SW-NOC-007, RF-SW-NOC-009, scope=range_start, role=Implementation)
  function disconnect(peer) {
    if (peers.get(peer.role) !== peer) return;
    peers.delete(peer.role);
    for (const request of peer.pending.values()) request.fail();
    if (peer.registered && peer.role === 'floor') events.emit('floorChanged', 'disconnect');
    if (peer.registered && peer.role === 'mess') events.emit('messChanged', {});
    // @relation(RF-SW-MEDIA-NOC-005, scope=line, role=Implementation)
    if (peer.registered && peer.role === 'rec') events.emit('recDisconnected');
    peer.ws.terminate();
  // @relation(RF-SW-NOC-007, RF-SW-NOC-009, scope=range_end)
  }

  // @relation(RF-SW-NOC-014, scope=line, role=Implementation)
  const allowed = (from, to, kind, name) => from !== to && routes.some(rule =>
    rule.from === from && rule.to === to && rule[kind]?.includes(name));
  function notify(role, name, data, from = 'noc') {
    const peer = peers.get(role);
    if (!peer?.registered || peer.ws.bufferedAmount > 512 * 1024) return false;
    const frame = JSON.stringify({ jsonrpc: '2.0', method: 'noc.event', params: { from, name, data } });
    if (Buffer.byteLength(frame) > 512 * 1024) return false;
    peer.ws.send(frame,
      sendError => { if (sendError) disconnect(peer); });
    return true;
  }

  // @relation(RF-SW-NOC-013, scope=range_start, role=Implementation)
  server.on('upgrade', (request, socket, head) => {
    const refuse = (code, reason) => socket.end(`HTTP/1.1 ${code} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    const role = /^\/modules\/([a-z][a-z0-9-]{0,31})$/.exec(request.url)?.[1];
    const authorization = credentials.get(role);
    if (!authorization) return refuse(404, 'Not Found');
    const credential = Buffer.from(request.headers.authorization ?? '');
    if (request.headers.origin !== undefined || credential.length !== authorization.length ||
        !timingSafeEqual(credential, authorization)) return refuse(401, 'Unauthorized');
    const offered = request.headers['sec-websocket-protocol']?.split(',').map(p => p.trim());
    if (!offered?.includes(protocol)) return refuse(400, 'Incompatible Module Protocol');
    if (peers.has(role)) return refuse(409, 'Module Already Connected');
    // @relation(RF-SW-NOC-013, scope=range_end)

    socket.setTimeout(0);
    sockets.handleUpgrade(request, socket, head, ws => {
      const peer = { role, ws, registered: false, pending: new Map(), incoming: new Set(), mediaSequence: 0,
        mediaFiles: 0, mediaOther: 0 };
      peers.set(role, peer);
      const registration = setTimeout(() => disconnect(peer), 3000);
      let receivedPong = true;
      const ping = setInterval(() => {
        if (!receivedPong) { disconnect(peer); return; }
        receivedPong = false;
        ws.ping();
      }, heartbeat);
      const send = frame => {
        if (peers.get(role) === peer) ws.send(JSON.stringify({ jsonrpc: '2.0', ...frame }), e => { if (e) disconnect(peer); });
      };
      ws.on('pong', () => { receivedPong = true; });
      ws.on('error', () => disconnect(peer));
      ws.on('close', () => { clearTimeout(registration); clearInterval(ping); disconnect(peer); });
      ws.on('message', (raw, binary) => {
        if (raw.length > normalFrame && (role !== 'mess' || !peer.registered)) return disconnect(peer);
        let message;
        try { if (!binary) message = JSON.parse(raw.toString()); } catch { /* Reject malformed input. */ }
        if (!message || message.jsonrpc !== '2.0') return disconnect(peer);
        const { id, method, params } = message;
        // @relation(RF-SW-NOC-013, scope=range_start, role=Implementation)
        if (!peer.registered) {
          if (typeof id !== 'string' || method !== 'noc.register' || 'params' in message) return disconnect(peer);
          send({ id, result: { registered: true, notifications: true } });
          peer.registered = true;
          // Older MESS peers disconnect on any frame over 16 KiB.
          if (role === 'mess' && message.imageSend === 1) peer.imageSequence = 0;
          clearTimeout(registration);
          if (role === 'floor') events.emit('floorChanged', 'connect');
          if (role === 'mess') events.emit('messChanged', {});
        // @relation(RF-SW-NOC-013, scope=range_end)
        } else if (typeof method === 'string') {
          if (raw.length > 512 * 1024) return disconnect(peer);
          if (!Object.hasOwn(message, 'id')) {
            if (method === 'floor.sessionsChanged' && role === 'floor' && !Object.hasOwn(message, 'params')) events.emit('floorChanged', 'invalidate');
            else if (method === 'mess.changed' && role === 'mess' && params && typeof params === 'object' && !Array.isArray(params)) {
              if (!Object.keys(params).length) events.emit('messChanged', {});
              else if (matches(/^![^\s/]{1,500}$/u, params.id)) events.emit('messChanged', { id: params.id });
            }
            // @relation(RF-SW-NOC-014, scope=line, role=Implementation)
            else if (method === 'noc.publish' && matches(rolePattern, params?.to) && matches(namePattern, params?.name) &&
                allowed(role, params.to, 'events', params.name)) notify(params.to, params.name, params.data, role);
            return;
          }
          if (typeof id !== 'string' || peer.incoming.has(id)) return disconnect(peer);
          if (method === 'noc.ping') {
            send({ id, ...('params' in message ? error(-32602, 'Invalid params') : { result: { pong: true } }) });
          } else if (method === 'noc.call') {
            if (!matches(rolePattern, params?.to) || !matches(namePattern, params?.method)) return send({ id, ...error(-32602, 'Invalid route', 400) });
            // @relation(RF-SW-NOC-014, RF-SW-NOC-POD-001, scope=range_start, role=Implementation)
            // These mutations and transfers require NOC's dedicated client checks.
            if (params.to === 'mess' && params.method === 'mess.sendImage' ||
                params.to === 'rec' && podcastMethods.has(params.method) || !allowed(role, params.to, 'methods', params.method)) {
              return send({ id, ...error(-32000, 'Route denied', 403) });
            }
            // @relation(RF-SW-NOC-014, RF-SW-NOC-POD-001, scope=range_end)
            if (peer.incoming.size >= 64) return send({ id, ...error(-32000, 'Module overloaded', 503) });
            peer.incoming.add(id);
            void callModule(params.to, params.method, params.params).then(reply => {
              peer.incoming.delete(id);
              send({ id, ...('result' in reply ? reply : error(-32000, 'Module operation failed', reply.status)) });
            });
          } else send({ id, ...error(-32601, 'Method not found') });
        } else {
          const request = peer.pending.get(id);
          const validReply = Object.hasOwn(message, 'result') !== Object.hasOwn(message, 'error');
          if (request && validReply && raw.length <= Math.min(request.responseLimit ?? normalFrame, attachmentFrame)) request.receive(message);
          // @relation(RF-SW-MEDIA-NOC-005, scope=range_start, role=Implementation)
          else if (request?.media) request.fail(502);
          else if (!request && wasMediaCall(peer, id)) return;
          // @relation(RF-SW-MEDIA-NOC-005, scope=range_end)
          // @relation(RF-SW-NOC-034, scope=line, role=Implementation)
          else if (!request && typeof id === 'string' && /^noc-image-[1-9]\d*$/.test(id) && Number(id.slice('noc-image-'.length)) <= peer.imageSequence) return;
          else disconnect(peer);
        }
      });
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    // @relation(RF-SW-NOC-015, scope=line, role=Implementation)
    server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  // @relation(RF-SW-MEDIA-NOC-002, RF-SW-MEDIA-NOC-005, scope=range_start, role=Implementation)
  function wasMediaCall(peer, id) {
    const serial = typeof id === 'string' && /^noc-media-([1-9]\d*)$/.exec(id);
    return serial && Number(serial[1]) <= peer.mediaSequence;
  }

  // @relation(RF-SW-NOC-POD-001, scope=range_start, role=Implementation)
  function callBoundedRec(peer, method, params, signal) {
    const podcast = podcastMethods.has(method);
    const mutation = method === 'rec.podcast';
    const chunk = method === 'rec.file' || method === 'rec.audio' || method === 'rec.play' && !params?.release;
    const bucket = chunk ? 'mediaFiles' : 'mediaOther';
    const limit = bucket === 'mediaFiles' ? mediaCapacity.downloads + mediaCapacity.retiringPulls : mediaCapacity.other;
    if (signal?.aborted || peer[bucket] >= limit) return Promise.resolve({ status: 503 });
    const id = `noc-media-${++peer.mediaSequence}`;
    const { promise, resolve } = Promise.withResolvers();
    peer[bucket]++;
    const timeout = setTimeout(() => finish({ status: mutation ? 504 : 503 }), mediaTimeout);
    // Release HTTP waiters immediately. Until the reply/deadline, retain only a
    // bounded hub reservation: REC has no cancellation RPC and may still be reading.
    const cancel = () => { detach(); resolve({ status: 503 }); };
    function detach() {
      signal?.removeEventListener('abort', cancel);
      signal = undefined;
    }
    signal?.addEventListener('abort', cancel, { once: true });
    function finish(value) {
      clearTimeout(timeout);
      detach();
      peer.pending.delete(id);
      peer[bucket]--;
      resolve(value);
    }
    peer.pending.set(id, { media: true, responseLimit: podcast ? podcastReplyLimit(chunk) : Infinity,
      fail: (status = mutation ? 504 : 503) => finish({ status }),
      receive(message) {
        if (Object.hasOwn(message, 'result')) finish({ result: message.result });
        else {
          const status = message.error?.data?.status;
          if (podcast) finish({ status: podcastStatus(method, status) ? status : status === 504 ? 503 : 502 });
          else finish({ status: [503, 504].includes(status) ? 503 : 502 });
        }
      } });
    peer.ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }), sendError => {
      if (sendError) disconnect(peer);
    });
    return promise;
  }
  // @relation(RF-SW-NOC-POD-001, scope=range_end)
  // @relation(RF-SW-MEDIA-NOC-002, RF-SW-MEDIA-NOC-005, scope=range_end)

  // @relation(RF-SW-NOC-005, RF-SW-NOC-007, scope=range_start, role=Implementation)
  function callModule(role, method, params, { signal } = {}) {
    const peer = peers.get(role);
    // @relation(RF-SW-NOC-007, scope=line, role=Implementation)
    if (!peer?.registered || peer.pending.size >= 64 || peer.ws.bufferedAmount > 512 * 1024) return Promise.resolve({ status: 503 });
    // @relation(RF-SW-NOC-POD-001, scope=line, role=Implementation)
    if (role === 'rec' && (mediaMethods.has(method) || podcastMethods.has(method))) return callBoundedRec(peer, method, params, signal);
    // @relation(RF-SW-NOC-034, scope=range_start, role=Implementation)
    const image = role === 'mess' && method === 'mess.sendImage';
    if (image && peer.imageSequence === undefined) return Promise.resolve({ status: 503 });
    const id = image ? `noc-image-${++peer.imageSequence}` : `noc-${++sequence}`;
    const { promise, resolve } = Promise.withResolvers();
    const session = role === 'floor' && ['floor.sessionSnapshot', 'floor.sessionOperation'].includes(method);
    const submit = role === 'floor' && method === 'floor.submit';
    const display = role === 'mess' && params?.rendition === 'helm-v1' &&
      (method === 'mess.media' || (method === 'mess.packs' && params.action === 'media'));
    const timeout = image ? setTimeout(() => finish({ status:504 }), imageTimeout) :
      setTimeout(() => disconnect(peer), submit ? submitDeadlineMs : display ? 24000 : session ? (params?.op === 'config' ? 40000 : 15000) :
      role === 'rec' ? (method === 'rec.media' ? 15000 : 6000) :
      role === 'mess' && method === 'mess.mail' ? 26000 :
      role === 'mess' && method === 'mess.packs' ? (['import', 'list'].includes(params?.action) ? 74000 : 18000) :
      role === 'mess' && (method === 'mess.read' || method === 'mess.media' || method === 'mess.send' && params?.artwork) ? 15000 :
      role === 'mess' && ['mess.history', 'mess.send', 'mess.event', 'mess.relations'].includes(method) ? 6000 : 2000);
    const finish = value => { clearTimeout(timeout); peer.pending.delete(id); resolve(value); };
    // @relation(RF-SW-NOC-034, scope=range_end)
    // @relation(RF-SW-NOC-007, scope=line, role=Implementation)
    const sessionOperation = role === 'floor' && method === 'floor.sessionOperation';
    const check = sessionOperation && params?.op === 'reply' ? validReplyReceipt :
      role === 'floor' && Object.hasOwn(validReceipt, method) ? validReceipt[method] : undefined;
    const mutation = image || check || (sessionOperation && params?.op === 'prompt') || (role === 'rec' && (method === 'rec.read' || method === 'rec.purge'));
    // @relation(RF-SW-NOC-007, scope=range_start, role=Implementation)
    peer.pending.set(id, {
      responseLimit: role === 'mess' && method === 'mess.mail' && params?.action === 'attachment' ? attachmentFrame : normalFrame,
      // @relation(RF-SW-NOC-007, scope=line, role=Implementation)
      fail: () => finish({ status: mutation ? 504 : 503 }),
      receive({ result, error: failure }) {
        if (method === 'floor.status' && (!result || ![result.enabled, result.busy, result.halted].every(v => typeof v === 'boolean'))) {
          disconnect(peer); return;
        }
        if (failure === undefined && check && !check(result, params)) { disconnect(peer); return; }
        const status = failure?.data?.status;
        const detail = (submit || method === 'floor.sessionOperation') && typeof failure?.data?.detail === 'string'
          ? failure.data.detail.slice(0, 256) : undefined;
        const allowedStatuses = image || display || (role === 'mess' && method === 'mess.mail') ? mailStatuses : statuses;
        // @relation(RF-SW-DOC-006, scope=line, role=Implementation)
        const allowedStatus = allowedStatuses.includes(status) || [401,413].includes(status) && documentRead(role,method,params);
        finish(failure === undefined ? { result } : { status: allowedStatus ? status : mutation ? 504 : 502, ...(detail && { detail }) });
      },
    // @relation(RF-SW-NOC-007, scope=range_end)
    });
    // @relation(RF-SW-NOC-007, scope=line, role=Implementation)
    peer.ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }), sendError => {
      if (sendError) disconnect(peer);
    });
    return promise;
  }
  // @relation(RF-SW-NOC-005, RF-SW-NOC-007, scope=range_end)
  // @relation(RF-SW-NOC-005, scope=line, role=Implementation)
  const call = (method, params) => callModule('floor', method, params);
  return {
    port: server.address().port,
    call, callModule, notify,
    moduleConfigured: role => credentials.has(role),
    floorConnected: () => !!peers.get('floor')?.registered,
    setSessionMonitoring(active) { return call('floor.sessionMonitor', active); },
    onFloorChange(handler) { events.on('floorChanged', handler); return () => events.off('floorChanged', handler); },
    onMessChange(handler) { events.on('messChanged', handler); return () => events.off('messChanged', handler); },
    onRecDisconnect(handler) { events.on('recDisconnected', handler); return () => events.off('recDisconnected', handler); },
    status() {
      return statusRequest ??= call('floor.status').then(({ result }) => result ? { available: true,
        enabled: result.enabled, busy: result.busy, halted: result.halted } : unavailable())
        .finally(() => { statusRequest = undefined; });
    },
    async close() {
      for (const peer of peers.values()) disconnect(peer);
      for (const client of sockets.clients) client.terminate();
      server.closeAllConnections();
      await Promise.all([new Promise(resolve => sockets.close(resolve)), new Promise(resolve => server.close(resolve))]);
    },
  };
}
