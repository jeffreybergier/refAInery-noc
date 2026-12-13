import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const script = await readFile(new URL('../source/public/mess-timeline.js', import.meta.url), 'utf8');
const read = runInNewContext(`${script}\nreadMessTimeline`);
const page = (ids, next) => ({ messages: ids.map(id => ({ id })), next });

test('catch-up walks back to the newest known message, in order without duplicate IDs', async () => {
  const cursors = [];
  const result = await read(from => {
    cursors.push(from);
    return from ? page(['known', 'new1', 'new2'], 'older') : page(['new2', 'new3'], 'next');
  }, new Set(['known']));
  assert.deepEqual(cursors, [undefined, 'next']);
  assert.deepEqual(Array.from(result.messages, row => row.id), ['new1', 'new2', 'new3']);
  assert.equal(result.next, 'older');
  // @relation(RF-SWT-MESS-015, scope=line, role=Test)
  assert.deepEqual(Array.from(result.updates, row => row.id), ['known']);
});

test('initial loading fetches just the newest page and repeated cursors terminate', async () => {
  const initial = await read(from => { assert.equal(from, undefined); return page(['first'], 'next'); }, new Set());
  assert.equal(initial.next, 'next');
  let calls = 0;
  const loop = await read(() => { calls++; return page(['new'], 'repeat'); }, new Set(['known']));
  assert.equal(calls, 2);
  assert.deepEqual(Array.from(loop.messages, row => row.id), ['new']);
});
