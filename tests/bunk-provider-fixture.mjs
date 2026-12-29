import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, readdirSync, statSync, globSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';

const window = { from: '2024-03-09', until: '2024-03-13', zone: 'America/New_York' };
const schema = process.env.BUNK_TEST_SCHEMA ?? globSync(join(homedir(),
  '.cargo/registry/src/*/io-pimdir-0.19.1/spec/migrations/storage/0001_init.sql'))[0];

const card = String.raw`BEGIN:VCARD
VERSION:3.0
UID:private-id
FN:星 Test
N:星;Test;;;
X-PHONETIC-LAST-NAME:ホシ
X-PHONETIC-FIRST-NAME:テスト
NICKNAME:Star
ORG:Example;Team
TITLE:Tester
item1.TEL;TYPE=CELL:123
item1.X-ABLabel:_$!<Mobile>!$_
TEL;TYPE=HOME:456
EMAIL;TYPE=WORK:test@example.invalid
ADR;TYPE=HOME:;;One\; Two\nFloor 3;City;;;Japan
BDAY;X-APPLE-OMIT-YEAR=1604:1604-02-29
URL:https://example.invalid
NOTE:First\nSecond\, long
  text
PHOTO;ENCODING=b:U0VDUkVU
 U0VDUkVU
X-SECRET:PRIVATE
END:VCARD`;
const series = `UID:private-series
DTSTART;TZID=America/New_York:20140309T100000
DTEND;TZID=America/New_York:20140309T110000
SUMMARY:Daily
RRULE:FREQ=DAILY
EXDATE;TZID=America/New_York:20240312T100000
URL:https://master.invalid
END:VEVENT
BEGIN:VEVENT
UID:private-series
RECURRENCE-ID;TZID=America/New_York:20240310T100000
DTSTART;TZID=America/New_York:20240310T130000
DTEND;TZID=America/New_York:20240310T140000
SUMMARY:Moved
LOCATION:Room
DESCRIPTION:新しい\\nLine
STATUS:CONFIRMED
URL:https://moved.invalid
ORGANIZER;CN=Host:mailto:host@example.invalid
ATTENDEE;CN=Guest:mailto:guest@example.invalid
BEGIN:VALARM
ACTION:DISPLAY
TRIGGER:-PT15M
DESCRIPTION:PRIVATE
END:VALARM
END:VEVENT
BEGIN:VEVENT
UID:private-series
RECURRENCE-ID;TZID=America/New_York:20240311T100000
DTSTART;TZID=America/New_York:20240311T100000
STATUS:CANCELLED`;
const event = body => 'BEGIN:VCALENDAR\nVERSION:2.0\nBEGIN:VEVENT\n' + body + '\nEND:VEVENT\nEND:VCALENDAR';

// Use the installed client's actual storage contract, never an existing DB.
function fixture(t) {
  const store = mkdtempSync(join(tmpdir(), 'bunk-test-'));
  t.after(() => rmSync(store, { recursive: true, force: true }));
  const db = new DatabaseSync(join(store, 'pimdir.db'));
  t.after(() => db.close());
  db.exec(readFileSync(schema, 'utf8'));
  db.exec(`PRAGMA user_version=1;
    INSERT INTO store_meta(id,format_version,version,read_version,produce_version,store_id,incarnation,hash_algo,created_at,derivation)
      VALUES(1,'storage-draft-15',1,1,1,lower(hex(randomblob(16))),1,'blake3','2024-01-01T00:00:00.000Z',1);
    INSERT INTO collections(id,account,kind,name,color) VALUES
      ('b','one','text/vcard','Friends',null), ('other','two','text/vcard','Friends',null),
      ('c','one','text/calendar','Days','#AABBCCFF'), ('hidden','two','text/calendar','Days',null),
      ('tasks','two','text/calendar','Tasks',null);
    PRAGMA journal_mode=WAL;`);
  const hashes = new Map();
  function add(collection, seq, body, kind = 'event') {
    if (!hashes.has(body)) {
      const hash = execFileSync('python3', ['-I', '-c', `
import ctypes as c, sys, base64
data = sys.stdin.buffer.read()
lib = c.CDLL("libblake3.so")
state, out = c.create_string_buffer(4096), c.create_string_buffer(32)
lib.blake3_hasher_init(state)
lib.blake3_hasher_update(state, data, c.c_size_t(len(data)))
lib.blake3_hasher_finalize(state, out, c.c_size_t(32))
print(base64.b32encode(out.raw).decode().strip("=").lower())`], { input: body }).toString().trim();
      hashes.set(body, hash);
      const dir = join(store, 'objects', hash.slice(0, 2));
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, hash), body);
      db.prepare('INSERT INTO objects VALUES(?,?,1)').run(hash, Buffer.byteLength(body));
    }
    const { lastInsertRowid } = db.prepare('INSERT INTO items(collection,link_id,seq,level,object_hash) VALUES(?,?,?,2,?)')
      .run(collection, 'record-' + seq, seq, hashes.get(body));
    db.prepare('INSERT INTO ' + kind + '_summary(item,' + (kind === 'contact' ? 'fn' : 'summary') + ') VALUES(?,?)')
      .run(lastInsertRowid, 'Synthetic');
  }
  return { store, db, add };
}

function fingerprint(root) {
  return ['.', ...readdirSync(root, { recursive: true })].sort().map(name => {
    const path = join(root, name), stat = statSync(path);
    return [name, stat.ctimeMs, stat.mtimeMs, stat.isFile() && readFileSync(path)];
  });
}

export { schema, window, card, series, event, fixture, fingerprint };
