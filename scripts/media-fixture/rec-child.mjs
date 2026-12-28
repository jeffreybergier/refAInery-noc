// Runs inside a fresh network/PID namespace. The sole bridge is to the host's
// private fixture hub socket; no resolver, proxy, external interface or route.
import { readFileSync, existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { createServer, connect } from 'node:net';
import { once } from 'node:events';
import { Library } from '/candidate/source/library.mjs';
import { feed, subscriptions } from '/candidate/source/feeds.mjs';

process.umask(0o077);
Date.now = () => Number(readFileSync('/fixture/clock', 'utf8'));
// Seed through REC's ordinary RSS ingestion API, not synthetic sync replies or
// SQL writes. The sentinel feed is never reachable from this namespace.
const database = '/fixture/state/rec/library.sqlite';
if (!existsSync(database)) {
  await mkdir('/fixture/state/rec', { recursive: true, mode: 0o700 });
  const xml = readFileSync('/fixture/config/rec/subscriptions.opml', 'utf8');
  const [source] = subscriptions(xml);
  const db = new Library(database);
  try {
    db.configure(xml);
    db.receive(source, feed('<rss version="2.0"><channel><title>Fixture News</title><item><guid>seed-1</guid>' +
      '<title>Fixture headline</title><description>Generated locally.</description></item></channel></rss>', source.url), {}, Date.now());
  } finally { db.close(); }
}
const port = Number(process.env.REFAINERY_NOC_MODULE_PORT);
const hub = createServer(peer => {
  const host = connect('/fixture/hub.sock');
  peer.pipe(host).pipe(peer);
  peer.on('error', () => host.destroy());
  host.on('error', () => peer.destroy());
  peer.on('close', () => host.destroy());
  host.on('close', () => peer.destroy());
});
hub.listen(port, '127.0.0.1');
await once(hub, 'listening');
const watch = setInterval(() => {
  if (!existsSync('/fixture/stop-rec')) return;
  clearInterval(watch);
  hub.close();
  process.emit('SIGTERM');
}, 50);
try { await import('/candidate/source/main.mjs'); }
finally { clearInterval(watch); hub.close(); }
