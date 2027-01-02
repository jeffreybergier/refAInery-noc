import { readFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { submitDeadlineMs } from './intake.js';

try {
  // @relation(RF-SW-NOC-005, RF-SW-NOC-006, scope=range_start, role=Implementation)
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    'pat-file': { type: 'string' }, 'goal-file': { type: 'string' }, root: { type: 'string' },
    priority: { type: 'string' }, 'time-bound': { type: 'string' }, 'operation-id': { type: 'string' }, id: { type: 'string' },
  } });
  const [type] = positionals;
  const durable = type === 'submit' || type === 'cancel';
  if (positionals.length !== 1 || !['status', 'roots', 'requests', 'request-state', 'submit', 'cancel'].includes(type) ||
      !values['pat-file'] || (durable && !values['operation-id']) || (type === 'submit' && !values['goal-file']) ||
      ((type === 'cancel' || type === 'request-state') && !values.id)) throw new Error(
    'Usage: node source/cli.js status|roots|requests|request-state|submit|cancel --pat-file FILE [--id ID] [--operation-id ID] [--goal-file FILE --root ROOT --priority PRIORITY --time-bound 2h|4h|8h|unbound]');
  const pat = (await readFile(values['pat-file'], 'utf8')).trim();
  const goal = type === 'submit' ? await readFile(values['goal-file'], 'utf8') : undefined;
  // @relation(RF-SW-NOC-005, RF-SW-NOC-006, scope=range_end)
  if (goal?.length > 65536) throw new Error('Goal must not exceed 65,536 UTF-16 code units.');
  // @relation(RF-SW-NOC-005, scope=line, role=Implementation)
  const socket = connect(process.env.REFAINERY_NOC_CONTROL_SOCKET ?? join(process.env.XDG_RUNTIME_DIR ?? '', 'refainery-noc', 'control.sock'));
  socket.setEncoding('utf8');
  socket.setTimeout(type === 'submit' ? submitDeadlineMs + 2000 : 7000, () => socket.destroy(new Error('Timeout')));
  const result = await new Promise((resolve, reject) => {
    let reply = '';
    socket.on('error', reject);
    // @relation(RF-SW-NOC-005, RF-SW-NOC-006, scope=range_start, role=Implementation)
    // @relation(RF-SW-FLOOR-177, scope=line, role=Implementation)
    socket.on('connect', () => socket.write(`${JSON.stringify({ type, pat, goal, root: values.root,
      priority: values.priority, timeBound: values['time-bound'], operationId: values['operation-id'], id: values.id })}\n`));
    // @relation(RF-SW-NOC-005, RF-SW-NOC-006, scope=range_end)
    socket.on('data', chunk => { reply += chunk; if (reply.length > 512 * 1024) socket.destroy(new Error('Reply too large')); });
    socket.on('end', () => {
      try { resolve(JSON.parse(reply)); } catch { reject(new Error('Invalid reply')); }
    });
  }).catch(() => { throw new Error(durable ? 'No confirmed outcome; retry with the same operation ID and unchanged content.' : 'NOC control socket unavailable.'); });
  console.log(JSON.stringify(result.body, null, 2));
  if (result.status >= 400) process.exitCode = 1;
} catch (error) {
  console.error(error.code ? 'Could not read the required local file.' : error.message);
  process.exitCode = 1;
}
