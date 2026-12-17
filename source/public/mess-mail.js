(() => {
  const el = id => document.getElementById(`mail-${id}`);
  const [account, mailbox, list, status, message, messageStatus, more, thread, threadList, threadStatus] =
    ['account', 'mailbox', 'list', 'status', 'message', 'message-status', 'more', 'thread', 'thread-list', 'thread-status'].map(el);
  const [compose, fields, replyAll, review, preview, queue, composeStatus] =
    ['compose', 'fields', 'all', 'review', 'preview', 'queue', 'compose-status'].map(el);
  const names = { to: 'to', cc: 'cc', bcc: 'bcc', subject: 'subject-input', body: 'body' };
  const [accountBadge, outbox, outboxStatus, outboxList, outboxRefresh, forwardButton, attachmentsInput, attachmentList] =
    ['account-badge', 'outbox', 'outbox-status', 'outbox-list', 'outbox-refresh', 'forward', 'attachment-input', 'attachment-files'].map(el);
  let accounts = [], foldersInAccount = [], next, query, listing = 0, reading = 0, discovery = 0, selection, opened;
  let draft, token, busy = false, viewMode = 'auto', htmlToken = 0, pendingAttachments = [], draftSaveTimer;
  const originals = new Map();
  const active = () => accounts.find(row => row.name === account.value);
  const writable = name => accounts.some(row => row.name === name && row.local === true);
  const sending = () => writable(account.value);
  const actions = ['seen', 'flagged', 'archive', 'trash', 'move', 'destination'].map(el);
  const emails = value => (Array.isArray(value) ? value : value ? [value] : []).map(x => x.email).join(', ');
  const date = value => value ? new Date(value).toLocaleString() : '';
  const showError = error => error.status === 409 ? 'Mail data is not ready or a unique Sent mailbox could not be found.' :
    error.status === 400 ? 'Check the email fields and size. Enter comma-separated email addresses.' :
    error.status === 404 ? 'This email or review is no longer available. Refresh the view or review it again.' :
    'Mail is unavailable. Check the MESS mail configuration and try again.';
  const path = '/api/mess/mail';
  const mailURL = (action, params) => `${path}/${action}?${new URLSearchParams(params)}`;
  const api = async (action, params = {}, write = false) => {
    const res = await fetch(write ? path : mailURL(action, params), write ? {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-refAInery-Request': 'mess-mail' },
      body: JSON.stringify({ action, ...params }),
    } : undefined);
    if (!res.ok) throw Object.assign(new Error('Mail request failed'), { status: res.status });
    return res.json();
  };
  // @relation(RF-SW-MAIL-008, scope=line, role=Implementation)
  // Resumable drafts: edits persist in this browser only — never to a mailbox.
  const draftKey = () => {
    const context = draft?.forward ? `forward:${draft.forward.mailbox}:${draft.forward.id}` :
      draft?.reply ? `reply:${draft.reply.mailbox}:${draft.reply.id}` : 'compose';
    return `mess-mail:draft:v1:${account.value}:${mailbox.value}:${context}`;
  };
  const readDraft = () => { try { const value = JSON.parse(localStorage.getItem(draftKey()) ?? 'null'); return value && typeof value === 'object' ? value : null; } catch { return null; } };
  const writeDraft = () => {
    if (!draft) return;
    clearTimeout(draftSaveTimer);
    draftSaveTimer = setTimeout(() => {
      try {
        localStorage.setItem(draftKey(), JSON.stringify({
          to: el('to').value, cc: el('cc').value, bcc: el('bcc').value, subject: el('subject-input').value, body: el('body').value,
          attachments: pendingAttachments.map(row => row.name),
        }));
      } catch {}
    }, 250);
  };
  const clearDraft = () => {
    clearTimeout(draftSaveTimer);
    try { localStorage.removeItem(draftKey()); } catch {}
    pendingAttachments = [];
    attachmentList.replaceChildren();
  };
  const paintAttachments = (note) => {
    attachmentList.replaceChildren(...pendingAttachments.map((row, index) => {
      const li = document.createElement('li');
      const size = row.size ? `${row.size.toLocaleString()} bytes` : '';
      li.textContent = `${row.name}${size ? ` · ${size}` : ''}`;
      const remove = document.createElement('button');
      remove.type = 'button'; remove.className = 'btn btn-link btn-sm text-danger'; remove.textContent = 'Remove';
      remove.addEventListener('click', () => { pendingAttachments.splice(index, 1); paintAttachments(); writeDraft(); });
      li.append(' ', remove);
      return li;
    }));
    attachmentList.classList.toggle('text-body-secondary', pendingAttachments.length === 0);
    if (note) attachmentList.append(note);
  };
  // @relation(RF-SW-MAIL-008, scope=line, role=Implementation)
  const attachmentsChanged = async () => {
    const files = [...(attachmentsInput.files ?? [])];
    attachmentsInput.value = ''; // Allow the same file to be picked again.
    if (files.length) {
      if (pendingAttachments.length + files.length > 3) {
        composeStatus.textContent = `You can attach at most 3 files.`;
        return;
      }
      for (const file of files) {
        if (file.size > 2 * 1024 * 1024) {
          composeStatus.textContent = `${file.name} is too large (2 MiB max).`;
          continue;
        }
        if (file.name.includes('/') || file.name.includes('\\')) {
          composeStatus.textContent = `${file.name} is not a valid attachment name.`;
          continue;
        }
        pendingAttachments.push({ name: file.name, mime: file.type || null, size: file.size, file });
      }
    }
    paintAttachments(pendingAttachments.length ? `${pendingAttachments.length} file${pendingAttachments.length === 1 ? '' : 's'} will be attached.` : null);
    writeDraft();
  };
  const fileToBase64 = file => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).slice(reader.result.indexOf(',') + 1));
    reader.onerror = () => reject(new Error('Could not read attachment'));
    reader.readAsDataURL(file);
  });
  function options(select, rows, value, label, selected) {
    select.replaceChildren(...rows.map(row => {
      const option = document.createElement('option');
      option.value = row[value]; option.textContent = row[label];
      return option;
    }));
    if (rows.some(row => row[value] === selected)) select.value = selected;
    select.disabled = rows.length === 0;
  }
  function button(row, target) {
    const item = document.createElement('button');
    item.type = 'button'; item.className = 'list-group-item list-group-item-action text-break';
    item.dataset.mailKey = itemKey({ ...target, id: row.id });
    paintRow(item, row);
    item.disabled = !target.mailbox;
    item.addEventListener('click', () => void read({ ...target, id: row.id }));
    return item;
  }
  const itemKey = ({ account, mailbox, id }) => JSON.stringify([account, mailbox, id]);
  const moveKey = ({ account, id }) => JSON.stringify([account, id]);
  function paintRow(item, row) {
    item.classList.toggle('fw-semibold', !row.seen);
    item.textContent = [row.flagged && '★', row.subject || '(No subject)', emails(row.from), date(row.date)].filter(Boolean).join(' · ');
  }
  // @relation(RF-SW-MAIL-009, scope=line, role=Implementation)
  function paintReadOnly() {
    const target = account.value;
    const local = writable(target);
    accountBadge.hidden = !target || local;
    accountBadge.textContent = target && !local ? `Read-only account: ${target}` : '';
    outbox.hidden = !local;
  }
  // @relation(RF-SW-MAIL-007, scope=line, role=Implementation)
  async function refreshOutbox() {
    if (!writable(account.value)) return;
    outboxStatus.textContent = 'Loading outbox…';
    try {
      const data = await api('outbox', { account: account.value });
      const lines = data.rows.map(row => {
        const when = row.queuedAt ? ` · queued ${new Date(row.queuedAt).toLocaleTimeString()}` : '';
        const err = row.error ? ` · ${row.error}` : '';
        const label = row.subject || row.itemId || row.linkId || row.collection || 'send';
        return `${row.kind} · ${label} — ${row.state}${when}${err}`;
      });
      const refusalNote = data.refused?.length ? ` · ${data.refused.length} refusal${data.refused.length === 1 ? '' : 's'} standing` : '';
      const errorNote = data.errorCount ? ` · ${data.errorCount} mailbox${data.errorCount === 1 ? '' : 'es'} unreadable` : '';
      outboxStatus.textContent = data.rows.length ?
        `${data.rows.length} row${data.rows.length === 1 ? '' : 's'} pending${refusalNote}${errorNote}` :
        `No pending sends.${refusalNote}${errorNote}`;
      outboxList.replaceChildren(...lines.map(text => {
        const li = document.createElement('li');
        li.className = 'border-bottom py-1';
        li.textContent = text;
        return li;
      }));
    } catch (error) { outboxStatus.textContent = showError(error); }
  }
  function resetMessage() {
    reading++;
    htmlToken++;
    selection = opened = undefined; message.hidden = true; messageStatus.textContent = 'Select an email to read it.';
    el('html-frame').removeAttribute('srcdoc'); el('html-frame').hidden = true;
    el('text').hidden = false; el('content-status').textContent = ''; el('triage-status').textContent = '';
    paintViewControl();
    el('destination').replaceChildren();
    threadList.replaceChildren(); threadStatus.textContent = '';
  }
  function coverageText(data, searching) {
    if (!data) return 'History coverage is unknown; older or unsynced mail may not be included.';
    const details = [data.since && `from ${date(data.since)}`, data.until && `before ${date(data.until)}`].filter(Boolean);
    if (searching && !data.complete) {
      if (data.historyUnknown) details.push('mailbox history coverage unknown');
      if (data.filling) details.push('sync in progress');
      if (data.bodiless) details.push(`${data.bodiless} bodies not downloaded`);
      if (data.unreadable) details.push(`${data.unreadable} bodies unavailable to the index`);
      if (data.behind || data.unindexed) details.push('search index is behind');
      return `Search coverage is incomplete${details.length ? `: ${details.join(' · ')}` : ''}.`;
    }
    if (searching) return 'Search coverage is complete for this mailbox.';
    return details.length ? `Synced history: ${details.join(' · ')}.` : 'Sync reports no date limit for this mailbox.';
  }
  function clearSearch() {
    query = undefined; el('search-query').value = ''; el('search-clear').hidden = true;
  }
  // @relation(RF-SW-MAIL-004, scope=line, role=Implementation)
  async function page(append = false) {
    const request = ++listing;
    const scope = { account: account.value, mailbox: mailbox.value };
    if (!append) { list.replaceChildren(); resetMessage(); next = undefined; }
    more.hidden = true;
    const folder = foldersInAccount.find(row => row.id === scope.mailbox);
    el('search-submit').disabled = !scope.mailbox;
    if (!scope.mailbox) return;
    const listingCoverage = coverageText(folder?.coverage, false) + (folder?.syncing ? ' Sync is in progress.' : '');
    el('coverage').textContent = listingCoverage;
    status.textContent = query ? 'Searching emails…' : 'Loading emails…';
    try {
      const data = await api(query ? 'search' : 'list', { ...scope, ...query, ...(next ? { page: next } : {}) });
      if (request !== listing) return;
      if (query) el('coverage').textContent = coverageText(data.coverage, true) +
        (sending() ? ' Recent changes may not appear in the index yet.' : '');
      list.append(...data.messages.map(row => button(row, scope)));
      next = data.nextPage; more.hidden = !next;
      more.textContent = query ? 'Load more results' : 'Load older emails';
      status.textContent = (list.childElementCount ? `${list.childElementCount} ${query ? 'matches' : 'emails'} shown.` :
        data.errorCount ? 'No emails could be listed on this page.' : next ? 'No emails on this page.' : query ?
          (data.coverage?.complete ? 'No matching emails.' : 'No matches in the available mail.') :
          folder?.coverage && !folder.coverage.since && !folder.coverage.until && !folder.syncing ? 'No emails in this mailbox.' : 'No emails in available history.') +
        (data.errorCount ? ` ${data.errorCount} could not be listed on this page.` : '');
    } catch (error) {
      if (request !== listing) return;
      status.textContent = error.status === 422 && query ? 'This account does not support that search field.' :
        error.status === 400 && query ? 'Enter search text without double quotes or backslashes.' : showError(error);
      more.hidden = !next;
    }
  }
  async function folders(preferred) {
    const request = ++listing;
    const target = account.value;
    options(mailbox, [], 'id', 'name'); list.replaceChildren(); more.hidden = true; resetMessage();
    foldersInAccount = []; clearSearch(); el('coverage').textContent = ''; el('search-submit').disabled = true;
    el('new').disabled = !sending();
    if (!target) { status.textContent = 'No email accounts configured in Himalaya.'; return; }
    status.textContent = 'Loading mailboxes…';
    try {
      const data = await api('mailboxes', { account: target });
      if (request !== listing) return;
      foldersInAccount = data.mailboxes;
      options(mailbox, foldersInAccount, 'id', 'name', preferred || foldersInAccount.find(row => row.role === 'inbox')?.id);
      paintReadOnly(); void refreshOutbox();
      if (mailbox.value) await page();
      else status.textContent = 'No mailboxes in this account.';
    } catch (error) { if (request === listing) status.textContent = showError(error); }
  }
  async function refresh() {
    const request = ++discovery;
    const previous = { account: account.value, mailbox: mailbox.value };
    try {
      const data = await api('accounts');
      if (request !== discovery) return;
      accounts = data.accounts;
      options(account, accounts, 'name', 'name', previous.account || accounts.find(row => row.default)?.name);
      await folders(account.value === previous.account ? previous.mailbox : undefined);
    } catch (error) { if (request === discovery) status.textContent = showError(error); }
  }
  async function read(target) {
    resetMessage();
    const request = reading;
    messageStatus.textContent = 'Loading email…';
    try {
      const row = await api('read', target);
      if (request !== reading) return;
      selection = target;
      el('subject').textContent = row.subject || '(No subject)';
      el('headers').textContent = [`From: ${emails(row.from)}`, `To: ${emails(row.to)}`, row.cc.length && `Cc: ${emails(row.cc)}`, date(row.date)].filter(Boolean).join('\n');
      opened = { ...row, changing: false };
      el('text').textContent = row.text || (row.htmlOnly ? 'This email has no plain-text part.' : '(No text)');
      el('load-text').hidden = row.nextOffset == null;
      el('load-text').disabled = false;
      showAttachments(row.attachments ?? [], target);
      message.hidden = false; messageStatus.textContent = '';
      el('reply').hidden = thread.hidden = forwardButton.hidden = !writable(target.account); thread.disabled = false;
      showActions();
      applyView();
      if (writable(target.account) && !row.seen) void setFlag('seen', true, true);
    } catch (error) { if (request === reading) messageStatus.textContent = showError(error); }
  }
  function showAttachments(parts, target) {
    const items = parts.map(part => {
      const li = document.createElement('li');
      const size = part.size == null ? '' : `${part.size.toLocaleString()} bytes`;
      const detail = [part.mime, size].filter(Boolean).map(value => ` · ${value}`).join('');
      if (part.tooLarge) li.textContent = `${part.name}${detail} · Too large to download in MESS`;
      else {
        const link = document.createElement('a');
        link.textContent = part.name;
        link.href = mailURL('attachment', { ...target, part: part.id });
        link.download = '';
        li.append(link, detail);
      }
      return li;
    });
    el('attachment-list').replaceChildren(...items);
    el('attachments').hidden = items.length === 0;
  }
  // Parse inside a template (inert owner document). Rebuild only passive HTML
  // with no attributes, URLs, IDs, or foreign-namespace elements. The rebuilt
  // content lives in a sandboxed, opaque-origin frame with its own CSP.
  // @relation(RF-SW-MAIL-005, scope=line, role=Implementation)
  function safeHtml(html) {
    const allowed = new Set('abbr b blockquote br code dd del div dl dt em h1 h2 h3 h4 h5 h6 hr i li ol p pre s small span strong sub sup table tbody td th thead tfoot tr u ul'.split(' '));
    const drop = new Set('script style template noscript iframe object embed form head textarea'.split(' '));
    const template = document.createElement('template');
    template.innerHTML = html;
    const clean = document.createElement('div');
    let nodes = 0;
    function copy(source, target, depth) {
      for (const node of source.childNodes) {
        if (++nodes > 50000 || depth > 96) throw new Error('HTML too complex');
        if (node.nodeType === 3) target.append(node.textContent);
        else if (node.nodeType === 1 && node.namespaceURI === 'http://www.w3.org/1999/xhtml' && !drop.has(node.localName)) {
          if (allowed.has(node.localName)) {
            const passive = document.createElement(node.localName);
            copy(node, passive, depth + 1); target.append(passive);
          } else if (node.localName === 'img' && node.getAttribute('alt')) target.append(`[Image: ${node.getAttribute('alt')}]`);
          else copy(node, target, depth + 1);
        }
      }
    }
    copy(template.content, clean, 0);
    return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'">${clean.innerHTML}`;
  }
  const viewSegments = { auto: el('view-auto'), html: el('view-html'), plain: el('view-plain') };
  function paintViewControl() {
    viewSegments.html.disabled = !opened?.hasHtml;
    for (const [mode, button] of Object.entries(viewSegments)) {
      const active = viewMode === mode && !button.disabled;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
  }
  function showPlainView(note = '') {
    htmlToken++;
    const frame = el('html-frame');
    frame.removeAttribute('srcdoc'); frame.hidden = true;
    el('text').hidden = false;
    el('load-text').hidden = opened?.nextOffset == null;
    el('content-status').textContent = note;
  }
  // @relation(RF-SW-MAIL-005, scope=line, role=Implementation)
  async function showHtmlView() {
    if (!opened?.hasHtml) return;
    const frame = el('html-frame');
    if (!frame.hidden) return;
    const token = ++htmlToken, request = reading;
    try {
      const data = await api('content', { ...selection, format: 'html' });
      if (token !== htmlToken || request !== reading) return;
      frame.srcdoc = safeHtml(data.html);
      frame.hidden = false; el('text').hidden = true; el('load-text').hidden = true;
      el('content-status').textContent = 'Remote content is blocked.';
    } catch (error) {
      if (token === htmlToken && request === reading) el('content-status').textContent = error.status === 413 ?
        'The HTML version is too large for MESS.' : 'The HTML version could not be displayed.';
    }
  }
  // Auto follows the content type (plain text when present, HTML for HTML-only);
  // the explicit choice holds until the user switches it.
  function applyView() {
    paintViewControl();
    if (!opened) return;
    const showHtml = viewMode === 'html' ? opened.hasHtml :
      viewMode === 'auto' ? (opened.htmlOnly && opened.hasHtml) : false;
    if (showHtml) void showHtmlView();
    else showPlainView(viewMode === 'html' && !opened.hasHtml ? 'This email has no HTML part.' : '');
  }
  function roleFolder(role) {
    const matches = foldersInAccount.filter(row => row.role === role);
    return matches.length === 1 ? matches[0].id : undefined;
  }
  function inTrash() { return foldersInAccount.some(row => row.id === selection.mailbox && row.role === 'trash'); }
  function showActions() {
    el('triage').hidden = !writable(selection.account);
    el('seen').textContent = opened.seen ? 'Mark unread' : 'Mark read';
    el('flagged').textContent = opened.flagged ? 'Unflag' : 'Flag';
    el('archive').hidden = !roleFolder('archive') || roleFolder('archive') === selection.mailbox;
    el('trash').hidden = !roleFolder('trash') || inTrash();
    el('move').textContent = inTrash() ? 'Restore' : 'Move';
    const destination = el('destination');
    const choices = foldersInAccount.filter(row => row.id !== selection.mailbox);
    const original = inTrash() ? originals.get(moveKey(selection)) : undefined;
    options(destination, [{ id: '', name: 'Choose a mailbox' }, ...choices], 'id', 'name', destination.value || original);
    for (const button of actions) button.disabled = opened.changing;
    destination.disabled ||= choices.length === 0;
    el('move').disabled ||= !destination.value;
  }
  // @relation(RF-SW-MAIL-006, scope=line, role=Implementation)
  async function setFlag(flag, value, automatic = false) {
    if (!opened || opened.changing) return;
    const request = reading, target = selection;
    opened.changing = true; showActions();
    try {
      const result = await api('flag', { ...target, flag, value }, true);
      if (request !== reading) return;
      opened[flag] = value;
      for (const item of list.children) if (item.dataset.mailKey === itemKey(target)) paintRow(item, opened);
      el('triage-status').textContent = result.status === 'queued' ? 'Flag change queued for sync.' : 'Flag updated.';
    } catch {
      if (request === reading) el('triage-status').textContent = automatic ? 'Could not confirm marking this email read.' :
        'Could not confirm the flag change. Refresh before trying again.';
    } finally { if (request === reading) { opened.changing = false; showActions(); } }
  }
  async function moveMessage(role) {
    if (!opened || opened.changing) return;
    const request = reading, target = selection, destination = role ? roleFolder(role) : el('destination').value;
    if (!destination || destination === target.mailbox) return;
    const fromTrash = inTrash();
    const toTrash = foldersInAccount.some(row => row.id === destination && row.role === 'trash');
    opened.changing = true; showActions();
    try {
      const result = await api('move', { ...target, ...(role ? { role } : { destination }) }, true);
      if (toTrash && !fromTrash) {
        if (originals.size >= 100) originals.delete(originals.keys().next().value);
        originals.set(moveKey(target), target.mailbox);
      } else if (fromTrash) originals.delete(moveKey(target));
      if (request !== reading) return;
      const refreshRequest = listing + 1, wasSearching = Boolean(query);
      // Staged moves appear in the mailbox listing before the index folds them in.
      if (wasSearching) clearSearch();
      await page();
      if (listing === refreshRequest && !selection) el('triage-status').textContent =
        (result.status === 'queued' ? 'Move queued for sync.' : 'Email moved.') +
        (wasSearching ? ' Showing the mailbox because search results may lag behind the move.' : '');
    } catch {
      if (request === reading) el('triage-status').textContent = 'Could not confirm the move. Refresh and check both mailboxes before trying again.';
    } finally { if (request === reading) { opened.changing = false; showActions(); } }
  }
  function setBusy(value) {
    busy = value; review.disabled = value; queue.disabled = value;
    replyAll.disabled = value || Boolean(token); el('cancel').disabled = value; el('edit').disabled = value;
    fields.disabled = value || Boolean(token);
  }
  function editing() { token = undefined; preview.hidden = true; el('preview-text').textContent = ''; review.hidden = false; setBusy(false); }
  function close() { editing(); draft = undefined; clearDraft(); compose.hidden = true; }
  async function start(target, mode = 'compose') {
    if (busy || draft || !sending()) {
      if (draft) composeStatus.textContent = 'Finish or cancel the open draft first.';
      return;
    }
    const source = target ? (mode === 'forward' ? { forward: { mailbox: target.mailbox, id: target.id } } : { reply: { mailbox: target.mailbox, id: target.id } }) : {};
    draft = { account: target?.account ?? account.value, ...source };
    composeStatus.textContent = 'Loading draft…';
    setBusy(true);
    try {
      const template = await api('draft', draft, true);
      el('compose-title').textContent = `${mode === 'forward' ? 'Forward' : target ? 'Reply' : 'New email'} · ${draft.account}`;
      el('from').textContent = `From: ${emails(template.from)}`;
      for (const [name, id] of Object.entries(names)) el(id).value = ['to', 'cc', 'bcc'].includes(name) ? emails(template[name]) : template[name];
      replyAll.checked = false;
      el('reply-options').hidden = mode !== 'reply';
      pendingAttachments = [];
      attachmentList.replaceChildren();
      // Resume the saved draft for this exact context; it was never sent to a mailbox.
      const saved = readDraft();
      if (saved) {
        for (const [key, id] of Object.entries(names)) {
          const value = key === 'subject' ? saved.subject : saved[key];
          if (typeof value === 'string') el(id).value = value;
        }
        const savedAttachments = Array.isArray(saved.attachments) ? saved.attachments : [];
        composeStatus.textContent = savedAttachments.length ? `Draft restored from this device. Re-attach: ${savedAttachments.join(', ')}` : 'Draft restored from this device.';
      }
      compose.hidden = false;
      if (!saved) composeStatus.textContent = '';
    } catch (error) { close(); composeStatus.textContent = showError(error); }
    finally { setBusy(false); if (draft) el(target ? 'body' : 'to').focus(); }
  }
  account.addEventListener('change', () => void folders());
  mailbox.addEventListener('change', () => { clearSearch(); void page(); });
  el('search').addEventListener('submit', event => {
    event.preventDefault();
    if (!mailbox.value || !el('search-query').value.trim()) return;
    query = { field: el('search-field').value, query: el('search-query').value.trim() };
    el('search-clear').hidden = false; void page();
  });
  el('search-clear').addEventListener('click', () => { clearSearch(); void page(); });
  for (const [mode, button] of Object.entries(viewSegments)) button.addEventListener('click', () => { viewMode = mode; applyView(); });
  el('load-text').addEventListener('click', async () => {
    if (opened?.nextOffset == null) return;
    const button = el('load-text'), request = reading;
    button.disabled = true;
    try {
      while (opened.nextOffset != null) {
        const offset = opened.nextOffset;
        const data = await api('content', { ...selection, format: 'text', offset });
        if (request !== reading) return;
        if (data.nextOffset != null && (!Number.isSafeInteger(data.nextOffset) || data.nextOffset <= offset)) throw new Error('Invalid text cursor');
        el('text').append(data.text); opened.nextOffset = data.nextOffset;
      }
      button.hidden = true;
      el('content-status').textContent = el('html-frame').hidden ? '' : 'Remote content is blocked.';
    } catch (error) { if (request === reading) el('content-status').textContent = showError(error); }
    finally { if (request === reading) button.disabled = false; }
  });
  el('seen').addEventListener('click', () => { if (opened) void setFlag('seen', !opened.seen); });
  el('flagged').addEventListener('click', () => { if (opened) void setFlag('flagged', !opened.flagged); });
  el('archive').addEventListener('click', () => void moveMessage('archive'));
  el('trash').addEventListener('click', () => void moveMessage('trash'));
  el('move').addEventListener('click', () => void moveMessage());
  el('destination').addEventListener('change', () => { el('move').disabled = !el('destination').value || opened?.changing; });
  el('refresh').addEventListener('click', () => void refresh());
  more.addEventListener('click', () => void page(true));
  el('new').addEventListener('click', () => void start());
  el('reply').addEventListener('click', () => { if (selection) void start(selection); });
  forwardButton.addEventListener('click', () => { if (selection) void start(selection, 'forward'); });
  outboxRefresh.addEventListener('click', () => void refreshOutbox());
  thread.addEventListener('click', async () => {
    if (!selection) return;
    const { account, id } = selection, request = reading;
    thread.disabled = true; threadStatus.textContent = 'Loading thread…';
    try {
      const data = await api('thread', { account, id });
      if (request !== reading) return;
      threadList.replaceChildren(...data.messages.map(row => button(row, { account, mailbox: row.mailbox })));
      threadStatus.textContent = data.count > data.messages.length ? `Showing ${data.messages.length} of ${data.count} messages.` :
        data.count > 1 ? `${data.count} emails in this thread.` : 'No other emails in this thread.';
    } catch (error) { if (request === reading) threadStatus.textContent = showError(error); }
    finally { if (request === reading) thread.disabled = false; }
  });
  for (const id of ['to', 'cc', 'bcc', 'subject-input', 'body']) el(id).addEventListener('input', () => writeDraft());
  el('attachment-input').addEventListener('change', () => void attachmentsChanged());
  replyAll.addEventListener('change', async () => {
    if (!draft?.reply || busy || token) return;
    setBusy(true);
    try {
      const data = await api('draft', { ...draft, all: replyAll.checked }, true);
      el('to').value = emails(data.to); el('cc').value = emails(data.cc); composeStatus.textContent = '';
    } catch (error) { replyAll.checked = !replyAll.checked; composeStatus.textContent = showError(error); }
    finally { setBusy(false); }
  });
  compose.addEventListener('submit', async event => {
    event.preventDefault();
    if (!draft || busy || token) return;
    const input = { ...draft, ...Object.fromEntries(Object.entries(names).map(([key, id]) => [key, el(id).value])) };
    setBusy(true);
    try {
      if (pendingAttachments.length) {
        input.attachments = await Promise.all(pendingAttachments.map(async row => ({
          name: row.name, mime: row.mime, data: await fileToBase64(row.file),
        })));
      }
      const { token: saved, preview: data } = await api('review', input, true);
      token = saved;
      // The template already carries the source's attachments (forwards) and the
      // new files; nothing else is forwarded.
      const attachmentLines = (data.attachments ?? []).map(part => `Attachment: ${part.name}${part.mime ? ` (${part.mime})` : ''}${part.size != null ? ` — ${part.size.toLocaleString()} bytes` : ''}`);
      el('preview-text').textContent = [`From: ${emails(data.from)}`, `To: ${emails(data.to)}`, `Cc: ${emails(data.cc)}`,
        `Bcc: ${emails(data.bcc)}`, `Subject: ${data.subject}`, '', ...(attachmentLines.length ? [...attachmentLines, ''] : []), data.body].join('\n');
      preview.hidden = false; review.hidden = true; composeStatus.textContent = '';
    } catch (error) { composeStatus.textContent = showError(error); }
    finally { setBusy(false); if (token) queue.focus(); }
  });
  queue.addEventListener('click', async () => {
    if (!token || busy) return;
    setBusy(true);
    try {
      const result = await api('queue', { token }, true);
      close();
      if (result.status === 'queued') {
        const row = result.queue;
        composeStatus.textContent = `Queued for delivery${row ? ` — outbox row ${row.id} (${row.state})` : ''}. Delivery is not confirmed. Check the outbox for status.`;
        void refreshOutbox();
      } else composeStatus.textContent = 'Queue outcome unknown. Check Himalaya’s queue or Sent before composing again.';
    } catch (error) {
      if (error.status === 404) {
        close();
        composeStatus.textContent = 'Review expired or MESS restarted. Check the queue or Sent before composing again.';
      } else composeStatus.textContent = 'Queue outcome unknown. Check the queue or Sent, or retry this same confirmation.';
    } finally { setBusy(false); }
  });
  el('edit').addEventListener('click', () => { editing(); review.focus(); });
  el('cancel').addEventListener('click', () => { close(); composeStatus.textContent = ''; });
  void refresh();
})();
