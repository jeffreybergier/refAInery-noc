const list = byId('sessions'), listStatus = byId('list-status'), search = byId('session-search');
const unreadOnly = byId('unread-only'), sort = byId('session-sort');
const clearSearch = byId('clear-session-search'), searchQuery = byId('session-search-query');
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
// One set of controls keeps its values and form ownership when its group
// switches between inline and popover layout. Only one popover can be open.
const toolbar = byId('desk-toolbar');
const searchToggle = byId('search-toggle'), searchPanel = byId('search-panel');
const sortToggle = byId('sort-toggle'), sortPanel = byId('sort-panel');
const deskToggle = byId('desk-toggle'), deskPanel = byId('desk-panel');
const advancedToggle = byId('advanced-toggle'), advancedPanel = byId('advanced-panel');
const popovers = {
  search: { toggle: searchToggle, panel: searchPanel },
  sort: { toggle: sortToggle, panel: sortPanel },
  intake: { toggle: deskToggle, panel: deskPanel },
  advanced: { toggle: advancedToggle, panel: advancedPanel },
};
const wideToolbar = window.matchMedia('(min-width: 66rem)');
let toolbarPopup = null;

function showToolbar() {
  const wide = wideToolbar.matches;
  toolbar.dataset.layout = wide ? 'wide' : 'compact';
  sortToggle.hidden = deskToggle.hidden = wide;
  advancedToggle.hidden = !wide;
  searchPanel.hidden = toolbarPopup !== 'search';
  sortPanel.hidden = !wide && toolbarPopup !== 'sort';
  deskPanel.hidden = !wide && toolbarPopup !== 'intake';
  advancedPanel.hidden = wide && toolbarPopup !== 'advanced';
  for (const [name, { toggle }] of Object.entries(popovers)) {
    toggle.setAttribute('aria-expanded', String(toolbarPopup === name));
  }
}

function setToolbarPopup(name, restoreFocus = false) {
  const previous = toolbarPopup;
  toolbarPopup = name;
  showToolbar();
  if (restoreFocus && previous) popovers[previous].toggle.focus();
}
for (const [name, { toggle }] of Object.entries(popovers)) {
  toggle.addEventListener('click', () => {
    const opening = toolbarPopup !== name;
    setToolbarPopup(opening ? name : null);
    if (opening && name === 'search') search.focus();
  });
}
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && toolbarPopup) {
    event.preventDefault(); // A native search input would clear its value on Escape.
    setToolbarPopup(null, true);
  }
});
function closeToolbarPopupOutside({ target }) {
  if (!toolbarPopup) return;
  const { panel, toggle } = popovers[toolbarPopup];
  if (!panel.contains(target) && !toggle.contains(target)) setToolbarPopup(null);
}
document.addEventListener('pointerdown', closeToolbarPopupOutside);
document.addEventListener('focusin', closeToolbarPopupOutside);
wideToolbar.addEventListener('change', () => {
  if (toolbarPopup === 'search') return showToolbar();
  const focused = document.activeElement;
  if (wideToolbar.matches) {
    setToolbarPopup(advancedPanel.contains(focused) ? 'advanced' : null);
    if (focused === sortToggle) sort.focus();
    if (focused === deskToggle) byId('root').focus();
  } else {
    setToolbarPopup(deskPanel.contains(focused) ? 'intake' : sortPanel.contains(focused) ? 'sort' : null);
    if (focused === advancedToggle) deskToggle.focus();
  }
});

// Reserve the measured height, including the safe-area inset, so the list can
// scroll clear of the bar. The popovers float above and do not add height.
const measureToolbar = () => {
  document.documentElement.style.setProperty('--session-toolbar-height', `${toolbar.getBoundingClientRect().height}px`);
};
if (typeof ResizeObserver === 'function') new ResizeObserver(measureToolbar).observe(toolbar);
window.addEventListener('resize', measureToolbar);
measureToolbar();
// @relation(RF-SW-NOC-023, scope=range_end)

let scope = 'managed';
const submittedOption = byId('sort-submitted');
const sortsByScope = new Map();
// `desk` remains a bookmark for the intake settings, not a separate view.
const tabPattern = /^(desk|managed|pi|all)$/;
const tabParam = new URLSearchParams(location.search).get('tab');
if (tabPattern.test(tabParam ?? '')) {
  if (tabParam !== 'desk') scope = tabParam;
} else try {
  const saved = localStorage.getItem('refainery-session-scope');
  if (scopeButtons.some(button => button.dataset.scope === saved)) scope = saved;
} catch { /* A private browsing context can deny storage. */ }
function updateSearchChip() {
  const query = search.value.trim();
  clearSearch.hidden = !query;
  searchQuery.textContent = query ? `Search: ${query}` : '';
  clearSearch.setAttribute('aria-label', `Clear search: ${query}`);
  clearSearch.title = searchQuery.textContent;
  searchToggle.dataset.active = String(!!query);
}
function showScope() {
  for (const button of scopeButtons) button.setAttribute('aria-pressed', String(button.dataset.scope === scope));
  submittedOption.hidden = submittedOption.disabled = scope !== 'managed';
  sort.value = sortsByScope.get(scope) ?? (scope === 'managed' ? 'submitted' : 'updated');
}
showScope();
updateSearchChip();
setToolbarPopup(tabParam === 'desk' ? (wideToolbar.matches ? 'advanced' : 'intake') : null);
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

function renderList() {
  if (!unavailable.hidden) return;
  const focused = document.activeElement;
  const focusKey = list.contains(focused) ? focused.closest('.session-row')?.dataset.key : undefined;
  const query = search.value.trim().toLowerCase();
  // @relation(RF-SW-FLOOR-064, scope=line, role=Implementation)
  // Active requests whose root session is absent from the session list still
  // render, as managed run rows: the retired active-goals strip covered exactly
  // this gap, and the run row now owns it.
  const units = filterSessionUnits([...sessions, ...phantomRunItems()], scope, query, unreadOnly.checked, sort.value);
  const matching = units.flatMap(unit => [unit.item, ...unit.children]);
  // @relation(RF-SW-NOC-026, scope=line, role=Implementation)
  // Every matching subagent row stays visible under its run.
  const shown = matching.length;
  const unread = matching.filter(item => item.unread).length;
  listStatus.textContent = !units.length
    ? query || unreadOnly.checked ? 'No matching sessions.' : scope === 'managed' ? 'No managed runs yet.' : 'No saved Pi sessions.'
    : `${shown} shown${unread ? ` · ${unread} unread` : ''}`;
  // @relation(RF-SW-FLOOR-063, scope=line, role=Implementation)
  markAll.hidden = !sessions.some(item => item.unread);
  // @relation(RF-SW-NOC-026, scope=range_start, role=Implementation)
  // One list without status sections. The managed default sorts by submission
  // so a long-running job doesn't bounce on each transcript write.
  const ids = new Set(units.map(unit => unit.id));
  for (const [id, row] of rows) if (!ids.has(id)) {
    row.node.remove();
    rows.delete(id);
  }
  let next = list.firstElementChild;
  for (const unit of units) {
    const { id, item, open } = unit;
    const headingLevel = 2;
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
    const showKind = scope === 'all';
    const signature = JSON.stringify([item, open, runRequestRow(item), locked, showKind]);
    let row = rows.get(id);
    if (!row) rows.set(id, row = createSessionUnit());
    updateSessionUnit(row, { ...unit, headingLevel, showKind }, signature, markListSession);
    if (row.node !== next) list.insertBefore(row.node, next);
    next = row.node.nextElementSibling;
  }
  // @relation(RF-SW-NOC-026, scope=range_end)
  if (focusKey && document.activeElement !== focused) {
    const row = list.querySelector(`[data-key="${CSS.escape(focusKey)}"]`);
    const control = focused.dataset.action && row?.querySelector(`[data-action="${focused.dataset.action}"]:enabled`);
    (control || row?.querySelector('a') || (searchPanel.hidden ? searchToggle : search)).focus({ preventScroll: true });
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
function applySearch() {
  updateSearchChip();
  renderList();
}
search.addEventListener('input', applySearch);
search.addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.isComposing) setToolbarPopup(null, true);
});
clearSearch.addEventListener('click', () => {
  search.value = '';
  applySearch();
  scopeButtons.find(button => button.dataset.scope === scope)?.focus({ preventScroll: true });
});
unreadOnly.addEventListener('change', renderList);
sort.addEventListener('change', () => {
  sortsByScope.set(scope, sort.value);
  renderList();
});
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
