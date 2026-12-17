(() => {
  const el = id => document.getElementById(`mail-${id}`);
  const [account, mailbox, list, status, message, messageStatus, more, thread, threadList, threadStatus] =
    ['account', 'mailbox', 'list', 'status', 'message', 'message-status', 'more', 'thread', 'thread-list', 'thread-status'].map(el);
  const [compose, fields, replyAll, review, preview, queue, composeStatus] =
    ['compose', 'fields', 'all', 'review', 'preview', 'queue', 'compose-status'].map(el);
  const names = { to: 'to', cc: 'cc', bcc: 'bcc', subject: 'subject-input', body: 'body' };
  let accounts = [], next, listing = 0, reading = 0, discovery = 0, selection, draft, token, busy = false;
  const active = () => accounts.find(row => row.name === account.value);
  const sending = () => active()?.local === true;
  const emails = value => (Array.isArray(value) ? value : value ? [value] : []).map(x => x.email).join(', ');
  const date = value => value ? new Date(value).toLocaleString() : '';
  const showError = error => error.status === 409 ? 'Mail data is not ready or a unique Sent mailbox could not be found.' :
    error.status === 400 ? 'Check the email fields and size. Enter comma-separated email addresses.' :
    error.status === 404 ? 'This email or review is no longer available. Refresh the view or review it again.' :
    'Mail is unavailable. Check the MESS mail configuration and try again.';
  const api = async (action, params = {}, write = false) => {
    const path = '/api/mess/mail';
    const res = await fetch(write ? path : `${path}/${action}?${new URLSearchParams(params)}`, write ? {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-refAInery-Request': 'mess-mail' },
      body: JSON.stringify({ action, ...params }),
    } : undefined);
    if (!res.ok) throw Object.assign(new Error('Mail request failed'), { status: res.status });
    return res.json();
  };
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
    if (!row.seen) item.classList.add('fw-semibold');
    item.textContent = [row.subject || '(No subject)', emails(row.from), date(row.date)].filter(Boolean).join(' · ');
    item.disabled = !target.mailbox;
    item.addEventListener('click', () => void read({ ...target, id: row.id }));
    return item;
  }
  function resetMessage() {
    reading++;
    selection = undefined; message.hidden = true; messageStatus.textContent = 'Select an email to read it.';
    threadList.replaceChildren(); threadStatus.textContent = '';
  }
  async function page(append = false) {
    const request = ++listing;
    const scope = { account: account.value, mailbox: mailbox.value };
    if (!append) { list.replaceChildren(); resetMessage(); next = undefined; }
    more.hidden = true;
    if (!scope.mailbox) return;
    status.textContent = 'Loading emails…';
    try {
      const data = await api('list', next ? { ...scope, page: next } : scope);
      if (request !== listing) return;
      list.append(...data.messages.map(row => button(row, scope)));
      next = data.nextPage; more.hidden = !next;
      status.textContent = (list.childElementCount ? `${list.childElementCount} emails shown.` : 'No emails in this mailbox.') +
        (data.errorCount ? ` ${data.errorCount} could not be listed on this page.` : '');
    } catch (error) {
      if (request !== listing) return;
      status.textContent = showError(error); more.hidden = !next;
    }
  }
  async function folders(preferred) {
    const request = ++listing;
    const target = account.value;
    options(mailbox, [], 'id', 'name'); list.replaceChildren(); more.hidden = true; resetMessage();
    el('new').disabled = !sending();
    if (!target) { status.textContent = 'No email accounts configured in Himalaya.'; return; }
    status.textContent = 'Loading mailboxes…';
    try {
      const data = await api('mailboxes', { account: target });
      if (request !== listing) return;
      options(mailbox, data.mailboxes, 'id', 'name', preferred || data.mailboxes.find(row => row.role === 'inbox')?.id);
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
      el('text').textContent = row.text || (row.htmlOnly ? 'This email has no plain-text part. Open it in your mail client to view the HTML.' : '(No text)');
      if (row.truncated) el('text').textContent += '\n\n[Preview truncated]';
      message.hidden = false; messageStatus.textContent = '';
      el('reply').hidden = thread.hidden = !sending(); thread.disabled = false;
    } catch (error) { if (request === reading) messageStatus.textContent = showError(error); }
  }
  function setBusy(value) {
    busy = value; review.disabled = value; queue.disabled = value;
    replyAll.disabled = value || Boolean(token); el('cancel').disabled = value; el('edit').disabled = value;
    fields.disabled = value || Boolean(token);
  }
  function editing() { token = undefined; preview.hidden = true; el('preview-text').textContent = ''; review.hidden = false; setBusy(false); }
  function close() { editing(); draft = undefined; compose.hidden = true; }
  async function start(target) {
    if (busy || draft || !sending()) {
      if (draft) composeStatus.textContent = 'Finish or cancel the open draft first.';
      return;
    }
    draft = { account: target?.account ?? account.value, ...(target && { reply: { mailbox: target.mailbox, id: target.id } }) };
    composeStatus.textContent = 'Loading draft…';
    setBusy(true);
    try {
      const template = await api('draft', draft, true);
      el('compose-title').textContent = `${target ? 'Reply' : 'New email'} · ${draft.account}`;
      el('from').textContent = `From: ${emails(template.from)}`;
      for (const [name, id] of Object.entries(names)) el(id).value = ['to', 'cc', 'bcc'].includes(name) ? emails(template[name]) : template[name];
      replyAll.checked = false;
      el('reply-options').hidden = !target;
      compose.hidden = false; composeStatus.textContent = '';
    } catch (error) { close(); composeStatus.textContent = showError(error); }
    finally { setBusy(false); if (draft) el(target ? 'body' : 'to').focus(); }
  }
  account.addEventListener('change', () => void folders());
  mailbox.addEventListener('change', () => void page());
  el('refresh').addEventListener('click', () => void refresh());
  more.addEventListener('click', () => void page(true));
  el('new').addEventListener('click', () => void start());
  el('reply').addEventListener('click', () => { if (selection) void start(selection); });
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
      const { token: saved, preview: data } = await api('review', input, true);
      token = saved;
      el('preview-text').textContent = [`From: ${emails(data.from)}`, `To: ${emails(data.to)}`, `Cc: ${emails(data.cc)}`,
        `Bcc: ${emails(data.bcc)}`, `Subject: ${data.subject}`, '', data.body].join('\n');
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
      composeStatus.textContent = result.status === 'queued' ? 'Queued for Neverest to send. Delivery is not confirmed.' :
        'Queue outcome unknown. Check Himalaya’s queue or Sent before composing again.';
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
