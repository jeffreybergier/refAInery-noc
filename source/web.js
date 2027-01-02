import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import { bodyLimit, failure, intake } from './intake.js';
import { createSessionFeed, cursorPattern, sessionKey } from './session-feed.js';
import { createMessFeed } from './mess-feed.js';
import { imagePath, imageSender, markMessRead, mediaPath, messReadQueries, packMediaPath, packMess, packsPath, readMess, receiptPath, sendMess, sendPath } from './mess-reads.js';
import { messMediaResponse } from './mess-media.js';
import { helmHeaders, loadHelm } from './helm.js';
import { createMediaHandler } from './rec-media.js';
import { mediaRoutes } from './rec-media-wire.js';
import { docFormat, documentQueries, documentResponse, selectorsOK, withoutMailHTML } from './document-wire.js';
import { recQueries, recRequest } from './rec.js';
import { createPodcastHandler } from './rec-podcast.js';
import { podcastRoutes } from './rec-podcast-wire.js';
import { createBunk } from './bunk.js';
import { syncPath as bunkSyncPath } from './bunk/wire.js';

const html = 'text/html; charset=utf-8';
const routes = new Map([['/api/status', 'status'], ['/api/roots', 'roots'], ['/api/requests', 'requests']]);
const sessionRoute = /^\/api\/pi-sessions\/([a-f0-9]{64})(?:\/(statistics(?:\/responses)?|read|prompt|reply|retention))?$/;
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
  ...messReadQueries, ...mailReads, ...recQueries,
  ['/api/config', []], ['/api/pi-sessions/events', ['key']], ['/api/sync', ['cursor', 'ready', 'once']],
  ['detail', ['offset', 'tip', 'tier', 'order', 'errors', 'usage', 'after', 'format']], ['statistics/responses', ['offset']],
]);

export async function listenForWeb(options) {
  const feed = createSessionFeed(options.hub, options.pats, options.feedOptions);
  try {
    const media = createMediaHandler(options.hub, options.pats);
    const podcast = createPodcastHandler(options.hub, options.pats);
    const bunk = createBunk(options.bunk);
    const web = await listen(options, feed, false, await loadHelm(options.helmDirectory), media, podcast, bunk);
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
    const helm = await loadHelm(options.helmDirectory);
    const media = createMediaHandler(options.hub, options.pats);
    const podcast = createPodcastHandler(options.hub, options.pats);
    // @relation(RF-SW-NOC-001, scope=line, role=Implementation)
    const bunk = createBunk(options.bunk);
    const images = imageSender(options.hub);
    const web = await listen(options, feed, false, helm, media, podcast, bunk, images);
    listeners.push(web);
    // @relation(RF-SW-NOC-001, scope=line, role=Implementation)
    const local = await listen({ hub: options.hub, pats: options.pats, port: localPort }, feed, true, helm, media, podcast, bunk, images);
    listeners.push(local);
    return { web, local, close };
  } catch (error) { await close(); throw error; }
}

// @relation(RF-SW-NOC-001, scope=line, role=Implementation)
async function listen({ hub, pats, port, host = '127.0.0.1', publicOrigin, tls }, feed, localOnly, helm, media, podcast, bunk, images = imageSender(hub)) {
  const origin = publicOrigin ? new URL(publicOrigin) : undefined;
  if (origin && (origin.protocol !== 'https:' || origin.origin !== publicOrigin)) throw new Error('Expected an HTTPS public origin.');
  if (host === 'localhost') host = '127.0.0.1';
  if (!['127.0.0.1', '0.0.0.0'].includes(host)) throw new Error('Invalid NOC web bind address.');
  if (host === '0.0.0.0' && (!tls || !origin)) throw new Error('Network bind requires TLS and an HTTPS public origin.');
  const [loginTemplate, loginStyle] = await Promise.all(['login.html', 'login.css'].map(file =>
    readFile(new URL(`./public/${file}`, import.meta.url), 'utf8')));
  const loginHash = createHash('sha256').update(loginStyle).digest('base64');
  const login = loginTemplate.replace('<!--LOGIN_STYLES-->', () => loginStyle);
  let messFeed;
  const server = (tls ? createSecureServer : createServer)({ ...tls, requestTimeout: 45000, headersTimeout: 5000,
    maxHeaderSize: 8192 }, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    const write = (status, bytes, mime = 'application/json; charset=utf-8') => {
      // @relation(RF-SW-NOC-001, scope=line, role=Implementation)
      if (status === 401) res.setHeader('WWW-Authenticate', 'Bearer');
      // no-referrer also suppresses the Origin needed for same-origin browser POSTs.
      if (mime === html) res.setHeader('Referrer-Policy', 'same-origin');
      res.writeHead(status, { 'Content-Type': mime });
      res.end(bytes);
    };
    const send = (status, body, mime = 'application/json; charset=utf-8') =>
      write(status, mime.startsWith('application/json') ? JSON.stringify(body) : body, mime);
    const reject = status => send(status, failure(status).body);
    function signIn(invalid = false) {
      res.setHeader('Content-Security-Policy', `default-src 'none'; style-src 'sha256-${loginHash}'; img-src data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`);
      return send(401, login.replace('<!--LOGIN_ERROR-->', invalid ?
        '<p class="login-error" role="alert">That token wasn’t accepted. Check it and try again.</p>' : ''), html);
    }
    async function body(limit, bytes = false) {
      let size = 0;
      const overLimit = { value: false };
      const chunks = [];
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > limit) {
          if (bytes) {
            res.setHeader('Connection', 'close');
            throw Object.assign(new Error(), { status: 413 });
          }
          overLimit.value = true; continue;
        }
        chunks.push(chunk);
      }
      // Drain the request before rejecting so a large upload does not reset the socket.
      if (overLimit.value) throw Object.assign(new Error(), { status: 413 });
      const content = Buffer.concat(chunks);
      return bytes ? content : content.toString('utf8');
    }
    async function handle() {
      const [path, query = ''] = (req.url ?? '/').split(/\?(.*)/s, 2);
      const mediaRoute = mediaRoutes.get(path), podcastRoute = podcastRoutes.get(path);
      const bunkRoute = path === bunkSyncPath;
      if (bunkRoute && !bunk) return reject(404);
      const boundedRoute = mediaRoute ?? podcastRoute;
      if (boundedRoute || bunkRoute) res.setHeader('Cache-Control', 'private, no-store');
      const invalidQuery = () => mediaRoute ? send(400, { error: 'invalid_request' }) : reject(400);
      if (query.length > 4096) return invalidQuery();
      const browserPage = path === '/';
      const session = sessionRoute.exec(path);
      const params = new URLSearchParams(query);
      const route = session ? session[2] ?? 'detail' : path;
      const allowed = session?.[2] === 'read' ? ['at','goal','unreadGoal'] : boundedRoute?.keys ?? queryKeys.get(route) ?? [];
      const documentKeys = boundedRoute ? undefined : documentQueries.get(route);
      const v1 = !boundedRoute && params.get('format') === docFormat;
      if ([...params].some(([name, value]) => /rfn_[a-f0-9]{64}/i.test(name) || /rfn_[a-f0-9]{64}/i.test(value))) return reject(401);
      const unknown = [...params.keys()].some(name => !allowed.includes(name) && !documentKeys?.includes(name));
      const duplicate = [...params.keys()].some(name => params.getAll(name).length !== 1);
      if (!boundedRoute && !bunkRoute && unknown && !v1) return reject(401);
      if (!boundedRoute && !bunkRoute && duplicate) return invalidQuery();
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
        res.writeHead(303, { Location: '/', 'Set-Cookie': `rfn_session=${id}; Path=/; HttpOnly; SameSite=Strict; Max-Age=28800${secure ? '; Secure' : ''}` }).end();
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
        if (!helm.has('/') || expectedScope !== cacheScope()) return reject(401);
      }
      // @relation(RF-SW-BUNK-NOC, scope=range_start, role=Implementation)
      if (bunkRoute) {
        if (req.method !== 'GET') {
          res.setHeader('Allow', 'GET');
          return reject(405);
        }
        if (req.headers['transfer-encoding'] || (req.headers['content-length'] && req.headers['content-length'] !== '0')) return reject(400);
        try { decodeURIComponent(query); } catch { return reject(400); }
        const authorized = () => authenticate() === identity;
        const { status, json } = await bunk(params, identity, authorized);
        if (!authorized()) return reject(401);
        if (status === 503) return send(503, { error: 'BUNK is busy.' });
        return status ? reject(status) : write(200, json);
      }
      // @relation(RF-SW-BUNK-NOC, scope=range_end)
      // @relation(RF-SW-MEDIA-NOC-001, scope=range_start, role=Implementation)
      if (mediaRoute) {
        if (unknown || duplicate) return invalidQuery();
        return media({ route: mediaRoute, req, res, params, sameOrigin, authenticate: () => authenticate() === identity,
          readBody: () => body(4096, true), send });
      }
      // @relation(RF-SW-MEDIA-NOC-001, scope=range_end)
      // @relation(RF-SW-NOC-POD-001, scope=range_start, role=Implementation)
      if (podcastRoute) {
        if (unknown || duplicate) return invalidQuery();
        return podcast({ route: podcastRoute, req, res, params, sameOrigin, authenticate: () => authenticate() === identity,
          readBody: () => body(4096, true), send, reject });
      }
      // @relation(RF-SW-NOC-POD-001, scope=range_end)
      // @relation(RF-SW-DOC-006, scope=range_start, role=Implementation)
      const inputQuery = Object.fromEntries(params);
      const hasDocumentSelector = documentKeys && (params.has('format') || documentKeys.some(key => params.has(key)));
      if (v1 || hasDocumentSelector || path === `${mailPath}/content`) {
        if (!readMethod || unknown || !documentKeys || !selectorsOK(route,inputQuery)) return reject(400);
        // URLSearchParams replaces invalid UTF-8. Do not forward a different
        // identity than the one the caller actually encoded.
        if (v1 || params.has('ref')) {
          try { decodeURIComponent(query); } catch { return reject(400); }
        }
      }
      const stillAuthorized = () => authenticate() === identity;
      function sendDocument(answer) {
        if (!stillAuthorized()) return reject(401);
        if (answer.status) return reject(answer.status);
        const {json,status} = documentResponse(route,answer.result,inputQuery);
        return status ? reject(status) : write(200,json);
      }
      // @relation(RF-SW-DOC-006, scope=range_end)
      if ((readMethod && recQueries.has(path)) || (req.method === 'POST' && ['/api/rec/read','/api/rec/purge'].includes(path))) {
        let input = inputQuery;
        if (!readMethod) {
          if (!sameOrigin || req.headers['x-refainery-request'] !== (path==='/api/rec/purge' ? 'rec-purge' : 'rec-read')) return reject(403);
          if (req.headers['content-type'] !== 'application/json') return reject(415);
          try { input = JSON.parse(await body(2048)); }
          catch (error) { return reject(error.status ?? 400); }
          if (!authenticate()) return reject(401);
        }
        const answer = await recRequest(hub, path, input, stillAuthorized);
        if (v1 && path !== '/api/rec/media') return sendDocument(answer);
        if (!stillAuthorized()) return reject(401);
        return answer.result ? send(200, answer.result, answer.mime) : reject(answer.status ?? 503);
      }
      if (readMethod) {
        if (path === '/api/context' && helm.has('/')) {
          // @relation(RF-SW-BUNK-NOC, scope=line, role=Implementation)
          return send(200, { cacheScope: cacheScope(), ...(bunk && { bunk: true }) });
        }
        if (browserPage && !helm.has('/')) return reject(503);
        const asset = helm.get(path);
        if (asset) {
          helmHeaders(res);
          return send(200, asset.content, asset.mime);
        }
        if (path === '/api/mess/events') {
          if (!hub.onMessChange) return reject(404);
          if (req.method === 'HEAD') return send(200, '', 'text/event-stream; charset=utf-8');
          messFeed ??= createMessFeed(hub, pats);
          const unavailable = messFeed.connect(res, authenticate);
          if (unavailable) return reject(unavailable);
          return;
        }
        if (messReadQueries.some(([route]) => route === path)) {
          if (path === packsPath) res.setTimeout(78000);
          const answer = await readMess(hub, path, params);
          if (v1) return sendDocument(answer);
          if (!authenticate()) return reject(401);
          if ((path === mediaPath || path === packMediaPath) && answer.result) {
            const media = messMediaResponse(answer.result, params.has('download'));
            if (!media || (params.has('rendition') && !['image/jpeg','image/png'].includes(media.mime))) return reject(503);
            res.setHeader('Content-Disposition', media.disposition);
            res.setHeader('Content-Length', media.bytes.length);
            return send(200, media.bytes, media.mime);
          }
          return answer.result ? send(200, answer.result) : reject(answer.status ?? 503);
        }
        // @relation(RF-SW-NOC-008, scope=range_start, role=Implementation)
        if (path === '/api/pi-sessions/events' || path === '/api/sync') {
          // @relation(RF-SW-NOC-010, scope=line, role=Implementation)
          const key = params.get('key'), saved = params.get('cursor'), ready = params.get('ready'), once = params.get('once');
          if ((key !== null && !sessionKey.test(key)) || (saved !== null && !cursorPattern.test(saved)) ||
              (ready !== null && ready !== '1') || (once !== null && once !== '1')) return reject(400);
          // @relation(RF-SW-NOC-008, scope=line, role=Implementation)
          if (req.method === 'HEAD') return hub.floorConnected?.() ? send(200, '', 'text/event-stream; charset=utf-8') : reject(503);
          // @relation(RF-SW-NOC-008, scope=range_end)
          // @relation(RF-SW-NOC-011, scope=line, role=Implementation)
          const status = await feed.connect(res, authenticate, { kind: path === '/api/sync' ? 'sync' : 'browser',
            key, saved, ready: ready === '1', once: once === '1' });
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
        let action = path.slice(mailPath.length + 1), input = inputQuery;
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
        if (v1) return sendDocument(answer ?? {status:503});
        if (!authenticate()) return reject(401);
        if (!answer?.result) return reject(answer?.status ?? 503);
        // @relation(RF-SW-MAIL-005, scope=line, role=Implementation)
        if (action === 'attachment') {
          const { name, data } = answer.result;
          const limit = 25 * 1024 * 1024;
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
        // @relation(RF-SW-MAIL-DOC-001, scope=line, role=Implementation)
        if (readMethod) return write(200,JSON.stringify(answer.result,withoutMailHTML));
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
        const answer = await packMess(hub, 'import', message);
        if (!authenticate()) return reject(401);
        return answer.result ? send(200, answer.result) : reject(answer.status ?? 503);
      }
      // @relation(RF-SW-NOC-033, scope=range_start, role=Implementation)
      if (path === imagePath && req.method === 'POST') {
        if (!sameOrigin || req.headers['x-refainery-request'] !== 'mess-send-image') return reject(403);
        if (req.headers['content-type'] !== 'application/json') return reject(415);
        if (query) return reject(400);
        res.setTimeout(45000);
        const authorized = () => authenticate() === identity;
        const answer = await images(body, authorized);
        if (!authorized()) return reject(401);
        return answer.result ? send(200, answer.result) : reject(answer.status ?? 503);
      }
      // @relation(RF-SW-NOC-033, scope=range_end)
      if ((path === sendPath || path === receiptPath) && req.method === 'POST') {
        const receipt = path === receiptPath;
        if (!sameOrigin || req.headers['x-refainery-request'] !== (receipt ? 'mess-read' : 'mess-send')) return reject(403);
        if (req.headers['content-type'] !== 'application/json') return reject(415);
        let message;
        try { message = JSON.parse(await body(16384)); }
        catch (error) { return reject(error.status ?? 400); }
        if (!authenticate()) return reject(401);
        const answer = await (receipt ? markMessRead : sendMess)(hub, message);
        if (!authenticate()) return reject(401);
        return answer.result ? send(200, answer.result) : reject(answer.status ?? 503);
      }
      // @relation(RF-SW-NOC-031, scope=range_start, role=Implementation)
      if (session?.[2] === 'retention') {
        if (req.method !== 'POST') return reject(405);
        if (!sameOrigin || req.headers['x-refainery-request'] !== 'retention') return reject(403);
        if (req.headers['content-type'] !== 'application/json') return reject(415);
        let data;
        try { data = JSON.parse(await body(128)); } catch (e) { return reject(e.status ?? 400); }
        if (query || typeof data?.keepForever !== 'boolean' || Object.keys(data).length !== 1) return reject(400);
        if (!authenticate()) return reject(401);
        const { result, status } = await hub.call('floor.sessionOperation', {
          op: 'retention', key: session[1], keepForever: data.keepForever,
        });
        if (!authenticate()) return reject(401);
        if (status || result?.keepForever !== data.keepForever) return reject(status ?? 502);
        return send(200, result);
      }
      // @relation(RF-SW-NOC-031, scope=range_end)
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
          } else {
            if (params.has('at') && !/^[\w-]{43}$/.test(params.get('at'))) return reject(400);
            req.resume();
          }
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
        let operation = reply ? { op, key: session[1], ...replyBody } : { op, key: session?.[1], query, prompt };
        if (op === 'read' && (params.has('goal') || params.has('unreadGoal'))) {
          const unread = params.has('unreadGoal');
          const saved = params.get(unread ? 'unreadGoal' : 'goal');
          if (!session || params.size !== 1 || !cursorPattern.test(saved)) return reject(400);
          const revision = feed.goalRevision(session[1],saved);
          if (!revision) return reject(409);
          operation = {op:unread ? 'unread-goal' : 'read-goal',key:session[1],query:`at=${revision}`};
        }
        const answer = await hub.call('floor.sessionOperation', operation);
        if (v1) return sendDocument(answer);
        const { result, status, detail } = answer;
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
  // Let HELM's 30-second deadline fire before dropping an ordinary response.
  // A browser may otherwise transparently replay a POST on a lost connection.
  server.setTimeout(35000, socket => socket.destroy());
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  return { host, port: server.address().port, close: () => new Promise(resolve => {
    messFeed?.close();
    server.close(resolve); server.closeAllConnections();
  }) };
}
