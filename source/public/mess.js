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
const seenMessages = new Set();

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
  conversations.replaceChildren(...visible.map(chat => {
    const active = chat.id === selected?.id;
    const button = element('button', '', `list-group-item list-group-item-action${active ? ' active' : ''}`);
    button.type = 'button';
    button.append(element('span', chat.title, 'fw-semibold d-block'),
      element('small', [label(chat.provider), chat.kind].filter(kind => kind && kind !== 'conversation').join(' · '), 'badge text-bg-secondary'));
    button.setAttribute('aria-pressed', String(active));
    button.addEventListener('click', () => selectChat(chat, true));
    return button;
  }));
  if (!visible.some(chat => chat.id === selected?.id)) selectChat(visible[0]);
}

function selectChat(chat, focus = false) {
  historyRequest?.abort();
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

async function loadHistory(from) {
  const chat = selected;
  if (!chat) return;
  const controller = historyRequest = new AbortController();
  older.disabled = true;
  try {
    const page = await get('history', { id: chat.id, ...(from ? { from } : {}) }, controller.signal);
    if (historyRequest !== controller) return;
    const items = [];
    for (const message of page.messages) {
      if (seenMessages.has(message.id)) continue;
      seenMessages.add(message.id);
      const item = element('li', '', 'list-group-item');
      const time = Number.isFinite(message.timestamp) ? new Date(message.timestamp).toLocaleString() : message.time;
      item.append(element('p', `${message.sender}${time ? ` · ${time}` : ''}`, 'small fw-semibold mb-1'),
        element('p', message.text, 'mb-0 text-break'));
      items.push(item);
    }
    history.prepend(...items);
    nextMessage = page.next;
    older.hidden = !nextMessage;
    historyStatus.textContent = !seenMessages.size ? 'No messages in the available history.' :
      page.coverage === 'partial' ? 'Showing history available through the connected bridge.' : '';
  } catch (error) {
    if (historyRequest === controller && !controller.signal.aborted) historyStatus.textContent = error.message;
  } finally {
    if (historyRequest === controller) older.disabled = false;
  }
}

async function loadConversations(after) {
  more.disabled = true;
  try {
    const page = await get('conversations', after ? { after } : {});
    for (const chat of page.conversations) rows.set(chat.id, chat);
    nextChat = page.next;
    more.hidden = !nextChat;
    const providers = [...new Set([...rows.values()].map(chat => chat.provider))];
    for (const provider of providers) if (![...service.options].some(option => option.value === provider)) {
      const option = element('option', label(provider));
      option.value = provider;
      service.append(option);
    }
    status.textContent = page.preview ? 'Read-only preview · Sample conversations only' : page.stale ?
      'Matrix sync is unavailable. Showing the last known conversation list.' : rows.size ?
        'Read-only · Connected conversations' : 'No connected conversations are available yet.';
    renderConversations();
  } catch (error) { status.textContent = error.message; }
  finally { more.disabled = false; }
}

service.addEventListener('change', renderConversations);
more.addEventListener('click', () => void loadConversations(nextChat));
older.addEventListener('click', () => void loadHistory(nextMessage));
byId('compose').addEventListener('mess-accepted', () => {
  if (!selected) return;
  historyRequest?.abort();
  seenMessages.clear();
  history.replaceChildren();
  void loadHistory();
});
void loadConversations();
