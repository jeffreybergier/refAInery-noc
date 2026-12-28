import assert from 'node:assert/strict';
import test from 'node:test';

const hash = 'a'.repeat(64);
const mail = {format:'doc-v1', account:'a', mailbox:'native/Inbox', id:'42'};
const load = () => import('../source/document-wire.js');

// @relation(RF-SW-TEST-DOC-006, scope=line, role=Test)
test('doc selectors reject partial/foreign locators and preserve opaque native identities', async () => {
  const { selectorsOK } = await load();
  const content = '/api/mess/mail/content';
  assert.equal(selectorsOK(content, mail), true);
  assert.equal(selectorsOK(content, {...mail, revision:hash, offset:'0'}), true);
  for (const invalid of [{revision:hash}, {offset:'1'}, {revision:hash,offset:'01'}, {revision:hash,offset:'2097153'},
    {revision:hash,offset:'1e1'}, {revision:hash.toUpperCase(),offset:'0'}, {id:'\0'}, {mailbox:''}]) {
    assert.equal(selectorsOK(content, {...mail,...invalid}), false, JSON.stringify(invalid));
  }
  assert.equal(selectorsOK('/api/mess/mail/sync', {format:mail.format, bodies:hash, page:hash}), false);
  assert.equal(selectorsOK('/api/rec/bodies', {format:mail.format, refs:`${hash},${hash}`, revision:hash,offset:'0'}), false);
  const event = '/api/mess/event';
  assert.equal(selectorsOK(event, {format:mail.format, id:'imessage:chat/1',event:'native-42',part:'0'}), true);
  assert.equal(selectorsOK(event, {format:mail.format,id:'!room',event:'$event',part:'64'}), false);
  assert.equal(selectorsOK('/api/rec/media',{format:mail.format,id:hash,asset:hash}), false);
});

// @relation(RF-SW-TEST-DOC-006, scope=line, role=Test)
test('FLOOR distinguishes transcript pagination from complete piece locators', async () => {
  const { selectorsOK } = await load();
  const floor = 'detail';
  const format = {format:'doc-v1', tier:'4',order:'desc',tip:'23',errors:'0',usage:'1'};
  const locator = {line:'23',card:'0',piece:'0',revision:hash,offset:'0'};
  const after = `123.23.${'a'.repeat(43)}.${'B'.repeat(43)}`;
  assert.equal(selectorsOK(floor, {...format,offset:'20'}), true);
  assert.equal(selectorsOK(floor, {...format,after}), true);
  assert.equal(selectorsOK(floor, {...format,after,offset:'20'}), false);
  assert.equal(selectorsOK(floor, {...format,after:`${'a'.repeat(36)}:0`}), false);
  assert.equal(selectorsOK(floor, {...format,...locator}), true);
  for (const invalid of [{card:undefined}, {piece:'-1'}, {line:'0'}, {tier:'5'}, {after}]) {
    assert.equal(selectorsOK(floor, {...format,...locator,...invalid}), false);
  }
});

// @relation(RF-SW-TEST-DOC-007, scope=line, role=Test)
test('relay distinguishes ready/empty/descriptors and rejects invalid received pages', async () => {
  const { documentOK } = await load();
  const doc = {profile:'rf-md-1',state:'ready',revision:hash,bytes:5,assets:[],offset:0,nextOffset:null,markdown:'a日b'};
  assert.equal(documentOK(doc), true);
  assert.equal(documentOK({...doc, markdown:'',bytes:0}), true);
  assert.equal(documentOK({...doc, markdown:'a日',nextOffset:4}), true);
  assert.equal(documentOK({...doc, markdown:'a日',nextOffset:2}), false);
  assert.equal(documentOK({...doc, markdown:'\ud800xx'}), false);
  assert.equal(documentOK({...doc, markdown:'\0abcd'}), false);
  assert.equal(documentOK({...doc, markdown:'\r\nabx'}), false);
  assert.equal(documentOK({...doc, markdown:'',nextOffset:0}), false);
  assert.equal(documentOK({...doc, markdown:'x'.repeat(65537),bytes:65537}), false);
  assert.equal(documentOK({...doc,bytes:2097153,nextOffset:5}), false);
  assert.equal(documentOK({...doc,assets:[hash]}), false);
  assert.equal(documentOK({...doc,assets:[hash,hash]}, 'rec'), false);
  assert.equal(documentOK({...doc,assets:[hash]}, 'rec'), true);
  const {offset,nextOffset,markdown,...descriptor} = doc;
  assert.equal(documentOK(descriptor), true);
  assert.equal(documentOK({...descriptor, offset:0}), false);
  assert.equal(documentOK({profile:doc.profile,state:'unavailable'}), true);
  assert.equal(documentOK({profile:doc.profile,state:'attachment-only'}), false);
  assert.equal(documentOK({profile:doc.profile,state:'attachment-only'}, 'mail'), true);
});
