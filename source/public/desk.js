// The Goal Desk tab on the sessions page; block-scoped so it can coexist with the other page scripts.
{
const form = document.querySelector('#intake');
const button = form.querySelector('button');
const root = form.elements.root;
const requests = document.querySelector('#requests');
const receipt = document.querySelector('#receipt');
const statusLine = document.querySelector('#status');
const requestState = document.querySelector('#request-state');
const pendingKey = 'refainery.noc.pending.v2';
let pending, watching, sending = false, ready = false, refreshing = false;
try { pending = JSON.parse(sessionStorage.getItem(pendingKey)) ?? undefined; } catch { /* No recoverable pending command. */ }
if (pending) {
  if (pending.type === 'submit') {
    form.elements.goal.value = pending.body.goal;
    form.elements.priority.value = pending.body.priority;
  }
  receipt.textContent = `No confirmed outcome. Retry the saved ${pending.type === 'cancel' ? 'cancellation' : 'submission'}. Operation: ${pending.body.operationId}`;
}

function controls() {
  for (const field of [root, form.elements.priority, form.elements.goal]) field.disabled = !!pending;
  button.textContent = pending ? pending.type === 'cancel' ? 'Retry cancellation' : 'Retry same goal' : 'Submit goal';
  button.disabled = sending || (!pending && !ready);
  for (const cancel of requests.querySelectorAll('button')) cancel.disabled = !!pending || sending;
}

async function refresh() {
  if (refreshing) return;
  refreshing = true;
  const tracked = watching;
  try {
    const paths = ['/api/status', '/api/roots', '/api/requests'];
    if (tracked) paths.push(`/api/request-state/${tracked}`);
    const [health, roots, goals, state] = await Promise.all(paths.map(path => fetch(path)));
    if ([health, roots, goals, state].some(response => response?.status === 401)) { location.reload(); return; }
    if (tracked && watching === tracked) {
      if (state.ok) {
        const { status, cancelRequested } = await state.json();
        requestState.textContent = `${tracked}: ${status}${cancelRequested && status !== 'cancelled' ? ' (cancellation requested)' : ''}`;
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
    requests.replaceChildren(...active.map(row => {
      const li = document.createElement('li');
      li.className = 'list-group-item d-flex align-items-start justify-content-between gap-3';
      const label = document.createElement('span');
      label.className = 'text-break';
      label.textContent = `${row.status}: ${row.title} (${row.id})`;
      li.append(label);
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'btn btn-sm btn-outline-danger';
      cancel.textContent = 'Cancel';
      cancel.addEventListener('click', () => {
        if (!pending && !sending) void command({ type: 'cancel', id: row.id });
      });
      li.append(cancel);
      return li;
    }));
    if (!active.length) requests.textContent = 'No active goals.';
    ready = status.enabled && catalog.roots.includes(root.value);
  } catch {
    statusLine.textContent = 'FLOOR is unavailable.';
    requests.textContent = 'Active goals unavailable.';
    if (tracked && watching === tracked) requestState.textContent = `${tracked}: state unavailable`;
    ready = false;
  } finally { refreshing = false; controls(); }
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
    const response = await fetch(type === 'cancel' ? `/api/requests/${id}/cancel` : '/api/requests', { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-refAInery-Request': type }, body: JSON.stringify(body) });
    const data = await response.json();
    if (response.ok && data.requestId && (type === 'submit' || data.cancellationAccepted === true)) {
      sessionStorage.removeItem(pendingKey);
      pending = undefined;
      watching = data.requestId;
      requestState.textContent = `${watching}: checking state…`;
      receipt.textContent = `${type === 'cancel' ? 'Cancellation accepted' : 'Goal accepted'}: ${data.requestId}`;
      if (type === 'submit') form.elements.goal.value = '';
    } else if ([400, 404, 409].includes(response.status)) {
      sessionStorage.removeItem(pendingKey);
      pending = undefined;
      receipt.textContent = data.error;
    } else receipt.textContent = `${data.error ?? 'Could not confirm acceptance.'} Operation: ${body.operationId}`;
  } catch { receipt.textContent = `Command outcome unknown. Retry the saved command. Operation: ${body.operationId}`; }
  finally { sending = false; controls(); void refresh(); }
}

form.addEventListener('submit', event => {
  event.preventDefault();
  if (pending || ready) void command({ type: 'submit', body: { goal: form.elements.goal.value,
    root: root.value, priority: form.elements.priority.value } });
});

controls();
void refresh();
setInterval(refresh, 5000);
}
