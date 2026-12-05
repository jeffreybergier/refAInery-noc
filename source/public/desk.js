const form = document.querySelector('#intake');
const button = form.querySelector('button');
const root = form.elements.root;
const requests = document.querySelector('#requests');
const receipt = document.querySelector('#receipt');
const statusLine = document.querySelector('#status');
let pending, sending = false, ready = false, refreshing = false;

function controls() {
  for (const field of [root, form.elements.priority, form.elements.goal]) field.disabled = !!pending;
  button.textContent = pending ? 'Retry same goal' : 'Submit goal';
  button.disabled = sending || (!pending && !ready);
}

async function refresh() {
  if (refreshing) return;
  refreshing = true;
  try {
    const responses = await Promise.all(['/api/status', '/api/roots', '/api/requests'].map(path => fetch(path)));
    if (responses.some(response => response.status === 401)) { location.reload(); return; }
    if (!responses[0].ok) throw new Error();
    const status = await responses[0].json();
    statusLine.textContent = status.halted ? 'FLOOR is halted.' : !status.enabled ? 'FLOOR is not ready.'
      : status.busy ? 'FLOOR is busy.' : 'FLOOR is ready.';
    if (responses.slice(1).some(response => !response.ok)) {
      requests.textContent = 'Active goals unavailable.';
      ready = false;
      return;
    }
    const [catalog, active] = await Promise.all(responses.slice(1).map(response => response.json()));
    const selected = root.value;
    root.replaceChildren(...catalog.roots.map(id => new Option(id, id)));
    root.value = catalog.roots.includes(selected) ? selected : catalog.defaultRoot;
    requests.replaceChildren(...active.map(row => {
      const li = document.createElement('li');
      li.textContent = `${row.status}: ${row.title} (${row.id})`;
      return li;
    }));
    if (!active.length) requests.textContent = 'No active goals.';
    ready = status.enabled && root.value !== '';
  } catch {
    statusLine.textContent = 'FLOOR is unavailable.';
    requests.textContent = 'Active goals unavailable.';
    ready = false;
  } finally { refreshing = false; controls(); }
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (sending || (!pending && !ready)) return;
  pending ??= { operationId: crypto.randomUUID(), goal: form.elements.goal.value,
    root: root.value, priority: form.elements.priority.value };
  const id = pending.operationId;
  sending = true;
  controls();
  try {
    const response = await fetch('/api/requests', { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-refAInery-Request': 'submit' }, body: JSON.stringify(pending) });
    const data = await response.json();
    if (response.ok && data.requestId) {
      receipt.textContent = `Accepted: ${data.requestId}`;
      pending = undefined;
      form.elements.goal.value = '';
    } else if ([400, 409].includes(response.status)) {
      pending = undefined;
      receipt.textContent = data.error;
    } else receipt.textContent = `${data.error ?? 'Could not confirm acceptance.'} Operation: ${id}`;
  } catch { receipt.textContent = `Submission outcome unknown. Retry without reloading. Operation: ${id}`; }
  finally { sending = false; controls(); void refresh(); }
});

void refresh();
setInterval(refresh, 5000);
