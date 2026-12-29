// @relation(RF-SW-BUNK-PIM, scope=range_start, role=Implementation)
import { check } from './pim-store.js';

export function field(fields, label, value) {
  if (value == null) return;
  check(typeof value === 'string' && !value.includes('\0'));
  if (value.trim()) fields.push({ label, value });
}

const decode = value => value.replace(/\\([nN,;\\:])/g, (_, c) => /[nN]/.test(c) ? '\n' : c);
function pieces(value) {
  const parts = [''];
  for (const token of value.match(/\\.|./gu) ?? []) {
    if (token === ';') parts.push('');
    else parts[parts.length - 1] += token;
  }
  return parts.map(decode);
}

// Read only the properties absent or flattened in the CLI JSON. A colon
// inside a quoted parameter (e.g. a mailto URI) isn't a value delimiter.
function property(line) {
  const parts = [];
  let quoted = false, start = 0;
  for (let i = 0; i < line.length; ++i) {
    if (line[i] === '"') quoted = !quoted;
    if (quoted || ![';', ':'].includes(line[i])) continue;
    parts.push(line.slice(start, i));
    start = i + 1;
    if (line[i] !== ':') continue;
    const key = parts.shift().toUpperCase().split('.');
    const params = new Map();
    for (const param of parts) {
      const equal = param.indexOf('=');
      const name = equal < 0 ? 'TYPE' : param.slice(0, equal).toUpperCase();
      const value = param.slice(equal + 1).replace(/^"|"$/g, '');
      params.set(name, [...params.get(name) ?? [], value]);
    }
    const raw = line.slice(start);
    return { name: key.pop(), group: key.join('.'), params, raw, value: decode(raw) };
  }
  throw new Error();
}

function lines(body) {
  check(typeof body === 'string' && !body.includes('\uFFFD'));
  return body.replace(/\r?\n[ \t]/g, '').split(/\r?\n/).filter(Boolean);
}

export function contact(card, body, id, parent, myCard) {
  const linesOfCard = lines(body);
  check(linesOfCard.shift()?.toUpperCase() === 'BEGIN:VCARD' && linesOfCard.pop()?.toUpperCase() === 'END:VCARD');
  const props = linesOfCard.map(property);
  const get = name => props.find(p => p.name === name);
  const first = name => get(name)?.value ?? '';
  const labels = new Map(props.filter(p => p.group && p.name === 'X-ABLABEL')
    .map(p => [p.group, p.value.replace(/^_\$!<(.+)>!\$_$/, '$1')]));
  const structured = pieces(get('N')?.raw ?? '');
  const org = pieces(get('ORG')?.raw ?? '');
  const name = card.fullName || first('FN') ||
    [structured[3], structured[1], structured[2], structured[0], structured[4]].filter(Boolean).join(' ') ||
    card.organization || org[0] || first('NICKNAME') || first('EMAIL') || 'Unnamed';
  const reading = props.find(p => p.name === 'SOUND' && !p.params.has('ENCODING') &&
    p.params.get('TYPE')?.some(t => t.toUpperCase() === 'X-IRMC-N'));
  const phonetic = ['LAST', 'FIRST', 'MIDDLE'].map(k => first('X-PHONETIC-' + k + '-NAME')).filter(Boolean).join(' ') ||
    first('SORT-STRING') || get('N')?.params.get('SORT-AS')?.join(' ').replace(/,/g, ' ') ||
    pieces(reading?.raw ?? '').filter(Boolean).join(' ') || first('X-PHONETIC-ORG');
  const fields = [];
  field(fields, 'Name', name);
  field(fields, 'Phonetic name', phonetic);
  // Cardamum flattens labels, and returns only one organization, title and
  // note. Keep the CLI's decoded values and add the missing repetitions.
  const titles = new Map(Object.entries({ TEL:'Phone', EMAIL:'Email', ADR:'Address', BDAY:'Birthday',
    URL:'Website', NOTE:'Notes', NICKNAME:'Nickname', TITLE:'Job title', ORG:'Organization' }));
  const listed = new Map([
    ['TEL', [...card.phones ?? []]], ['EMAIL', [...card.emails ?? []]],
    ['TITLE', [card.title]], ['NOTE', [card.note]],
  ]);
  let firstOrg = true;
  function organization(add, components) {
    const [company, ...units] = components;
    add(firstOrg ? card.organization || company : company);
    const departments = firstOrg && card.organizationUnits?.length ? card.organizationUnits : units;
    for (const unit of departments) field(fields, 'Department', unit);
    firstOrg = false;
  }
  for (const p of props) {
    const title = titles.get(p.name);
    if (!title) continue;
    check(!p.params.has('ENCODING'));
    const types = (p.params.get('TYPE') ?? []).flatMap(v => v.split(',')).filter(v => !/^pref$/i.test(v));
    const label = labels.get(p.group) || types.join(', ');
    const add = value => field(fields, label || title, value);
    if (p.name === 'ORG') {
      organization(add, pieces(p.raw));
    } else if (p.name === 'ADR') {
      add(pieces(p.raw).filter(Boolean).join('\n') || p.params.get('LABEL')?.map(decode).join('\n'));
    } else if (p.name === 'BDAY') {
      const omit = p.params.get('X-APPLE-OMIT-YEAR')?.[0];
      const date = omit && p.value.startsWith(omit) ? '--' + p.value.slice(omit.length).replace(/^-/, '') : p.value;
      add(date.replace(/^--(\d\d)(\d\d)$/, '--$1-$2'));
    } else {
      // A preferred number can come first in the summary, not in the vCard.
      const values = listed.get(p.name);
      const index = values?.indexOf(p.value) ?? -1;
      if (index >= 0) values.splice(index, 1);
      add(p.value);
    }
  }
  if (firstOrg) organization(value => field(fields, 'Organization', value), []);
  for (const [key, rest] of listed) {
    for (const value of rest) field(fields, titles.get(key), value);
  }
  return { type:'contact', id, parent, name, sort:phonetic || name, mine:id === myCard, fields };
}

// Only format here: recurrence expansion belongs to Calendula.
function readableDate(value) {
  return value.replace(/^(\d{4})(\d\d)(\d\d)/, '$1-$2-$3')
    .replace(/T(\d\d)(\d\d)(\d\d)/, ' $1:$2:$3');
}

const weekdays = { MO:'Monday', TU:'Tuesday', WE:'Wednesday', TH:'Thursday',
  FR:'Friday', SA:'Saturday', SU:'Sunday' };
const filters = { BYSECOND:'Seconds', BYMINUTE:'Minutes', BYHOUR:'Hours', BYMONTHDAY:'Month days',
  BYYEARDAY:'Year days', BYWEEKNO:'Weeks', BYMONTH:'Months', BYSETPOS:'Positions' };

function recurrenceText(raw) {
  const rule = Object.fromEntries(raw.toUpperCase().split(';').map(part => part.split('=')));
  const { FREQ, INTERVAL = '1', BYDAY, COUNT, UNTIL, WKST } = rule;
  check(/^(SECONDLY|MINUTELY|HOURLY|DAILY|WEEKLY|MONTHLY|YEARLY)$/.test(FREQ));
  const unit = FREQ === 'DAILY' ? 'day' : FREQ.slice(0, -2).toLowerCase();
  const frequency = FREQ[0] + FREQ.slice(1).toLowerCase();
  const parts = [INTERVAL === '1' ? frequency : 'Every ' + INTERVAL + ' ' + unit + 's'];
  if (BYDAY) parts.push(BYDAY.split(',').map(d =>
    d.replace(/([A-Z]{2})$/, (_, name) => ' ' + weekdays[name]).trim()).join(', '));
  for (const [key, title] of Object.entries(filters)) {
    if (rule[key]) parts.push(title + ': ' + rule[key]);
  }
  if (WKST) parts.push('Week starts ' + weekdays[WKST]);
  if (COUNT) parts.push(COUNT + (COUNT === '1' ? ' occurrence' : ' occurrences'));
  if (UNTIL) parts.push('Until ' + readableDate(UNTIL));
  return parts.join(' · ');
}

// Index supplemental URL and recurrence details by original instance,
// ignoring VTIMEZONE, VALARM payloads, and non-event components.
export function eventDetails(item) {
  check(item.encoding === 'utf-8');
  const stack = [], overrides = new Map();
  let current, master;
  const content = lines(item.contents);
  check(content[0]?.toUpperCase() === 'BEGIN:VCALENDAR' && content.at(-1)?.toUpperCase() === 'END:VCALENDAR');
  let component = false;
  for (const line of content) {
    if (/^BEGIN:/i.test(line)) {
      const kind = line.slice(6).toUpperCase();
      stack.push(kind);
      if (stack.length === 2 && ['VEVENT', 'VTODO', 'VJOURNAL', 'VFREEBUSY'].includes(kind)) component = true;
      if (kind === 'VEVENT') {
        check(stack.length === 2);
        current = { urls: [], rules: [], alarmBases: [] };
      }
    } else if (/^END:/i.test(line)) {
      const kind = stack.pop();
      check(kind === line.slice(4).toUpperCase());
      if (kind === 'VEVENT') {
        check(current.start || current.cancelled);
        if (current.rid) {
          check(!overrides.has(current.rid));
          overrides.set(current.rid, current);
        } else {
          check(!master);
          master = current;
        }
      }
    } else if (stack.at(-1) === 'VALARM' && stack.at(-2) === 'VEVENT' && /^TRIGGER[:;]/i.test(line)) {
      const related = property(line).params.get('RELATED')?.[0];
      current.alarmBases.push(related?.toUpperCase() === 'END' ? 'end' : 'start');
    } else if (stack.at(-1) === 'VEVENT') {
      const p = property(line);
      if (p.name === 'DTSTART') current.start = p.value;
      if (p.name === 'STATUS') current.cancelled = p.value.toUpperCase() === 'CANCELLED';
      if (p.name === 'RECURRENCE-ID') current.rid = p.value;
      if (p.name === 'URL') current.urls.push(p.value);
      if (p.name === 'RRULE') current.rules.push(recurrenceText(p.value));
      if (p.name === 'RDATE') current.rules.push('Additional dates: ' + p.value.split(',').map(readableDate).join(', '));
    }
  }
  check(component && !stack.length);
  return master || overrides.size ? { master, overrides } : null;
}

export function alertText({ action, trigger }, base = 'start') {
  const match = /^([+-]?)P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(trigger);
  if (!match) return [action, trigger].filter(Boolean).join(' ');
  const units = ['week', 'day', 'hour', 'minute', 'second'];
  const duration = match.slice(2).map((value, i) => Number(value) &&
    value + ' ' + units[i] + (Number(value) === 1 ? '' : 's')).filter(Boolean).join(' ');
  const when = duration ? duration + (match[1] === '-' ? ' before ' : ' after ') : 'At ';
  return [action, when + base].filter(Boolean).join(' — ');
}
// @relation(RF-SW-BUNK-PIM, scope=range_end)
