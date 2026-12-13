const messComposer = (() => {
  const byId = id => document.getElementById(`mess-${id}`);
  const form = byId('compose'), draft = byId('draft'), send = byId('send');
  const check = byId('check-send'), clear = byId('clear-send'), status = byId('send-status');
  const storageKey = 'refainery-mess-outbound';
  const drafts = new Map(), busy = new Set();
  let operations = {};
  try { operations = JSON.parse(sessionStorage.getItem(storageKey)) ?? {}; } catch { /* No earlier sends visible. */ }
  let chat;
  const descriptions = {
    pending: 'Sending…',
    'matrix-accepted': 'Accepted by Matrix. Provider acceptance is not confirmed.',
    'provider-accepted': 'Accepted by the messaging service.',
    failed: 'The send was rejected.',
    unknown: 'Send outcome unknown. It may already have reached the conversation.',
  };
  const unresolved = operation => ['pending', 'unknown'].includes(operation?.status);
  function save() { sessionStorage.setItem(storageKey, JSON.stringify(operations)); }

  function render() {
    form.hidden = !chat?.sendText && !operations[chat?.id];
    if (form.hidden) return;
    const record = operations[chat.id];
    check.hidden = !record || !['pending', 'unknown', 'matrix-accepted'].includes(record.status);
    clear.hidden = !unresolved(record) || busy.has(chat.id);
    check.disabled = busy.has(chat.id);
    draft.disabled = !chat.sendText || unresolved(record) || busy.has(chat.id);
    send.disabled = draft.disabled || !draft.value.trim();
    status.textContent = descriptions[record?.status] ?? (!chat.sendText ? 'Sending is unavailable for this conversation.' : '');
  }

  function update(id, operationId, update) {
    if (operations[id]?.operationId !== operationId) return;
    operations[id] = { operationId, status: descriptions[update.status] ? update.status : 'unknown' };
    try { save(); } catch { /* The pending identity was already recorded before dispatch. */ }
    if (chat?.id === id) render();
  }

  async function checkStatus(id) {
    const operationId = operations[id]?.operationId;
    if (!operationId || busy.has(id)) return;
    busy.add(id);
    if (chat?.id === id) render();
    try {
      const response = await fetch(`/api/mess/send-status?${new URLSearchParams({ operationId })}`);
      if (response.status === 401) { location.reload(); return; }
      if (response.ok) update(id, operationId, await response.json());
      else if (unresolved(operations[id])) update(id, operationId, { status: 'unknown' });
    } catch { if (unresolved(operations[id])) update(id, operationId, { status: 'unknown' }); }
    finally { busy.delete(id); if (chat?.id === id) render(); }
  }

  form.addEventListener('submit', async event => {
    event.preventDefault();
    const { id, provider, account } = chat ?? {};
    const text = draft.value;
    if (!id || !chat.sendText || !text.trim() || busy.has(id) || unresolved(operations[id])) return;
    if (new TextEncoder().encode(text).length > 3000) { status.textContent = 'This message is over the text size limit.'; return; }
    const operationId = `${Date.now()}-${crypto.randomUUID()}`;
    const previous = operations[id];
    operations[id] = { operationId, status: 'pending' };
    try { save(); } catch {
      if (previous) operations[id] = previous; else delete operations[id];
      status.textContent = 'Could not save a send reference in this browser. Nothing was sent.';
      return;
    }
    busy.add(id);
    render();
    try {
      const response = await fetch('/api/mess/send', { method: 'POST', headers: {
        'Content-Type': 'application/json', 'X-RefAInery-Request': 'mess-send',
      }, body: JSON.stringify({ id, text, operationId, provider, account }) });
      if (response.status === 401) { location.reload(); return; }
      const result = response.ok ? await response.json() : { status: [400, 403, 404, 409, 413, 415].includes(response.status) ? 'failed' : 'unknown' };
      if (['matrix-accepted', 'provider-accepted', 'unknown'].includes(result.status)) {
        drafts.delete(id);
        if (chat?.id === id) draft.value = '';
      }
      update(id, operationId, result);
      if (chat?.id === id && result.eventId) form.dispatchEvent(new Event('mess-accepted'));
    } catch {
      drafts.delete(id);
      if (chat?.id === id) draft.value = '';
      update(id, operationId, { status: 'unknown' });
    } finally {
      busy.delete(id);
      if (chat?.id === id) render();
      if (operations[id]?.status === 'matrix-accepted') setTimeout(() => void checkStatus(id), 3500);
    }
  });
  draft.addEventListener('input', () => { if (chat) drafts.set(chat.id, draft.value); render(); });
  check.addEventListener('click', () => { if (chat) void checkStatus(chat.id); });
  clear.addEventListener('click', () => {
    if (!chat || busy.has(chat.id) || !unresolved(operations[chat.id]) ||
        !window.confirm('The previous message may have been sent. Start a separate new message without retrying it?')) return;
    const previous = operations[chat.id];
    delete operations[chat.id];
    try { save(); } catch { operations[chat.id] = previous; return; }
    drafts.delete(chat.id);
    draft.value = '';
    render();
  });
  return {
    select(next) {
      chat = next;
      draft.value = drafts.get(chat?.id) ?? '';
      render();
      if (chat && operations[chat.id] && !busy.has(chat.id)) void checkStatus(chat.id);
    },
  };
})();
