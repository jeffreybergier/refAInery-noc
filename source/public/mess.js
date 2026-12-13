const byId = name => document.getElementById(`mess-${name}`);
const conversations = byId('conversations');
const history = byId('history');
const title = byId('history-label');
const status = byId('status');
const historyStatus = byId('history-status');
const service = byId('service');
const more = byId('more');
const older = byId('older');
const rows = new Map();
const labels = new Map([['line', 'LINE'], ['imessage', 'iMessage'], ['matrix', 'Matrix']]);
const label = provider => labels.get(provider) ?? provider;
let selected, nextChat, nextMessage, historyRequest;
const seenMessages = new Map();
let historyDirty = false, chatPages = 1, listBusy = false, listDirty = false, stream, retry;

function element(tag, text, classes) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (classes) node.className = classes;
  return node;
}

async function get(path, params, signal) {
  const response = await fetch(`/api/mess/${path}?${new URLSearchParams(params)}`, { signal });
  if (response.status === 401) { location.reload(); throw new Error('Sign-in required.'); }
  if (!response.ok) throw new Error(response.status === 503 ? 'MESS is currently unavailable.' : 'Could not load MESS data.');
  return response.json();
}

function renderConversations() {
  const visible = [...rows.values()].filter(chat => !service.value || chat.provider === service.value);
  const focused = document.activeElement?.dataset.messRoom;
  conversations.replaceChildren(...visible.map(chat => {
    const active = chat.id === selected?.id;
    const button = element('button', '', `list-group-item list-group-item-action${active ? ' active' : ''}`);
    button.type = 'button';
    button.dataset.messRoom = chat.id;
    button.append(element('span', chat.title, 'fw-semibold d-block'),
      element('small', [label(chat.provider), chat.kind].filter(kind => kind && kind !== 'conversation').join(' · '), 'badge text-bg-secondary'));
    button.setAttribute('aria-pressed', String(active));
    button.addEventListener('click', () => selectChat(chat, true));
    return button;
  }));
  if (focused) [...conversations.children].find(button => button.dataset.messRoom === focused)?.focus({ preventScroll: true });
  const current = visible.find(chat => chat.id === selected?.id);
  if (!current && (selected || visible.length)) selectChat(visible[0]);
  else if (current && JSON.stringify(current) !== JSON.stringify(selected)) {
    selected = current;
    title.textContent = current.title;
    messComposer.select(current);
  }
}

function fillMessage(item, message, chat) {
  const time = Number.isFinite(message.timestamp) ? new Date(message.timestamp).toLocaleString() : message.time;
  item.replaceChildren(element('p', `${message.sender}${time ? ` · ${time}` : ''}`, 'small fw-semibold mb-1'),
    element('p', message.text, 'mb-0 text-break'));
  renderMessRich(item, message, chat.id, get);
}

function selectChat(chat, focus = false) {
  historyRequest?.abort();
  historyRequest = undefined;
  historyDirty = false;
  selected = chat;
  messComposer.select(chat);
  title.textContent = chat?.title ?? 'Message history';
  nextMessage = null;
  history.replaceChildren();
  seenMessages.clear();
  older.hidden = true;
  historyStatus.textContent = chat ? 'Loading history…' : '';
  if (chat) {
    renderConversations();
    if (focus) conversations.querySelector('[aria-pressed="true"]')?.focus();
    void loadHistory();
  }
}

async function loadHistory(from, live = false) {
  const chat = selected;
  if (!chat) return;
  if (historyRequest) { historyDirty ||= live; return; }
  const controller = historyRequest = new AbortController();
  older.disabled = true;
  try {
    const fetchPage = cursor => get('history', { id: chat.id, ...(cursor ? { from: cursor } : {}) }, controller.signal);
    const hadHistory = seenMessages.size > 0;
    const page = live ? await readMessTimeline(fetchPage, seenMessages) : await fetchPage(from);
    if (historyRequest !== controller) return;
    const items = [];
    for (const message of [...page.messages, ...(page.updates ?? [])]) {
      const previous = seenMessages.get(message.id);
      const version = JSON.stringify(message);
      if (previous?.version === version) continue;
      const item = previous?.item ?? element('li', '', 'list-group-item');
      fillMessage(item, message, chat);
      seenMessages.set(message.id, { item, version });
      if (!previous) items.push(item);
    }
    if (live) history.append(...items);
    else history.prepend(...items);
    if (!live || !hadHistory) nextMessage = page.next;
    older.hidden = !nextMessage;
    historyStatus.textContent = !seenMessages.size ? 'No messages in the available history.' :
      page.coverage === 'partial' ? 'Showing history available through the connected bridge.' : '';
  } catch (error) {
    if (historyRequest === controller && !controller.signal.aborted) historyStatus.textContent = error.message;
  } finally {
    if (historyRequest === controller) {
      historyRequest = undefined;
      older.disabled = false;
      if (historyDirty) { historyDirty = false; void loadHistory(undefined, true); }
    }
  }
}

async function loadConversations(after) {
  if (listBusy) { listDirty ||= !after; return; }
  clearTimeout(retry);
  listBusy = true;
  more.disabled = true;
  try {
    const refreshed = new Map();
    let cursor = after, page;
    for (let n = 0; n < (after ? 1 : chatPages); n++) {
      page = await get('conversations', cursor ? { after: cursor } : {});
      for (const chat of page.conversations) refreshed.set(chat.id, chat);
      cursor = page.next;
      if (!cursor) break;
    }
    if (after) chatPages++;
    else rows.clear();
    for (const [id, chat] of refreshed) rows.set(id, chat);
    nextChat = cursor;
    more.hidden = !nextChat;
    const providers = [...new Set([...rows.values()].map(chat => chat.provider))];
    for (const provider of providers) if (![...service.options].some(option => option.value === provider)) {
      const option = element('option', label(provider));
      option.value = provider;
      service.append(option);
    }
    status.textContent = page.preview ? 'Read-only preview · Sample conversations only' : page.stale ?
      'Matrix sync is unavailable. Showing the last known conversation list.' : rows.size ?
        'Connected conversations' : 'No connected conversations are available yet.';
    renderConversations();
    if (!page.preview && !stream) connectLive();
  } catch (error) {
    status.textContent = error.message;
    if (!stream) retry = setTimeout(() => void loadConversations(), 3000);
  }
  finally {
    listBusy = false;
    more.disabled = false;
    if (listDirty) { listDirty = false; void loadConversations(); }
  }
}

service.addEventListener('change', renderConversations);
more.addEventListener('click', () => void loadConversations(nextChat));
older.addEventListener('click', () => void loadHistory(nextMessage));
byId('compose').addEventListener('mess-accepted', () => void loadHistory(undefined, true));

function connectLive() {
  stream = new EventSource('/api/mess/events');
  stream.addEventListener('changed', event => {
    const { id } = JSON.parse(event.data);
    void loadConversations();
    if (!id || selected?.id === id) void loadHistory(undefined, true);
  });
  stream.addEventListener('error', () => {
    if (stream.readyState === EventSource.CLOSED) {
      stream = undefined;
      retry = setTimeout(() => void loadConversations(), 3000);
    }
  });
}
void loadConversations();
