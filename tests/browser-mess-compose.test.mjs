import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { setImmediate as tick } from 'node:timers/promises';

const script = await readFile(new URL('../source/public/mess-compose.js', import.meta.url), 'utf8');
const line = { id: '!line:matrix.test', provider: 'line', account: 'primary', sendText: true };
const second = { id: '!second:matrix.test', provider: 'line', account: 'secondary', sendText: true };

function run(fetch, storage = new Map()) {
  const fields = new Map();
  const field = name => {
    if (!fields.has(name)) fields.set(name, Object.assign(new EventTarget(), { value: '' }));
    return fields.get(name);
  };
  const composer = runInNewContext(`${script}\nmessComposer`, {
    document: { getElementById: id => field(id.slice(5)) }, Event, fetch,
    sessionStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    TextEncoder, URLSearchParams, crypto, setTimeout: () => {},
    location: { reload() { assert.fail('unexpected sign-in'); } }, window: { confirm: () => false },
  });
  return { composer, field, storage, draft(text) { field('draft').value = text; field('draft').dispatchEvent(new Event('input')); },
    submit() { field('compose').dispatchEvent(new Event('submit', { cancelable: true })); } };
}

test('switching conversations during a send preserves both drafts and the exact selected routing', async () => {
  const writes = [];
  const reply = Promise.withResolvers();
  const ui = run(async (url, request) => {
    if (url.startsWith('/api/mess/send-status?')) return Response.json({ status: 'matrix-accepted' });
    assert.equal(url, '/api/mess/send');
    writes.push(JSON.parse(request.body));
    return reply.promise;
  });
  ui.composer.select(line);
  ui.draft('first\n👋');
  ui.submit();
  ui.submit();
  ui.composer.select(second);
  ui.draft('second draft');
  reply.resolve(Response.json({ eventId: '$accepted', status: 'matrix-accepted' }));
  await tick();
  assert.equal(ui.field('draft').value, 'second draft');
  assert.equal(writes.length, 1);
  assert.deepEqual({ ...writes[0], operationId: undefined }, { id: line.id, text: 'first\n👋',
    provider: 'line', account: 'primary', operationId: undefined });
  ui.composer.select(line);
  await tick();
  assert.equal(ui.field('draft').value, '');
  assert.match(ui.field('send-status').textContent, /Accepted by Matrix.*not confirmed/);
});

test('picker inserts custom emoji at the cursor and sends a sticker separately on explicit submit', async () => {
  const writes = [];
  const ui = run(async (url, request) => { writes.push(JSON.parse(request.body)); return Response.json({ status: 'matrix-accepted' }); });
  ui.composer.select({ ...line, sendArtwork: true });
  ui.draft('🐻 hello');
  ui.field('draft').selectionStart = ui.field('draft').selectionEnd = 2;
  ui.composer.pick({ id: 'emoji-a', kind: 'emoji' }, { id: 'bear', name: 'Bear' });
  assert.equal(writes.length, 0);
  ui.submit(); await tick();
  assert.equal(writes[0].text, '🐻 hello');
  assert.deepEqual(writes[0].artwork, [{ pack: 'emoji-a', asset: 'bear', at: 2 }]);
  ui.composer.pick({ id: 'sticker-1', kind: 'sticker' }, { id: 'bear', name: 'Bear' });
  assert.equal(writes.length, 1);
  ui.submit(); await tick();
  assert.equal(writes[1].text, '');
  assert.deepEqual(writes[1].artwork, [{ pack: 'sticker-1', asset: 'bear' }]);
});

test('an unknown send blocks a second dispatch even after the page reloads', async () => {
  let attempts = 0;
  const api = async (url) => {
    if (url.startsWith('/api/mess/send-status?')) return Response.json({ status: 'unknown' });
    attempts++;
    throw new Error('connection lost');
  };
  const before = run(api);
  before.composer.select(line);
  before.draft('may already have sent');
  before.submit();
  await tick();
  assert.match(before.field('send-status').textContent, /unknown/);
  const after = run(api, before.storage);
  after.composer.select(line);
  await tick();
  after.draft('retry');
  after.submit();
  assert.equal(after.field('send').disabled, true);
  assert.equal(attempts, 1);
});
