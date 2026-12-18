import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const script = await readFile(new URL('../source/public/mess-rich.js', import.meta.url), 'utf8');
function element(tag, text) {
  return { tag, textContent: text, children: [], listeners: {}, append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; }, addEventListener(event, fn) { this.listeners[event] = fn; } };
}
const { build, renderBody } = runInNewContext(`${script}\n({ build: renderMessRich, renderBody: renderMessBody })`, { element, URLSearchParams });
const room = '!room:matrix.test';

// @relation(RF-SWT-MESS-016, scope=range_start, role=Test)
test('renders media on demand and safe same-origin downloads; shows load failure', async () => {
  for (const [kind, tag] of [['image', 'img'], ['sticker', 'img'], ['video', 'video'], ['audio', 'audio'], ['file', undefined]]) {
    const row = element('li');
    build(row, { id: '$?!', media: { kind, available: true, name: '<script>' } }, room, () => assert.fail());
    const box = row.children[0];
    assert.equal(box.children[0].textContent, '<script>');
    const link = box.children[1];
    assert.equal(link.href, '/api/mess/media?id=%21room%3Amatrix.test&event=%24%3F%21&download=1');
    if (!tag) { assert.equal(box.children.length, 2); continue; }
    if (kind !== 'sticker') box.children[2].listeners.click();
    const preview = box.children[kind === 'sticker' ? 2 : 3];
    assert.equal(preview.tag, tag);
    assert.equal(preview.src, '/api/mess/media?id=%21room%3Amatrix.test&event=%24%3F%21');
    preview.listeners.error();
    assert.match(box.children.at(-1).textContent, /unavailable/i);
  }
});

test('renders inline emoji in order with an event-scoped URL and literal fallback', () => {
  const body = renderBody({ id: '$abc', text: 'fallback', parts: [
    { text: 'before ' }, { emoji: '<bear>', available: true }, { text: ' after ' }, { emoji: ':missing:' },
  ] }, room);
  assert.equal(body.children[0].textContent, 'before ');
  assert.equal(body.children[1].tag, 'img');
  assert.equal(body.children[1].src, '/api/mess/media?id=%21room%3Amatrix.test&event=%24abc&part=1');
  assert.equal(body.children[1].alt, '<bear>');
  assert.equal(body.children[2].textContent, ' after ');
  assert.equal(body.children[3].textContent, ':missing:');
});

test('previews exact reply and thread targets; deduplicates reaction pages', async () => {
  const row = element('li'), calls = [];
  build(row, { id: '$child', replyTo: '$reply', threadRoot: '$root', edited: true }, room, async (path, params) => {
    calls.push([path, { ...params }]);
    if (path === 'event') return { sender: 'A', text: '<b>quoted</b>' };
    if (params.kind === 'thread') return { items: [{ id: '$child', sender: 'B', text: 'thread item' }], next: null };
    return { items: [{ id: '$reaction', sender: '@a:matrix.test', key: '👍' }], next: params.from ? null : 'page2' };
  });
  assert.match(row.children[0].textContent, /edited/i);
  const [reply, reactions, thread] = row.children.slice(1);
  for (const details of [reply, reactions, thread]) { details.open = true; await details.listeners.toggle(); }
  assert.deepEqual(calls, [['event', { id: room, event: '$reply' }], ['relations', { id: room, event: '$child', kind: 'reactions' }], ['relations', { id: room, event: '$root', kind: 'thread' }]]);
  const reactionBody = reactions.children[1];
  assert.match(JSON.stringify(reactionBody.children), /partial/i);
  await reactionBody.children.at(-1).listeners.click();
  assert.match(JSON.stringify(reactionBody.children), /👍 × 1/);
  assert.doesNotMatch(JSON.stringify(reactionBody.children), /partial|× 2/i);
  assert.match(JSON.stringify(reply.children), /<b>quoted<\/b>/);
  assert.match(JSON.stringify(thread.children), /thread item/);
});
// @relation(RF-SWT-MESS-016, scope=range_end)
