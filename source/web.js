import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import { bodyLimit, failure, intake } from './intake.js';
import { createSessionFeed, cursorPattern, sessionKey } from './session-feed.js';

const html = 'text/html; charset=utf-8';
const routes = new Map([['/api/status', 'status'], ['/api/roots', 'roots'], ['/api/requests', 'requests']]);
const scripts = ['desk', 'session-ui', 'session-detail', 'session-list', 'sessions', 'session-queue', 'config-view'];
const styles = ['refainery', 'sessions', 'session-detail'];
const javascript = 'text/javascript; charset=utf-8', css = 'text/css; charset=utf-8';
const files = [
  ['/sessions', './public/sessions.html', html],
  ['detail', './public/session-detail.html', html],
  ['/assets/bootstrap.min.css', '../node_modules/bootstrap/dist/css/bootstrap.min.css', css],
  ...scripts.map(name => [`/assets/${name}.js`, `./public/${name}.js`, javascript]),
  ...styles.map(name => [`/assets/${name}.css`, `./public/${name}.css`, css]),
];
const sessionRoute = /^\/api\/pi-sessions\/([a-f0-9]{64})(?:\/(statistics(?:\/responses)?|read|prompt))?$/;
const queryKeys = new Map([
  ['/', ['tab']], ['/sessions', ['tab']],
  ['/api/config', ['refresh']], ['/api/pi-sessions/events', ['key']], ['/api/sync', ['cursor']],
  ['detail', ['offset', 'tip', 'tier', 'order', 'errors', 'usage', 'after']], ['statistics/responses', ['offset']],
]);

export async function listenForWeb(options) {
  const feed = createSessionFeed(options.hub, options.pats, options.feedOptions);
  try {
    const web = await listen(options, feed, false);
    return { ...web, close: () => { feed.close(); return web.close(); } };
  } catch (error) { feed.close(); throw error; }
}

export async function listenForWebListeners({ localPort, ...options }) {
  if (!Number.isInteger(localPort) || localPort < 0 || localPort > 65535 || (localPort !== 0 && localPort === options.port)) {
    throw new Error('The local NOC listener requires its own port.');
  }
  // Both listeners share one feed: FLOOR has a single monitoring switch and
  // browser and sync clients must observe the same revisions regardless of port.
  const feed = createSessionFeed(options.hub, options.pats, options.feedOptions);
  const listeners = [];
  const close = async () => {
    feed.close();
    await Promise.all(listeners.map(listener => listener.close()));
  };
  try {
    const web = await listen(options, feed, false);
    listeners.push(web);
    const local = await listen({ hub: options.hub, port: localPort }, feed, true);
    listeners.push(local);
    return { web, local, close };
  } catch (error) { await close(); throw error; }
}

async function listen({ hub, pats, port, host = '127.0.0.1', publicOrigin, tls }, feed, localOnly) {
  const origin = publicOrigin ? new URL(publicOrigin) : undefined;
  if (origin && (origin.protocol !== 'https:' || origin.origin !== publicOrigin)) throw new Error('Expected an HTTPS public origin.');
  if (host === 'localhost') host = '127.0.0.1';
  if (!['127.0.0.1', '0.0.0.0'].includes(host)) throw new Error('Invalid NOC web bind address.');
  if (host === '0.0.0.0' && (!tls || !origin)) throw new Error('Network bind requires TLS and an HTTPS public origin.');
  const assets = new Map(await Promise.all(files.map(async ([route, file, mime]) => {
    const content = await readFile(new URL(file, import.meta.url));
    const hash = route.startsWith('/assets/') ? createHash('sha256').update(content).digest('hex') : undefined;
    return [route, { content, mime, hash }];
  })));
  for (const page of assets.values()) if (page.mime === html) {
    page.content = page.content.toString().replace(/"(\/assets\/[a-zA-Z0-9.-]+)"/g, (tag, path) =>
      assets.has(path) ? `"${path}?v=${assets.get(path).hash}"` : tag);
  }
  // Use the same theme without exposing the authenticated asset routes.
  const [loginTemplate, loginCss] = await Promise.all(['login.html', 'login.css'].map(file =>
    readFile(new URL(`./public/${file}`, import.meta.url), 'utf8')));
  const loginStyle = `${assets.get('/assets/refainery.css').content}\n${loginCss}`;
  const loginHash = createHash('sha256').update(loginStyle).digest('base64');
  const login = loginTemplate.replace('<!--LOGIN_STYLES-->', () => loginStyle);
  const server = (tls ? createSecureServer : createServer)({ ...tls, requestTimeout: 10000, headersTimeout: 5000,
    maxHeaderSize: 8192 }, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    const send = (status, body, mime = 'application/json; charset=utf-8') => {
      if (status === 401) res.setHeader('WWW-Authenticate', 'Bearer');
      // no-referrer also suppresses the Origin needed for same-origin browser POSTs.
      if (mime === html) res.setHeader('Referrer-Policy', 'same-origin');
      res.writeHead(status, { 'Content-Type': mime });
      res.end(mime.startsWith('application/json') ? JSON.stringify(body) : body);
    };
    const reject = status => send(status, failure(status).body);
    function signIn(invalid = false) {
      res.setHeader('Content-Security-Policy', `default-src 'none'; style-src 'sha256-${loginHash}'; img-src data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`);
      return send(401, login.replace('<!--LOGIN_ERROR-->', invalid ?
        '<p class="login-error" role="alert">That token wasn’t accepted. Check it and try again.</p>' : ''), html);
    }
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
      const [path, query = ''] = (req.url ?? '/').split(/\?(.*)/s, 2);
      if (query.length > 4096) return reject(400);
      const session = sessionRoute.exec(path);
      const params = new URLSearchParams(query);
      const allowed = assets.get(path)?.hash ? ['v'] : queryKeys.get(path) ?? (session && queryKeys.get(session[2] ?? 'detail')) ?? [];
      if ([...params].some(([name, value]) => /rfn_[a-f0-9]{64}/i.test(value) || !allowed?.includes(name))) return reject(401);
      if ([...params.keys()].some(name => params.getAll(name).length !== 1)) return reject(400);
      const authority = req.headers.host;
      const local = authority === `127.0.0.1:${server.address().port}` || (!localOnly && authority === `localhost:${server.address().port}`);
      const https = !!origin && authority === origin.host;
      const expected = https ? origin.origin : local && host === '127.0.0.1' ? `${tls ? 'https' : 'http'}://${authority}` : undefined;
      const sameOrigin = expected && req.headers.origin === expected &&
        (!req.headers['sec-fetch-site'] || req.headers['sec-fetch-site'] === 'same-origin');
      const auth = req.headers.authorization;
      const cookie = /(?:^|;\s*)rfn_session=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie ?? '')?.[1];
      const authenticate = () => localOnly || (auth === undefined ? pats.session(cookie) : pats.authenticate(/^Bearer (\S+)$/i.exec(auth)?.[1]));
      if (path === '/login' && req.method === 'POST') {
        if (localOnly) return reject(404);
        if (!sameOrigin) return reject(403);
        if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/x-www-form-urlencoded') return reject(415);
        const fields = new URLSearchParams(await body(1024));
        const id = pats.login(fields.get('pat'));
        if (!id) return signIn(true);
        const secure = https || tls || authority.startsWith('localhost:');
        res.writeHead(303, { Location: '/', 'Set-Cookie': `rfn_session=${id}; Path=/; HttpOnly; SameSite=Strict; Max-Age=28800${secure ? '; Secure' : ''}` }).end();
        return;
      }
      if (!authenticate()) {
        // /goals is a legacy path for the Goal Desk tab; signed-out visitors get the login page first.
        return expected && ['/', '/sessions', '/goals'].includes(path) && req.method === 'GET' ? signIn() : reject(401);
      }
      if (!expected || (req.headers.origin && req.headers.origin !== expected) ||
          ![undefined, 'same-origin', 'none'].includes(req.headers['sec-fetch-site'])) return reject(403);
      const readMethod = req.method === 'GET' || req.method === 'HEAD';
      if (readMethod && path === '/goals') { res.writeHead(303, { Location: '/' }).end(); return; }
      if (readMethod) {
        const asset = assets.get(path === '/' ? '/sessions' : /^\/sessions\/[a-f0-9]{64}$/.test(path) ? 'detail' : path);
        if (asset && path !== 'detail') {
          if (asset.hash) {
            const etag = `"${asset.hash}"`;
            res.setHeader('ETag', etag);
            res.setHeader('Cache-Control', params.get('v') === asset.hash ?
              'private, max-age=31536000, immutable' : 'private, max-age=0, must-revalidate');
            if (req.headers['if-none-match']?.split(/\s*,\s*/).some(value => value === etag || value === `W/${etag}` || value === '*')) {
              res.writeHead(304).end();
              return;
            }
          }
          return send(200, asset.content, asset.mime);
        }
        if (path === '/api/pi-sessions/events' || path === '/api/sync') {
          const key = params.get('key'), saved = params.get('cursor');
          if ((key !== null && !sessionKey.test(key)) || (saved !== null && !cursorPattern.test(saved))) return reject(400);
          if (req.method === 'HEAD') return hub.floorConnected?.() ? send(200, '', 'text/event-stream; charset=utf-8') : reject(503);
          const status = await feed.connect(res, authenticate, { kind: path === '/api/sync' ? 'sync' : 'browser', key, saved });
          if (status) return reject(status);
          return;
        }
        if (path === '/api/pi-sessions') {
          const list = await feed.list();
          if (!authenticate()) return reject(401);
          return list ? send(200, list) : send(503, { error: hub.floorConnected?.() === false ?
            'No headless FLOOR is connected to NOC. Sessions and goals are unavailable until FLOOR connects.' :
            'NOC could not load session data from FLOOR. Retrying…' });
        }
      }
      const readReceipt = path === '/api/pi-sessions/read' || session?.[2] === 'read';
      const followup = session?.[2] === 'prompt';
      if ((readMethod && (path === '/api/config' || (session && !readReceipt && !followup))) ||
          (req.method === 'POST' && (readReceipt || followup))) {
        let op = path === '/api/config' ? 'config' : session?.[2] ?? 'detail', prompt;
        if (session?.[2] === 'statistics/responses') op = 'responses';
        if (req.method === 'POST') {
          op = followup ? 'prompt' : 'read';
          if (!sameOrigin || req.headers['x-refainery-request'] !== (followup ? 'submit' : 'read')) return reject(403);
          if (followup) {
            if (req.headers['content-type'] !== 'application/json') return reject(415);
            let data;
            try { data = JSON.parse(await body(bodyLimit)); } catch (e) { return reject(e.status ?? 400); }
            if (!data || Object.keys(data).length !== 1 || typeof data.prompt !== 'string') return reject(400);
            prompt = data.prompt;
          } else req.resume();
        }
        if (!authenticate()) return reject(401);
        if (op === 'config') {
          if (req.method === 'HEAD') return hub.floorConnected?.() ? send(200, {}) : reject(503);
          res.setTimeout(45000);
        }
        const { result, status, detail } = await hub.call('floor.sessionOperation', { op, key: session?.[1], query, prompt });
        if (!authenticate()) return reject(401);
        if (status) {
          if (followup && [502, 504].includes(status)) return send(504, { error: 'Follow-up outcome unknown. Check the transcript before sending again.' });
          return detail ? send(status, { error: detail }) : reject(status);
        }
        return send(followup ? 202 : 200, result);
      }
      const state = /^\/api\/request-state\/(request-[\w-]+)$/.exec(path);
      const cancellation = /^\/api\/requests\/(request-[\w-]+)\/cancel$/.exec(path);
      if (readMethod) {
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
  server.setTimeout(20000, socket => socket.destroy());
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  return { host, port: server.address().port, close: () => new Promise(resolve => {
    server.close(resolve); server.closeAllConnections();
  }) };
}
