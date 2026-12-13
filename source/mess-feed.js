// Invalidations are deliberately ephemeral. Every connection starts with a full refresh.
export function createMessFeed(hub, pats) {
  const clients = new Set();
  function write(client, frame) {
    if (!client.authenticate() || !client.response.write(frame)) client.response.destroy();
  }
  const invalidate = data => {
    const frame = `event: changed\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of clients) write(client, frame);
  };
  const unsubscribe = hub.onMessChange?.(invalidate);
  const revoke = pats.onChange?.(() => {
    for (const client of clients) if (!client.authenticate()) client.response.destroy();
  });
  const heartbeat = setInterval(() => {
    for (const client of clients) write(client, ': keepalive\n\n');
  }, 15000).unref();
  return {
    connect(response, authenticate) {
      if (clients.size >= 64) return 503;
      const client = { response, authenticate };
      response.once('close', () => clients.delete(client));
      clients.add(client);
      response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Accel-Buffering': 'no' });
      write(client, 'event: changed\ndata: {}\n\n');
    },
    close() {
      unsubscribe?.(); revoke?.(); clearInterval(heartbeat);
      for (const client of clients) client.response.destroy();
      clients.clear();
    },
  };
}
