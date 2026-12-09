const list = byId('sessions'), listStatus = byId('list-status'), search = byId('session-search');
const unreadOnly = byId('unread-only');
const refresh = byId('session-refresh'), markAll = byId('mark-all-read'), unavailable = byId('session-unavailable');
let sessions = [], liveVersion = 0, connected = () => false;
const items = new Map(), rows = new Map();

async function markListSession(item, button) {
  button.disabled = true;
  try {
    await markSessionRead(item.key);
    if (!connected()) await updateSessionList();
  } catch (error) { listStatus.textContent = error.message; }
  finally { button.disabled = false; }
}

const scopeButtons = [...document.querySelectorAll('[data-scope]')];
// @relation(RF-SW-NOC-023, scope=range_start, role=Implementation)
// The Goal Desk is no longer a view: the toolbar is always pinned, and the whole
// intake lives behind one settings popover. The popover reuses the session view
// toggle's contract — aria-expanded tracks hidden, Escape closes and returns
// focus to the toggle, a press outside closes and a press inside does not. There
// is deliberately no focus trap, matching the session view's panel.
const deskToggle = byId('desk-toggle'), deskPanel = byId('desk-panel');
let panelOpen = false;
function setDeskPanel(open, restoreFocus) {
  if (panelOpen === open) return;
  panelOpen = open;
  deskPanel.hidden = !open;
  deskToggle.setAttribute('aria-expanded', String(open));
  if (!open && restoreFocus) deskToggle.focus();
}
deskToggle.addEventListener('click', () => {
  setDeskPanel(!panelOpen, false);
  rememberTab(panelOpen ? 'desk' : scope);
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && panelOpen) setDeskPanel(false, true);
});
document.addEventListener('pointerdown', event => {
  if (panelOpen && !deskPanel.contains(event.target) && !deskToggle.contains(event.target)) setDeskPanel(false, false);
});

// The page reserves the toolbar's measured height so no list content hides
// behind it; a CSS default keeps the page usable before or without this script.
// The safe-area inset is inside the bar's own padding, so the measured height
// already accounts for it.
const toolbar = byId('desk-toolbar');
const measureToolbar = () => {
  document.documentElement.style.setProperty('--session-toolbar-height', `${toolbar.getBoundingClientRect().height}px`);
};
if (typeof ResizeObserver === 'function') new ResizeObserver(measureToolbar).observe(toolbar);
window.addEventListener('resize', measureToolbar);
measureToolbar();
// @relation(RF-SW-NOC-023, scope=range_end)

let scope = 'managed', deskOpen = false;
// `desk` stays a recognized value — it opens the settings popover — while the
// Goal Desk stops being a view of its own.
const tabPattern = /^(desk|managed|pi|all)$/;
const tabParam = new URLSearchParams(location.search).get('tab');
if (tabPattern.test(tabParam ?? '')) {
  deskOpen = tabParam === 'desk';
  if (!deskOpen) scope = tabParam;
} else try {
  const saved = localStorage.getItem('refainery-session-scope');
  if (scopeButtons.some(button => button.dataset.scope === saved)) scope = saved;
} catch { /* A private browsing context can deny storage. */ }
const showScope = () => scopeButtons.forEach(button =>
  button.setAttribute('aria-pressed', String(button.dataset.scope === scope)));
showScope();
if (deskOpen) setDeskPanel(true, false);
const rememberTab = tab => {
  const url = new URL(location.href);
  url.searchParams.set('tab', tab);
  history.replaceState(history.state, '', url);
};
for (const button of scopeButtons) button.addEventListener('click', () => {
  scope = button.dataset.scope;
  showScope();
  try { localStorage.setItem('refainery-session-scope', scope); } catch { /* Still switch the current view. */ }
  rememberTab(scope);
  renderList();
});

const sections = new Map();
function renderList() {
  if (!unavailable.hidden) return;
  const focused = document.activeElement;
  const focusKey = list.contains(focused) ? focused.closest('.session-row')?.dataset.key : undefined;
  const query = search.value.trim().toLowerCase();
  // @relation(RF-SW-FLOOR-064, scope=line, role=Implementation)
  // Active requests whose root session is absent from the session list still
  // render, as managed run rows: the retired active-goals strip covered exactly
  // this gap, and the run row now owns it.
  const units = filterSessionUnits([...sessions, ...phantomRunItems()], scope, query, unreadOnly.checked);
  const matching = units.flatMap(unit => [unit.item, ...unit.children]);
  const shown = units.reduce((count, unit) => count + 1 + (unit.open ? unit.children.length : 0), 0);
  const unread = matching.filter(item => item.unread).length;
  listStatus.textContent = !units.length
    ? query || unreadOnly.checked ? 'No matching sessions.' : scope === 'managed' ? 'No managed runs yet.' : 'No saved Pi sessions.'
    : `${shown} shown${unread ? ` · ${unread} unread` : ''}`;
  // @relation(RF-SW-FLOOR-063, scope=line, role=Implementation)
  markAll.hidden = !sessions.some(item => item.unread);
  const groups = new Map((scope === 'managed' ? runSections : ['']).map(label => [label, []]));
  for (const unit of units) groups.get(scope === 'managed' ? runSection(unit.item) : '').push(unit);
  const ids = new Set(units.map(unit => unit.id));
  for (const [id, row] of rows) if (!ids.has(id)) {
    row.node.remove();
    rows.delete(id);
  }
  for (const [label, group] of groups) {
    if (!group.length) continue;
    let section = sections.get(label);
    if (!section) {
      const body = element('div', null, 'session-list');
      const node = label ? element('section', null, 'session-section') : body;
      if (label) node.append(element('h2', label, 'session-section-title'), body);
      section = { node, body };
      sections.set(label, section);
    }
    let next = section.body.firstElementChild;
    for (const unit of group) {
      const { id, item, open, children, forcedOpen } = unit;
      const headingLevel = label ? 3 : 2;
      // The joined request row joins the signature: a changed budget, stage,
      // recovery note or steering delivery rebuilds the row — including an open
      // detail — while an unchanged row stays byte-identical. The countdown
      // granularity is the 5 s /api/requests refresh; remaining() rounds to whole
      // minutes, so a faster ticker would be a second polling loop for nothing.
      // @relation(RF-SW-NOC-024, scope=line, role=Implementation)
      // The action lock rides the signature too: the Wrap up and Cancel disabled
      // state is a function of the join — the desk busy, rows not yet known, a
      // cancel in flight — so a change there rebuilds the row instead of leaving
      // a stale control on screen.
      const locked = !!item.managed?.requestId && !terminalStatus(runStatus(item))
        && (requestRowsBusy() || !requestRowsKnown() || cancelInFlight.has(item.managed.requestId));
      const signature = JSON.stringify([item, open, open ? children : children.length, forcedOpen, headingLevel,
        runRequestRow(item), locked]);
      let row = rows.get(id);
      if (!row || row.signature !== signature) {
        const node = sessionUnitNode({ ...unit, headingLevel }, markListSession);
        if (row?.node === next) next = next.nextElementSibling;
        row?.node.remove();
        row = { signature, node };
        rows.set(id, row);
      }
      if (row.node !== next) section.body.insertBefore(row.node, next);
      next = row.node.nextElementSibling;
    }
  }
  for (const [label, section] of sections) if (!groups.get(label)?.length) {
    section.node.remove();
    sections.delete(label);
  }
  let next = list.firstElementChild;
  for (const label of groups.keys()) {
    const node = sections.get(label)?.node;
    if (!node) continue;
    if (node !== next) list.insertBefore(node, next);
    next = node.nextElementSibling;
  }
  if (focusKey && document.activeElement !== focused) {
    const row = list.querySelector(`[data-key="${CSS.escape(focusKey)}"]`);
    const control = focused.dataset.action && row?.querySelector(`[data-action="${focused.dataset.action}"]:enabled`);
    (control || row?.querySelector('a') || search).focus({ preventScroll: true });
  }
}

// @relation(RF-SW-FLOOR-062, scope=range_start, role=Implementation)
function applySessions(upserts, removals = []) {
  let changed = false;
  for (const key of removals) changed = items.delete(key) || changed;
  for (const item of upserts) {
    if (JSON.stringify(items.get(item.key)) === JSON.stringify(item)) continue;
    items.set(item.key, item);
    changed = true;
  }
  if (changed) sessions = [...items.values()].sort((a, b) => b.modified - a.modified || a.key.localeCompare(b.key));
  unavailable.hidden = true;
  list.hidden = listStatus.hidden = false;
  if (changed || !listStatus.dataset.loaded) renderList();
  listStatus.dataset.loaded = 'true';
  if (changed) window.dispatchEvent(new Event('refainery-sessions'));
}

function applySnapshot(next) {
  const keys = new Set(next.map(item => item.key));
  applySessions(next, [...items.keys()].filter(key => !keys.has(key)));
}

async function updateSessionList() {
  const version = liveVersion;
  try {
    const { sessions: next } = await read('/api/pi-sessions');
    if (version === liveVersion) applySnapshot(next);
  } catch (error) {
    if (version !== liveVersion) return;
    unavailable.textContent = error.message;
    unavailable.hidden = false;
    list.hidden = listStatus.hidden = markAll.hidden = true;
    delete listStatus.dataset.loaded;
  }
}

// @relation(RF-SW-FLOOR-062, scope=range_end)

async function reload() {
  refresh.disabled = true;
  try { await updateSessionList(); }
  finally { refresh.disabled = false; }
}

// @relation(RF-SW-FLOOR-063, scope=range_start, role=Implementation)
async function markEverythingRead() {
  markAll.disabled = true;
  try {
    await markAllSessionsRead();
    if (!connected()) await updateSessionList();
  } catch (error) { listStatus.textContent = error.message; }
  finally { markAll.disabled = false; }
}

// @relation(RF-SW-FLOOR-063, scope=range_end)
// @relation(RF-SW-FLOOR-061, scope=range_start, role=Implementation)
search.addEventListener('input', renderList);
unreadOnly.addEventListener('change', renderList);
// @relation(RF-SW-FLOOR-061, scope=range_end)
refresh.addEventListener('click', reload);
// @relation(RF-SW-FLOOR-063, scope=line, role=Implementation)
markAll.addEventListener('click', markEverythingRead);
const redirectLegacySession = () => {
  const key = location.hash.slice(1);
  if (!sessionKeyPattern.test(key)) return false;
  location.replace(sessionURL(key));
  return true;
};

window.addEventListener('hashchange', redirectLegacySession);
if (!redirectLegacySession()) {
  void reload();
  const queueEvent = requests => window.dispatchEvent(new CustomEvent('refainery-queue', { detail: requests }));
  // @relation(RF-SW-FLOOR-062, scope=range_start, role=Implementation)
  connected = visibleSessionStream('/api/pi-sessions/events', 'snapshot', {
    snapshot({ sessions: next, requests }) {
      liveVersion++;
      applySnapshot(next);
      queueEvent(requests);
    },
    sessions({ upserts, removals }) {
      liveVersion++;
      applySessions(upserts, removals);
    },
    queue: queueEvent,
  }, () => {
    void updateSessionList();
    window.dispatchEvent(new Event('refainery-queue-fallback'));
  });
  // @relation(RF-SW-FLOOR-062, scope=range_end)
}
