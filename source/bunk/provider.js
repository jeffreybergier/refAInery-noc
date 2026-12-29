// @relation(RF-SW-BUNK-PIM, scope=range_start, role=Implementation)
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { check, objectPath, withSnapshot } from './pim-store.js';
import { alertText, contact, eventDetails, field } from './pim-fields.js';

const hash = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const day = 86_400_000;
const civil = s => typeof s === 'string' && /^(?!0000)\d{4}-\d\d-\d\d$/.test(s) &&
  new Date(s).toISOString().slice(0, 10) === s;

function displayWindow(from, until, zone) {
  check(civil(from) && civil(until) && from < until && Date.parse(until) - Date.parse(from) <= 1098 * day);
  check(typeof zone === 'string' && /^[A-Za-z][A-Za-z0-9_+\-/]*$/.test(zone));
  const format = new Intl.DateTimeFormat('en', { timeZone:zone, hourCycle:'h23',
    year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit' });
  // Calendula uses UTC dates. Pad both ends, then test exact local overlap,
  // including the last millisecond before an exclusive end on a DST day.
  const pad = (date, days) => new Date(Date.parse(date) + days * day).toISOString().slice(0, 10);
  const bounds = ['--from', pad(from, -1), '--to', pad(until, 1)];
  function local(instant) {
    const p = Object.fromEntries(format.formatToParts(instant).map(({ type, value }) => [type, value]));
    return `${p.year.padStart(4, '0')}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
  }
  function overlaps(start, end, allDay) {
    if (allDay) {
      check(civil(start) && civil(end) && start < end);
      return start < until && end > from;
    }
    check(start <= end);
    const last = Date.parse(end) - (start === end ? 0 : 1);
    return local(Date.parse(start)).slice(0, 10) < until && local(last).slice(0, 10) >= from;
  }
  return { bounds, local, overlaps, zone };
}

function utc(value) {
  check(typeof value === 'string' && /T\d\d:\d\d:\d\d(?:Z|[+-]\d\d:\d\d)$/.test(value));
  return new Date(value).toISOString().replace('.000Z', 'Z');
}

function occurrence(event, details, calendar, window) {
  // Calendula can emit a regular instance for a cancellation with no DTSTART.
  const instance = details.overrides.get(event.recurrenceId);
  if (event.status?.toUpperCase() === 'CANCELLED' || instance?.cancelled || details.master?.cancelled) return;
  const { allDay, recurring, recurrenceId } = event;
  check(typeof allDay === 'boolean' && typeof recurring === 'boolean');
  check(!recurring || (typeof recurrenceId === 'string' && recurrenceId));
  const start = allDay ? event.start : utc(event.start);
  const end = allDay ? event.end : utc(event.end);
  if (!window.overlaps(start, end, allDay)) return;
  const parent = calendar.id;
  const id = hash('occurrence', parent, event.id, recurrenceId);
  const title = event.summary ?? '', location = event.location ?? '';
  const fields = [];
  const add = (label, value) => field(fields, label, value);
  add('Title', title);
  add('Calendar', calendar.name);
  add('Start', allDay ? start : window.local(Date.parse(start)));
  add('End', allDay ? end : window.local(Date.parse(end)));
  add('All day', allDay ? 'Yes' : 'No');
  if (!allDay) {
    add('Time zone', window.zone);
    if (event.timeZone !== window.zone) add('Event time zone', event.timeZone);
  }
  add('Location', location);
  add('Description', event.description);
  const urls = instance?.urls.length ? instance.urls : details.master?.urls ?? [];
  for (const url of new Set([...urls, event.onlineMeetingUrl])) add('URL', url);
  if (recurring) add('Recurrence', details.master?.rules.join('\n') || 'Repeating');
  const alarmBases = instance?.alarmBases.length ? instance.alarmBases : details.master?.alarmBases;
  for (const [i, alarm] of event.alarms.entries()) add('Alert', alertText(alarm, alarmBases?.[i]));
  const person = p => [p.name, p.email].filter(Boolean).join(' — ');
  if (event.organizer) add('Organizer', person(event.organizer));
  for (const guest of event.attendees) add('Attendee', person(guest));
  add('Status', event.status);
  return { type:'occurrence', id, parent, title, location, start, end, allDay, recurring, fields };
}

function verify(items, id, etag) {
  check(items.has(id) && items.get(id) === etag);
}

async function readBook({ list, root, rows }, book, collection, myCard) {
  rows.push(book);
  const cards = list('cardamum', 'card', 'cards', '-k', collection.id, '--page-size', '100');
  const pending = new Map(collection.items);
  for await (const card of cards) {
    check(card.addressbookId === collection.id);
    verify(pending, card.id, card.etag);
    pending.delete(card.id);
    // The listing verified the object hash but discarded labels, nicknames,
    // addresses and phonetics. Avoid a separate CLI process for each contact.
    const body = await readFile(objectPath(root, card.etag), 'utf8');
    rows.push(contact(card, body, hash('contact', book.id, card.id), book.id, myCard));
  }
  check(!pending.size);
}

async function readCalendar({ list, rows }, calendar, collection, window) {
  const args = ['-k', collection.id];
  const items = list('calendula', 'item', 'items', ...args, '--page-size', '100');
  const index = new Map(), pending = new Map(collection.items);
  for await (const item of items) {
    check(item.calendarId === collection.id);
    verify(pending, item.id, item.etag);
    pending.delete(item.id);
    const details = eventDetails(item);
    if (details) index.set(item.id, details);
  }
  check(!pending.size);
  if (collection.items.size && !index.size) return; // e.g. a reminders list
  rows.push(calendar);
  const events = list('calendula', 'event', 'events', ...args, ...window.bounds);
  for await (const event of events) {
    check(event.calendarId === collection.id && index.has(event.id));
    verify(collection.items, event.id, event.etag);
    const row = occurrence(event, index.get(event.id), calendar, window);
    if (row) rows.push(row);
  }
}

async function readAccount(context, myCard, window) {
  const { account, collections, list } = context;
  const pending = new Map(collections.map(c => [c.id, c]));
  for (const [type, kind, binary, command] of [
    ['book', 'text/vcard', 'cardamum', 'addressbook'],
    ['calendar', 'text/calendar', 'calendula', 'calendar'],
  ]) {
    if (collections.length && !collections.some(c => c.kind === kind)) continue;
    for await (const source of list(binary, command, command + 's')) {
      const collection = pending.get(source.id);
      check(collection?.kind === kind && typeof source.name === 'string');
      pending.delete(source.id);
      const row = { type, id:hash(type, account, source.id), name:source.name };
      if (type === 'book') await readBook(context, row, collection, myCard);
      else {
        row.color = /^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(source.color) ? source.color.slice(0, 7).toLowerCase() : '';
        await readCalendar(context, row, collection, window);
      }
    }
  }
  check(!pending.size);
}

export async function readBunk({ store, myCard, from, until, zone }) {
  try {
    check(myCard === undefined || (typeof myCard === 'string' && /^[0-9a-f]{64}$/.test(myCard)));
    const window = displayWindow(from, until, zone);
    const rows = await withSnapshot(store, zone, context => readAccount(context, myCard, window));
    check(new Set(rows.map(r => r.id)).size === rows.length);
    return rows;
  } catch {
    // No source paths, record data, child process arguments or diagnostics.
    throw new Error('BUNK provider unavailable');
  }
}
// @relation(RF-SW-BUNK-PIM, scope=range_end)
