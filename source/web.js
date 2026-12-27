import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import { bodyLimit, failure, intake } from './intake.js';
import { createSessionFeed, cursorPattern, sessionKey } from './session-feed.js';
import { createMessFeed } from './mess-feed.js';
import { messPreviewData } from './mess-preview.js';
import { markMessRead, mediaPath, messReadQueries, packMediaPath, packMess, packsPath, readMess, receiptPath, sendMess, sendPath } from './mess-reads.js';
import { messMediaResponse } from './mess-media.js';
import { foundryHeaders, loadFoundry } from './foundry-preview.js';

const html = 'text/html; charset=utf-8';
const routes = new Map([['/api/status', 'status'], ['/api/roots', 'roots'], ['/api/requests', 'requests']]);
const scripts = ['desk', 'session-ui', 'session-detail', 'session-list', 'sessions', 'session-actions', 'config-view', 'noc-home', 'mess', 'mess-packs', 'mess-compose', 'mess-timeline', 'mess-rich', 'mess-mail'];
const styles = ['refainery', 'sessions', 'session-detail', 'config'];
const javascript = 'text/javascript; charset=utf-8', css = 'text/css; charset=utf-8';
const files = [
  ['/', './public/noc-home.html', html],
  ['/floor', './public/sessions.html', html],
  ['/mess', './public/mess.html', html],
  ['/mess/mail', './public/mess-mail.html', html],
  // @relation(RF-SW-NOC-029, scope=line, role=Implementation)
  ['/config', './public/config.html', html],
  ['detail', './public/session-detail.html', html],
  ['/assets/bootstrap.min.css', '../node_modules/bootstrap/dist/css/bootstrap.min.css', css],
  ...scripts.map(name => [`/assets/${name}.js`, `./public/${name}.js`, javascript]),
  ...styles.map(name => [`/assets/${name}.css`, `./public/${name}.css`, css]),
];
const sessionPageRoute = /^\/sessions\/[a-f0-9]{64}$/;
const sessionRoute = /^\/api\/pi-sessions\/([a-f0-9]{64})(?:\/(statistics(?:\/responses)?|read|prompt|reply))?$/;
const sessionPageQueryKeys = ['tier', 'order', 'errors', 'usage', 'tip'];
import { recQueries, recRequest } from './rec.js';
const mailPath = '/api/mess/mail';
const mailReads = new Map([
  ['sync', ['since', 'page', 'bodies']],
  ['accounts', []], ['mailboxes', ['account']], ['list', ['account', 'mailbox', 'page']],
  ['read', ['account', 'mailbox', 'id']], ['thread', ['account', 'id']],
  ['search', ['account', 'mailbox', 'field', 'query', 'page']],
  ['content', ['account', 'mailbox', 'id', 'format', 'offset']], ['attachment', ['account', 'mailbox', 'id', 'part']],
  ['outbox', ['account']],
].map(([action, fields]) => [`${mailPath}/${action}`, fields]));
const queryKeys = new Map([
  ['/', ['tab']], ['/floor', ['tab']], ['/sessions', ['tab']],
  ...messReadQueries, ...mailReads, ...recQueries,
  ['/api/config', ['refresh']], ['/api/pi-sessions/events', ['key']], ['/api/sync', ['cursor', 'ready']],
  ['detail', ['offset', 'tip', 'tier', 'order', 'errors', 'usage', 'after', 'format']], ['statistics/responses', ['offset']],
]);

export async function listenForWeb(options) {
  const feed = createSessionFeed(options.hub, options.pats, options.feedOptions);
  try {
    const web = await listen(options, feed, false, await loadFoundry(options.helmDirectory));
    return { ...web, close: () => { feed.close(); return web.close(); } };
  } catch (error) { feed.close(); throw error; }
}

// @relation(RF-SW-NOC-001, RF-SW-NOC-015, scope=range_start, role=Implementation)
export async function listenForWebListeners({ localPort, ...options }) {
  if (!Number.isInteger(localPort) || localPort < 0 || localPort > 65535 || (localPort !== 0 && localPort === options.port)) {
    throw new Error('The local NOC listener requires its own port.');
  // @relation(RF-SW-NOC-001, RF-SW-NOC-015, scope=range_end)
  }
  // Both listeners share one feed: FLOOR has a single monitoring switch and
  // browser and sync clients must observe the same revisions regardless of port.
  // @relation(RF-SW-NOC-011, scope=line, role=Implementation)
  const feed = createSessionFeed(options.hub, options.pats, options.feedOptions);
  const listeners = [];
  const close = async () => {
    feed.close();
    await Promise.all(listeners.map(listener => listener.close()));
  };
  try {
    const foundry = await loadFoundry(options.helmDirectory);
    // @relation(RF-SW-NOC-001, scope=line, role=Implementation)
    const web = await listen(options, feed, false, foundry);
    listeners.push(web);
    // @relation(RF-SW-NOC-001, scope=line, role=Implementation)
    const local = await listen({ hub: options.hub, pats: options.pats, port: localPort, messPreview: options.messPreview }, feed, true, foundry);
    listeners.push(local);
    return { web, local, close };
  } catch (error) { await close(); throw error; }
}

// @relation(RF-SW-NOC-001, scope=line, role=Implementation)
async function listen({ hub, pats, port, host = '127.0.0.1', publicOrigin, tls, messPreview = false }, feed, localOnly, foundry) {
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
  let messFeed;
  const server = (tls ? createSecureServer : createServer)({ ...tls, requestTimeout: 10000, headersTimeout: 5000,
    maxHeaderSize: 8192 }, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    const send = (status, body, mime = 'application/json; charset=utf-8') => {
      // @relation(RF-SW-NOC-001, scope=line, role=Implementation)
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
      const overLimit = { value: false };
      const chunks = [];
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > limit) { overLimit.value = true; continue; }
        chunks.push(chunk);
      }
      // Drain the request before rejecting so a large upload does not reset the socket.
      if (overLimit.value) throw Object.assign(new Error(), { status: 413 });
      return Buffer.concat(chunks).toString('utf8');
    }
    async function handle() {
      const [path, query = ''] = (req.url ?? '/').split(/\?(.*)/s, 2);
      if (query.length > 4096) return reject(400);
      const sessionPage = sessionPageRoute.test(path);
      const messPage = path === '/mess' || path === '/mess/mail';
      const messData = path === '/api/mess/preview';
      const foundryPage = path === '/helm/' && foundry.has(path);
      const browserPage = sessionPage || messPage || foundryPage || path === '/' || path === '/floor' || path === '/sessions' || path === '/goals' || path === '/config';
      const session = sessionRoute.exec(path);
      const params = new URLSearchParams(query);
      const allowed = sessionPage ? sessionPageQueryKeys : assets.get(path)?.hash ? ['v'] :
        queryKeys.get(path) ?? (session && queryKeys.get(session[2] ?? 'detail')) ?? [];
      if ([...params].some(([name, value]) => /rfn_[a-f0-9]{64}/i.test(value) || !allowed?.includes(name))) return reject(401);
      if ([...params.keys()].some(name => params.getAll(name).length !== 1)) return reject(400);
      // @relation(RF-SW-NOC-003, scope=range_start, role=Implementation)
      const authority = req.headers.host;
      const local = authority === `127.0.0.1:${server.address().port}` || (!localOnly && authority === `localhost:${server.address().port}`);
      const https = !!origin && authority === origin.host;
      const expected = https ? origin.origin : local && host === '127.0.0.1' ? `${tls ? 'https' : 'http'}://${authority}` : undefined;
      const sameOrigin = expected && req.headers.origin === expected &&
        // @relation(RF-SW-NOC-003, scope=range_end)
        (!req.headers['sec-fetch-site'] || req.headers['sec-fetch-site'] === 'same-origin');
      // @relation(RF-SW-NOC-002, scope=range_start, role=Implementation)
      const readMethod = req.method === 'GET' || req.method === 'HEAD';
      if (path === '/helm' && readMethod && foundry.has('/helm/')) {
        if (!expected || (req.headers.origin && !sameOrigin)) return reject(403);
        res.writeHead(308, { Location: '/helm/' }).end();
        return;
      }
      const auth = req.headers.authorization;
      const cookie = /(?:^|;\s*)rfn_session=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie ?? '')?.[1];
      // @relation(RF-SW-NOC-001, scope=line, role=Implementation)
      const authenticate = () => localOnly ||
        (auth === undefined ? pats.session(cookie) : pats.authenticate(/^Bearer (\S+)$/i.exec(auth)?.[1]));
      // @relation(RF-SW-NOC-002, scope=range_end)
      // @relation(RF-SW-NOC-003, scope=range_start, role=Implementation)
      // The sign-in form posts to the current page so no separate redirect target is needed.
      if ((browserPage || path === '/login') && req.method === 'POST') {
        if (localOnly) return reject(404);
        if (!sameOrigin) return reject(403);
        if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/x-www-form-urlencoded') return reject(415);
        const fields = new URLSearchParams(await body(1024));
        // @relation(RF-SW-NOC-002, scope=range_start, role=Implementation)
        const id = pats.login(fields.get('pat'));
        if (!id) return signIn(true);
        const secure = https || tls || authority.startsWith('localhost:');
        const destination = browserPage ? `${path}${new URL(req.url, expected).search}` : '/';
        res.writeHead(303, { Location: destination, 'Set-Cookie': `rfn_session=${id}; Path=/; HttpOnly; SameSite=Strict; Max-Age=28800${secure ? '; Secure' : ''}` }).end();
        return;
        // @relation(RF-SW-NOC-002, scope=range_end)
      // @relation(RF-SW-NOC-003, scope=range_end)
      }
      // @relation(RF-SW-NOC-002, scope=range_start, role=Implementation)
      const identity = authenticate();
      if (!identity) {
        return expected && browserPage && req.method === 'GET' ? signIn() : reject(401);
      // @relation(RF-SW-NOC-002, scope=range_end)
      }
      // @relation(RF-SW-NOC-003, scope=range_start, role=Implementation)
      if (!expected || (req.headers.origin && req.headers.origin !== expected) ||
          // @relation(RF-SW-NOC-003, scope=range_end)
          ![undefined, 'same-origin', 'none'].includes(req.headers['sec-fetch-site'])) return reject(403);
      // Bind HELM requests to the identity that opened the SQLite cache.
      // Normal NOC clients do not send this header and retain their existing policy.
      const cacheScope = () => createHash('sha256').update(localOnly ? 'refainery-foundry-local-cache-v1' :
        `refainery-foundry-cache-v1:${identity}`).digest('hex');
      const expectedScope = req.headers['x-refainery-cache-scope'];
      if (expectedScope !== undefined && path.startsWith('/api/')) {
        if (!foundry.has('/helm/') || expectedScope !== cacheScope()) return reject(401);
      }
      if ((readMethod && recQueries.has(path)) || (req.method === 'POST' && path === '/api/rec/read')) {
        let input = Object.fromEntries(params);
        if (!readMethod) {
          if (!sameOrigin || req.headers['x-refainery-request'] !== 'rec-read') return reject(403);
          if (req.headers['content-type'] !== 'application/json') return reject(415);
          try { input = JSON.parse(await body(2048)); }
          catch (error) { return reject(error.status ?? 400); }
          if (!authenticate()) return reject(401);
        }
        const answer = await recRequest(hub, path, input);
        if (!authenticate()) return reject(401);
        return answer.result ? send(200, answer.result, answer.mime) : reject(answer.status ?? 503);
      }
      // @relation(RF-SW-NOC-023, scope=line, role=Implementation)
      // The Goal Desk tab is retired: a bookmarked /goals lands on the sessions
      // page with the toolbar's settings popover already open.
      if (readMethod && path === '/goals') { res.writeHead(303, { Location: '/?tab=desk' }).end(); return; }
      if (readMethod) {
        if (path === '/helm/context' && foundry.has('/helm/')) {
          return send(200, { cacheScope: cacheScope(), writes: true });
        }
        const preview = foundry.get(path);
        if (preview) {
          foundryHeaders(res);
          return send(200, preview.content, preview.mime);
        }
        // @relation(RF-SW-NOC-002, RF-SW-NOC-003, scope=range_start, role=Implementation)
        const floorPage = path === '/sessions' || (path === '/' && params.has('tab'));
        const asset = assets.get(floorPage ? '/floor' : sessionPage ? 'detail' : path);
        // @relation(RF-SW-NOC-002, RF-SW-NOC-003, scope=range_end)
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
          if (messPage) res.setHeader('Content-Security-Policy', res.getHeader('Content-Security-Policy') + "; media-src 'self'");
          return send(200, asset.content, asset.mime);
        }
        if (messData) return messPreview ? send(200, messPreviewData) : reject(503);
        if (path === '/api/mess/events') {
          if (messPreview || !hub.onMessChange) return reject(404);
          if (req.method === 'HEAD') return send(200, '', 'text/event-stream; charset=utf-8');
          messFeed ??= createMessFeed(hub, pats);
          const unavailable = messFeed.connect(res, authenticate);
          if (unavailable) return reject(unavailable);
          return;
        }
        if (messReadQueries.some(([route]) => route === path)) {
          if (path === packsPath) res.setTimeout(78000);
          const answer = await readMess(hub, messPreview, path, params);
          if (!authenticate()) return reject(401);
          if ((path === mediaPath || path === packMediaPath) && answer.result) {
            const media = messMediaResponse(answer.result, params.has('download'));
            if (!media) return reject(503);
            res.setHeader('Content-Disposition', media.disposition);
            res.setHeader('Content-Length', media.bytes.length);
            return send(200, media.bytes, media.mime);
          }
          return answer.result ? send(200, answer.result) : reject(answer.status ?? 503);
        }
        // @relation(RF-SW-NOC-008, scope=range_start, role=Implementation)
        if (path === '/api/pi-sessions/events' || path === '/api/sync') {
          // @relation(RF-SW-NOC-010, scope=line, role=Implementation)
          const key = params.get('key'), saved = params.get('cursor'), ready = params.get('ready');
          if ((key !== null && !sessionKey.test(key)) || (saved !== null && !cursorPattern.test(saved)) ||
              (ready !== null && ready !== '1')) return reject(400);
          // @relation(RF-SW-NOC-008, scope=line, role=Implementation)
          if (req.method === 'HEAD') return hub.floorConnected?.() ? send(200, '', 'text/event-stream; charset=utf-8') : reject(503);
          // @relation(RF-SW-NOC-008, scope=range_end)
          // @relation(RF-SW-NOC-011, scope=line, role=Implementation)
          const status = await feed.connect(res, authenticate, { kind: path === '/api/sync' ? 'sync' : 'browser', key, saved, ready: ready === '1' });
          // @relation(RF-SW-NOC-008, scope=line, role=Implementation)
          if (status) return reject(status);
          return;
        }
        // @relation(RF-SW-NOC-002, RF-SW-NOC-008, scope=range_start, role=Implementation)
        if (path === '/api/pi-sessions') {
          const list = await feed.list();
          if (!authenticate()) return reject(401);
          return list ? send(200, list) : send(503, { error: hub.floorConnected?.() === false ?
            'No headless FLOOR is connected to NOC. Sessions and goals are unavailable until FLOOR connects.' :
            'NOC could not load session data from FLOOR. Retrying…' });
        // @relation(RF-SW-NOC-002, RF-SW-NOC-008, scope=range_end)
        }
      }
      // @relation(RF-SW-MAIL-003, scope=line, role=Implementation)
      if ((readMethod && mailReads.has(path)) || (path === mailPath && req.method === 'POST')) {
        if (messPreview) return reject(403);
        let action = path.slice(mailPath.length + 1), input = Object.fromEntries(params);
        if (!readMethod) {
          if (!sameOrigin || req.headers['x-refainery-request'] !== 'mess-mail') return reject(403);
          if (req.headers['content-type'] !== 'application/json') return reject(415);
          try {
            const data = JSON.parse(await body(16 * 1024 * 1024));
            if (!data || Array.isArray(data) || !['draft', 'review', 'queue', 'flag', 'move'].includes(data.action)) return reject(400);
            ({ action, ...input } = data);
          } catch (error) { return reject(error.status ?? 400); }
        }
        if (!authenticate()) return reject(401);
        const answer = await hub.callModule?.('mess', 'mess.mail', { action, input });
        if (!authenticate()) return reject(401);
        if (!answer?.result) return reject(answer?.status ?? 503);
        // @relation(RF-SW-MAIL-005, scope=line, role=Implementation)
        if (action === 'attachment') {
          const { name, data } = answer.result;
          const limit = 4 * 1024 * 1024;
          if (typeof data !== 'string' || data.length > Math.ceil(limit / 3) * 4) return reject(502);
          const bytes = Buffer.from(data, 'base64');
          if (bytes.length > limit || bytes.toString('base64') !== data) return reject(502);
          const filename = (typeof name === 'string' ? name : '').toWellFormed()
            .replace(/[\x00-\x1f\x7f/\\]/gu, '_').slice(0, 180).toWellFormed() || 'Attachment';
          const fallback = filename.replace(/[^\w. -]/gu, '_');
          const encoded = encodeURIComponent(filename).replace(/['()*]/gu, c => `%${c.charCodeAt(0).toString(16)}`);
          res.setHeader('Content-Disposition', `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`);
          res.setHeader('Content-Length', bytes.length);
          return send(200, bytes, 'application/octet-stream');
        }
        return send(200, answer.result);
      }
      if (path === packsPath && req.method === 'POST') {
        if (!sameOrigin || req.headers['x-refainery-request'] !== 'mess-packs') return reject(403);
        if (req.headers['content-type'] !== 'application/json') return reject(415);
        let message;
        try { message = JSON.parse(await body(4096)); }
        catch (error) { return reject(error.status ?? 400); }
        if (!message || Array.isArray(message) || Object.keys(message).length !== 2) return reject(400);
        if (!authenticate()) return reject(401);
        res.setTimeout(78000);
        const answer = await packMess(hub, messPreview, 'import', message);
        if (!authenticate()) return reject(401);
        return answer.result ? send(200, answer.result) : reject(answer.status ?? 503);
      }
      if ((path === sendPath || path === receiptPath) && req.method === 'POST') {
        const receipt = path === receiptPath;
        if (!sameOrigin || req.headers['x-refainery-request'] !== (receipt ? 'mess-read' : 'mess-send')) return reject(403);
        if (req.headers['content-type'] !== 'application/json') return reject(415);
        let message;
        try { message = JSON.parse(await body(16384)); }
        catch (error) { return reject(error.status ?? 400); }
        if (!authenticate()) return reject(401);
        const answer = await (receipt ? markMessRead : sendMess)(hub, messPreview, message);
        if (!authenticate()) return reject(401);
        return answer.result ? send(200, answer.result) : reject(answer.status ?? 503);
      }
      const readReceipt = path === '/api/pi-sessions/read' || session?.[2] === 'read';
      // @relation(RF-SW-NOC-025, scope=line, role=Implementation)
      const reply = session?.[2] === 'reply';
      const followup = session?.[2] === 'prompt' || reply;
      // @relation(RF-SW-NOC-008, RF-SW-NOC-009, scope=range_start, role=Implementation)
      if ((readMethod && (path === '/api/config' || (session && !readReceipt && !followup))) ||
          // @relation(RF-SW-NOC-008, RF-SW-NOC-009, scope=range_end)
          (req.method === 'POST' && (readReceipt || followup))) {
        // @relation(RF-SW-NOC-008, scope=range_start, role=Implementation)
        let op = path === '/api/config' ? 'config' : session?.[2] ?? 'detail', prompt, replyBody;
        if (session?.[2] === 'statistics/responses') op = 'responses';
        // @relation(RF-SW-NOC-008, scope=range_end)
        // @relation(RF-SW-NOC-003, scope=range_start, role=Implementation)
        if (req.method === 'POST') {
          op = reply ? 'reply' : followup ? 'prompt' : 'read';
          if (!sameOrigin || req.headers['x-refainery-request'] !== (reply ? 'reply' : followup ? 'submit' : 'read')) return reject(403);
          // @relation(RF-SW-NOC-003, RF-SW-NOC-012, scope=range_start, role=Implementation)
          if (followup) {
            if (req.headers['content-type'] !== 'application/json') return reject(415);
            let data;
            try { data = JSON.parse(await body(bodyLimit)); } catch (e) { return reject(e.status ?? 400); }
            if (reply) {
              if (!data || Object.keys(data).length !== 2 || typeof data.operationId !== 'string' ||
                  !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(data.operationId) || typeof data.message !== 'string' ||
                  !data.message.trim() || data.message.length > 65536 || query) return reject(400);
              replyBody = { operationId: data.operationId, message: data.message };
            } else {
              if (!data || Object.keys(data).length !== 1 || typeof data.prompt !== 'string') return reject(400);
              prompt = data.prompt;
            }
          // @relation(RF-SW-NOC-003, RF-SW-NOC-012, scope=range_end)
          } else req.resume();
        // @relation(RF-SW-NOC-003, scope=range_end)
        }
        // @relation(RF-SW-NOC-002, RF-SW-NOC-012, scope=line, role=Implementation)
        if (!authenticate()) return reject(401);
        // @relation(RF-SW-NOC-008, scope=range_start, role=Implementation)
        if (op === 'config') {
          if (req.method === 'HEAD') return hub.floorConnected?.() ? send(200, {}) : reject(503);
          res.setTimeout(45000);
        // @relation(RF-SW-NOC-008, scope=range_end)
        }
        // @relation(RF-SW-NOC-008, RF-SW-NOC-009, scope=line, role=Implementation)
        const { result, status, detail } = await hub.call('floor.sessionOperation', reply ? { op, key: session[1], ...replyBody } : { op, key: session?.[1], query, prompt });
        // @relation(RF-SW-NOC-002, scope=line, role=Implementation)
        if (!authenticate()) return reject(401);
        // @relation(RF-SW-NOC-012, RF-SW-NOC-007, scope=range_start, role=Implementation)
        if (status) {
          // @relation(RF-SW-NOC-007, scope=line, role=Implementation)
          if (reply && [502, 504].includes(status)) return send(504, { error: 'Reply outcome unknown. Resend the same operation without changing its text.' });
          if (followup && [502, 504].includes(status)) return send(504, { error: 'Follow-up outcome unknown. Check the transcript before sending again.' });
          return detail ? send(status, { error: detail }) : reject(status);
        }
        return send(followup ? 202 : 200, result);
      // @relation(RF-SW-NOC-012, RF-SW-NOC-007, scope=range_end)
      }
      const state = /^\/api\/request-state\/(request-[\w-]+)$/.exec(path);
      const action = /^\/api\/requests\/(request-[\w-]+)\/(cancel|wrap-up)$/.exec(path);
      // @relation(RF-SW-FLOOR-179, scope=line, role=Implementation)
      // Per-agent steering: request-scoped, addressed to one agent instance.
      const agentSteer = /^\/api\/requests\/(request-[\w-]+)\/agents\/(agent-\d{3,6})\/steer$/.exec(path);
      // @relation(RF-SW-NOC-001, scope=range_start, role=Implementation)
      if (readMethod) {
        const detail = /^\/api\/requests\/(request-[\w-]+)$/.exec(path);
        const route = state ? 'request-state' : detail ? 'requests' : routes.get(path);
        if (!route) return reject(404);
        const result = await intake(hub, route, { id: state?.[1] ?? detail?.[1] }, 'web');
        return send(result.status, detail && result.status === 200 ? result.body[0] : result.body);
      // @relation(RF-SW-NOC-001, scope=range_end)
      }
      // @relation(RF-SW-NOC-001, RF-SW-NOC-003, scope=range_start, role=Implementation)
      if ((path === '/api/requests' || action || agentSteer) && req.method === 'POST') {
        const type = agentSteer ? 'steer' : action?.[2] ?? 'submit';
        if (!sameOrigin || req.headers['x-refainery-request'] !== type) return reject(403);
        // @relation(RF-SW-NOC-003, scope=line, role=Implementation)
        if (req.headers['content-type'] !== 'application/json') return reject(415);
        // @relation(RF-SW-NOC-003, scope=range_start, role=Implementation)
        let params;
        try { params = JSON.parse(await body(bodyLimit)); }
        catch (error) { return reject(error.status ?? 400); }
        // A PAT may have been revoked while the body was arriving.
        // @relation(RF-SW-NOC-003, scope=range_end)
        if (!authenticate()) return reject(401);
        // @relation(RF-SW-NOC-003, RF-SW-NOC-006, RF-SW-NOC-007, scope=line, role=Implementation)
        const result = await intake(hub, type,
          agentSteer ? { ...params, id: agentSteer[1], agentId: agentSteer[2] }
            : action ? { ...params, id: action[1] } : params, 'web');
        // @relation(RF-SW-NOC-001, RF-SW-NOC-003, scope=range_end)
        return send(result.status, result.body);
      }
      reject(404);
    }
    void handle().catch(error => { if (!res.headersSent && !res.destroyed) reject(error.status ?? 500); });
  });
  server.setTimeout(20000, socket => socket.destroy());
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  return { host, port: server.address().port, close: () => new Promise(resolve => {
    messFeed?.close();
    server.close(resolve); server.closeAllConnections();
  }) };
}
