// The Goal Desk tab on the sessions page; block-scoped so it can coexist with the other page scripts.
{
const form = document.querySelector('#intake');
const button = form.querySelector('button');
const root = form.elements.root;
// @relation(RF-SW-NOC-016, RF-SW-FLOOR-182, scope=range_start, role=Implementation)
const agentLevels = document.querySelector('#agent-levels');
const agentRows = document.querySelector('#agent-level-rows');
const requests = document.querySelector('#requests');
const receipt = document.querySelector('#receipt');
const statusLine = document.querySelector('#status');
const requestState = document.querySelector('#request-state');
const steeringState = document.querySelector('#steering-state');
const dialog = document.querySelector('#steer-dialog');
const steerMessage = document.querySelector('#steer-message');
// @relation(RF-SW-FLOOR-177, scope=range_start, role=Implementation)
const timeBoundField = form.elements.timeBound;
const boundNames = { '2h': '2 hours', '4h': '4 hours', '8h': '8 hours', unbound: 'unbound' };
const remaining = ms => {
  if (!Number.isFinite(ms)) return '';
  const minutes = Math.ceil(ms / 60_000);
  return minutes >= 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m left` : `${minutes}m left`;
};
const boundText = row => {
  if (!row.timeBound) return '';
  if (row.timeBound === 'unbound') return 'unbound';
  const parts = [`${boundNames[row.timeBound] ?? row.timeBound} bound`];
  if (row.cancellationReason === 'time-bound') parts.push('cancelled after time bound');
  else if (row.timeBoundStage === 'grace') {
    parts.push('hard Wrap up');
    if (Number.isFinite(row.timeBoundCancelRemainingMs)) {
      parts.push(row.timeBoundCancelRemainingMs > 0
        ? `forced cancellation: ${remaining(row.timeBoundCancelRemainingMs)}` : 'forced cancellation due');
    }
  } else if (Number.isFinite(row.timeBoundRemainingMs)) {
    parts.push(remaining(row.timeBoundRemainingMs));
    if (row.timeBoundStage === 'warning') parts.push('soft Wrap up');
    else if (row.timeBoundTriggered) parts.push('expired; wrapping up'); // older FLOOR
  }
  return parts.join(' · ');
};
// @relation(RF-SW-FLOOR-177, scope=range_end)
const recoveryText = ({ status, piAbortRecovery: recovery }) => {
  if (recovery?.reason !== 'unexpected-pi-abort') return '';
  const agents = recovery.agents.join(', ');
  return status === 'interrupted' ? `Pi abort recovery did not complete (${agents}); see the transcript for last progress.`
    : `Recovering (${recovery.attempt}/${recovery.limit}) after an unexpected Pi abort (${agents}).`;
};
const pendingKey = 'refainery.noc.pending.v2';
const watchKey = 'refainery.noc.watching';
const labels = { submit: ['Retry same goal', 'Goal accepted'], cancel: ['Retry cancellation', 'Cancellation accepted'],
  steer: ['Retry steering', 'Steering accepted'], 'wrap-up': ['Retry Wrap up', 'Wrap up accepted'] };
let pending, watching, steeringTarget, sending = false, ready = false, refreshing = false, refreshAgain = false;
try {
  pending = JSON.parse(sessionStorage.getItem(pendingKey)) ?? undefined;
  const saved = sessionStorage.getItem(watchKey);
  if (/^request-[\w-]+$/.test(saved ?? '')) watching = saved;
} catch { /* No recoverable pending command. */ }
let pendingLevels; // @relation(RF-SW-NOC-016, RF-SW-FLOOR-182, scope=line, role=Implementation)
if (pending) {
  if (pending.type === 'submit') {
    form.elements.goal.value = pending.body.goal;
    form.elements.priority.value = pending.body.priority;
    // @relation(RF-SW-FLOOR-177, scope=line, role=Implementation)
    if (timeBoundField && boundNames[pending.body.timeBound]) timeBoundField.value = pending.body.timeBound;
    // @relation(RF-SW-NOC-016, RF-SW-FLOOR-182, scope=line, role=Implementation)
    pendingLevels = pending.body.thinkingLevels;
  }
  receipt.textContent = `No confirmed outcome. ${labels[pending.type][0]} using operation ${pending.body.operationId}.`;
}
// @relation(RF-SW-NOC-016, RF-SW-FLOOR-182, scope=range_end)

// @relation(RF-SW-NOC-016, RF-SW-FLOOR-182, scope=range_start, role=Implementation)
/** The spawn tree below the selected root, in catalog order, root included. */
function reachableAgents(catalogAgents, rootId) {
  const byId = new Map(catalogAgents.map(agent => [agent.id, agent]));
  const seen = new Set([rootId]), queue = [rootId];
  while (queue.length) {
    for (const child of byId.get(queue.shift())?.allowedAgents ?? []) {
      if (!seen.has(child)) { seen.add(child); queue.push(child); }
    }
  }
  return catalogAgents.filter(agent => seen.has(agent.id));
}

let catalogAgents = [], levelSelects = new Map(), levelsSignature = '';
/** Render one thinking-level dropdown per reachable agent kind that offers levels. */
function syncAgentLevels() {
  const choosable = reachableAgents(catalogAgents, root.value)
    .filter(agent => Array.isArray(agent.thinkingLevels) && agent.thinkingLevels.length > 0);
  const signature = `${root.value}|${choosable.map(agent => agent.id).join(',')}`;
  if (signature === levelsSignature) return; // keep the operator's choices across refreshes
  levelsSignature = signature;
  const previous = levelSelects;
  levelSelects = new Map();
  if (!choosable.length) { agentLevels.hidden = true; agentRows.replaceChildren(); return; }
  agentLevels.hidden = false;
  agentRows.replaceChildren(...choosable.map(agent => {
    const row = document.createElement('div');
    row.className = 'desk-agent-row';
    const label = document.createElement('span');
    label.className = 'desk-agent-name';
    const model = document.createElement('span');
    model.className = 'desk-agent-model';
    model.textContent = `${agent.model.provider}/${agent.model.model}`;
    label.append(agent.name || agent.id, model);
    const select = document.createElement('select');
    select.setAttribute('aria-label', `Thinking level for ${agent.name || agent.id}`);
    for (const level of agent.thinkingLevels) select.append(new Option(level, level));
    // Prefer the pending retry, then a selection already on screen, then the
    // agent's configured or the model's default level; unknown defaults settle
    // on medium when offered, otherwise the strongest level the model gives.
    const configured = agent.thinkingLevel ?? agent.defaultThinkingLevel;
    const preferred = agent.thinkingLevels.includes(configured) ? configured
      : agent.thinkingLevels.includes('medium') ? 'medium' : agent.thinkingLevels[agent.thinkingLevels.length - 1];
    select.value = pendingLevels?.[agent.id] ?? previous.get(agent.id)?.value ?? preferred;
    select.addEventListener('change', () => { pendingLevels = undefined; });
    levelSelects.set(agent.id, select);
    row.append(label, select);
    return row;
  }));
  if (pending) for (const field of levelSelects.values()) field.disabled = true;
}
// @relation(RF-SW-NOC-016, RF-SW-FLOOR-182, scope=range_end)

function controls() {
  // @relation(RF-SW-FLOOR-177, scope=line, role=Implementation)
  for (const field of [root, form.elements.priority, timeBoundField, form.elements.goal]) if (field) field.disabled = !!pending;
  // @relation(RF-SW-NOC-016, RF-SW-FLOOR-182, scope=line, role=Implementation)
  for (const select of levelSelects.values()) select.disabled = !!pending;
  button.textContent = pending ? labels[pending.type][0] : 'Submit goal';
  button.formNoValidate = !!pending;
  button.disabled = sending || (!pending && !ready);
  for (const action of requests.querySelectorAll('button')) action.disabled = !!pending || sending;
}

function watch(id) {
  watching = id;
  try { sessionStorage.setItem(watchKey, id); } catch { /* Tracking still works in this page. */ }
  requestState.textContent = `${id}: checking state…`;
  steeringState.replaceChildren();
}

function deliveries(container, operations = []) {
  container.replaceChildren(...operations.map(operation => {
    const line = document.createElement('div');
    const title = document.createElement('strong');
    // @relation(RF-SW-FLOOR-177, scope=line, role=Implementation)
    title.textContent = `${operation.kind === 'wrap-up' ? 'Wrap up' : 'Steering'}${
      operation.trigger === 'time-bound' ? ' (time bound expired)' : ''}: `;
    line.append(title, operation.targets.map(agent => `${agent.title} (${agent.id}): ${agent.skipped && agent.state !== 'delivered'
      ? 'skipped before start' : agent.state.replaceAll('-', ' ')}`).join(' · '));
    return line;
  }));
}

async function refresh() {
  if (refreshing) { refreshAgain = true; return; }
  refreshing = true;
  const tracked = watching;
  try {
    const paths = ['/api/status', '/api/roots', '/api/requests'];
    if (tracked) paths.push(`/api/request-state/${tracked}`);
    const [health, roots, goals, state] = await Promise.all(paths.map(path => fetch(path)));
    if ([health, roots, goals, state].some(response => response?.status === 401)) { location.reload(); return; }
    if (tracked && watching === tracked) {
      if (state.ok) {
        const watched = await state.json();
        const { status, cancelRequested, steering } = watched;
        if (watching === tracked) {
          // @relation(RF-SW-FLOOR-177, scope=line, role=Implementation)
          const bound = boundText(watched);
          requestState.textContent = `${tracked}: ${status}${cancelRequested && status !== 'cancelled' ? ' (cancellation requested)' : ''}` +
            [bound, recoveryText(watched)].filter(Boolean).map(text => ` · ${text}`).join('');
          deliveries(steeringState, steering);
        }
      } else requestState.textContent = `${tracked}: ${state.status === 404 ? 'not found' : 'state unavailable'}`;
    }
    if (!health.ok) throw new Error();
    const status = await health.json();
    statusLine.textContent = status.halted ? 'FLOOR is halted.' : !status.enabled ? 'FLOOR is not ready.'
      : status.busy ? 'FLOOR is busy.' : 'FLOOR is ready.';
    if (!roots.ok || !goals.ok) {
      requests.textContent = 'Active goals unavailable.';
      ready = false;
      return;
    }
    const [catalog, active] = await Promise.all([roots.json(), goals.json()]);
    const selected = pending?.type === 'submit' ? pending.body.root : root.value;
    const options = catalog.roots.includes(selected) || !pending || pending.type !== 'submit'
      ? catalog.roots : [...catalog.roots, selected];
    root.replaceChildren(...options.map(id => new Option(id, id)));
    root.value = options.includes(selected) ? selected : catalog.defaultRoot;
    // @relation(RF-SW-NOC-016, RF-SW-FLOOR-182, scope=range_start, role=Implementation)
    catalogAgents = Array.isArray(catalog.agents) ? catalog.agents : [];
    root.onchange = () => { levelsSignature = ''; syncAgentLevels(); controls(); };
    syncAgentLevels();
    // @relation(RF-SW-NOC-016, RF-SW-FLOOR-182, scope=range_end)
    requests.replaceChildren(...active.map(row => {
      const li = document.createElement('li');
      li.className = 'list-group-item';
      const header = document.createElement('div');
      header.className = 'd-flex flex-wrap align-items-start justify-content-between gap-2';
      const label = document.createElement('span');
      label.className = 'text-break';
      label.textContent = `${row.status}: ${row.title} (${row.id})`;
      // @relation(RF-SW-FLOOR-177, scope=range_start, role=Implementation)
      const bound = document.createElement('div');
      bound.className = 'small text-body-secondary';
      bound.textContent = [boundText(row), recoveryText(row)].filter(Boolean).join(' · ');
      // @relation(RF-SW-FLOOR-177, scope=range_end)
      const actions = document.createElement('div');
      actions.className = 'd-flex flex-wrap gap-2';
      const action = (label, style, run) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = `btn btn-sm ${style}`;
        button.textContent = label;
        button.setAttribute('aria-label', `${label}: ${row.title}`);
        button.addEventListener('click', () => { if (!pending && !sending) run(button); });
        actions.append(button);
      };
      if (row.canSteer) action('Steer', 'btn-outline-primary', button => {
        steeringTarget = row.id;
        steerMessage.value = '';
        document.querySelector('#steer-target').textContent = row.title;
        dialog.showModal();
        dialog.addEventListener('close', () => {
          (button.isConnected ? button : form.querySelector('button')).focus();
        }, { once: true });
      });
      if (row.canWrapUp) action('Wrap up', 'btn-outline-warning', () => {
        if (window.confirm('Ask this job to submit early? Running tools can finish, but unstarted subagents will be skipped.')) {
          void command({ type: 'wrap-up', id: row.id });
        }
      });
      action('Cancel', 'btn-outline-danger', () => void command({ type: 'cancel', id: row.id }));
      header.append(label, actions);
      const progress = document.createElement('div');
      progress.className = 'small text-break';
      deliveries(progress, row.steering);
      // @relation(RF-SW-FLOOR-177, scope=line, role=Implementation)
      li.append(header, bound, progress);
      return li;
    }));
    if (!active.length) requests.textContent = 'No active goals.';
    ready = status.enabled && catalog.roots.includes(root.value);
  } catch {
    statusLine.textContent = 'FLOOR is unavailable.';
    requests.textContent = 'Active goals unavailable.';
    if (tracked && watching === tracked) requestState.textContent = `${tracked}: state unavailable`;
    ready = false;
  } finally {
    refreshing = false;
    controls();
    if (refreshAgain) { refreshAgain = false; void refresh(); }
  }
}

async function command(next) {
  if (sending) return;
  if (!pending) {
    const body = { operationId: crypto.randomUUID(), ...next.body };
    try { sessionStorage.setItem(pendingKey, JSON.stringify({ ...next, body })); }
    catch { receipt.textContent = 'Could not save the retry information in this tab. Nothing was sent.'; return; }
    pending = { ...next, body };
  }
  const { type, id, body } = pending;
  sending = true;
  controls();
  try {
    const response = await fetch(type === 'submit' ? '/api/requests' : `/api/requests/${id}/${type}`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-refAInery-Request': type }, body: JSON.stringify(body) });
    if (response.status === 401) { location.reload(); return; }
    const data = await response.json();
    const accepted = type === 'submit' || (type === 'cancel' ? data.cancellationAccepted === true
      : data.steeringAccepted === true && data.operationId === body.operationId && data.kind === type);
    if (response.ok && data.requestId && (type === 'submit' || data.requestId === id) && accepted) {
      sessionStorage.removeItem(pendingKey);
      pending = undefined;
      // @relation(RF-SW-NOC-016, RF-SW-FLOOR-182, scope=line, role=Implementation)
      pendingLevels = undefined;
      watch(data.requestId);
      receipt.textContent = `${labels[type][1]}: ${data.requestId}`;
      if (type === 'submit') form.elements.goal.value = '';
    } else if ([400, 404, 409].includes(response.status)) {
      sessionStorage.removeItem(pendingKey);
      pending = undefined;
      receipt.textContent = data.error;
    } else receipt.textContent = `${data.error ?? 'Could not confirm acceptance.'} Operation: ${body.operationId}`;
  } catch { receipt.textContent = `Command outcome unknown. Retry the saved command. Operation: ${body.operationId}`; }
  finally { sending = false; controls(); void refresh(); }
}

document.querySelector('#steer-dismiss').addEventListener('click', () => dialog.close());
document.querySelector('#steer-form').addEventListener('submit', event => {
  event.preventDefault();
  if (pending || sending || !steerMessage.value.trim()) return;
  const message = steerMessage.value;
  dialog.close();
  void command({ type: 'steer', id: steeringTarget, body: { message } });
});

form.addEventListener('submit', event => {
  event.preventDefault();
  // @relation(RF-SW-FLOOR-177, scope=line, role=Implementation)
  if (pending || ready) void command({ type: 'submit', body: { goal: form.elements.goal.value,
    root: root.value, priority: form.elements.priority.value,
    ...(timeBoundField ? { timeBound: timeBoundField.value } : {}),
    // @relation(RF-SW-NOC-016, RF-SW-FLOOR-182, scope=range_start, role=Implementation)
    ...(levelSelects.size ? { thinkingLevels: Object.fromEntries([...levelSelects]
      .map(([kind, select]) => [kind, select.value])) } : {}),
    // @relation(RF-SW-NOC-016, RF-SW-FLOOR-182, scope=range_end)
  } });
});

controls();
void refresh();
setInterval(refresh, 5000);
}
