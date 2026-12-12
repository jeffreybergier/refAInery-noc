// Deterministic tests for the sessions page's browser scripts: the pinned
// goal-desk toolbar and the managed run rows that are now the page's only
// statement of an active run. The public scripts are classic (non-module)
// globals, so each test loads the real page scripts — session-ui.js,
// session-list.js, sessions.js, session-actions.js and desk.js — into a vm
// context with the minimal DOM stub browser-detail.test.mjs uses, a scripted
// fetch and a scripted SSE stream. Nothing here touches a network, a live NOC
// or any persisted state.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = name => readFileSync(new URL(`../source/public/${name}`, import.meta.url), 'utf8');
const key = 'a'.repeat(64);

function makeNode(tag) {
  const node = {
    tagName: tag,
    children: [],
    parent: null,
    dataset: {},
    attributes: {},
    listeners: {},
    style: { setProperty() {} },
    classList: { classes: new Set(),
      toggle(name, on) { if (on) this.classes.add(name); else this.classes.delete(name); } },
    textContent: '',
    value: '',
    checked: false,
    disabled: false,
    hidden: false,
    title: '',
    tabIndex: 0,
    isConnected: true,
    dateTime: undefined,
    className: '',
    setAttribute(name, value) { this.attributes[name] = String(value); },
    removeAttribute(name) { delete this.attributes[name]; },
    get options() { return this.children; },
    get firstElementChild() { return this.children[0] ?? null; },
    get childElementCount() { return this.children.length; },
    get nextElementSibling() {
      if (!this.parent) return null;
      return this.parent.children[this.parent.children.indexOf(this) + 1] ?? null;
    },
    append(...nodes) {
      for (let child of nodes) {
        if (typeof child !== 'object') child = { textContent: String(child), children: [], parent: null };
        // A document fragment contributes its children, like the real DOM.
        if (child.isFragment) { this.append(...child.children); continue; }
        child.parent = this; this.children.push(child);
      }
    },
    appendChild(child) { this.append(child); return child; },
    prepend(...nodes) { this.children.unshift(...nodes.filter(Boolean)); for (const child of nodes) child.parent = this; },
    insertBefore(child, before) {
      if (child === before) return;
      child.remove();
      const index = before ? this.children.indexOf(before) : -1;
      this.children.splice(index < 0 ? this.children.length : index, 0, child);
      child.parent = this;
    },
    before(...nodes) {
      if (!this.parent) return;
      const index = this.parent.children.indexOf(this);
      this.parent.children.splice(index, 0, ...nodes);
      for (const node of nodes) node.parent = this.parent;
    },
    remove() {
      if (this.parent) this.parent.children = this.parent.children.filter(item => item !== this);
      this.parent = null;
    },
    replaceChildren(...nodes) {
      for (const child of this.children) child.parent = null;
      this.children = [];
      this.append(...nodes);
    },
    contains(candidate) {
      // Like the real DOM, a node contains itself.
      return candidate === this || this.children.includes(candidate) || this.children.some(child => child.contains?.(candidate));
    },
    addEventListener(name, handler) { (this.listeners[name] ??= []).push(handler); },
    dispatch(name, event = {}) { for (const handler of this.listeners[name] ?? []) handler({ target: this, ...event }); },
    hasChildNodes() { return this.children.length > 0; },
    querySelector() { return null; },
    querySelectorAll(selector) {
      const matches = node => (node.className ?? '').split(/\s+/).includes(selector.replace('.', ''))
        || Object.keys(node.dataset ?? {}).some(name => `-${name}` === selector.replace('.', ''));
      return this.children.flatMap(child => [...(matches(child) ? [child] : []), ...(child.querySelectorAll?.(selector) ?? [])]);
    },
    closest() { return null; },
    focus() {},
    scrollIntoView() {},
    getBoundingClientRect() { return { top: 0, bottom: 0, height: 10 }; },
  };
  return node;
}

/** A managed root run item, shaped like FLOOR's /api/pi-sessions projection. */
const runItem = (extra = {}) => ({
  key, title: 'Redesign the sessions page', modified: 1_700_000_000_000,
  managed: { isRoot: true, agentId: 'agent-001', sessionId: `session-${key}`, runId: 'run-1', requestId: 'request-1',
    run: { objective: 'Redesign the sessions page', agent: 'agent-001' } },
  job: { status: 'running', cancelRequested: false, rootAgent: 'agent-001', priority: 'background' },
  ...extra,
});

/** A rich /api/requests projection row — the join's source of capability flags. */
const requestRow = (extra = {}) => ({
  id: 'request-1', root: 'agent-001', priority: 'background', status: 'running', runId: 'run-1',
  title: 'Redesign the sessions page', canSteer: true, canWrapUp: true,
  timeBound: '8h', timeBoundRemainingMs: 29 * 60_000, timeBoundStage: 'warning', timeBoundTriggered: false,
  ...extra,
});

/** Load the sessions page's five scripts against scripted fetch and SSE streams. */
function sessionsHarness(options = {}) {
  const state = {
    sessions: options.sessions ?? [],
    requests: options.requests ?? [],
    status: options.status ?? { enabled: true },
    roots: options.roots ?? { defaultRoot: 'agent-001', roots: ['agent-001'] },
    agents: options.agents ?? null,
    watched: options.watched ?? null,
    confirms: [],
    confirmResults: [...(options.confirmResults ?? [])],
    posts: [],
    fetches: [],
    post: options.post ?? null,
  };
  const nodesById = new Map();
  const documentListeners = {};
  // The intake form needs the shape desk.js reaches for: its submit button and
  // its named elements. Everything else the page scripts ask for is created on
  // demand, exactly like the detail harness.
  const intake = makeNode('form');
  const submit = makeNode('button');
  intake.querySelector = selector => selector === 'button[type="submit"]' ? submit : null;
  intake.elements = { goal: makeNode('textarea'), root: makeNode('select'),
    priority: makeNode('select'), timeBound: makeNode('select') };
  // The stub mirrors the markup's defaults.
  intake.elements.priority.value = 'user-initiated';
  intake.elements.timeBound.value = 'unbound';
  nodesById.set('root', intake.elements.root);
  const normal = makeNode('option');
  normal.textContent = 'Normal';
  normal.value = 'user-initiated';
  intake.elements.priority.append(normal);
  nodesById.set('priority', intake.elements.priority);
  nodesById.set('intake', intake);
  nodesById.set('agent-levels', makeNode('div'));
  // The stub DOM carries no static HTML; seed the popover's markup defaults so
  // the initial-state assertions mirror the page (the markup test owns the rest).
  const deskPanel = makeNode('section');
  deskPanel.hidden = true;
  nodesById.set('desk-panel', deskPanel);
  const deskToggle = makeNode('button');
  deskToggle.setAttribute('aria-expanded', 'false');
  nodesById.set('desk-toggle', deskToggle);
  const document = {
    title: '', hidden: false, activeElement: null,
    getElementById(id) {
      if (!nodesById.has(id)) nodesById.set(id, makeNode(`#${id}`));
      return nodesById.get(id);
    },
    createElement: makeNode,
    createElementNS: (_ns, tag) => makeNode(tag),
    createTextNode: textNode => ({ textContent: String(textNode), children: [], parent: null }),
    createDocumentFragment() {
      const fragment = makeNode('#fragment');
      fragment.isFragment = true;
      return fragment;
    },
    querySelector(selector) {
      const id = selector.startsWith('#') ? selector.slice(1) : null;
      return id ? document.getElementById(id) : null;
    },
    querySelectorAll(selector) { return selector === '[data-scope]' ? scopeButtons : []; },
    addEventListener(name, handler) { (documentListeners[name] ??= []).push(handler); },
    // The toolbar measures itself into this custom property to reserve page space.
    documentElement: { style: { properties: new Map(),
      setProperty(name, value) { this.properties.set(name, String(value)); } } },
    dispatch(name, event = {}) { for (const handler of documentListeners[name] ?? []) handler({ target: null, preventDefault() {}, ...event }); },
  };
  const scopeButtons = ['managed', 'pi', 'all'].map(name => {
    const button = makeNode('button');
    button.dataset.scope = name;
    return button;
  });
  const location = { pathname: '/', search: options.search ?? '', hash: '',
    href: `http://noc.test/${options.search ?? ''}` };
  const streams = [];
  class StubEventSource {
    constructor(url) { this.url = url; this.readyState = 0; this.handlers = {}; streams.push(this); }
    addEventListener(name, handler) { (this.handlers[name] ??= []).push(handler); }
    emit(name, data) { for (const handler of this.handlers[name] ?? []) handler({ data: JSON.stringify(data) }); }
    close() { this.readyState = 2; }
  }
  StubEventSource.CLOSED = 2;
  const resizeObservers = [];
  class StubResizeObserver {
    constructor(callback) { this.callback = callback; resizeObservers.push(this); }
    observe() {} unobserve() {}
  }
  const format = value => value == null ? '' : String(value);
  // Locale-independent formatters keep the assertions deterministic.
  const stubIntl = {
    NumberFormat: class { format = format; },
    DateTimeFormat: class { format = value => String(value); },
  };
  const windowListeners = {}, windowEvents = [];
  const windowStub = {
    addEventListener(name, handler) { (windowListeners[name] ??= []).push(handler); },
    dispatch(name, event = {}) { for (const handler of windowListeners[name] ?? []) handler(event); },
    dispatchEvent(event) { windowEvents.push(event); for (const handler of windowListeners[event.type] ?? []) handler(event); },
    confirm: question => {
      state.confirms.push(question);
      const answer = state.confirmResults.shift();
      return answer === undefined ? true : answer;
    },
  };
  const wideToolbar = { matches: options.wide ?? false, addEventListener(name, listener) { this[name] = listener; },
    resize(wide) { this.matches = wide; this.change?.(); } };
  windowStub.matchMedia = () => wideToolbar;
  const fetchImpl = async (url, init) => {
    const parsed = new URL(url, 'http://noc.test');
    state.fetches.push(parsed.pathname);
    if (init?.method === 'POST') {
      const body = JSON.parse(init.body);
      state.posts.push({ path: parsed.pathname, body });
      if (state.post) return state.post(parsed.pathname, body);
      const segments = parsed.pathname.split('/');
      const id = segments[3] ?? 'request-1';
      return { ok: true, status: 202, json: async () => ({ requestId: id, cancellationAccepted: true,
        steeringAccepted: true, ...(segments[4] ? { kind: segments[4] } : {}), operationId: body.operationId }) };
    }
    if (parsed.pathname === '/api/pi-sessions') return options.listResponse?.() ?? {
      ok: true, json: async () => ({ sessions: state.sessions }),
    };
    if (parsed.pathname === '/api/status') return { ok: true, json: async () => state.status };
    if (parsed.pathname === '/api/roots') {
      return { ok: true, json: async () => ({ defaultRoot: state.roots.defaultRoot, roots: state.roots.roots,
        ...(state.agents ? { agents: state.agents } : {}) }) };
    }
    if (parsed.pathname === '/api/requests') return { ok: true, json: async () => state.requests };
    if (parsed.pathname.startsWith('/api/request-state/')) {
      assert.ok(state.watched, 'the watched request-state route needs a fixture');
      return { ok: true, json: async () => state.watched };
    }
    throw new Error(`unexpected fetch: ${parsed.pathname}`);
  };
  const localStorageMap = new Map();
  const sandbox = {
    document, location,
    history: { state: null, replaceState(_state, _title, url) {
      const parsed = new URL(url, 'http://noc.test');
      location.pathname = parsed.pathname; location.search = parsed.search; location.href = parsed.href; } },
    window: windowStub,
    innerHeight: 800,
    EventSource: StubEventSource,
    ResizeObserver: StubResizeObserver,
    Option: function (text, value) { this.textContent = String(text); this.value = String(value); },
    Intl: stubIntl,
    console,
    URL, URLSearchParams, AbortController, AbortSignal,
    Event: class Event { constructor(type) { this.type = type; } },
    CustomEvent: class CustomEvent { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
    CSS: { escape: value => String(value) },
    localStorage: { getItem: id => localStorageMap.get(id) ?? null, setItem: (id, value) => localStorageMap.set(id, String(value)),
      removeItem: id => localStorageMap.delete(id) },
    setInterval: () => 0, clearInterval: () => {}, queueMicrotask,
    fetch: fetchImpl,
    crypto: { randomUUID: () => 'op-fixed-1' },
    sessionStorage: { getItem: id => sessionStorageMap.get(id) ?? null, setItem: (id, value) => sessionStorageMap.set(id, value),
      removeItem: id => sessionStorageMap.delete(id) },
  };
  const sessionStorageMap = new Map();
  const context = vm.createContext(sandbox);
  const page = source('session-ui.js') + '\n' + source('session-list.js') + '\n' + source('sessions.js')
    + '\n' + source('session-actions.js') + '\n' + source('desk.js') + `
;globalThis.__page = {
  renderList, applySessions, applySnapshot,
  getScope: () => scope, isPanelOpen: () => toolbarPopup === 'intake',
  sessionRow, runDetailNode, filterSessionUnits, expandedRuns,
};`;
  vm.runInContext(page, context, { filename: 'sessions-page.js' });
  if (options.initialStream !== false) queueMicrotask(() => streams[0]?.emit('snapshot', {
    sessions: state.sessions,
    requests: state.requests.filter(row => ['queued', 'starting', 'running'].includes(row.status))
      .map(({ id, title, root, priority, status, runId, cancelRequested }) => ({ id, title, rootAgent: root, priority, status, runId, cancelRequested })),
  }));
  const list = nodesById.get('sessions');
  return { context, page: context.__page, nodesById, document, location, window: windowStub,
    streams, resizeObservers, wideToolbar, state, scopeButtons, intake, submit, list,
    sessionStorage: sessionStorageMap, localStorage: localStorageMap, windowEvents,
    rowButtons(action) {
      return walk(list).filter(node => node.dataset?.action === action && node.tagName === 'button');
    },
    rows() { return list.children.flatMap(section => walk(section).filter(node => node.className?.split(' ').includes('session-row'))); },
  };
}

const flush = async () => { for (let round = 0; round < 12; round += 1) await new Promise(resolve => setImmediate(resolve)); };
const text = node => (node.textContent ?? '') + node.children.map(text).join('');
const walk = node => [node, ...node.children.flatMap(walk)];// @relation(RF-SWT-NOC-026, scope=range_start, role=Test)
test('the ?tab=desk query opens the intake popover instead of a retired view', async () => {
  const harness = sessionsHarness({ search: '?tab=desk' });
  await flush();
  const panel = harness.nodesById.get('desk-panel');
  const toggle = harness.nodesById.get('desk-toggle');
  assert.equal(harness.page.isPanelOpen(), true, 'the bookmarked tab opens the popover');
  assert.equal(panel.hidden, false);
  assert.equal(toggle.attributes['aria-expanded'], 'true');
  assert.equal(harness.page.getScope(), 'managed', 'the popover is not a scope of its own');
  // The FLOOR availability status stays visible outside either popover.
  assert.equal(harness.nodesById.get('desk-health').textContent, 'FLOOR is ready.');
  assert.equal(harness.submit.textContent, 'Start');
  // The retired view leaves no trace in the script's storage either.
  assert.equal(harness.localStorage.has('refainery-session-view'), false, 'the old desk view key is never written');

  const plain = sessionsHarness();
  await flush();
  assert.equal(plain.page.isPanelOpen(), false, 'a plain load starts collapsed');
  assert.equal(plain.nodesById.get('desk-panel').hidden, true);
  const pi = sessionsHarness({ search: '?tab=pi' });
  await flush();
  assert.equal(pi.page.getScope(), 'pi', 'another known tab still switches scope');
  assert.equal(pi.page.isPanelOpen(), false, 'and does not open the popover');
});

test('the intake popover opens, closes on Escape and on an outside press, and refocuses the toggle', async () => {
  const harness = sessionsHarness();
  await flush();
  const toggle = harness.nodesById.get('desk-toggle');
  const panel = harness.nodesById.get('desk-panel');
  toggle.dispatch('click');
  assert.equal(panel.hidden, false, 'the settings affordance opens the popover');
  assert.equal(toggle.attributes['aria-expanded'], 'true');

  // Escape closes it and returns focus to the toggle.
  let focused = false;
  toggle.focus = () => { focused = true; };
  harness.document.dispatch('keydown', { key: 'Escape' });
  assert.equal(panel.hidden, true, 'Escape closes the popover');
  assert.equal(toggle.attributes['aria-expanded'], 'false');
  assert.equal(focused, true, 'focus returns to the settings toggle');

  // A press outside closes it; a press inside keeps it open. (The stub DOM has
  // no HTML tree, so an inside press uses a node parented in the panel.)
  const insideControl = makeNode('select');
  panel.append(insideControl);
  toggle.dispatch('click');
  harness.document.dispatch('pointerdown', { target: makeNode('outside') });
  assert.equal(panel.hidden, true, 'a press outside closes the popover');
  toggle.dispatch('click');
  harness.document.dispatch('pointerdown', { target: insideControl });
  assert.equal(panel.hidden, false, 'interacting with the controls keeps the popover open');
});

test('the toolbar switches between inline controls and independent compact panels without losing state', async () => {
  const harness = sessionsHarness({ wide: true });
  await flush();
  const get = id => harness.nodesById.get(id);
  const searchPanel = get('search-panel'), sortPanel = get('sort-panel');
  const intakeOptions = get('desk-panel'), advanced = get('advanced-panel');
  const labels = ['root', 'priority'].map(id => get(`desk-${id}-label`));
  assert.ok(labels.every(label => label.classList.classes.has('visually-hidden')));
  assert.equal(searchPanel.hidden, true);
  assert.equal(get('priority').options[0].label, 'Priority: Normal');
  assert.equal(get('root').options[0].label, 'Agent: agent-001');
  assert.equal(get('root').value, 'agent-001');
  assert.equal(sortPanel.hidden, false);
  assert.equal(get('sort-toggle').hidden, true);
  assert.equal(intakeOptions.hidden, false);
  assert.equal(get('search-toggle').hidden, false);
  assert.equal(get('desk-toggle').hidden, true);
  assert.equal(advanced.hidden, true);
  get('advanced-toggle').dispatch('click');
  assert.equal(advanced.hidden, false);
  harness.document.dispatch('keydown', { key: 'Escape' });
  assert.equal(advanced.hidden, true);
  assert.equal(intakeOptions.hidden, false, 'Escape leaves desktop intake settings inline');

  get('search-toggle').dispatch('click');
  get('session-search').value = 'draft filter';
  get('session-search').dispatch('input');
  get('unread-only').checked = true;
  get('unread-only').dispatch('change');
  get('session-sort').value = 'updated';
  get('session-sort').dispatch('change');
  harness.intake.elements.goal.value = 'unsent goal';
  harness.intake.elements.priority.value = 'background';
  harness.intake.elements.timeBound.value = '2h';
  harness.wideToolbar.resize(false);
  assert.ok(labels.every(label => !label.classList.classes.has('visually-hidden')));
  assert.equal(get('priority').options[0].label, 'Normal');
  assert.equal(get('root').options[0].label, 'agent-001');
  assert.equal(searchPanel.hidden, false, 'resizing preserves the open search');
  assert.equal(intakeOptions.hidden, true);
  assert.equal(sortPanel.hidden, true);
  assert.equal(get('search-toggle').attributes['aria-expanded'], 'true');
  get('sort-toggle').dispatch('click');
  assert.equal(sortPanel.hidden, false);
  assert.equal(searchPanel.hidden, true, 'only one toolbar panel can be open');
  assert.equal(get('search-toggle').attributes['aria-expanded'], 'false');
  get('desk-toggle').dispatch('click');
  assert.equal(sortPanel.hidden, true);
  assert.equal(intakeOptions.hidden, false);
  assert.equal(advanced.hidden, false, 'thinking levels live directly inside compact intake');
  let focused = false;
  get('desk-toggle').focus = () => { focused = true; };
  harness.document.dispatch('keydown', { key: 'Escape' });
  assert.equal(intakeOptions.hidden, true);
  assert.equal(focused, true);

  harness.wideToolbar.resize(true);
  assert.equal(searchPanel.hidden, true);
  assert.equal(intakeOptions.hidden, false);
  assert.equal(get('session-search').value, 'draft filter');
  assert.equal(get('unread-only').checked, true);
  assert.equal(get('session-sort').value, 'updated');
  assert.equal(harness.intake.elements.goal.value, 'unsent goal');
  assert.equal(harness.intake.elements.priority.value, 'background');
  assert.equal(harness.intake.elements.timeBound.value, '2h');
});

test('search focuses its field, keeps a closed query active, and clears it from the list summary', async () => {
  const harness = sessionsHarness({ sessions: [runItem()], requests: [] });
  await flush();
  const get = id => harness.nodesById.get(id);
  const search = get('session-search'), toggle = get('search-toggle');
  const panel = get('search-panel'), chip = get('clear-session-search');
  assert.equal(panel.hidden, true);
  assert.equal(chip.hidden, true);
  let focused = false;
  search.focus = () => { focused = true; };
  toggle.dispatch('click');
  assert.equal(focused, true);
  assert.equal(panel.hidden, false);
  search.value = 'non-matching phrase';
  search.dispatch('input');
  assert.equal(harness.rows().length, 0);
  let prevented = false;
  harness.document.dispatch('keydown', { key: 'Escape', preventDefault() { prevented = true; } });
  assert.equal(prevented, true, 'Escape closes the panel rather than clearing a native search input');
  assert.equal(panel.hidden, true);
  assert.equal(search.value, 'non-matching phrase');
  assert.equal(chip.hidden, false);
  assert.match(get('session-search-query').textContent, /non-matching phrase/);
  chip.dispatch('click');
  assert.equal(search.value, '');
  assert.equal(chip.hidden, true);
  assert.equal(harness.rows().length, 1);
});

test('the toolbar measures itself into the reserved page height', async () => {
  const harness = sessionsHarness();
  await flush();
  const properties = harness.document.documentElement.style.properties;
  assert.equal(properties.get('--session-toolbar-height'), '10px', 'the initial measure reserves the bar height');
  // A resize (or any reflow the ResizeObserver reports) re-measures.
  const toolbarNode = harness.nodesById.get('desk-toolbar');
  toolbarNode.getBoundingClientRect = () => ({ top: 0, bottom: 0, height: 55 });
  harness.window.dispatch('resize');
  assert.equal(properties.get('--session-toolbar-height'), '55px', 'a window resize re-measures the bar');
  const observer = harness.resizeObservers.at(-1);
  assert.ok(observer, 'the toolbar observes itself for height changes');
  toolbarNode.getBoundingClientRect = () => ({ top: 0, bottom: 0, height: 72 });
  observer.callback([{ target: toolbarNode }]);
  assert.equal(properties.get('--session-toolbar-height'), '72px',
    'the ResizeObserver keeps the reservation in step with a wrapped or taller bar');
});

test('the toolbar markup is the single home of the relocated intake', () => {
  const html = source('sessions.html');
  const occurrences = pattern => (html.match(pattern) ?? []).length;
  // Every relocated control appears exactly once in the page.
  for (const id of ['intake', 'goal', 'root', 'priority', 'time-bound', 'agent-levels', 'agent-level-rows',
    'receipt', 'request-state', 'steering-state', 'desk-toolbar', 'desk-toggle', 'desk-panel', 'advanced-toggle',
    'advanced-panel', 'session-search', 'unread-only', 'session-sort', 'search-toggle', 'search-panel', 'sort-toggle',
    'sort-panel', 'clear-session-search']) {
    assert.equal(occurrences(new RegExp(`id="${id}"`, 'g')), 1, `#${id} occurs exactly once`);
  }
  // The retired surfaces occur zero times.
  for (const pattern of [/id="goal-desk"/g, /id="goal-desk-title"/g, /id="requests"/g, /id="active-goals/g,
    /data-view="desk"/g, /session-queue\.js/g]) {
    assert.equal(occurrences(pattern), 0, `${pattern} is gone from the page`);
  }
  // The composer limits and the collapsed popover state are markup facts.
  assert.match(html, /<textarea id="goal"[^>]*rows="1"[^>]*maxlength="65536"/,
    'the goal editor starts as one row without changing its length limit');
  assert.match(html, /id="desk-toggle"[^>]*aria-expanded="false"[^>]*aria-controls="desk-panel"/);
  assert.match(html, /id="desk-panel"[^>]*aria-label="Goal intake"[^>]*hidden/);
  assert.match(html, /id="search-toggle"[^>]*aria-expanded="false"[^>]*aria-controls="search-panel"/);
  assert.match(html, /id="sort-toggle"[^>]*aria-expanded="false"[^>]*aria-controls="sort-panel"/);
  assert.match(html, /id="advanced-toggle"[^>]*aria-expanded="false"[^>]*aria-controls="advanced-panel"/);
  assert.match(html, /id="desk-toolbar"[^>]*class="page-toolbar"[^>]*role="region"[^>]*aria-label="Sessions toolbar"/);
  // The bar is pinned outside the scrolling main.
  assert.ok(html.indexOf('<div id="desk-toolbar"') > html.indexOf('</main>'), 'the toolbar is outside main');
  // The toolbar has one composer and a separate search popover.
  const toolbarEnd = html.indexOf('<dialog id="config-dialog"');
  const toolbar = html.slice(html.indexOf('<div id="desk-toolbar"'), toolbarEnd);
  const panel = toolbar.slice(toolbar.indexOf('<div id="desk-panel"'), toolbar.indexOf('type="submit"'));
  for (const marker of ['id="root"', 'id="priority"', 'id="time-bound"', 'id="agent-levels"', 'id="request-state"',
    'id="steering-state"']) {
    assert.ok(toolbar.includes(marker), `${marker} is inside the toolbar`);
    assert.ok(panel.includes(marker), `${marker} is inside the intake popover, not the page body`);
  }
  for (const marker of ['id="goal"', 'id="receipt"']) {
    assert.ok(toolbar.includes(marker), `${marker} is inside the toolbar`);
    assert.ok(!panel.includes(marker), `${marker} is the composer, not an intake setting`);
  }
  assert.match(toolbar, /id="search-panel"[^>]*>[\s\S]*id="session-search"[\s\S]*<\/div>/);
  assert.ok(toolbar.includes('id="session-sort"'), 'sort stays in the toolbar');
  assert.doesNotMatch(toolbar, /data-scope=/, 'the view selector sits above the list');
  for (const id of ['session-panel', 'unread-only', 'mark-all-read', 'session-refresh', 'list-status', 'sessions']) {
    assert.ok(html.slice(0, html.indexOf('</main>')).includes(`id="${id}"`), `#${id} stays above the toolbar`);
  }
});

// @relation(RF-SWT-NOC-026, RF-SW-NOC-016, RF-SW-NOC-023, scope=range_start, role=Test)
// The two defects this block exists to prevent were both invisible to the stub
// harness above: it hand-builds the intake form and never reads the page. So the
// real markup is parsed here and reconciled against what the real scripts reach
// for. A control that moves out of the form, or an id a script renames, fails
// here rather than in a browser.

const VOID_ELEMENTS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta',
  'param', 'source', 'track', 'wbr']);
const FORM_CONTROLS = new Set(['button', 'input', 'meter', 'object', 'output', 'progress', 'select', 'textarea']);

/**
 * A tag scanner good enough for the hand-written pages. Comments are dropped
 * first (the @relation markers sit between elements), and every element keeps
 * its ancestor chain so form ownership can be resolved without a DOM.
 */
function parseMarkup(html) {
  const clean = html.replace(/<!--[\s\S]*?-->/g, '');
  const elements = [];
  const stack = [];
  const tags = /<(\/)?([a-zA-Z][\w-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)(\/)?>/g;
  for (const match of clean.matchAll(tags)) {
    const [, closing, rawName, rawAttributes, selfClosing] = match;
    const name = rawName.toLowerCase();
    if (closing) {
      const open = stack.map(node => node.name).lastIndexOf(name);
      if (open >= 0) stack.length = open;
      continue;
    }
    const attributes = {};
    for (const attribute of rawAttributes.matchAll(/([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
      attributes[attribute[1].toLowerCase()] = attribute[2] ?? attribute[3] ?? attribute[4] ?? '';
    }
    const node = { name, attributes, ancestors: [...stack] };
    elements.push(node);
    if (!selfClosing && !VOID_ELEMENTS.has(name)) stack.push(node);
  }
  return elements;
}

/** The form a control belongs to: its own `form` attribute, else its nearest ancestor form. */
function formOwnerOf(node) {
  if (node.attributes.form !== undefined) return node.attributes.form;
  return [...node.ancestors].reverse().find(ancestor => ancestor.name === 'form')?.attributes.id;
}

/** The ids, named controls and Bootstrap padding utilities of one real page. */
function pageMarkup(page) {
  const elements = parseMarkup(source(page));
  const ids = elements.flatMap(node => node.attributes.id ? [node.attributes.id] : []);
  const controls = elements
    .filter(node => FORM_CONTROLS.has(node.name) && node.attributes.name)
    .map(node => ({ name: node.attributes.name, id: node.attributes.id ?? '', owner: formOwnerOf(node) }));
  return { elements, ids, controls, main: elements.find(node => node.name === 'main') };
}

/** Every literal element the page's scripts ask the document for. */
function lookupsIn(script) {
  const text = source(script);
  const byId = [...text.matchAll(/\b(?:byId|getElementById)\(\s*['"]([^'"]+)['"]\s*\)/g)].map(match => match[1]);
  const selectors = [...text.matchAll(/querySelector(?:All)?\(\s*['"]#([\w-]+)['"]\s*\)/g)].map(match => match[1]);
  const named = [...text.matchAll(/\.elements\s*\.\s*([A-Za-z_$][\w$]*)|\.elements\s*\[\s*['"]([^'"]+)['"]\s*\]/g)]
    .map(match => match[1] ?? match[2]);
  return { ids: [...new Set([...byId, ...selectors])], named: [...new Set(named)] };
}

test('every element the sessions page scripts reach for exists in the real markup', () => {
  const markup = pageMarkup('sessions.html');
  const scripts = ['session-ui.js', 'session-list.js', 'sessions.js', 'session-actions.js', 'config-view.js',
    'desk.js'];
  const reached = new Set();
  for (const script of scripts) {
    const lookups = lookupsIn(script);
    for (const id of lookups.ids) {
      reached.add(id);
      const matches = markup.ids.filter(candidate => candidate === id);
      assert.ok(matches.length, `${script} asks for #${id}, which sessions.html does not serve`);
      assert.equal(matches.length, 1, `#${id} is served exactly once, so a lookup cannot hit the wrong node`);
    }
    for (const name of lookups.named) {
      const owned = markup.controls.filter(control => control.name === name && control.owner === 'intake');
      assert.ok(owned.length,
        `${script} reads form.elements.${name}, which sessions.html does not serve as a control of #intake`);
    }
  }
  // The scan found the page's own anchors: a regex that matched nothing would
  // otherwise pass every assertion above.
  for (const id of ['sessions', 'list-status', 'desk-toggle', 'desk-panel', 'agent-levels', 'config-dialog']) {
    assert.ok(reached.has(id), `the reconciliation really looked at #${id}`);
  }
});

test('the intake controls desk.js resolves through the form are form-associated with it', () => {
  const markup = pageMarkup('sessions.html');
  const { named } = lookupsIn('desk.js');
  assert.ok(named.length >= 4, `desk.js resolves the intake through the form; found ${named.join(', ')}`);
  const intake = markup.elements.find(node => node.name === 'form' && node.attributes.id === 'intake');
  assert.ok(intake, 'the page serves the one intake form');
  for (const name of named) {
    const owned = markup.controls.filter(control => control.name === name && control.owner === 'intake');
    assert.ok(owned.length, `desk.js reads form.elements.${name}: a control named ${name} must belong to #intake`);
    assert.equal(owned.length, 1, `exactly one control named ${name} belongs to #intake`);
  }
  // Moving between a popover and inline controls must not change the form owner.
  for (const id of ['root', 'priority', 'time-bound']) {
    const node = markup.elements.find(candidate => candidate.attributes.id === id);
    assert.ok(node, `#${id} is on the page`);
    assert.equal(formOwnerOf(node), 'intake', `#${id} belongs to the intake form`);
    assert.ok(node.ancestors.includes(intake) || node.attributes.form === 'intake',
      `#${id} is either nested in #intake or names it as its form owner`);
  }
  // And the composer keeps the semantics the form is for.
  const bound = markup.elements.find(node => node.attributes.id === 'time-bound');
  assert.ok(bound.ancestors.some(node => node.attributes.id === 'advanced-panel'), 'Time limit is under Advanced');
  const defaultBound = markup.elements.find(node => node.name === 'option' && node.ancestors.includes(bound) && 'selected' in node.attributes);
  assert.equal(defaultBound?.attributes.value, 'unbound');
  const goal = markup.elements.find(node => node.attributes.id === 'goal');
  assert.equal(formOwnerOf(goal), 'intake', 'the goal textarea is the form\u2019s own control');
  assert.equal(goal.attributes.required, '', 'the goal stays required');
  assert.equal(goal.attributes.maxlength, '65536', 'the goal keeps its length limit');
  const submit = markup.elements.find(node => node.name === 'button' && node.attributes.type === 'submit');
  assert.ok(submit && formOwnerOf(submit) === 'intake', 'the submit button belongs to the same form');
});

/** The classes a stylesheet declares an !important block-end padding for. */
function outrankingPaddingClasses(css) {
  const beats = declarations => /(^|;)\s*padding(?:-(?:bottom|block|block-end))?\s*:[^;]*!important/
    .test(`;${declarations}`);
  const found = new Map();
  for (const [, selectors, declarations] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!beats(declarations)) continue;
    for (const selector of selectors.split(',')) {
      for (const [, className] of selector.trim().matchAll(/\.([\w-]+)/g)) {
        found.set(className, declarations.trim());
      }
    }
  }
  return found;
}

// The reserved-space rule of RF-SW-NOC-023 lives in the page's own stylesheet, so
// the assertion is the cascade relationship itself: nothing on <main> may carry a
// rule that beats it. The detector is checked against the utility that caused the
// defect, so it cannot pass by matching nothing.
test('no padding utility on the sessions page main outranks the reserved-space rule', () => {
  // The stylesheet the page is actually served, straight from the dependency
  // source/web.js maps onto /assets/bootstrap.min.css.
  const served = readFileSync(new URL('../node_modules/bootstrap/dist/css/bootstrap.min.css', import.meta.url),
    'utf8');
  const outranking = outrankingPaddingClasses(served);
  assert.ok(outranking.has('py-4'), 'the detector finds the utility that caused the defect');
  assert.match(outranking.get('py-4'), /padding-bottom\s*:[^;]*!important/);
  // An id selector loses to any !important declaration, whoever wrote it, so the
  // page's own stylesheets are held to the same rule.
  for (const name of ['refainery.css', 'sessions.css', 'session-detail.css']) {
    for (const className of outrankingPaddingClasses(source(name)).keys()) {
      assert.ok(!outranking.has(className), `.${className} is not a padding utility on top of Bootstrap's`);
    }
  }

  for (const [htmlPage, styles] of [['sessions.html', 'sessions.css'], ['session-detail.html', 'session-detail.css']]) {
    const main = pageMarkup(htmlPage).main;
    assert.ok(main, `${htmlPage} has a main element`);
    const classes = (main.attributes.class ?? '').split(/\s+/).filter(Boolean);
    for (const className of classes) {
      assert.ok(!outranking.has(className),
        `${htmlPage} <main class="${main.attributes.class}"> carries .${className}, whose !important padding ` +
        'beats the reserved-space rule and lets the list scroll under the pinned toolbar');
    }
    // The reservation is the page's own rule, expressed in the measured variable
    // rather than as a literal the toolbar can outgrow.
    const reservation = [...source(styles).matchAll(/#main\s*\{([^}]*)\}|\.session-detail\s*\{([^}]*)\}/g)]
      .map(match => match[1] ?? match[2]).find(body => /padding-bottom/.test(body));
    assert.ok(reservation, `${styles} reserves the toolbar height on the page's main element`);
    assert.match(reservation, /padding-bottom\s*:\s*calc\(\s*var\(--session-toolbar-height\)/,
      `${styles} reserves the measured toolbar height, not a fixed gap`);
  }
});
// @relation(RF-SWT-NOC-026, RF-SW-NOC-016, RF-SW-NOC-023, scope=range_end, role=Test)

test('the composer submits the same override map and keeps the preselected time bound', async () => {
  const harness = sessionsHarness();
  await flush();
  harness.intake.elements.goal.value = 'Ship the toolbar';
  harness.intake.dispatch('submit', { preventDefault() {} });
  await flush();
  assert.equal(harness.state.posts.length, 1);
  const { path, body } = harness.state.posts[0];
  assert.equal(path, '/api/requests');
  assert.equal(body.goal, 'Ship the toolbar');
  assert.equal(body.root, 'agent-001');
  assert.equal(body.priority, 'user-initiated', "the select's first option is the default");
  assert.equal(body.timeBound, 'unbound', 'the default is sent explicitly, not omitted');
  assert.equal(body.thinkingLevels, undefined, 'no agent offers levels without a catalog');
  assert.match(text(harness.nodesById.get('receipt')), /accepted: request-1/);

  // With a catalog, the thinking-level choices ride the same override map.
  const catalog = sessionsHarness({ agents: [{ id: 'agent-001', name: 'Orchestrator',
    model: { provider: 'gufo', model: 'm1' }, thinkingLevels: ['off', 'medium'], defaultThinkingLevel: 'medium',
    allowedAgents: [] }] });
  await flush();
  catalog.intake.elements.goal.value = 'Levels too';
  catalog.intake.dispatch('submit', { preventDefault() {} });
  await flush();
  assert.deepEqual(catalog.state.posts[0].body.thinkingLevels, { 'agent-001': 'medium' },
    'the per-agent-kind choices ride the override map unchanged');
});

test('the intake disables while a command outcome is unknown and saves the retry', async () => {
  const harness = sessionsHarness({ requests: [requestRow()], post: () => { throw new Error('lost reply'); } });
  await flush();
  assert.equal(harness.rowButtons('cancel').length, 1, 'the active run renders its actions');
  harness.intake.elements.goal.value = 'Unconfirmed goal';
  harness.intake.elements.timeBound.value = '4h';
  harness.intake.dispatch('submit', { preventDefault() {} });
  await flush();
  assert.match(text(harness.nodesById.get('receipt')), /outcome unknown/i);
  // RF-SW-NOC-016: the choices are disabled while a command outcome is unknown,
  // and the composer turns into its own retry rather than sending a second goal.
  for (const field of [harness.intake.elements.goal, harness.intake.elements.root,
    harness.intake.elements.priority, harness.intake.elements.timeBound]) {
    assert.equal(field.disabled, true, 'the intake waits for the retry');
  }
  assert.equal(harness.submit.textContent, 'Retry same goal');
  const saved = JSON.parse(harness.sessionStorage.get('refainery.noc.pending.v2'));
  assert.equal(saved.body.goal, 'Unconfirmed goal');
  assert.equal(saved.body.timeBound, '4h');
  assert.equal(harness.rowButtons('cancel')[0].disabled, true, 'the run rows lock with the desk');
  assert.equal(harness.rowButtons('wrap-up')[0].disabled, true);
});
// @relation(RF-SWT-NOC-026, scope=range_end, role=Test)// The slim SSE queue row: FLOOR's own statement of which requests are active.
const slimRow = (extra = {}) => ({ id: 'request-1', title: 'Redesign the sessions page', rootAgent: 'agent-001',
  priority: 'background', status: 'running', runId: 'run-1', cancelRequested: false, ...extra });

// @relation(RF-SWT-NOC-027, scope=range_start, role=Test)
test('an active managed run renders in exactly one place — its row', async () => {
  const harness = sessionsHarness({ sessions: [runItem()], requests: [requestRow()] });
  await flush();
  // The stream's snapshot frame carries the session and the matching request.
  harness.streams[0].emit('snapshot', { sessions: [runItem()], requests: [slimRow()] });
  await flush();
  const runNodes = harness.rows().filter(row => row.dataset.key === key);
  assert.equal(runNodes.length, 1, 'the run renders once, as a managed row');
  assert.match(text(runNodes[0]), /Redesign the sessions page/);
  // The retired surfaces were never asked for, and the markup no longer carries them.
  for (const id of ['active-goals', 'active-goals-list', 'requests', 'goal-desk', 'goal-desk-title']) {
    assert.ok(!harness.nodesById.has(id), `the script never asks for the retired #${id}`);
  }
  assert.equal(harness.rows().length, 1, 'no second surface renders the run');
});

test('a run whose root session is absent still renders, and gains its link with the session', async () => {
  const harness = sessionsHarness({ requests: [{ id: 'request-9', status: 'running', title: 'Unseated run',
    root: 'agent-001', priority: 'background', runId: 'run-9', canSteer: true, canWrapUp: true }] });
  await flush();
  const rows = harness.rows();
  assert.equal(rows.length, 1, 'the active request renders even without its session');
  const row = rows[0];
  assert.match(text(row), /Unseated run/, 'the row carries the title');
  assert.match(text(row), /Running/, 'the row carries the state');
  assert.match(text(row), /agent-001/, 'the row carries the root');
  assert.match(text(row), /Background/, 'the row carries the priority');
  assert.ok(!walk(row).some(node => node.tagName === 'a'), 'no session link while the session is absent');
  assert.equal(harness.rowButtons('cancel').length, 1, "the synthesized row offers the run's actions");
  // The session appears: the phantom is replaced by the real row, which links.
  harness.page.applySessions([{ key, title: 'Unseated run', modified: 1_700_000_000_001,
    managed: { isRoot: true, agentId: 'agent-001', sessionId: `session-${key}`, runId: 'run-9', requestId: 'request-9',
      run: { objective: 'Unseated run', agent: 'agent-001' } },
    job: { status: 'running', cancelRequested: false, rootAgent: 'agent-001', priority: 'background' } }]);
  await flush();
  assert.equal(harness.rows().length, 1, 'the real session replaces the phantom, never doubling it');
  const link = walk(harness.list).find(node => node.tagName === 'a');
  assert.ok(link, 'the seated run links to its session');
  assert.equal(link.href, `/sessions/${key}`);
});

test('the row indicator reads Cancelling and pulses only for a run running right now', async () => {
  const indicator = (jobStatus, requestExtra = {}) => {
    const harness = sessionsHarness({
      sessions: [runItem({ job: { status: jobStatus, cancelRequested: !!requestExtra.cancelRequested,
        rootAgent: 'agent-001', priority: 'background' } })],
      requests: [requestRow({ status: jobStatus, ...requestExtra })],
    });
    return { harness, badge: () => walk(harness.list).find(node => node.className?.includes('session-status')) };
  };
  const running = indicator('running');
  await flush();
  assert.equal(running.badge().textContent, 'Running');
  assert.match(running.badge().className, /session-status-live/, 'a running run pulses');
  for (const status of ['starting', 'waiting']) {
    const live = indicator(status);
    await flush();
    assert.match(live.badge().className, /session-status-live/, `${status} pulses`);
  }
  const cancelling = indicator('running', { cancelRequested: true });
  await flush();
  assert.equal(cancelling.badge().textContent, 'Cancelling', 'a requested cancellation reads Cancelling');
  assert.doesNotMatch(cancelling.badge().className, /session-status-live/, 'Cancelling does not pulse');
  const queued = indicator('queued');
  await flush();
  assert.equal(queued.badge().textContent, 'Queued');
  assert.doesNotMatch(queued.badge().className, /session-status-live/, 'queued waits quietly');
  // @relation(RF-SWT-NOC-032, scope=line, role=Test)
  // The sections are gone: the rail carries the state on the row itself, and
  // a queued run waits without a live rail.
  const queuedRail = walk(queued.harness.list).find(node => node.className?.includes('session-rail'));
  assert.match(queuedRail.className, /session-rail-queued/);
  assert.doesNotMatch(queuedRail.className, /session-rail-live/, 'queued does not pulse its rail');
  const done = indicator('complete');
  await flush();
  assert.doesNotMatch(done.badge().className, /session-status-live/, 'a finished run does not pulse');
  const doneRail = walk(done.harness.list).find(node => node.className?.includes('session-rail'));
  assert.match(doneRail.className, /session-rail-complete/);
  assert.doesNotMatch(doneRail.className, /session-rail-live/, 'a finished run has no live rail');
});

test("Wrap up rides canWrapUp and Cancel rides the request's own status", async () => {
  // The scripted fixture carries no cancellation-capability flag: the join has
  // none to read, and the requirement adds none.
  assert.ok(!('canCancel' in requestRow()), 'the projection serves no cancellation-capability flag');
  const noWrap = sessionsHarness({ sessions: [runItem()], requests: [requestRow({ canWrapUp: false })] });
  await flush();
  assert.equal(noWrap.rowButtons('wrap-up').length, 0, 'no canWrapUp, no Wrap up');
  assert.equal(noWrap.rowButtons('cancel').length, 1, "Cancel rides the request's own status");

  const withWrap = sessionsHarness({ sessions: [runItem()], requests: [requestRow()] });
  await flush();
  const wrapUp = withWrap.rowButtons('wrap-up')[0];
  assert.equal(wrapUp.textContent, 'Wrap up');
  assert.equal(wrapUp.attributes['aria-label'], 'Wrap up: Redesign the sessions page');
  assert.equal(wrapUp.dataset.request, 'request-1');
  assert.equal(wrapUp.dataset.action, 'wrap-up');

  // A request the projection no longer reports offers neither action.
  const absent = sessionsHarness({ sessions: [runItem()], requests: [] });
  await flush();
  assert.equal(absent.rowButtons('wrap-up').length, 0);
  assert.equal(absent.rowButtons('cancel').length, 0);

  // A terminal request state forbids both actions.
  const terminal = sessionsHarness({ sessions: [runItem()],
    requests: [requestRow({ status: 'cancelled', cancelRequested: true, canWrapUp: false, canSteer: false })] });
  await flush();
  assert.equal(terminal.rowButtons('cancel').length, 0, 'a cancelled request offers no Cancel');
  assert.equal(terminal.rowButtons('wrap-up').length, 0, 'a cancelled request offers no Wrap up');
});

test('Cancel asks for confirmation and sends nothing when declined', async () => {
  const harness = sessionsHarness({ sessions: [runItem()], requests: [requestRow()], confirmResults: [false] });
  await flush();
  harness.rowButtons('cancel')[0].dispatch('click');
  await flush();
  assert.equal(harness.state.posts.length, 0, 'a declined confirmation sends nothing');
  assert.deepEqual(harness.state.confirms,
    ['Cancel this job? The run will be stopped and unfinished work will not be submitted.']);
  harness.state.confirmResults.push(true);
  harness.rowButtons('cancel')[0].dispatch('click');
  await flush();
  assert.equal(harness.state.posts.length, 1);
  assert.equal(harness.state.posts[0].path, '/api/requests/request-1/cancel');
  assert.equal(harness.state.posts[0].body.operationId, 'op-fixed-1', 'the retry-safe identifier rides the cancel');
});

test('Cancel stays disabled while its command is pending and until FLOOR confirms', async () => {
  let resolvePost;
  const gate = new Promise(resolve => { resolvePost = resolve; });
  const harness = sessionsHarness({ sessions: [runItem()], requests: [requestRow()],
    post: () => gate.then(() => ({ ok: true, status: 202,
      json: async () => ({ requestId: 'request-1', cancellationAccepted: true, operationId: 'op-fixed-1' }) })) });
  await flush();
  harness.rowButtons('cancel')[0].dispatch('click');
  await flush();
  assert.equal(harness.rowButtons('cancel')[0].disabled, true, 'the control locks while the command is in flight');
  resolvePost();
  await flush();
  assert.equal(harness.rowButtons('cancel')[0].disabled, true,
    'the control stays disabled until FLOOR reports the cancellation');
  // FLOOR reports the cancellation request — the session projection and the
  // request projection both move: still disabled, and the row reads Cancelling.
  harness.page.applySessions([runItem({ job: { status: 'running', cancelRequested: true,
    rootAgent: 'agent-001', priority: 'background' } })]);
  harness.streams[0].emit('queue', [slimRow({ cancelRequested: true })]);
  harness.window.dispatch('refainery-request-rows', { detail: { rows: [requestRow({ cancelRequested: true })] } });
  await flush();
  assert.equal(harness.rowButtons('cancel')[0].disabled, true, 'a requested cancellation keeps Cancel disabled');
  assert.equal(text(walk(harness.list).find(node => node.className?.includes('session-status'))), 'Cancelling');
  // The request settles and leaves the projection: the row loses its actions.
  harness.state.requests = [];
  harness.streams[0].emit('queue', []);
  harness.window.dispatch('refainery-request-rows', { detail: { rows: [] } });
  await flush();
  assert.equal(harness.rowButtons('cancel').length, 0, 'a settled request offers no Cancel');
});

test('the row shows success feedback before the queue refresh republishes it', async () => {
  let resolvePost;
  const gate = new Promise(resolve => { resolvePost = resolve; });
  const harness = sessionsHarness({ sessions: [runItem()], requests: [requestRow()],
    post: () => gate.then(() => ({ ok: true, status: 202,
      json: async () => ({ requestId: 'request-1', cancellationAccepted: true, operationId: 'op-fixed-1' }) })) });
  await flush();
  const receipt = harness.nodesById.get('receipt');
  const seen = [];
  harness.window.addEventListener('refainery-desk-busy', event => seen.push(`busy:${event.detail}`));
  harness.window.addEventListener('refainery-request-rows', () => seen.push(text(receipt)));
  harness.rowButtons('cancel')[0].dispatch('click');
  await flush();
  assert.deepEqual(seen, ['busy:true'], 'the in-flight window locks the rows with no feedback yet');
  resolvePost();
  await flush();
  assert.deepEqual(seen, ['busy:true', 'busy:false', 'Cancellation accepted: request-1'],
    'the feedback lands before the refreshed rows are republished');
});

test('a queue frame newer than an in-flight refresh survives the late stale response', async () => {
  // The desk's mandatory refresh reads the pre-cancellation snapshot while the
  // stream already reports the cancellation; the stale response lands late.
  let resolveStale;
  const gate = new Promise(resolve => { resolveStale = resolve; });
  const harness = sessionsHarness({ sessions: [runItem()], requests: [requestRow()] });
  await flush();
  const staleRead = (async () => {
    const response = await harness.context.fetch('/api/requests');
    const snapshot = await response.json();
    await gate;
    return snapshot;
  })();
  await new Promise(resolve => setImmediate(resolve));
  // The newer queue event renders immediately…
  harness.streams[0].emit('queue', [slimRow({ cancelRequested: true })]);
  await flush();
  assert.equal(harness.rowButtons('cancel')[0].disabled, true, 'the newer queue event disables Cancel');
  // …and the late stale publish does not roll the join back.
  resolveStale();
  harness.window.dispatch('refainery-request-rows', { detail: { rows: await staleRead } });
  await flush();
  assert.equal(harness.rowButtons('cancel')[0].disabled, true,
    'a stale HTTP refresh does not replace a newer queue event');
});

test('the row detail opens for a run with no transcripts and carries budget, stages and recovery', async () => {
  const harness = sessionsHarness({ sessions: [runItem()], requests: [requestRow()] });
  await flush();
  // No child transcripts: the unit still opens for its joined detail.
  const toggle = harness.rowButtons('detail')[0];
  assert.equal(toggle.textContent, 'Show run detail');
  toggle.dispatch('click');
  await flush();
  const detail = walk(harness.list).find(node => node.className?.includes('session-run-detail'));
  assert.ok(detail, 'a run with no transcripts opens its detail');
  assert.equal(detail.attributes['role'], 'group');
  assert.equal(detail.attributes['aria-label'], 'Run detail');
  // The one bounded exception on the row face: the budget line.
  const budget = walk(harness.list).find(node => node.className?.includes('session-budget'));
  assert.match(text(budget), /8 hours bound · 29m left · soft Wrap up/);
  assert.equal(budget.dataset.bound, 'request-1');

  // The hard stage and the grace countdown use the same shared wording.
  const grace = sessionsHarness({ sessions: [runItem()],
    requests: [requestRow({ timeBoundStage: 'grace', timeBoundRemainingMs: 0, timeBoundCancelRemainingMs: 10 * 60_000 })] });
  await flush();
  assert.match(text(walk(grace.list).find(node => node.className?.includes('session-budget'))),
    /hard Wrap up · forced cancellation: 10m left/);

  // The steering ledger and the recovery note live in the detail, not the row face.
  const ledger = sessionsHarness({ sessions: [runItem()],
    requests: [requestRow({ steering: [{ kind: 'wrap-up', trigger: 'time-bound',
      targets: [{ id: 'agent-002', title: 'Child', state: 'not-delivered', skipped: true }] }],
      piAbortRecovery: { reason: 'unexpected-pi-abort', attempt: 1, limit: 1, agents: ['agent-002'] } })] });
  await flush();
  ledger.rowButtons('detail')[0].dispatch('click');
  await flush();
  const ledgerDetail = walk(ledger.list).find(node => node.className?.includes('session-run-detail'));
  assert.match(text(ledgerDetail), /Wrap up \(time bound expired\): Child \(agent-002\): skipped before start/);
  assert.match(text(ledgerDetail), /Recovering \(1\/1\) after an unexpected Pi abort \(agent-002\)/);
  // A recovery note only appears for the unexpected-pi-abort reason.
  const other = sessionsHarness({ sessions: [runItem()],
    requests: [requestRow({ piAbortRecovery: { reason: 'host-shutdown', attempt: 1, limit: 1, agents: ['agent-002'] } })] });
  await flush();
  other.rowButtons('detail')[0].dispatch('click');
  await flush();
  assert.doesNotMatch(text(walk(other.list).find(node => node.className?.includes('session-run-detail'))),
    /Recovering/);
});

test('spawned rows stay visible through a search, and an unchanged joined row keeps its node', async () => {
  const childItem = { key: 'b'.repeat(64), title: 'Redesign the transcripts', modified: 1_700_000_000_002,
    managed: { agentId: 'agent-002', sessionId: `session-${'b'.repeat(64)}`, runId: 'run-1', requestId: 'request-1', depth: 1 },
    job: { status: 'running', cancelRequested: false, rootAgent: 'agent-001' } };
  const harness = sessionsHarness({ sessions: [runItem(), childItem], requests: [requestRow()] });
  await flush();
  // The pull tab opens its transcripts without forcing the ledger open.
  assert.equal(harness.rows().some(row => row.dataset.key === 'b'.repeat(64)), false);
  const drawer = harness.rowButtons('children')[0];
  drawer.dispatch('click');
  await flush();
  const spawned = harness.rows().find(row => row.dataset.key === 'b'.repeat(64));
  assert.ok(spawned, 'the drawer reveals the spawned row');
  harness.nodesById.get('session-search').value = 'transcripts';
  harness.page.renderList();
  assert.ok(harness.rows().some(row => row.dataset.key === 'b'.repeat(64)),
    'a transcript match keeps the spawned row visible');
  assert.equal(harness.rowButtons('detail')[0].textContent, 'Show run detail',
    'the ledger stays behind its own toggle');
  // Clearing the search restores the full list.
  harness.nodesById.get('session-search').value = '';
  harness.page.renderList();
  assert.equal(harness.rowButtons('detail')[0].textContent, 'Show run detail');

  // Re-publishing identical rows reuses the row node: byte-identical markup.
  const rowNode = harness.rows().find(row => row.dataset.key === key);
  harness.window.dispatch('refainery-request-rows', { detail: { rows: [requestRow()] } });
  await flush();
  assert.equal(harness.rows().find(row => row.dataset.key === key), rowNode,
    'an unchanged joined row keeps its node');
  // Open the detail; a changed budget rebuilds the row — the open detail survives.
  harness.rowButtons('detail')[0].dispatch('click');
  await flush();
  harness.window.dispatch('refainery-request-rows', { detail: { rows: [requestRow({ timeBoundRemainingMs: 28 * 60_000 })] } });
  await flush();
  const ledger = walk(harness.list).find(node => node.className?.includes('session-run-detail'));
  assert.ok(ledger, 'the open detail survives a budget change');
  assert.ok(harness.rows().find(row => row.dataset.key === key).nextElementSibling === drawer,
    'rebuilding the card and opening the ledger keeps the same tab attached');
  assert.ok(drawer.nextElementSibling === ledger, 'the ledger appears below the attached tab');
  assert.equal(drawer.attributes['aria-expanded'], 'true', 'the ledger does not close the drawer');
});


test('the join adds no polling of its own', async () => {
  const harness = sessionsHarness({ sessions: [runItem()], requests: [requestRow()] });
  await flush();
  const reads = () => harness.state.fetches.filter(path => path === '/api/requests').length;
  const before = reads();
  assert.equal(before, 1, "the desk's mandatory refresh is the only reader");
  // Drive the stream for a while: the join renders but never fetches.
  for (let round = 0; round < 5; round += 1) {
    harness.streams[0].emit('queue', [slimRow()]);
    harness.streams[0].emit('sessions', { upserts: [runItem()], removals: [] });
  }
  await flush();
  assert.equal(reads(), before, 'the row renderer performs zero fetches of its own');
});
// @relation(RF-SWT-NOC-027, scope=range_end, role=Test)

// @relation(RF-SWT-NOC-032, scope=range_start, role=Test)
test('a healthy stream loads the list without a duplicate HTTP snapshot', async () => {
  const harness = sessionsHarness({ sessions: [runItem()] });
  await flush();
  assert.equal(harness.rows().length, 1);
  assert.equal(harness.state.fetches.filter(path => path === '/api/pi-sessions').length, 0);
});

test('a failed stream falls back to one HTTP request and a newer live snapshot wins', async () => {
  const response = Promise.withResolvers();
  const harness = sessionsHarness({ initialStream: false, listResponse: () => response.promise });
  await flush();
  assert.ok(!harness.state.fetches.includes('/api/pi-sessions'), 'no HTTP read before the stream fails');
  const [stream] = harness.streams;
  stream.onerror();
  stream.onerror();
  assert.equal(harness.state.fetches.filter(path => path === '/api/pi-sessions').length, 1);
  stream.emit('snapshot', { sessions: [runItem()], requests: [] });
  response.resolve({ ok: true, json: async () => ({ sessions: [] }) });
  await flush();
  assert.equal(harness.rows().length, 1, 'the late HTTP fallback does not erase the live snapshot');
});

/** A finished run item shaped like FLOOR's projection, orderable by submission. */
const runAt = (seed, receivedAt, modified, extra = {}) => ({
  key: seed.repeat(64), title: `Run ${seed}`, modified,
  managed: { isRoot: true, agentId: 'agent-001', sessionId: `session-${seed.repeat(64)}`,
    runId: `run-${seed}`, requestId: `request-${seed}`, run: { objective: `Run ${seed}`, agent: 'agent-001' } },
  job: { status: 'complete', cancelRequested: false, rootAgent: 'agent-001', priority: 'background', receivedAt },
  ...extra,
});
const orderedRuns = harness => harness.rows().map(row => row.dataset.key);

test('the managed timeline orders by submission and never bounces on activity', async () => {
  const older = runAt('1', '2026-11-29T10:00:00Z', 1_700_000_100_000);
  const newer = runAt('2', '2026-11-29T12:00:00Z', 1_700_000_050_000);
  const harness = sessionsHarness({ sessions: [older, newer], requests: [] });
  await flush();
  // The newer submission leads even though its file changed earlier.
  assert.deepEqual(orderedRuns(harness), ['2'.repeat(64), '1'.repeat(64)]);
  // A later write to the older run updates its row without moving it: the
  // position encodes submission, recency lives on the row.
  harness.page.applySessions([{ ...older, modified: 1_700_000_900_000 }]);
  await flush();
  assert.deepEqual(orderedRuns(harness), ['2'.repeat(64), '1'.repeat(64)],
    'a transcript write never reorders the timeline');
  // A run whose request record is gone sorts on its transcript's first
  // activity; a phantom active run leads as the newest submission.
  const noRecord = runAt('3', undefined, 1_700_000_000_000, {
    job: { status: 'complete', cancelRequested: false, rootAgent: 'agent-001', priority: 'background' },
    digest: { firstActivity: '2026-11-29T11:00:00.000Z' },
  });
  const harness2 = sessionsHarness({ sessions: [noRecord, older], requests: [] });
  await flush();
  assert.deepEqual(orderedRuns(harness2), ['3'.repeat(64), '1'.repeat(64)],
    'the first-activity fallback orders a run with no request record');
  // Pi sessions keep the modified ordering they were always browsed by.
  const pi = sessionsHarness({ search: '?tab=pi', sessions: [
    { key: 'c'.repeat(64), title: 'Pi one', modified: 1_700_000_000_000, managed: null },
    { key: 'd'.repeat(64), title: 'Pi two', modified: 1_700_000_200_000, managed: null },
  ] });
  await flush();
  assert.deepEqual(orderedRuns(pi), ['d'.repeat(64), 'c'.repeat(64)]);
});

test('choosing a sort updates the list without changing the defaults in other views', async () => {
  const older = runAt('1', '2026-11-29T10:00:00Z', 1_700_000_100_000);
  const newer = runAt('2', '2026-11-29T12:00:00Z', 1_700_000_050_000);
  const harness = sessionsHarness({ sessions: [older, newer], requests: [] });
  await flush();
  const sort = harness.nodesById.get('session-sort');
  assert.equal(sort.value, 'submitted');
  sort.value = 'updated';
  sort.dispatch('change');
  assert.deepEqual(orderedRuns(harness), ['1'.repeat(64), '2'.repeat(64)]);
  sort.value = 'updated-asc';
  sort.dispatch('change');
  assert.deepEqual(orderedRuns(harness), ['2'.repeat(64), '1'.repeat(64)]);
  harness.scopeButtons.find(button => button.dataset.scope === 'all').dispatch('click');
  assert.equal(sort.value, 'updated');
  assert.deepEqual(orderedRuns(harness), ['1'.repeat(64), '2'.repeat(64)]);
  harness.scopeButtons.find(button => button.dataset.scope === 'managed').dispatch('click');
  assert.equal(sort.value, 'updated-asc');
});

test('managed cards lead with status, runtime and agent type above the linked goal, without an activity chart', async () => {
  const digest = { responses: 12, toolCalls: 5, toolErrors: 2,
    firstActivity: '2026-11-29T10:00:00.000Z', lastActivity: '2026-11-29T12:30:00.000Z',
    spark: { widthMs: 45_000, responses: [3, 1, 0, 2], toolCalls: [0, 1, 1, 0] } };
  const item = runItem({ digest, lastAnswer: 'Index rebuilt; tests are green.' });
  item.managed.run.agent = 'orchestrator';
  item.job.receivedAt = '2023-11-14T21:00:00.000Z';
  const harness = sessionsHarness({ sessions: [item], requests: [] });
  await flush();
  const row = harness.rows()[0];
  const panel = (row, className) => walk(row).find(node => node.className?.split(' ').includes(className));
  const header = row.children[0];
  const [statusLine, heading] = header.children;
  assert.ok(statusLine.children[0] === panel(header, 'session-status'), 'status leads the top line');
  assert.equal(text(statusLine.children[0]), 'Running');
  assert.ok(statusLine.children[1] === panel(header, 'session-runtime'), 'runtime sits to the right of status');
  assert.equal(text(statusLine.children[1]), 'Runtime 2h 30m');
  assert.equal(text(statusLine.children[2]), 'orchestrator');
  assert.match(row.className, /\bsession-row--managed\b/);
  assert.doesNotMatch(text(panel(row, 'session-card-footer')), /orchestrator/);
  assert.equal(heading.tagName, 'h2');
  assert.equal(heading.children[0].tagName, 'a');
  assert.equal(text(heading), 'Redesign the sessions page');
  assert.doesNotMatch(text(header), /Updated |Submitted |Managed run|Original goal/);
  const footer = panel(row, 'session-card-footer');
  assert.ok(row.children.at(-1) === footer, 'the dateline is below the goal and latest update');
  assert.match(text(footer), /Updated .*Submitted /);
  assert.equal(walk(footer).filter(node => node.tagName === 'time').length, 2);
  assert.match(text(panel(row, 'session-update')), /Latest update.*Index rebuilt; tests are green\./);
  assert.equal(panel(row, 'session-outcome'), undefined, 'no final report is invented while running');
  assert.ok(!walk(row).some(node => node.tagName === 'svg'), 'the list ignores the supplied sparkline');
  harness.page.applySessions([runItem({ digest: { ...digest, lastActivity: '2026-11-29T13:00:00.000Z' } })]);
  assert.equal(text(panel(harness.rows()[0], 'session-runtime')), 'Runtime 3h');
  harness.scopeButtons.find(button => button.dataset.scope === 'all').dispatch('click');
  assert.match(text(harness.rows()[0].children[0]), /Managed run/);
  harness.scopeButtons.find(button => button.dataset.scope === 'managed').dispatch('click');
  assert.doesNotMatch(text(harness.rows()[0].children[0]), /Managed run/);
  const finished = sessionsHarness({ sessions: [runItem({ digest, lastAnswer: 'Mid-run note',
    managed: { isRoot: true, agentId: 'agent-001', sessionId: `session-${key}`, runId: 'run-1', requestId: 'request-1',
      run: { objective: 'Redesign the sessions page', agent: 'agent-001' }, report: 'The **saved report**.' },
    job: { status: 'complete', cancelRequested: false, rootAgent: 'agent-001', priority: 'background' } })], requests: [] });
  await flush();
  const closed = finished.rows()[0];
  assert.equal(text(panel(closed.children[0], 'session-status')), 'Completed');
  assert.match(text(panel(closed, 'session-outcome')), /Final report.*The \*\*saved report\*\*\./);
  assert.equal(panel(closed, 'session-update'), undefined, 'a saved outcome takes priority over older commentary');
  finished.page.applySessions([runItem({ job: { status: 'cancelled' } })]);
  assert.equal(panel(finished.rows()[0], 'session-outcome'), undefined, 'a missing report leaves no empty preview');
  const plain = sessionsHarness({ sessions: [runItem()], requests: [] });
  await flush();
  assert.equal(panel(plain.rows()[0], 'session-runtime'), undefined, 'no digest means no runtime');
  plain.page.applySessions([runItem({ managed: { isRoot: true, agentId: 'agent-001' }, job: { rootAgent: 'planner' } })]);
  assert.equal(text(panel(plain.rows()[0], 'session-agent-type')), 'planner', 'the request is the fallback before run metadata exists');
  plain.page.applySessions([runItem({ digest: { responses: 0, toolCalls: 0, toolErrors: 0 } })]);
  assert.equal(text(panel(plain.rows()[0], 'session-runtime')), 'Runtime —');
  assert.doesNotMatch(text(plain.rows()[0]), /No plotted activity/);
  plain.page.applySessions([runItem({ digest: { ...digest, lastActivity: digest.firstActivity } })]);
  assert.equal(text(panel(plain.rows()[0], 'session-runtime')), 'Runtime 0s');
});

test('subagents stay behind a count drawer and share the run card layout', async () => {
  const digest = { responses: 4, toolCalls: 2, toolErrors: 0,
    firstActivity: '2026-11-29T10:00:00.000Z', lastActivity: '2026-11-29T10:10:00.000Z',
    spark: { widthMs: 150_000, responses: [2, 1, 1, 0], toolCalls: [1, 0, 1, 0] } };
  const parent = runItem({ unread: true });
  const child = (seed, status, lastAnswer, report = 'Reported green.') => ({ key: String(seed).repeat(64), title: `Child ${seed}`,
    modified: 1_700_000_000_000, unread: true, digest, managed: { agentId: `agent-00${seed}`, sessionId: `session-${String(seed).repeat(64)}`,
      runId: 'run-1', requestId: 'request-1', depth: 1, status, kind: 'coder', ...(report || '' ? { report } : {}) },
    job: { status, cancelRequested: false, rootAgent: 'agent-001' },
    ...(lastAnswer ? { lastAnswer } : {}) });
  const harness = sessionsHarness({ sessions: [parent,
    child(2, 'complete', 'Fixed the flaky test.'), child(3, 'running'), child(4, 'complete'),
    child(5, 'failed'), child(6, 'complete') ], requests: [] });
  await flush();
  const spawned = () => harness.rows().filter(row => row.className?.includes('session-row--child'));
  // Collapsed by default behind the pull tab, which names the count and the arrow.
  assert.equal(spawned().length, 0, 'subagents start collapsed');
  const drawer = harness.rowButtons('children')[0];
  assert.ok(drawer, 'the run carries a subagent drawer');
  assert.ok(harness.rows()[0].nextElementSibling === drawer, 'the pull tab sits directly against the parent card');
  assert.match(text(drawer), /5 subagents/);
  assert.equal(drawer.attributes['aria-expanded'], 'false');
  assert.ok(walk(drawer).some(node => node.tagName === 'svg'), 'the drawer shows a down arrow');
  assert.equal(harness.rowButtons('read').length, 1, 'while collapsed, only the unread root row carries a read control');
  drawer.dispatch('click');
  await flush();
  const open = harness.rowButtons('children')[0];
  assert.equal(open.attributes['aria-expanded'], 'true');
  assert.equal(spawned().length, 5, 'the drawer opens every subagent at once');
  assert.equal(harness.rowButtons('children').length, 1);
  assert.equal(harness.rowButtons('read').length, 1, 'only the root exposes Mark read');
  assert.equal(harness.nodesById.get('mark-all-read').hidden, false);
  assert.ok(spawned().every(row => walk(row).some(node => node.title === 'Unread')));
  // Subagents use the same card styling and header fields as the root.
  const panel = (row, className) => walk(row).find(node => node.className?.split(' ').includes(className));
  const running = spawned().find(row => row.dataset.key === '3'.repeat(64));
  assert.match(running.className, /session-rail-running session-rail-live/, 'a running subagent pulses its rail');
  const [statusLine, heading] = running.children[0].children;
  assert.equal(text(statusLine.children[0]), 'Running');
  assert.equal(text(statusLine.children[1]), 'Runtime 10m');
  assert.equal(text(statusLine.children[2]), 'coder');
  assert.match(running.className, /\bsession-row--managed\b/);
  assert.doesNotMatch(text(running.children[0]), /Updated |Submitted /);
  const footer = panel(running, 'session-card-footer');
  assert.ok(running.children.at(-1) === footer, 'the subagent dateline is below its report');
  assert.match(text(footer), /Updated /);
  assert.doesNotMatch(text(footer), /Submitted |coder/);
  assert.equal(text(heading), 'Child 3');
  const finished = spawned().find(row => row.dataset.key === '2'.repeat(64));
  assert.match(text(panel(finished, 'session-outcome')), /Final report.*Reported green\./);
  assert.ok(!walk(finished).some(node => node.tagName === 'svg'), 'subagents also omit the activity chart');
  assert.equal(panel(finished, 'session-update'), undefined, 'a saved report wins over the latest update');
  assert.match(text(running), /Child 3/);
  const parentNode = harness.rows()[0];
  const fetchesBefore = harness.state.fetches.length;
  // An empty report stands in for "no report": the upsert's own lastAnswer then leads.
  harness.streams[0].emit('sessions', { upserts: [child(3, 'complete', 'Verified the change.', '')], removals: [] });
  assert.equal(harness.rows()[0], parentNode, 'a child-only patch preserves the parent card');
  assert.equal(harness.rowButtons('children')[0], open, 'the drawer node survives a child update');
  assert.equal(spawned().find(row => row.dataset.key === finished.dataset.key), finished, 'an unchanged sibling keeps its node');
  const updated = spawned().find(row => row.dataset.key === running.dataset.key);
  assert.match(text(updated), /Verified the change\./);
  assert.equal(text(panel(updated, 'session-runtime')), 'Runtime 10m');
  assert.equal(harness.state.fetches.length, fetchesBefore, 'no row-level fetch for the child update');
  open.dispatch('click');
  await flush();
  const closed = harness.rowButtons('children')[0];
  assert.equal(closed.attributes['aria-expanded'], 'false');
  assert.equal(spawned().length, 0, 'closing the drawer releases the transcript DOM');
  assert.equal(updated.parent, null);
  closed.dispatch('click');
  await flush();
  assert.equal(spawned().length, 5, 'reopening reconstructs the drawer from the list data');
  assert.match(text(spawned().find(row => row.dataset.key === running.dataset.key)), /Verified the change\./);
});
// @relation(RF-SWT-NOC-032, scope=range_end)
