// @relation(RF-SWT-BUNK-PIM, scope=range_start, role=Test)
import test from 'node:test';
import assert from 'node:assert/strict';
import { symlinkSync, mkdtempSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { contact } from '../source/bunk/pim-fields.js';
import { readBunk } from '../source/bunk/provider.js';
import { schema, window, card, series, event, fixture as createFixture, fingerprint } from './bunk-provider-fixture.mjs';

const integration = schema ? test : test.skip;
function fixture(t) {
  const source = createFixture(t);
  return { ...source, read: opts => readBunk({ store: source.store, ...window, ...opts }) };
}

const values = row => row.fields.map(field => field.value);
const byType = (rows, type) => rows.filter(r => r.type === type);

integration('all accounts, multiple pages, stable scoped My Card, labels and private fields', async t => {
  const { add, read, store } = fixture(t);
  for (let i = 1; i <= 130; ++i) add('b', i, card, 'contact');
  add('other', 1, card, 'contact');
  add('other', 2, 'BEGIN:VCARD\nVERSION:3.0\nORG:Only Org\nEND:VCARD', 'contact');
  const before = fingerprint(store);
  const rows = await read();
  assert.equal(byType(rows, 'book').length, 2);
  const cards = byType(rows, 'contact');
  assert.equal(cards.length, 132);
  assert.equal(new Set(cards.map(r => r.id)).size, cards.length);
  assert.equal(new Set(cards.map(r => r.parent)).size, 2);
  assert.ok(cards.every(r => !r.mine && /^[a-f0-9]{64}$/.test(r.id)));
  assert.ok(cards.some(r => r.name === 'Only Org'));
  const person = cards.find(r => r.name === '星 Test');
  assert.deepEqual(Object.keys(person).sort(), ['fields','id','mine','name','parent','sort','type']);
  assert.match(person.sort, /^ホシ/);
  for (const v of ['星 Test','Star','Example','Team','Tester','123','456','test@example.invalid',
    '--02-29','https://example.invalid','First\nSecond, long text']) assert.ok(values(person).includes(v), v);
  assert.match(values(person).join('|'), /One; Two\nFloor 3/);
  assert.match(person.fields.find(f => f.value === '123').label, /Mobile/);
  assert.match(person.fields.find(f => f.value === '456').label, /home/i);
  assert.doesNotMatch(JSON.stringify(rows), /PRIVATE|U0VD|private-id|VCARD|PHOTO/);
  assert.deepEqual((await read({ myCard: person.id })).filter(r => r.mine).map(r => r.id), [person.id]);
  assert.deepEqual(fingerprint(store), before);
});

integration('bounded DST expansion, cancellation, EXDATE, reschedule identity and occurrence details', async t => {
  const { add, read, db } = fixture(t);
  add('c', 1, event(series));
  add('hidden', 1, event('UID:private-series\nDTSTART;VALUE=DATE:20240308\nDTEND;VALUE=DATE:20240310\nSUMMARY:Span'));
  add('tasks', 2, 'BEGIN:VCALENDAR\nVERSION:2.0\nBEGIN:VTODO\nSUMMARY:PRIVATE\nEND:VTODO\nEND:VCALENDAR', 'task');
  const rows = await read();
  assert.deepEqual(byType(rows,'calendar').map(r => r.color).sort(), ['', '#aabbcc']);
  const events = byType(rows,'occurrence');
  assert.equal(events.length, 3);
  for (const row of rows) {
    assert.match(row.id, /^[a-f0-9]{64}$/);
    if (row.type === 'occurrence') {
      assert.match(row.parent, /^[a-f0-9]{64}$/);
      assert.deepEqual(Object.keys(row).sort(), ['allDay','end','fields','id','location','parent','recurring','start','title','type']);
      for (const f of row.fields) assert.deepEqual(Object.keys(f).sort(), ['label','value']);
    } else assert.deepEqual(Object.keys(row).sort(), row.type === 'calendar' ? ['color','id','name','type'] : ['id','name','type']);
  }
  assert.equal(events.find(r => r.title === 'Daily').start, '2024-03-09T15:00:00Z');
  const moved = events.find(r => r.title === 'Moved');
  assert.equal(moved.start, '2024-03-10T17:00:00Z');
  assert.equal(moved.end, '2024-03-10T18:00:00Z');
  assert.ok(moved.recurring && !moved.allDay);
  const detail = values(moved).join('|');
  for (const v of ['Moved','Days','2024-03-10 13:00','14:00','America/New_York','Room','新しい\nLine',
    'https://moved.invalid','CONFIRMED','Guest','Host','15 minutes before start','Daily']) assert.ok(detail.includes(v), detail);
  assert.doesNotMatch(JSON.stringify(rows), /PRIVATE|private-series|VEVENT|VALARM/);
  const span = events.find(r => r.allDay);
  assert.equal(span.start, '2024-03-08');
  assert.equal(span.end, '2024-03-10');
  assert.notEqual(span.parent, moved.parent);
  db.exec("DELETE FROM items WHERE collection='c'");
  add('c', 1, event(series.replace('T130000','T123000')));
  const changed = (await read({ zone:'Asia/Tokyo' })).find(r => r.id === moved.id);
  assert.equal(changed.start, '2024-03-10T16:30:00Z');
  assert.match(values(changed).join('|'), /2024-03-11 01:30/);
});

integration('exact civil edges, overlap and true empty collections', async t => {
  const { add, read } = fixture(t);
  assert.equal((await read()).length, 5);
  for (const [i, start, end] of [[1,'20240308T010000','20240309T050000'],[2,'20240308T010000','20240309T050001'],
    [3,'20240313T040000','20240313T050000'],[4,'20240313T035959','20240313T050000']])
    add('c', i, event('UID:'+i+'\nSUMMARY:'+i+'\nDTSTART:'+start+'Z\nDTEND:'+end+'Z'));
  assert.deepEqual(byType(await read(), 'occurrence').map(r => r.title).sort(), ['2','4']);
});

integration('incomplete bodies never replace the replica or leak diagnostics', async t => {
  const { add, read, store } = fixture(t);
  add('b', 1, card, 'contact');
  rmSync(join(store,'objects'), { recursive:true });
  await assert.rejects(read(), { message:'BUNK provider unavailable' });
});

test('refuses absent stores and invalid bounds without creating files', async t => {
  const empty = mkdtempSync(join(tmpdir(), 'bunk-empty-'));
  t.after(() => rmSync(empty, { recursive:true }));
  for (const options of [{}, { store:'relative' }, { zone:'No/Zone' }, { from:'2024-02-31' }, { until:window.from }])
    await assert.rejects(readBunk({ store:empty, ...window, ...options }), { message:'BUNK provider unavailable' });
  assert.deepEqual(readdirSync(empty), []);
});
test('no embedded audio, private parameters or blank fields; preserve repeated Apple labels', () => {
  const person = contact({}, `BEGIN:VCARD
VERSION:3.0
FN:Test
SOUND;ENCODING=b:PRIVATE
item1.EMAIL;TYPE=WORK:a@example.invalid
item1.X-ABLabel:School
item2.EMAIL;TYPE=WORK:b@example.invalid
item2.X-ABLabel:School
item3.URL;TYPE=HOME:https://example.invalid
BDAY:--0229
NOTE:
END:VCARD`, 'id', 'parent');
  assert.equal(person.sort, 'Test');
  assert.deepEqual(person.fields.filter(f => f.label === 'School').map(f => f.value),
    ['a@example.invalid','b@example.invalid']);
  assert.ok(values(person).includes('--02-29'));
  assert.ok(values(person).every(Boolean));
  assert.doesNotMatch(JSON.stringify(person), /PRIVATE/);
});

integration('cancelled exception without DTSTART, end-relative alarm and a distant move into coverage', async t => {
  const { add, read } = fixture(t);
  add('c', 1, event(`UID:cancel
DTSTART:20240309T100000Z
DTEND:20240309T110000Z
SUMMARY:Kept
RRULE:FREQ=DAILY;COUNT=2
BEGIN:VALARM
ACTION:DISPLAY
TRIGGER;RELATED=END:-PT30M
DESCRIPTION:PRIVATE
END:VALARM
END:VEVENT
BEGIN:VEVENT
UID:cancel
RECURRENCE-ID:20240310T100000Z
STATUS:CANCELLED`));
  add('hidden', 2, event(`UID:distant
DTSTART:20230309T100000Z
DTEND:20230309T110000Z
RRULE:FREQ=DAILY;COUNT=2
END:VEVENT
BEGIN:VEVENT
UID:distant
RECURRENCE-ID:20230310T100000Z
DTSTART:20240310T130000Z
DTEND:20240310T140000Z
SUMMARY:Moved`));
  const events = byType(await read(), 'occurrence');
  assert.deepEqual(events.map(e => e.title).sort(), ['Kept','Moved']);
  const kept = events.find(e => e.title === 'Kept');
  assert.match(kept.fields.find(f => f.label === 'Recurrence').value, /Daily.*2 occurrences/);
  assert.match(kept.fields.find(f => f.label === 'Alert').value, /30 minutes before end/);
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE/);
});

integration('reject corrupt objects, symlinks and malformed calendar data without a partial result', async t => {
  const { add, read, store, db } = fixture(t);
  add('c', 1, event('UID:a\nDTSTART:20240310T000000Z'));
  const { hash } = db.prepare('SELECT hash FROM objects').get();
  const file = join(store, 'objects', hash.slice(0, 2), hash);
  writeFileSync(file, 'PRIVATE');
  await assert.rejects(read(), { message:'BUNK provider unavailable' });
  rmSync(file);
  symlinkSync(join(store,'pimdir.db'), file);
  await assert.rejects(read(), { message:'BUNK provider unavailable' });
  db.exec('DELETE FROM items');
  add('c', 2, 'not a calendar');
  await assert.rejects(read(), { message:'BUNK provider unavailable' });
});
// A standalone boundary test, also runs on hosts without Rust/PIM tools.
test('only isolated offline listings; rejects partial, repeated, truncated and failed responses', async t => {
  const store = mkdtempSync(join(tmpdir(), 'bunk-cli-'));
  t.after(() => rmSync(store, { recursive:true, force:true }));
  const db = new DatabaseSync(join(store, 'pimdir.db'));
  db.exec(`CREATE TABLE collections(id, account, kind);
    INSERT INTO collections VALUES ('book','demo','text/vcard'), ('cal','demo','text/calendar');
    CREATE TABLE items(seq, object_hash, collection, deleted);`);
  db.close();
  const path = process.env.PATH;
  process.env.PATH = store;
  t.after(() => { process.env.PATH = path; });
  const mode = join(store, 'mode');
  const cli = `#!${process.execPath}
    const fs = require('node:fs'), assert = require('node:assert/strict');
    const [bin, ...args] = process.argv.slice(1);
    const home = process.env.HOME;
    const config = home + '/offline.toml';
    assert.equal(process.cwd(), home);
    for (const key of ['XDG_CONFIG_HOME','XDG_DATA_HOME','XDG_CACHE_HOME','XDG_STATE_HOME','TMPDIR'])
      assert.equal(process.env[key], home);
    assert.equal(process.env.TZ, 'America/New_York');
    assert.deepEqual(args.splice(0,7), ['--config',config,'--account','local','--backend','pimdir','--json']);
    const lines = fs.readFileSync(config,'utf8').trim().split('\\n');
    assert.deepEqual(lines, ['[accounts.local]','default = true','pimdir.root = "'+home+'/store"','pimdir.account = "demo"']);
    assert.ok(fs.existsSync(home+'/store/pimdir.db'));
    assert.equal(fs.statSync(config).mode & 0o777, 0o600);
    const [cmd, verb, ...opts] = args;
    assert.equal(verb,'list');
    assert.ok(bin.endsWith(['card','addressbook'].includes(cmd) ? '/cardamum' : '/calendula'));
    const mode = fs.readFileSync(process.env.PATH+'/mode','utf8');
    const base = {errors:[]};
    if (cmd === 'addressbook') base.addressbooks = [{id:'book',name:'Book'}];
    else if (cmd === 'calendar') base.calendars = [{id:'cal',name:'Days',color:null}];
    else if (cmd === 'card' || cmd === 'item') {
      assert.equal(opts[0],'-k');
      assert.equal(opts[1],cmd === 'card' ? 'book' : 'cal');
      base[cmd+'s'] = [];
      base.nextPage = null;
    } else {
      assert.equal(cmd,'event');
      assert.deepEqual(opts, ['-k','cal','--from','2024-03-08','--to','2024-03-14']);
      base.events = [];
      base.nextPage = null;
      if (mode === 'partial') base.errors = [{error:'PRIVATE'}];
      if (mode === 'truncated') delete base.nextPage;
      if (mode === 'repeat') base.nextPage = 'again';
      if (mode === 'exit') { console.error('PRIVATE'); process.exit(3); }
      if (mode === 'broken') { console.log('PRIVATE'); process.exit(0); }
    }
    console.log(JSON.stringify(base));`;
  for (const name of ['cardamum','calendula']) writeFileSync(join(store,name), cli, { mode:0o700 });
  const read = () => readBunk({ store, ...window });
  writeFileSync(mode,'ok');
  assert.deepEqual((await read()).map(r => r.name), ['Book','Days']);
  for (const failure of ['partial','truncated','repeat','exit','broken']) {
    writeFileSync(mode, failure);
    await assert.rejects(read(), e => e.message === 'BUNK provider unavailable' && !e.cause && !e.stderr);
  }
});

integration('single account, floating time, recurring all-day dates and no deleted rows', async t => {
  const { add, read, db } = fixture(t);
  db.exec('UPDATE collections SET account=NULL');
  add('c', 10, event('UID:float\nSUMMARY:Floating\nDTSTART:20240310T130000\nDTEND:20240310T140000'));
  add('c', 11, event('UID:allday\nSUMMARY:Birthday\nDTSTART;VALUE=DATE:20240309\nRRULE:FREQ=DAILY;COUNT=2'));
  add('c', 12, event('UID:gone\nSUMMARY:PRIVATE\nDTSTART:20240310T130000Z'));
  db.exec('UPDATE items SET deleted=1 WHERE seq=12');
  const events = byType(await read(), 'occurrence');
  assert.equal(events.length, 3);
  assert.equal(events.find(e => e.title === 'Floating').start, '2024-03-10T17:00:00Z');
  const birthdays = events.filter(e => e.allDay && e.recurring);
  assert.deepEqual(birthdays.map(e => [e.start,e.end]), [
    ['2024-03-09','2024-03-10'], ['2024-03-10','2024-03-11']]);
  assert.notEqual(birthdays[0].id, birthdays[1].id);
});

integration('a database with no usable store metadata is not a successful empty snapshot', async t => {
  const { db, read } = fixture(t);
  db.exec('DELETE FROM collections; DELETE FROM store_meta');
  await assert.rejects(read(), { message:'BUNK provider unavailable' });
});
integration('the entire V1 window, repeated and zero-duration events, and weekly recurrence details', async t => {
  const { read, add } = fixture(t);
  add('c', 1, event('UID:daily\nSUMMARY:Daily\nDTSTART:20100101T100000Z\nDTEND:20100101T120000Z\nRRULE:FREQ=DAILY'));
  add('c', 2, event('UID:weekly\nSUMMARY:Weekly\nDTSTART:20270228T100000Z\nRRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=SU;COUNT=3'));
  const rows = byType(await read({ from:'2027-02-28', until:'2030-03-01', zone:'UTC' }), 'occurrence');
  const daily = rows.filter(r => r.title === 'Daily');
  assert.equal(daily.length, 1097);
  assert.equal(daily[0].start, '2027-02-28T10:00:00Z');
  assert.equal(daily.at(-1).start, '2030-02-28T10:00:00Z');
  const weekly = rows.filter(r => r.title === 'Weekly');
  assert.equal(weekly.length, 3);
  assert.equal(weekly[0].start, weekly[0].end);
  assert.match(values(weekly[0]).join('|'), /Every 2 weeks.*Sunday.*3 occurrences/);
  assert.doesNotMatch(JSON.stringify(rows), /FREQ=|BYDAY=|RRULE/);
});
integration('true empty store, invalid requests and rollback journals fail safely', async t => {
  const { db, read, store } = fixture(t);
  db.exec('DELETE FROM collections');
  assert.deepEqual(await read(), []);
  for (const invalid of [{ myCard:false }, { myCard:'raw-uid' }, { from:'2024-02-30' },
    { until:'2034-03-09' }, { zone:'Not/Real' }]) {
    await assert.rejects(read(invalid), { message:'BUNK provider unavailable' });
  }
  writeFileSync(join(store, 'pimdir.db-journal'), 'PRIVATE');
  await assert.rejects(read(), { message:'BUNK provider unavailable' });
});

integration('mixed calendar keeps events and excludes tasks; missing bodies never become summary cards', async t => {
  const { add, read, db } = fixture(t);
  add('c', 1, event('UID:one\nSUMMARY:Included\nDTSTART:20240310T010000Z'));
  add('c', 2, 'BEGIN:VCALENDAR\nVERSION:2.0\nBEGIN:VTODO\nUID:two\nSUMMARY:PRIVATE\nEND:VTODO\nEND:VCALENDAR', 'task');
  const rows = await read();
  assert.deepEqual(byType(rows,'occurrence').map(e => e.title), ['Included']);
  assert.doesNotMatch(JSON.stringify(rows), /PRIVATE/);
  add('b', 3, card, 'contact');
  db.exec("UPDATE items SET level=1,object_hash=NULL WHERE collection='b'");
  await assert.rejects(read(), { message:'BUNK provider unavailable' });
});
test('Cardamum values plus supplemental repeated details and quoted labels', () => {
  const data = { fullName:'Example', phones:['456','123'], emails:['a@example.invalid'],
    title:'Team lead', organization:'Example Org', organizationUnits:['Division','Group'], note:'Hello' };
  const row = contact(data, `BEGIN:VCARD
VERSION:3.0
TEL;TYPE="home,voice":123
TEL;TYPE=home;TYPE=pref:456
EMAIL:a@example.invalid
NOTE:Hello
NOTE:Second
END:VCARD`, 'id','parent');
  for (const value of ['Example','Example Org','Division','Group','Team lead','Hello','Second','123','456','a@example.invalid'])
    assert.equal(values(row).filter(v => v === value).length, 1, value);
  assert.equal(row.fields.find(f => f.value === '123').label, 'home, voice');
  assert.equal(row.fields.find(f => f.value === '456').label, 'home');
});
// @relation(RF-SWT-BUNK-PIM, scope=range_end, role=Test)
