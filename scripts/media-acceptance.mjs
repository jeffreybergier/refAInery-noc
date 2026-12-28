#!/usr/bin/env node
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile, access } from 'node:fs/promises';
import { createServer as controlServer, request as controlRequest } from 'node:http';
import { createServer as secureServer, request as secureRequest } from 'node:https';
import { connect, createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';


const exec = promisify(execFile);
const harness = join(import.meta.dirname, 'media-fixture');
const tree = resolve(import.meta.dirname, '../../..');
const loop = '127.0.0.1';
const initialTime = Date.parse('2026-12-28T12:00:00Z');
const recPort = 17500; // inside the per-REC namespace only
const profiles = ['a', 'b', 'ro'];
const shellPaths = new Set(['/', '/boot.js', '/helm.js', '/helm.css', '/helm.wasm',
  '/noc-storage.mjs', '/noc-worker.mjs', '/noc-protocol.mjs',
  '/media-bridge.mjs', '/media-http.mjs', '/media-player.mjs', '/media-storage.mjs']);
const credential = () => randomBytes(32).toString('hex');
const toolEnv = { PATH: '/usr/bin:/bin', LANG: 'C' };
const write = (path, data) => writeFile(path, data, { mode: 0o600 });
const quietExec = async (file, args, cwd) => {
  try { return await exec(file, args, { cwd, env: { ...toolEnv, HOME: cwd }, timeout: 60000 }); }
  catch (err) { throw Error(`${file} fixture setup failed (${err.code ?? 'timeout'})`); }
};

async function makeTLS(dir) {
  const openssl = (...args) => quietExec('openssl', args, dir);
  await openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '2', '-subj',
    `/CN=Media acceptance ${credential().slice(0, 12)}`, '-addext', 'basicConstraints=critical,CA:TRUE,pathlen:0',
    '-addext', 'keyUsage=critical,keyCertSign,cRLSign', '-keyout', 'ca.key', '-out', 'ca.pem');
  await openssl('req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=localhost', '-keyout', 'leaf.key', '-out', 'leaf.csr');
  await write(join(dir, 'extensions'), 'basicConstraints=critical,CA:FALSE\nsubjectAltName=IP:127.0.0.1,DNS:localhost\nextendedKeyUsage=serverAuth\nkeyUsage=critical,digitalSignature,keyEncipherment\n');
  await openssl('x509', '-req', '-in', 'leaf.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial',
    '-days', '2', '-sha256', '-extfile', 'extensions', '-out', 'leaf.pem');
  await rm(join(dir, 'ca.key'));
  const [ca, key, cert] = await Promise.all(['ca.pem', 'leaf.key', 'leaf.pem'].map(path => readFile(join(dir, path))));
  return { ca, key, cert, minVersion: 'TLSv1.2' };
}

async function makeMedia(dir, name, size, rate, duration, frequency, videoDuration = duration) {
  const file = `${name}.mp4`;
  await quietExec('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i',
    `testsrc2=size=${size}:rate=${rate}:duration=${videoDuration}`,
    '-f', 'lavfi', '-i', `sine=frequency=${frequency}:sample_rate=48000`, '-t', String(duration),
    '-c:v', 'libx264', '-threads', '2', '-preset', 'ultrafast', '-profile:v', 'baseline', '-level', '3.0',
    '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', file], dir);
  const { stdout } = await quietExec('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file], dir);
  await write(join(dir, `${name}.probe.json`), stdout);
}

function listen(server, ...args) {
  server.listen(...args);
  return once(server, 'listening');
}
function stopServer(server, sockets = []) {
  if (!server?.listening) return;
  for (const socket of sockets) socket.destroy();
  return new Promise(resolve => server.close(resolve));
}
function track(server) {
  const sockets = new Set();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  return sockets;
}
function increment(counters, key, by = 1) { counters[key] = (counters[key] ?? 0) + by; }

export async function startFixture({ rec = process.env.MEDIA_FIXTURE_REC ?? join(tree, 'media-int/refAInery-rec'),
  noc = process.env.MEDIA_FIXTURE_NOC ?? resolve(import.meta.dirname, '..'), helmDirectory = process.env.MEDIA_FIXTURE_HELM, port = 0 } = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535 || (port && port < 1024) || port === 8000) throw Error('Invalid fixture port');
  [rec, noc] = await Promise.all([realpath(rec), realpath(noc)]);
  const loadNoc = file => import(pathToFileURL(join(noc, 'source', file)));
  const [{ listenForFloor }, { createPatStore }, { listenForWebListeners }] = await Promise.all([
    loadNoc('floor-hub.js'), loadNoc('pats.js'), loadNoc('web.js'),
  ]);
  // Fail before provisioning credentials when an incomplete integration checkout is supplied.
  for (const file of ['main', 'youtube-provider', 'youtube-catalog', 'media-acquisition', 'viewing-history']) {
    await access(join(rec, 'source', `${file}.mjs`));
  }
  const dir = await mkdtemp(join(tmpdir(), 'rf-media-'));
  const recDir = join(dir, 'rec'), cfg = join(recDir, 'config/rec');
  const socket = join(dir, 'control.sock'), ca = join(dir, 'ca.pem');
  const moduleKey = credential();
  let tls, backend, bridge, bridgeSockets, ctl, ctlSockets, hub, pats, child, childDone, ready;
  const gates = [];
  let serial = Promise.resolve();
  let network = 'online', pull = 'normal', held = 0, inFlight = 0, maxInFlight = 0, time = initialTime;
  let dropAck = false;
  let hubCounts = {}, traffic = {};
  const tokens = Object.fromEntries(profiles.map(profile => [profile, `rfn_${credential()}`]));
  const enabled = new Set(profiles);
  let provider = { fault: 'none', variant: 'seed' };
  const stateFile = name => join(recDir, name);
  const atomicWrite = async (name, data) => {
    await write(stateFile(`${name}.tmp`), data);
    await rename(stateFile(`${name}.tmp`), stateFile(name));
  };
  const setProvider = () => atomicWrite('provider.json', JSON.stringify(provider));
  const setClock = () => atomicWrite('clock', String(time));
  const writeCookie = () => atomicWrite('config/rec/youtube.cookies.txt', '# Netscape HTTP Cookie File\n'
    + `.youtube.com\tTRUE\t/\tTRUE\t0\tSAPISID\tFIXTURE-${credential()}\n`
    + `.youtube.com\tTRUE\t/\tTRUE\t0\tLOGIN_INFO\tFIXTURE-${credential()}\n`);
  const providerLog = async () => {
    const counts = {};
    for (const line of (await readFile(stateFile('provider.ndjson'), 'utf8')).trim().split('\n').filter(Boolean)) {
      increment(counts, JSON.parse(line).name);
    }
    return counts;
  };
  const status = async () => ({ ready, time, provider: await providerLog(), hub: hubCounts, traffic, held, inFlight, maxInFlight, network, pull });

  async function stopRec(crash = false) {
    if (!child) return;
    const running = child;
    child = undefined;
    ready = false;
    if (running.pid && running.exitCode === null && running.signalCode === null) {
      if (crash) running.kill('SIGKILL');
      else await write(stateFile('stop-rec'), '');
    }
    const deadline = setTimeout(() => running.kill('SIGKILL'), 2500).unref();
    try { await childDone; } finally { clearTimeout(deadline); }
  }
  async function startRec() {
    if (child) throw Error('Stop REC before starting it');
    await rm(stateFile('stop-rec'), { force: true });
    child = spawn('bwrap', ['--unshare-all', '--die-with-parent', '--new-session', '--clearenv',
      '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib', '/lib64', '--symlink', 'usr/bin', '/bin',
      '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--dir', '/etc',
      '--ro-bind', join(rec, 'source'), '/candidate/source', '--ro-bind', join(rec, 'node_modules'), '/candidate/node_modules',
      '--ro-bind', harness, '/harness', '--bind', recDir, '/fixture',
      '--ro-bind', join(harness, 'yt-dlp'), '/usr/bin/yt-dlp', '--chdir', '/candidate',
      '--setenv', 'HOME', '/tmp', '--setenv', 'PATH', toolEnv.PATH, '--setenv', 'LANG', 'C',
      '--setenv', 'REFAINERY_CONFIG_DIR', '../fixture/config', '--setenv', 'REFAINERY_STATE_DIR', '../fixture/state',
      '--setenv', 'REFAINERY_NOC_MODULE_PORT', String(recPort), '/usr/bin/node', '/harness/rec-child.mjs'],
    { env: toolEnv, stdio: ['ignore', 'ignore', 'pipe'] });
    let error, stderr = '';
    const running = child;
    childDone = new Promise(resolve => child.once('close', () => {
      if (child === running) ready = false;
      resolve();
    }));
    child.on('error', e => { error = e; });
    child.stderr.setEncoding('utf8').on('data', text => { stderr = (stderr + text).slice(-2048); });
    for (let i = 0; i < 120; i++) {
      if (error || child.exitCode !== null || child.signalCode !== null) break;
      if ((await hub.callModule('rec', 'rec.sync', {})).result) { ready = true; return; }
      await delay(50);
    }
    // stderr is intentionally not surfaced: setup errors can include private paths.
    throw Error(`REC did not register (${error?.code ?? child.exitCode ?? child.signalCode ?? 'timeout'}${stderr ? '; child emitted diagnostics' : ''})`);
  }

  async function act(input) {
    switch (input.op) {
      case 'status': return status();
      case 'advance':
        if (!Number.isSafeInteger(input.ms) || input.ms <= 0 || input.ms > 48 * 3600000) throw Error('Invalid clock advance');
        time += input.ms; await setClock(); break;
      case 'provider': {
        const { fault = provider.fault, variant = provider.variant } = input;
        if (!['none', 'incomplete', 'offline', 'auth-expired', 'hold-download', 'corrupt-download', 'mismatched-timeline'].includes(fault) ||
            !['seed', 'reordered'].includes(variant)) throw Error('Invalid provider control');
        provider = { fault, variant }; await setProvider(); break;
      }
      case 'rotate-cookie': await writeCookie(); break;
      case 'drop-cookie': await rm(stateFile('config/rec/youtube.cookies.txt'), { force: true }); break;
      case 'drop-ack': dropAck = true; break;
      case 'network':
        if (!['online', 'shell', 'cut'].includes(input.mode)) throw Error('Invalid network mode');
        network = input.mode;
        if (network !== 'online') for (const { sockets } of gates) for (const peer of sockets) peer.destroy();
        break;
      case 'pull':
        if (!['normal', 'hold'].includes(input.mode)) throw Error('Invalid pull mode');
        pull = input.mode; break;
      case 'revoke': case 'restore':
        if (!profiles.includes(input.profile)) throw Error('Invalid profile');
        if (input.op === 'revoke') enabled.delete(input.profile); else enabled.add(input.profile);
        await pats.refresh(); break;
      case 'stop': await stopRec(); break;
      case 'crash': await stopRec(true); break;
      case 'start': await startRec(); break;
      case 'restart': await stopRec(); await startRec(); break;
      case 'reset':
        await stopRec();
        await rm(stateFile('state'), { recursive: true, force: true });
        await write(stateFile('provider.ndjson'), '');
        provider = { fault: 'none', variant: 'seed' }; await setProvider(); await writeCookie();
        time = initialTime; await setClock();
        enabled.clear(); await pats.refresh(); profiles.forEach(profile => enabled.add(profile)); await pats.refresh();
        network = 'online'; pull = 'normal'; dropAck = false; hubCounts = {}; traffic = {}; maxInFlight = inFlight;
        await startRec(); break;
      default: throw Error('Unknown fixture operation');
    }
    return status();
  }

  let closing;
  const close = () => closing ??= (async () => {
    await stopServer(ctl, ctlSockets);
    await serial;
    await Promise.all(gates.map(({ server, sockets }) => stopServer(server, sockets)));
    await backend?.close(); pats?.close(); await stopRec();
    await stopServer(bridge, bridgeSockets); await hub?.close();
    await rm(dir, { recursive: true, force: true });
  })();
  try {
    await mkdir(cfg, { recursive: true, mode: 0o700 });
    await write(join(cfg, 'module.key'), moduleKey);
    await write(join(cfg, 'subscriptions.opml'), '<opml><body><outline text="Fixture News" xmlUrl="https://news.invalid/feed"/></body></opml>');
    await Promise.all([writeCookie(), setClock(), setProvider(), write(stateFile('provider.ndjson'), '')]);
    const setup = await Promise.allSettled([makeTLS(dir), makeMedia(recDir, 'short', '640x360', 24, 4, 440),
      makeMedia(recDir, 'long', '256x144', 4, 600, 523),
      makeMedia(recDir, 'misaligned', '640x360', 24, 4, 440, 1)]);
    const failed = setup.find(item => item.status === 'rejected');
    if (failed) throw failed.reason;
    tls = setup[0].value;
    hub = await listenForFloor({ port: 0, key: credential(), modules: { rec: moduleKey } });
    bridge = createServer(peer => {
      const module = connect(hub.port, loop);
      peer.pipe(module).pipe(peer);
      for (const [a, b] of [[peer, module], [module, peer]]) {
        a.on('error', () => b.destroy()); a.on('close', () => b.destroy());
      }
    });
    bridgeSockets = track(bridge);
    await listen(bridge, stateFile('hub.sock'));
    await startRec();
    pats = createPatStore(() => [...enabled].map(profile => tokens[profile]));
    await pats.refresh();
    const readOnly = pats.authenticate(tokens.ro);
    const peers = {
      onRecDisconnect: hub.onRecDisconnect,
      status: async () => ({ available: true, enabled: true, busy: false, halted: false }),
      call: async method => method === 'floor.sessionSnapshot' ? { result: { rows: [], requests: [] } } : { status: 404 },
      async callModule(role, rpc, input, context) {
        if (role !== 'rec') return { status: 404 };
        const counts = hubCounts;
        increment(counts, rpc);
        if (rpc !== 'rec.file') return hub.callModule(role, rpc, input, context);
        inFlight++; maxInFlight = Math.max(inFlight, maxInFlight);
        try {
          if (pull === 'hold') {
            held++;
            try { while (pull === 'hold') await delay(20, undefined, { signal: context.signal }); }
            catch { return { status: 503 }; }
            finally { held--; }
          }
          if (context.signal.aborted) return { status: 503 };
          const reply = await hub.callModule(role, rpc, input, context);
          if (reply.result?.data) increment(counts, 'fileBytes', Buffer.from(reply.result.data, 'base64').length);
          return reply;
        } finally { inFlight--; }
      },
    };
    // The gates inject only client-network faults. In shell mode, a literal
    // shell-asset allowlist also denies unknown paths and alternate spellings.
    const gate = async (protectedListener, bindPort) => {
      const handle = (req, res) => {
        if (network === 'cut') return req.socket.destroy();
        const shell = ['GET', 'HEAD'].includes(req.method) && shellPaths.has(req.url.split('?')[0]);
        increment(traffic, shell ? 'shellAttempts' : 'apiAttempts');
        if (!shell && network === 'shell') {
          increment(traffic, 'blocked');
          return res.writeHead(503, { 'Cache-Control': 'no-store' }).end();
        }
        if (!backend) return res.writeHead(503).end();
        const headers = { ...req.headers };
        const target = protectedListener ? backend.web : backend.local;
        const request = protectedListener ? secureRequest : controlRequest;
        if (!protectedListener) {
          // The trusted-local listener recognizes its own port only. Translate
          // the gate's local authority, but never translate a foreign origin.
          const authority = `${loop}:${server.address().port}`;
          if (headers.host !== authority || headers.origin && headers.origin !== `http://${authority}`) {
            return res.writeHead(403).end();
          }
          headers.host = `${loop}:${target.port}`;
          if (headers.origin) headers.origin = `http://${headers.host}`;
        }
        if (!shell) increment(traffic, 'apiForwarded');
        const upstream = request({ hostname: loop, port: target.port, path: req.url, ca: tls.ca,
          method: req.method, headers, agent: false }, incoming => {
          if (dropAck && protectedListener && req.method === 'POST' && req.url === '/api/rec/control' && incoming.statusCode === 200) {
            dropAck = false;
            increment(traffic, 'droppedAck');
            return res.destroy();
          }
          res.writeHead(incoming.statusCode, incoming.headers);
          incoming.on('error', () => res.destroy());
          incoming.pipe(res);
        });
        res.on('close', () => upstream.destroy());
        upstream.on('error', () => res.destroy());
        req.pipe(upstream);
      };
      const server = protectedListener ? secureServer(tls, handle) : controlServer(handle);
      server.on('connection', peer => { if (network === 'cut') peer.destroy(); });
      gates.push({ server, sockets: track(server) });
      await listen(server, bindPort, loop);
      return `${protectedListener ? 'https' : 'http'}://${loop}:${server.address().port}`;
    };
    const origin = await gate(true, port);
    backend = await listenForWebListeners({ hub: peers, pats, tls, helmDirectory, canWrite: identity => identity !== readOnly,
      publicOrigin: origin, port: 0, localPort: 0 });
    const local = await gate(false, 0);
    const info = { dir, origin, local, ca, socket, media: { short: stateFile('short.mp4'), long: stateFile('long.mp4') }, profiles: {} };
    for (const name of profiles) {
      const pat = join(dir, `${name}.pat`), headers = join(dir, `${name}.headers`), native = join(dir, `${name}.profile`);
      info.profiles[name] = { pat, headers, native };
      await Promise.all([write(pat, `${tokens[name]}\n`), write(headers, `Authorization: Bearer ${tokens[name]}\n`),
        write(native, `${origin}\n${tokens[name]}\n`)]);
    }
    await write(join(dir, 'fixture.json'), JSON.stringify(info, null, 2) + '\n');
    ctl = controlServer(async (req, res) => {
      if (req.method !== 'POST' || req.url !== '/') return res.writeHead(405).end();
      try {
        let body = '';
        for await (const chunk of req) {
          body += chunk;
          if (body.length > 2048) return res.writeHead(413).end();
        }
        const input = JSON.parse(body);
        // Serialize restarts/clock and fixture-boundary mutations, never client traffic.
        const result = serial.then(() => act(input));
        serial = result.catch(() => {});
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(await result));
      } catch {
        res.writeHead(400).end('{"error":"fixture_control_failed"}');
      }
    });
    ctlSockets = track(ctl);
    await listen(ctl, socket);
    return { info, close, act, async readCompleted(revision) {
      // Byte oracle only: never seed or alter product state through SQL.
      const db = new DatabaseSync(stateFile('state/rec/library.sqlite'), { readOnly: true });
      try {
        const row = db.prepare('SELECT backing FROM media_rep WHERE revision = ?').get(revision.slice(3));
        if (!/^[a-f0-9]{64}$/.test(row?.backing)) throw Error('No such completed fixture revision');
        return await readFile(stateFile(`state/rec/media/completed/${row.backing}`));
      } finally { db.close(); }
    } };
  } catch (error) { await close(); throw error; }
}

function sendControl(socketPath, command) {
  return new Promise((resolve, reject) => {
    const req = controlRequest({ socketPath, method: 'POST', path: '/' }, async res => {
      try {
        let data = '';
        for await (const chunk of res) data += chunk;
        if (res.statusCode !== 200) throw Error(`Fixture control failed (${res.statusCode})`);
        resolve(data);
      } catch (e) { reject(e); }
    });
    req.on('error', reject);
    req.end(command);
  });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const [verb, ...args] = process.argv.slice(2);
    if (verb === 'ctl' && args.length === 2) console.log(await sendControl(args[0], args[1]));
    else if (verb === 'serve' && args.length <= 1) {
      const f = await startFixture({ port: args.length ? Number(args[0]) : 0 });
      for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, f.close);
      console.log(JSON.stringify(f.info));
    } else throw Error("Usage: media-acceptance.mjs serve [port] | ctl <socket> '<JSON command>'");
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
