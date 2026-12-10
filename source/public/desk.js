// The Goal Desk on the sessions page: the pinned toolbar's intake composer and
// the page's command authority. Block-scoped so it can coexist with the other
// page scripts. The active-goal list is gone — the managed run rows own it —
// but the five-second refresh stays: it publishes the /api/requests rows the
// run rows join against, and the run rows now depend on it.
{
const form = document.querySelector('#intake');
const button = form.querySelector('button[type="submit"]');
const root = form.elements.root;
// @relation(RF-SW-NOC-016, RF-SW-FLOOR-182, scope=range_start, role=Implementation)
const agentLevels = document.querySelector('#agent-levels');
const agentRows = document.querySelector('#agent-level-rows');
const receipt = document.querySelector('#receipt');
const statusLine = document.querySelector('#desk-health');
const requestState = document.querySelector('#request-state');
const steeringState = document.querySelector('#steering-state');
// @relation(RF-SW-FLOOR-177, scope=range_start, role=Implementation)
const timeBoundField = form.elements.timeBound;
// @relation(RF-SW-FLOOR-177, scope=range_end)
const pendingKey = 'refainery.noc.pending.v2';
const watchKey = 'refainery.noc.watching';
const labels = { submit: ['Retry same goal', 'Goal accepted'], cancel: ['Retry cancellation', 'Cancellation accepted'],
  'wrap-up': ['Retry Wrap up', 'Wrap up accepted'] };
let pending, watching, sending = false, ready = false, refreshing = false, refreshAgain = false;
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
  // @relation(RF-SW-NOC-024, scope=range_start, role=Implementation)
  // The run rows lock their Wrap up and Cancel exactly when the desk does: a
  // command is in flight or its outcome is unknown. Published on change only,
  // so the event is a state transition and not a heartbeat.
  const busy = !!(pending || sending);
  if (busy !== busyPublished) {
    busyPublished = busy;
    window.dispatchEvent(new CustomEvent('refainery-desk-busy', { detail: busy }));
  }
  // @relation(RF-SW-NOC-024, scope=range_end)
}

let busyPublished;

function watch(id) {
  watching = id;
  try { sessionStorage.setItem(watchKey, id); } catch { /* Tracking still works in this page. */ }
  requestState.textContent = `${id}: checking state…`;
  steeringState.replaceChildren();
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
      statusLine.textContent = 'Active goals unavailable.';
      window.dispatchEvent(new CustomEvent('refainery-request-rows', { detail: { rows: null } }));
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
    // @relation(RF-SW-NOC-024, scope=range_start, role=Implementation)
    // The active-goal panel is gone: the managed run rows render the active
    // requests, joined against exactly these rows. Publish what this mandatory
    // refresh already fetched — no second poll, no new HTTP call.
    ready = status.enabled && catalog.roots.includes(root.value);
    window.dispatchEvent(new CustomEvent('refainery-request-rows', { detail: { rows: active } }));
    // @relation(RF-SW-NOC-024, scope=range_end)
  } catch {
    statusLine.textContent = 'FLOOR is unavailable.';
    window.dispatchEvent(new CustomEvent('refainery-request-rows', { detail: { rows: null } }));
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

// @relation(RF-SW-NOC-024, RF-SW-FLOOR-065, scope=range_start, role=Implementation)
// The run rows' Wrap up and Cancel arrive here, one event per click. The desk
// owns the confirmations and the gate: a command never starts while another is
// pending or its outcome is unknown. Wrap up keeps the confirmation it already
// asked; Cancel now asks before it sends, and sends nothing when it is declined.
// The routes, the retry-safe operation identifier and the feedback ordering are
// the ones command() has always used.
window.addEventListener('refainery-desk-command', event => {
  if (pending || sending) return;
  const { type, id } = event.detail ?? {};
  if (type === 'wrap-up') {
    if (window.confirm('Ask this job to submit early? Running tools can finish, but unstarted subagents will be skipped.')) {
      void command({ type, id });
    }
  } else if (type === 'cancel') {
    if (window.confirm('Cancel this job? The run will be stopped and unfinished work will not be submitted.')) {
      void command({ type, id });
    }
  }
});
// @relation(RF-SW-NOC-024, RF-SW-FLOOR-065, scope=range_end)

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
