import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import { bodyLimit, failure, intake } from './intake.js';

const login = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>NOC sign in</title>
<h1>refAInery NOC</h1><form method="post" action="/login"><label>Personal access token <input name="pat" type="password" required autocomplete="off"></label> <button>Sign in</button></form>`;
const html = 'text/html; charset=utf-8';
const routes = new Map([['/api/status', 'status'], ['/api/roots', 'roots'], ['/api/requests', 'requests']]);

export async function listenForWeb({ hub, pats, port, host = '127.0.0.1', publicOrigin, tls }) {
  const origin = publicOrigin ? new URL(publicOrigin) : undefined;
  if (origin && (origin.protocol !== 'https:' || origin.origin !== publicOrigin)) throw new Error('Expected an HTTPS public origin.');
  if (host === 'localhost') host = '127.0.0.1';
  if (!['127.0.0.1', '0.0.0.0'].includes(host)) throw new Error('Invalid NOC web bind address.');
  if (host === '0.0.0.0' && (!tls || !origin)) throw new Error('Network bind requires TLS and an HTTPS public origin.');
  const page = await readFile(new URL('./public/index.html', import.meta.url));
  const script = await readFile(new URL('./public/desk.js', import.meta.url));
  const server = (tls ? createSecureServer : createServer)({ ...tls, requestTimeout: 10000, headersTimeout: 5000,
    maxHeaderSize: 8192 }, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
    const send = (status, body, mime = 'application/json; charset=utf-8') => {
      if (status === 401) res.setHeader('WWW-Authenticate', 'Bearer');
      // no-referrer also suppresses the Origin needed for same-origin browser POSTs.
      if (mime === html) res.setHeader('Referrer-Policy', 'same-origin');
      res.writeHead(status, { 'Content-Type': mime });
      res.end(mime.startsWith('application/json') ? JSON.stringify(body) : body);
    };
    const reject = status => send(status, failure(status).body);
    async function body(limit) {
      let size = 0;
      const chunks = [];
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > limit) { req.resume(); throw Object.assign(new Error(), { status: 413 }); }
        chunks.push(chunk);
      }
      return Buffer.concat(chunks).toString('utf8');
    }
    async function handle() {
      const path = req.url ?? '/';
      const authority = req.headers.host;
      const local = authority === `127.0.0.1:${server.address().port}` || authority === `localhost:${server.address().port}`;
      const https = !!origin && authority === origin.host;
      const expected = https ? origin.origin : local && host === '127.0.0.1' ? `${tls ? 'https' : 'http'}://${authority}` : undefined;
      const sameOrigin = expected && req.headers.origin === expected &&
        (!req.headers['sec-fetch-site'] || req.headers['sec-fetch-site'] === 'same-origin');
      const auth = req.headers.authorization;
      const cookie = /(?:^|;\s*)rfn_session=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie ?? '')?.[1];
      const authenticate = () => auth === undefined ? pats.session(cookie) : pats.authenticate(/^Bearer (\S+)$/i.exec(auth)?.[1]);
      if (path.includes('?')) return reject(401);
      if (path === '/login' && req.method === 'POST') {
        if (!sameOrigin) return reject(403);
        if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/x-www-form-urlencoded') return reject(415);
        const fields = new URLSearchParams(await body(1024));
        const id = pats.login(fields.get('pat'));
        if (!id) return send(401, login, html);
        const secure = https || tls || authority.startsWith('localhost:');
        res.writeHead(303, { Location: '/', 'Set-Cookie': `rfn_session=${id}; Path=/; HttpOnly; SameSite=Strict; Max-Age=28800${secure ? '; Secure' : ''}` }).end();
        return;
      }
      if (!authenticate()) return expected && path === '/' && req.method === 'GET' ? send(401, login, html) : reject(401);
      if (!expected) return reject(403);
      const state = /^\/api\/request-state\/(request-[\w-]+)$/.exec(path);
      const cancellation = /^\/api\/requests\/(request-[\w-]+)\/cancel$/.exec(path);
      if (req.method === 'GET') {
        if (path === '/') return send(200, page, html);
        if (path === '/assets/desk.js') return send(200, script, 'text/javascript; charset=utf-8');
        const detail = /^\/api\/requests\/(request-[\w-]+)$/.exec(path);
        const route = state ? 'request-state' : detail ? 'requests' : routes.get(path);
        if (!route) return reject(404);
        const result = await intake(hub, route, { id: state?.[1] ?? detail?.[1] }, 'web');
        return send(result.status, detail && result.status === 200 ? result.body[0] : result.body);
      }
      if ((path === '/api/requests' || cancellation) && req.method === 'POST') {
        const type = cancellation ? 'cancel' : 'submit';
        if (!sameOrigin || req.headers['x-refainery-request'] !== type) return reject(403);
        if (req.headers['content-type'] !== 'application/json') return reject(415);
        let params;
        try { params = JSON.parse(await body(bodyLimit)); }
        catch (error) { return reject(error.status ?? 400); }
        // A PAT may have been revoked while the body was arriving.
        if (!authenticate()) return reject(401);
        const result = await intake(hub, type, cancellation ? { id: cancellation[1], operationId: params?.operationId } : params, 'web');
        return send(result.status, result.body);
      }
      reject(404);
    }
    void handle().catch(error => { if (!res.headersSent && !res.destroyed) reject(error.status ?? 500); });
  });
  server.setTimeout(10000, socket => socket.destroy());
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  return { host, port: server.address().port, close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }) };
}
