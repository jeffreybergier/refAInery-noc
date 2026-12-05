import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';

const protocol = 'refainery.module.v1';
const unavailable = () => ({ available: false });

/** Internal module listener only. No browser, CLI, or external status endpoint. */
export async function listenForFloor({ port, key, heartbeat = 5000 }) {
  if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('Invalid FLOOR module key.');
  const authorization = Buffer.from(`Bearer ${key}`);
  const server = createServer({ maxHeaderSize: 4096, requestTimeout: 5000, headersTimeout: 5000 },
    (_request, response) => response.writeHead(404, { Connection: 'close' }).end());
  server.setTimeout(5000, socket => socket.destroy());
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 4096, perMessageDeflate: false,
    handleProtocols: () => protocol });
  let peer, registered = false, pending, sequence = 0;

  function disconnect(socket) {
    if (peer !== socket) return;
    peer = undefined;
    registered = false;
    pending?.finish(unavailable());
    socket.terminate();
  }

  server.on('upgrade', (request, socket, head) => {
    const refuse = (code, reason) => socket.end(`HTTP/1.1 ${code} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    if (request.url !== '/modules/floor') return refuse(404, 'Not Found');
    const credential = Buffer.from(request.headers.authorization ?? '');
    if (request.headers.origin !== undefined || credential.length !== authorization.length ||
        !timingSafeEqual(credential, authorization)) return refuse(401, 'Unauthorized');
    const offered = request.headers['sec-websocket-protocol']?.split(',').map(p => p.trim());
    if (!offered?.includes(protocol)) return refuse(400, 'Incompatible Module Protocol');
    if (peer) return refuse(409, 'FLOOR Already Connected');

    // Liveness is ping/pong from here on, not an idle HTTP request timer.
    socket.setTimeout(0);
    sockets.handleUpgrade(request, socket, head, ws => {
      peer = ws;
      const registration = setTimeout(() => disconnect(ws), 3000);
      let receivedPong = true;
      const ping = setInterval(() => {
        if (!receivedPong) { disconnect(ws); return; }
        receivedPong = false;
        ws.ping();
      }, heartbeat);
      ws.on('pong', () => { receivedPong = true; });
      ws.on('error', () => disconnect(ws));
      ws.on('close', () => { clearTimeout(registration); clearInterval(ping); disconnect(ws); });
      ws.on('message', (raw, binary) => {
        let message;
        try { if (!binary) message = JSON.parse(raw.toString()); } catch { /* Reject malformed input. */ }
        if (!message || message.jsonrpc !== '2.0' || typeof message.id !== 'string') { disconnect(ws); return; }
        if (!registered) {
          if (message.method !== 'noc.register' || 'params' in message) { disconnect(ws); return; }
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { registered: true } }));
          registered = true;
          clearTimeout(registration);
        } else if (typeof message.method === 'string') {
          const reply = message.method !== 'noc.ping' ? { error: { code: -32601, message: 'Method not found' } }
            : 'params' in message ? { error: { code: -32602, message: 'Invalid params' } } : { result: { pong: true } };
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: message.id, ...reply }));
        } else if (pending?.id === message.id) {
          const { result } = message;
          if (result && [result.enabled, result.busy, result.halted].every(value => typeof value === 'boolean')) {
            pending.finish({ available: true, enabled: result.enabled, busy: result.busy, halted: result.halted });
          } else disconnect(ws);
        } else disconnect(ws);
      });
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  return {
    port: server.address().port,
    status() {
      const socket = peer;
      if (!socket || !registered) return Promise.resolve(unavailable());
      if (pending) return pending.result;
      const id = `noc-${++sequence}`;
      const { promise, resolve } = Promise.withResolvers();
      const timeout = setTimeout(() => disconnect(socket), 2000);
      pending = { id, result: promise, finish(value) { clearTimeout(timeout); pending = undefined; resolve(value); } };
      socket.send(JSON.stringify({ jsonrpc: '2.0', id, method: 'floor.status' }), error => {
        if (error) disconnect(socket);
      });
      return promise;
    },
    async close() {
      if (peer) disconnect(peer);
      for (const client of sockets.clients) client.terminate();
      server.closeAllConnections(); // Idle keep-alive sockets would hold server.close() open.
      await Promise.all([new Promise(resolve => sockets.close(resolve)), new Promise(resolve => server.close(resolve))]);
    },
  };
}
