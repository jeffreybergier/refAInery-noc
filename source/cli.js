import { readFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

try {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    'pat-file': { type: 'string' }, 'goal-file': { type: 'string' }, root: { type: 'string' },
    priority: { type: 'string' }, 'operation-id': { type: 'string' }, id: { type: 'string' },
  } });
  const [type] = positionals;
  if (positionals.length !== 1 || !['status', 'roots', 'requests', 'submit'].includes(type) || !values['pat-file'] ||
      (type === 'submit' && (!values['goal-file'] || !values['operation-id']))) throw new Error(
    'Usage: node source/cli.js status|roots|requests|submit --pat-file FILE [--id ID] [--goal-file FILE --operation-id ID --root ROOT --priority PRIORITY]');
  const pat = (await readFile(values['pat-file'], 'utf8')).trim();
  const goal = type === 'submit' ? await readFile(values['goal-file'], 'utf8') : undefined;
  if (goal?.length > 65536) throw new Error('Goal must not exceed 65,536 UTF-16 code units.');
  const socket = connect(process.env.REFAINERY_NOC_CONTROL_SOCKET ?? join(process.env.XDG_RUNTIME_DIR ?? '', 'refainery-noc', 'control.sock'));
  socket.setEncoding('utf8');
  socket.setTimeout(7000, () => socket.destroy(new Error('Timeout')));
  const result = await new Promise((resolve, reject) => {
    let reply = '';
    socket.on('error', reject);
    socket.on('connect', () => socket.write(`${JSON.stringify({ type, pat, goal, root: values.root,
      priority: values.priority, operationId: values['operation-id'], id: values.id })}\n`));
    socket.on('data', chunk => { reply += chunk; if (reply.length > 512 * 1024) socket.destroy(new Error('Reply too large')); });
    socket.on('end', () => {
      try { resolve(JSON.parse(reply)); } catch { reject(new Error('Invalid reply')); }
    });
  }).catch(() => { throw new Error(type === 'submit' ? 'No confirmed outcome; retry with the same operation ID and goal.' : 'NOC control socket unavailable.'); });
  console.log(JSON.stringify(result.body, null, 2));
  if (result.status >= 400) process.exitCode = 1;
} catch (error) {
  console.error(error.code ? 'Could not read the required local file.' : error.message);
  process.exitCode = 1;
}
