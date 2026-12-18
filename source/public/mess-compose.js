const messComposer = (() => {
  const byId = id => document.getElementById(`mess-${id}`);
  const form = byId('compose'), draft = byId('draft'), send = byId('send');
  const check = byId('check-send'), clear = byId('clear-send'), status = byId('send-status');
  const storageKey = 'refainery-mess-outbound';
  const picker = byId('packs-open'), chosen = byId('sticker-choice'), remove = byId('sticker-remove');
  const drafts = new Map(), busy = new Set(), stickers = new Map(), emoji = new Map();
  const packs = typeof createMessPackPicker === 'function' ? createMessPackPicker((pack, asset) => pick(pack, asset)) : null;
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

  const blocked = id => unresolved(operations[id]) || busy.has(id);
  function parseDraft(id, value) {
    const sticker = stickers.get(id);
    if (sticker) return { text: '', artwork: [{ pack: sticker.pack, asset: sticker.asset }] };
    const tokens = emoji.get(id);
    if (!tokens?.size) return { text: value };
    let text = '', pos = 0;
    const artwork = [];
    for (const match of value.matchAll(/\[LINE emoji \d+\]/gu)) {
      const choice = tokens.get(match[0]);
      if (!choice) continue;
      text += value.slice(pos, match.index);
      artwork.push({ ...choice, at: text.length });
      pos = match.index + match[0].length;
    }
    return { text: text + value.slice(pos), ...(artwork.length && { artwork }) };
  }
  function discard(id) {
    drafts.delete(id); stickers.delete(id); emoji.delete(id);
    if (chat?.id === id) draft.value = '';
  }
  function pick(pack, asset) {
    if (!chat?.sendArtwork || blocked(chat.id)) return false;
    const choice = { pack: pack.id, asset: asset.id };
    if (pack.kind === 'sticker') stickers.set(chat.id, { ...choice, name: asset.name });
    else {
      const tokens = emoji.get(chat.id) ?? new Map();
      if (tokens.size >= 16 || stickers.has(chat.id)) return false;
      let index = 1, token;
      do { token = `[LINE emoji ${index++}]`; } while (tokens.has(token) || draft.value.includes(token));
      const start = draft.selectionStart ?? draft.value.length, end = draft.selectionEnd ?? start;
      draft.value = draft.value.slice(0, start) + token + draft.value.slice(end);
      draft.setSelectionRange?.(start + token.length, start + token.length);
      draft.focus?.();
      tokens.set(token, choice);
      emoji.set(chat.id, tokens);
      drafts.set(chat.id, draft.value);
    }
    render();
    return true;
  }
  picker.addEventListener('click', () => { if (chat?.sendArtwork && !blocked(chat.id)) packs?.open(chat.id); });
  remove.addEventListener('click', () => { if (chat && !blocked(chat.id)) { stickers.delete(chat.id); render(); } });

  function render() {
    form.hidden = !chat?.sendText && !operations[chat?.id];
    if (form.hidden) return;
    const record = operations[chat.id];
    check.hidden = !record || !['pending', 'unknown', 'matrix-accepted'].includes(record.status);
    clear.hidden = !unresolved(record) || busy.has(chat.id);
    check.disabled = busy.has(chat.id);
    const sticker = stickers.get(chat.id);
    const inputDisabled = !chat.sendText || blocked(chat.id);
    picker.hidden = !chat.sendArtwork;
    picker.disabled = inputDisabled;
    remove.hidden = !sticker;
    remove.disabled = inputDisabled;
    chosen.textContent = sticker ? `Selected sticker: ${sticker.name}. Your text draft is kept for later.` : '';
    draft.disabled = inputDisabled || !!sticker;
    send.disabled = inputDisabled || (sticker ? !chat.sendArtwork : !draft.value.trim());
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
    const { text, artwork } = parseDraft(id, draft.value);
    const sentSticker = stickers.has(id);
    if (!id || !chat.sendText || (!text.trim() && !artwork) || blocked(id) || (artwork && !chat.sendArtwork)) return;
    if (artwork?.length > 16) { status.textContent = 'At most 16 custom emoji can be sent in a message.'; return; }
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
      }, body: JSON.stringify({ id, text, operationId, provider, account, ...(artwork && { artwork }) }) });
      if (response.status === 401) { location.reload(); return; }
      const result = response.ok ? await response.json() : { status: [400, 403, 404, 409, 413, 415].includes(response.status) ? 'failed' : 'unknown' };
      if (['matrix-accepted', 'provider-accepted', 'unknown'].includes(result.status)) {
        if (sentSticker) stickers.delete(id);
        else discard(id);
      }
      update(id, operationId, result);
      if (chat?.id === id && result.eventId) form.dispatchEvent(new Event('mess-accepted'));
    } catch {
      if (sentSticker) stickers.delete(id);
      else discard(id);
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
    discard(chat.id);
    render();
  });
  return {
    pick,
    select(next) {
      if (chat?.id !== next?.id || !next?.sendArtwork) packs?.close();
      chat = next;
      draft.value = drafts.get(chat?.id) ?? '';
      render();
      if (chat && operations[chat.id] && !busy.has(chat.id)) void checkStatus(chat.id);
    },
  };
})();
