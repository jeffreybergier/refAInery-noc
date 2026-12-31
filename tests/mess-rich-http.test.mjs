import test from 'node:test';
import assert from 'node:assert/strict';
import { createPatStore } from '../source/pats.js';
import { listenForWebListeners } from '../source/web.js';

const pat = `rfn_${'9'.repeat(64)}`;
const headers = { Authorization: `Bearer ${pat}` };
const query = new URLSearchParams({ id: '!room:matrix.test', event: '$one' });

// @relation(RF-SWT-MESS-014, RF-SWT-MESS-015, scope=range_start, role=Test)
test('rich Matrix routes use listener authorization and serve only safe inline media', async t => {
  const calls = [];
  let mime = 'image/png';
  const pats = createPatStore(() => [pat]);
  await pats.refresh();
  t.after(pats.close);
  const hub = { async callModule(role, method, args) {
    calls.push([role, method, args]);
    return { result: method === 'mess.media' || args.action === 'media' ? { data: 'YWJj', mime, kind: 'image', name: 'name".png' } : { id: args.event } };
  } };
  const web = await listenForWebListeners({ hub, pats, port: 0, localPort: 0 });
  t.after(web.close);
  const local = `http://127.0.0.1:${web.local.port}`, remote = `http://127.0.0.1:${web.web.port}`;
  const path = `/api/mess/media?${query}`;
  assert.equal((await fetch(remote + path)).status, 401);
  assert.equal((await fetch(local + path, { headers: { Origin: 'https://elsewhere.test' } })).status, 403);
  assert.equal(calls.length, 0);
  const image = await fetch(local + path);
  assert.equal(image.headers.get('content-type'), 'image/png');
  assert.equal(image.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(await image.text(), 'abc');
  mime = 'image/svg+xml';
  const svg = await fetch(remote + path, { headers });
  assert.equal(svg.headers.get('content-type'), 'application/octet-stream');
  assert.match(svg.headers.get('content-disposition'), /^attachment;/);
  assert.equal((await fetch(local + path + '&download=1')).headers.get('content-type'), 'application/octet-stream');
  assert.deepEqual(await (await fetch(local + `/api/mess/event?${query}`)).json(), { id: '$one' });
  assert.equal((await fetch(remote + `/api/mess/relations?${query}&kind=thread`)).status, 401);
  assert.equal((await fetch(remote + `/api/mess/relations?${query}&kind=thread`, { headers })).status, 200);
  assert.deepEqual(calls.map(call => call[1]), ['mess.media', 'mess.media', 'mess.media', 'mess.event', 'mess.relations']);
  assert.equal((await fetch(local + '/api/mess/media?id=!room:matrix.test&event=https://elsewhere.test/')).status, 400);
  assert.equal((await fetch(remote + path + '&part=1')).status, 401);
  assert.equal((await fetch(local + path + '&part=64')).status, 400);
  assert.equal((await fetch(local + path + '&part=01')).status, 400);
  mime = 'image/png';
  assert.equal((await fetch(remote + path + '&part=1', { headers })).headers.get('content-type'), 'image/png');
  assert.deepEqual(calls.at(-1), ['mess', 'mess.media', { id: '!room:matrix.test', event: '$one', part: 1 }]);

  const packs = '/api/mess/line-packs', id = '!room:matrix.test', pack = 'sticker-123';
  assert.equal((await fetch(remote + `${packs}?id=${encodeURIComponent(id)}`)).status, 401);
  const display = '&rendition=helm-v1';
  assert.equal((await fetch(remote + path + display)).status,401);
  assert.equal((await fetch(local + path + display)).status,200);
  assert.deepEqual(calls.at(-1)[2],{id,event:'$one',rendition:'helm-v1'});
  assert.equal((await fetch(local + packs + `/media?id=${id}&pack=${pack}&asset=x` + display)).status,200);
  assert.deepEqual(calls.at(-1)[2],{action:'media',id,pack,asset:'x',rendition:'helm-v1'});
  mime = 'image/avif';
  assert.equal((await fetch(local + path + display)).status,503);
  assert.equal((await fetch(local + path + display + '&download=1')).status,400);
  assert.equal((await fetch(local + path + '&rendition=bad')).status,400);
  assert.equal((await fetch(local + packs + `/media?id=${id}&pack=${pack}&asset=x&rendition=bad`)).status,400);
  const post = { method: 'POST', body: JSON.stringify({ id, pack }), headers: { ...headers, 'Content-Type': 'application/json' } };
  const before = calls.length;
  assert.equal((await fetch(remote + packs, post)).status, 403);
  assert.equal((await fetch(remote + `${packs}?id=${encodeURIComponent(id)}&pack=https%3A%2F%2Felsewhere.test`, { headers })).status, 400);
  assert.equal(calls.length, before);
  post.headers.Origin = remote;
  post.headers['X-RefAInery-Request'] = 'mess-packs';
  assert.equal((await fetch(remote + packs, post)).status, 200);
  assert.deepEqual(calls.at(-1), ['mess', 'mess.packs', { action: 'import', id, pack, asset: undefined }]);

  const read = '/api/mess/read', receipt = {id,event:'$one'}, prior = calls.length;
  post.body = JSON.stringify(receipt);
  assert.equal((await fetch(remote + read, post)).status,403);
  post.headers['X-RefAInery-Request'] = 'mess-read';
  assert.equal((await fetch(remote + read, {...post,headers:{...post.headers, Authorization:''}})).status,401);
  assert.equal((await fetch(remote + read, {...post,headers:{...post.headers, Origin:local}})).status,403);
  assert.equal((await fetch(remote + read, {...post,body:JSON.stringify({id,event:'bad'})})).status,400);
  assert.equal(calls.length,prior);
  assert.equal((await fetch(remote + read,post)).status,200);
  assert.deepEqual(calls.at(-1),['mess','mess.read',receipt]);
});
// @relation(RF-SWT-MESS-014, RF-SWT-MESS-015, scope=range_end)
