// @relation(RF-SW-BUNK-NOC, scope=range_start, role=Implementation)
export const syncPath = '/api/bunk/sync';
export const pageLimit = 1024 * 1024;
export const hexID = v => typeof v === 'string' && v.length === 64 && /^[a-f0-9]+$/.test(v);
const civil = v => typeof v === 'string' && v.length === 10 && /^(?!0000)\d{4}-\d{2}-\d{2}$/.test(v) &&
  Number.isFinite(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v;
const timed = v => typeof v === 'string' && v.length === 20 && civil(v.slice(0, 10)) &&
  Number.isFinite(Date.parse(v)) && new Date(v).toISOString().replace('.000Z', 'Z') === v;

const day = 86_400_000;
const dateAt = (year, month, date) => {
  const utc = new Date(0);
  return utc.setUTCFullYear(year, month - 1, date);
};

// Invert the clamped lower endpoint to find a possible client's frozen today.
// E.g. 2027-02-28 can come from 2028-02-28 or 2028-02-29.
function validWindow(from, until) {
  if (!civil(from) || !civil(until)) return false;
  const [year, month, date] = from.split('-').map(Number);
  const monthEnd = y => new Date(dateAt(y, month + 1, 0)).getUTCDate();
  const last = date === monthEnd(year) ? monthEnd(year + 1) : Math.min(date, monthEnd(year + 1));
  for (let candidate = date; candidate <= last; candidate++) {
    const upper = dateAt(year + 3, month, Math.min(candidate, monthEnd(year + 3))) + day;
    if (new Date(upper).toISOString().slice(0, 10) === until) return true;
  }
  return false;
}

export function syncQuery(params) {
  if ([...params].some(([key]) => !['from', 'until', 'zone', 'cursor'].includes(key) || params.getAll(key).length !== 1)) return;
  const from = params.get('from'), until = params.get('until'), zone = params.get('zone'), cursor = params.get('cursor');
  if (!validWindow(from, until) || (cursor !== null && !hexID(cursor)) || !zone || zone.length > 128 ||
      /[^A-Za-z0-9_+\-/]/.test(zone) || !/^[A-Za-z]/.test(zone)) return;
  try {
    const formatter = new Intl.DateTimeFormat('en', { timeZone: zone, calendar: 'gregory', numberingSystem: 'latn',
      year: 'numeric', month: '2-digit', day: '2-digit' });
    const localDate = instant => {
      const parts = Object.fromEntries(formatter.formatToParts(instant).map(({type, value}) => [type, value]));
      return `${parts.year.padStart(4, '0')}-${parts.month}-${parts.day}`;
    };
    return { window: { from, until, zone }, cursor, localDate };
  } catch { /* Invalid time zone. */ }
}

const fieldsByType = Object.freeze({
  book: ['type', 'id', 'name'],
  calendar: ['type', 'id', 'name', 'color'],
  contact: ['type', 'id', 'parent', 'name', 'sort', 'mine', 'fields'],
  occurrence: ['type', 'id', 'parent', 'title', 'location', 'start', 'end', 'allDay', 'recurring', 'fields'],
});
const keysMatch = (value, keys) => value !== null && typeof value === 'object' &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
  Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k));
const boolean = v => typeof v === 'boolean';

function overlaps(row, { window: { from, until }, localDate }) {
  if (!boolean(row.allDay)) return false;
  if (row.allDay) return civil(row.start) && civil(row.end) && row.start < row.end && row.start < until && row.end > from;
  if (!timed(row.start) || !timed(row.end) || row.start > row.end) return false;
  // For a nonempty interval, the last included instant is before the exclusive end.
  const last = Date.parse(row.end) - (row.start === row.end ? 0 : 1);
  return localDate(Date.parse(row.start)) < until && localDate(last) >= from;
}

export function encodeRow(row, query) {
  const type = row?.type;
  if (typeof type !== 'string' || !Object.hasOwn(fieldsByType, type)) throw new Error();
  const keys = fieldsByType[type];
  if (!keysMatch(row, keys) || !hexID(row.id)) throw new Error();
  let size = 0;
  const text = value => {
    if (typeof value !== 'string' || (size += value.length) > pageLimit || value.includes('\0')) throw new Error();
    return value;
  };
  const details = value => {
    if (!Array.isArray(value) || value.length > pageLimit / 23) throw new Error();
    // Iterate holes as invalid entries; construct only the display fields.
    return Array.from(value, field => {
      if (!keysMatch(field, ['label', 'value'])) throw new Error();
      return { label: text(field.label), value: text(field.value) };
    });
  };
  const out = { type, id: row.id };
  if (type === 'book' || type === 'calendar') {
    out.name = text(row.name);
    if (type === 'calendar') {
      if (row.color !== '' && !(typeof row.color === 'string' && row.color.length === 7 && /^#[a-f0-9]{6}$/.test(row.color))) throw new Error();
      out.color = row.color;
    }
  } else {
    if (!hexID(row.parent)) throw new Error();
    out.parent = row.parent;
    if (type === 'contact') {
      if (!boolean(row.mine)) throw new Error();
      Object.assign(out, { name: text(row.name), sort: text(row.sort), mine: row.mine });
    } else {
      if (!boolean(row.recurring) || !overlaps(row, query)) throw new Error();
      Object.assign(out, { title: text(row.title), location: text(row.location), start: row.start, end: row.end,
        allDay: row.allDay, recurring: row.recurring });
    }
    out.fields = details(row.fields);
  }
  return { type, parent: out.parent, json: JSON.stringify(out) };
}
// @relation(RF-SW-BUNK-NOC, scope=range_end)
