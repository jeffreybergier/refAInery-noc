// Deterministic tests for the session detail page's browser scripts.
// The public scripts are classic (non-module) globals, so each test loads
// session-ui.js and session-detail.js into a vm context with a minimal DOM
// stub and a scripted fetch, and exercises the real page code: the cache-miss
// notice on usage strips and the inline child transcript panels, including
// their live-update, paging and retry behaviour. Nothing here touches a
// network, a live NOC or any persisted state.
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
    replaceChildren(...nodes) { this.children = []; this.append(...nodes); },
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

/** Load the detail page scripts against a scripted fetch and expose their bindings. */
function loadPage({ fetchImpl, storage = new Map(), initialStream = true, search = '' }) {
  const nodesById = new Map();
  const documentListeners = {};
  const document = {
    title: '',
    hidden: false,
    activeElement: null,
    getElementById(id) {
      if (!nodesById.has(id)) nodesById.set(id, makeNode(`#${id}`));
      return nodesById.get(id);
    },
    createElement: makeNode,
    createTextNode: text => ({ textContent: String(text), children: [], parent: null }),
    createDocumentFragment() {
      const fragment = makeNode('#fragment');
      fragment.isFragment = true;
      return fragment;
    },
    querySelectorAll: () => [],
    addEventListener(name, handler) { (documentListeners[name] ??= []).push(handler); },
    // The toolbar measures itself into this custom property to reserve page space.
    documentElement: { style: { properties: new Map(),
      setProperty(name, value) { this.properties.set(name, String(value)); } } },
    dispatch(name, event = {}) { for (const handler of documentListeners[name] ?? []) handler({ target: null, preventDefault() {}, ...event }); },
  };
  const location = { pathname: `/sessions/${key}`, search };
  const streams = [];
  class StubEventSource {
    constructor(url) { this.url = url; this.readyState = 0; this.handlers = {}; streams.push(this); }
    addEventListener(name, handler) { this.handlers[name] = handler; }
    emit(name, data) { this.handlers[name]?.({ data: JSON.stringify(data) }); }
    close() { this.readyState = 2; }
  }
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
  const windowListeners = {};
  const wideToolbar = { matches: false, addEventListener(name, handler) { this[name] = handler; },
    resize(wide) { this.matches = wide; this.change?.(); } };
  const windowStub = { matchMedia: () => wideToolbar, addEventListener(name, handler) { (windowListeners[name] ??= []).push(handler); },
    dispatch(name, event = {}) { for (const handler of windowListeners[name] ?? []) handler(event); },
    getSelection: () => ({ isCollapsed: true }), scrollBy() {} };
  let now = 0, nextTimer = 0;
  const timers = new Map();
  const sandbox = {
    document, location, Date: class extends Date { static now() { return now; } },
    history: { state: null, replaceState(_state, _title, url) { location.pathname = url.split('?')[0]; location.search = url.slice(url.indexOf('?')); } },
    window: windowStub,
    innerHeight: 800,
    EventSource: StubEventSource,
    ResizeObserver: StubResizeObserver,
    Option: function (text, value) { this.textContent = String(text); this.value = String(value); },
    Intl: stubIntl,
    console,
    URL, URLSearchParams, AbortController, AbortSignal,
    setInterval: () => 0, clearInterval: () => {}, queueMicrotask,
    setTimeout(callback, delay) { timers.set(++nextTimer, { callback, due: now + delay }); return nextTimer; },
    clearTimeout(id) { timers.delete(id); },
    fetch: fetchImpl,
    // @relation(RF-SWT-FLOOR-174, scope=range_start, role=Test)
    crypto: { randomUUID: () => 'steer-op-1' },
    sessionStorage: { getItem: id => storage.get(id) ?? null, setItem: (id, value) => storage.set(id, value),
      removeItem: id => storage.delete(id) },
    // @relation(RF-SWT-FLOOR-174, scope=range_end)
  };
  const context = vm.createContext(sandbox);
  const page = source('session-ui.js') + '\n' + source('session-detail.js') + `
;globalThis.__page = {
  cacheMissNotice, usageStrip, usageView, pageView, entryView, delegationPanel, delegationCards,
  updateDelegations, replaceCards, show, updateLive, element,
  renderRunStatus, setViewPanel, viewToggle, viewPanel, filters, rememberView, renderHeader,
};`;
  vm.runInContext(page, context, { filename: 'session-detail-page.js' });
  if (initialStream) queueMicrotask(() => streams[0].emit('session', { available: true }));
  return { context, page: context.__page, nodesById, streams, document, location, window: windowStub, resizeObservers, wideToolbar,
    advance(ms) {
      now += ms;
      for (const [id, timer] of timers) if (timer.due <= now) { timers.delete(id); timer.callback(); }
    } };
}

const flush = async () => { for (let round = 0; round < 12; round += 1) await new Promise(resolve => setImmediate(resolve)); };
const text = node => (node.textContent ?? '') + node.children.map(text).join('');

const usage = () => ({
  tokens: { input: 10, cacheRead: 0, cacheWrite: 0, output: 5, totalTokens: 15, reasoning: null, imageOutput: null, cacheWrite1h: null },
  cost: { total: 0.01, input: 0, output: 0.01, cacheRead: 0, cacheWrite: 0, totalFromProvider: false },
  durationMs: 1200, stopReason: 'end',
});
const entry = (line, extra = {}) => ({ line, kind: 'message', title: `Entry ${line}`, body: [{ format: 'plain', text: `body ${line}` }], ...extra });

// The child transcript panel under test: a managed delegation of one child session.
const childKey = 'f'.repeat(64);
const managed = { agentId: 'agent-002', sessionId: `session-${childKey}`, runId: 'run-1', requestId: 'request-1' };
const child = (revision, extra = {}) => ({
  id: 'agent-002', status: 'running',
  transcript: { key: childKey, revision, sessionId: `session-${childKey}`, ...extra },
});
const childPage = (entries, extra = {}) => ({
  entries, delegations: [], tips: [], cursor: 'cursor-1', nextOffset: null, pageTip: 0, deltaMore: false,
  summary: { managed }, ...extra,
});

/** A fetch stub that routes the transcript page and the child transcript by session key. */
function fixture({ root = [], childReplies = [] } = {}) {
  const calls = [];
  let queue = [...childReplies];
  const fetchImpl = async (url, init) => {
    calls.push({ url: new URL(url, 'http://noc.test'), signal: init?.signal });
    const path = new URL(url, 'http://noc.test').pathname;
    if (path === `/api/pi-sessions/${key}`) {
      return { ok: true, json: async () => childPage([
        ...root, entry(9, { delegationId: 'agent-002' }), entry(10, { kind: 'usage', usage: usage() }),
      ], { delegations: [child('rev-1')] }) };
    }
    assert.equal(path, `/api/pi-sessions/${childKey}`, 'the panel only reads its own child transcript');
    const reply = queue.shift() ?? childPage([entry(1)]);
    if (reply.error) throw new Error(reply.error);
    return { ok: true, json: async () => reply };
  };
  return { calls, fetchImpl, replies: queue };
}

const walk = node => [node, ...node.children.flatMap(walk)];

test('the cache miss notice labels the miss and bills only a meaningful cost', () => {
  const { page } = loadPage(fixture());
  const plain = page.cacheMissNotice({ missedTokens: 1500, missedCost: 0.42 });
  assert.equal(plain.children[0].textContent, 'Cache miss');
  assert.match(text(plain), /: 1500 tokens re-billed \(~\$0\.42\)$/);

  const switched = page.cacheMissNotice({ missedTokens: 10, missedCost: 0, modelChanged: true });
  assert.match(text(switched), /^Cache miss after model switch: /);

  const idle = page.cacheMissNotice({ missedTokens: 10, missedCost: 0, idleMs: 10 * 60_000 });
  assert.match(text(idle), /^Cache miss after 10m idle: /);
  // Just under the five-minute ceiling stays a plain cache miss.
  const fresh = page.cacheMissNotice({ missedTokens: 10, missedCost: 0, idleMs: 5 * 60_000 - 1 });
  assert.equal(fresh.children[0].textContent, 'Cache miss');

  // A cost below a cent, or none at all, is not worth a dollar figure.
  assert.doesNotMatch(text(page.cacheMissNotice({ missedTokens: 10, missedCost: 0.005 })), /\$/);
  assert.doesNotMatch(text(page.cacheMissNotice({ missedTokens: 10 })), /\$/);

  // The notice sits between the usage heading and the usage metrics.
  const strip = page.usageStrip({ line: 3, timestamp: 1000, title: 'Assistant', context: 'ctx', usage: usage(),
    cacheMiss: { missedTokens: 20, missedCost: 0.02 } });
  const [heading, notice, body] = strip.children;
  assert.equal(heading.className, 'transcript-usage-heading');
  assert.equal(notice.tagName, 'p'); // the notice sits between the heading and the metrics
  assert.match(text(notice), /Cache miss: 20 tokens re-billed/);
  assert.equal(body.className, 'transcript-usage-body');
});

const childToggle = item => walk(item).find(node => node.className?.includes('transcript-child-toggle'));

// @relation(RF-SWT-NOC-033, scope=range_start, role=Test)
test('the detail stream triggers one initial read, catches up after reconnect, and honors a branch reset', async () => {
  const replies = [childPage([entry(1)], { cursor: 'first' }),
    childPage([entry(2)], { cursor: 'second', deltaMore: true }),
    childPage([entry(3)], { cursor: 'third' }), childPage([entry(4)], { reset: true })];
  const reads = [];
  const harness = loadPage({ fetchImpl: async url => {
    reads.push(new URL(url, 'http://noc.test').searchParams.get('after'));
    return { ok: true, json: async () => replies.shift() };
  } });
  await flush();
  assert.deepEqual(reads, [null]);
  harness.document.hidden = true;
  harness.document.dispatch('visibilitychange');
  harness.document.hidden = false;
  harness.document.dispatch('visibilitychange');
  harness.streams[1].emit('session', { available: true });
  await flush();
  assert.deepEqual(reads, [null, 'first', 'second'], 'reconnect drains the burst using the saved cursor');
  const timeline = harness.nodesById.get('session-entries');
  assert.equal(timeline.children.length, 3);
  harness.streams[1].emit('session', { available: true });
  await flush();
  assert.deepEqual(reads, [null, 'first', 'second', 'third']);
  assert.equal(timeline.children.length, 1);
  assert.match(text(timeline), /body 4/);
});

// @relation(RF-SWT-NOC-034, scope=line, role=Test)
test('the outcome stays visible at a low tier and follows status-only live updates', async () => {
  let outcome = { title: 'Session failed', reason: 'Response invalid' };
  const harness = loadPage({ search: '?tier=1', fetchImpl: async () => ({
    ok: true, json: async () => childPage([], { outcome }),
  }) });
  await flush();
  const notice = harness.document.getElementById('session-outcome');
  assert.equal(notice.hidden, false);
  assert.match(text(notice), /Session failed.*Response invalid/);
  outcome = { title: 'Session cancelled', status: 'cancelled' };
  harness.streams[0].emit('session', { available: true });
  await flush();
  assert.equal(text(notice), 'Session cancelled');
  const root = { summary: { managed: { ...managed, isRoot: true } }, job: { status: 'failed' } };
  harness.page.renderHeader(childPage([], { ...root, outcome: { title: 'Session failed', status: 'failed', reason: 'Response invalid' } }));
  assert.equal(text(notice), 'Stop reason: Response invalid', 'root outcome status is already shown in the toolbar');
  outcome = undefined;
  harness.streams[0].emit('session', { available: true });
  await flush();
  assert.equal(notice.hidden, true);
});

test('statistics coalesce during live updates and fetch a final revision without waiting', async () => {
  const first = Promise.withResolvers();
  const reads = [];
  const root = (revision, status = 'running') => childPage([], { statisticsRevision: revision, job: { status } });
  const unavailable = { ok: false, json: async () => ({ error: 'fixture unavailable' }) };
  const harness = loadPage({ fetchImpl: async (url, options) => {
    if (!url.endsWith('/statistics')) return { ok: true, json: async () => root('r1') };
    reads.push(options.signal);
    return reads.length === 1 ? first.promise : unavailable;
  } });
  await flush();
  harness.page.renderHeader(root('r2'));
  harness.page.renderHeader(root('r3'));
  assert.equal(reads.length, 1);
  assert.equal(reads[0].aborted, false, 'live revisions do not abort the active read');
  first.resolve(unavailable);
  await flush();
  harness.advance(9999);
  assert.equal(reads.length, 1);
  harness.advance(1);
  await flush();
  assert.equal(reads.length, 2, 'the live burst produces one deferred read');
  harness.page.renderHeader(root('r4', 'completed'));
  await flush();
  assert.equal(reads.length, 3, 'settling flushes the final read immediately');
});

test('child transcripts are lazy, follow live revisions while open, and release DOM on close', async () => {
  const replies = [
    childPage([entry(1)], { cursor: 'cursor-1' }),
    childPage([entry(2)], { cursor: 'cursor-2' }),
  ];
  const f = fixture({ childReplies: replies });
  const harness = loadPage(f);
  await flush();

  const item = harness.nodesById.get('session-entries').children.find(node => node.dataset.delegation === 'agent-002');
  assert.ok(item, 'the root transcript renders the delegation card');
  const panel = harness.page.delegationCards.get(item);
  const timeline = walk(item).find(node => node.className === 'transcript-timeline transcript-child-timeline');
  const toggle = childToggle(item);
  assert.equal(toggle.attributes['aria-expanded'], 'false');
  assert.equal(f.calls.length, 1, 'startup loads only the root, without an extra live delta');
  assert.equal(timeline.children.length, 0);
  toggle.dispatch('click');
  await flush();
  const firstLoad = f.calls.filter(call => call.url.pathname === `/api/pi-sessions/${childKey}`);
  assert.equal(firstLoad.length, 1, 'the panel loads its child transcript exactly once at rest');
  assert.equal(firstLoad[0].url.searchParams.get('after'), null, 'the first load is not a live read');
  assert.equal(timeline.children.length, 1, 'the first page is rendered');

  // A new child revision triggers one live read after the saved cursor.
  panel.update(child('rev-2'));
  await flush();
  const live = f.calls.filter(call => call.url.pathname === `/api/pi-sessions/${childKey}`);
  assert.equal(live.length, 2, 'the revision change refreshes the panel live');
  assert.equal(live[1].url.searchParams.get('after'), 'cursor-1', 'the live read resumes from the saved cursor');
  assert.equal(timeline.children.length, 2, 'the live batch is appended below the first page');
  assert.match(text(timeline.children[1]), /body 2/);

  // The same revision again changes nothing.
  panel.update(child('rev-2'));
  await flush();
  assert.equal(f.calls.filter(call => call.url.pathname === `/api/pi-sessions/${childKey}`).length, 2,
    'an unchanged revision is not re-read');
  toggle.dispatch('click');
  assert.equal(timeline.children.length, 0, 'collapse releases the DOM');
  panel.update(child('rev-3'));
  await flush();
  assert.equal(f.calls.filter(call => call.url.pathname === `/api/pi-sessions/${childKey}`).length, 2,
    'collapsed child does not follow revisions');
  toggle.dispatch('click');
  await flush();
  assert.equal(f.calls.at(-1).url.searchParams.get('after'), null, 'reopening fetches a fresh page');
});

// @relation(RF-SWT-NOC-033, scope=range_end)
test('a burst that reports deltaMore keeps reading until the revision is fully shown', async () => {
  const f = fixture({ childReplies: [
    childPage([entry(1)], { cursor: 'cursor-0' }),
    childPage([entry(2)], { cursor: 'cursor-1', deltaMore: true }),
    childPage([entry(3)], { cursor: 'cursor-2', deltaMore: false }),
  ] });
  const harness = loadPage(f);
  await flush();
  const item = harness.nodesById.get('session-entries').children.find(node => node.dataset.delegation === 'agent-002');
  const timeline = walk(item).find(node => node.className === 'transcript-timeline transcript-child-timeline');
  childToggle(item).dispatch('click');
  await flush();

  harness.page.delegationCards.get(item).update(child('rev-2'));
  await flush();
  const reads = f.calls.filter(call => call.url.pathname === `/api/pi-sessions/${childKey}`);
  assert.equal(reads.length, 3, 'the partial batch is followed by another live read');
  assert.equal(reads[1].url.searchParams.get('after'), 'cursor-0', 'the live read resumes from the saved cursor');
  assert.equal(reads[2].url.searchParams.get('after'), 'cursor-1', 'the follow-up continues from the first cursor');
  assert.equal(timeline.children.length, 3, 'both live batches are shown');

  // Once the burst is fully shown the panel goes quiet again.
  harness.page.delegationCards.get(item).update(child('rev-2'));
  await flush();
  assert.equal(f.calls.filter(call => call.url.pathname === `/api/pi-sessions/${childKey}`).length, 3,
    'a settled revision is not re-read');
});

test('a failed child read offers a retry instead of looping, and the retry reuses the failed read', async () => {
  const f = fixture({ childReplies: [{ error: 'transcript read failed' }] });
  const harness = loadPage(f);
  await flush();
  const item = harness.nodesById.get('session-entries').children.find(node => node.dataset.delegation === 'agent-002');
  childToggle(item).dispatch('click');
  await flush();
  const retry = walk(item).find(node => node.tagName === 'button' && node.textContent === 'Retry loading child entries');
  assert.ok(retry, 'the failure offers a retry control');
  assert.equal(retry.hidden, false);
  assert.equal(f.calls.filter(call => call.url.pathname === `/api/pi-sessions/${childKey}`).length, 1,
    'a failed read is not automatically retried');

  // The retry repeats the failed read, here succeeding with a fresh first page.
  f.replies.push(childPage([entry(5)], { cursor: 'cursor-5' }));
  retry.dispatch('click');
  await flush();
  const reads = f.calls.filter(call => call.url.pathname === `/api/pi-sessions/${childKey}`);
  assert.equal(reads.length, 2, 'the retry re-reads the child transcript');
  assert.equal(reads[1].url.searchParams.get('after'), null, 'the failed first load retries as a first load');
  assert.equal(retry.hidden, true, 'a successful retry clears the retry control');
});

test('a replacement child transcript aborts the old read and starts from its first page', async () => {
  const otherKey = 'e'.repeat(64);
  const reads = [];
  const fetchImpl = async (url, init) => {
    const target = new URL(url, 'http://noc.test');
    reads.push({ path: target.pathname, after: target.searchParams.get('after'), signal: init?.signal });
    if (target.pathname === `/api/pi-sessions/${key}`) {
      return { ok: true, json: async () => childPage([entry(9, { delegationId: 'agent-002' })],
        { delegations: [child('rev-1')] }) };
    }
    if (target.pathname === `/api/pi-sessions/${childKey}`) {
      return new Promise(() => {}); // The first child read never answers before the swap.
    }
    if (target.pathname === `/api/pi-sessions/${otherKey}`) {
      return { ok: true, json: async () => ({ ...childPage([entry(7)]),
        summary: { managed: { ...managed, sessionId: 'session-other' } } }) };
    }
    throw new Error(`unexpected read of ${target.pathname}`);
  };
  const harness = loadPage({ fetchImpl });
  await flush();
  const item = harness.nodesById.get('session-entries').children.find(node => node.dataset.delegation === 'agent-002');
  const panel = harness.page.delegationCards.get(item);
  const timeline = walk(item).find(node => node.className === 'transcript-timeline transcript-child-timeline');
  childToggle(item).dispatch('click');
  await flush();
  const inFlight = reads.find(read => read.path === `/api/pi-sessions/${childKey}`);
  assert.ok(inFlight, 'the first child read is under way');

  panel.update({ id: 'agent-002', status: 'running',
    transcript: { key: otherKey, revision: 'rev-1', sessionId: 'session-other' } });
  await flush();
  assert.equal(inFlight.signal.aborted, true, 'the stale child read is aborted');
  const fresh = reads.filter(read => read.path === `/api/pi-sessions/${otherKey}`);
  assert.equal(fresh.length, 1, 'the replacement transcript is read once');
  assert.equal(fresh[0].after, null, 'the replacement starts from its first page, not a live cursor');
  assert.equal(timeline.children.length, 1, 'the aborted panel state is replaced, not merged');
  assert.match(text(timeline.children[0]), /body 7/);
});

// @relation(RF-SWT-FLOOR-174, scope=range_start, role=Test)
test('the timeline page steers one named agent and replays an unconfirmed steer under the same operation id', async () => {
  const storage = new Map();
  const attempts = [];
  let lost = true;
  const steerable = { ...managed, status: 'running' };
  const fetchImpl = async (url, init) => {
    const target = new URL(url, 'http://noc.test');
    if (target.pathname === `/api/pi-sessions/${key}`) {
      return { ok: true, json: async () => childPage([entry(1)],
        { summary: { managed: steerable }, job: { status: 'running', cancelRequested: false } }) };
    }
    assert.equal(target.pathname, '/api/requests/request-1/agents/agent-002/steer',
      'the entry point addresses exactly this agent instance of the request');
    assert.equal(init.method, 'POST');
    attempts.push({ headers: init.headers, body: JSON.parse(init.body) });
    if (lost) throw new Error('lost reply');
    return { ok: true, status: 202, json: async () => ({ requestId: 'request-1',
      operationId: attempts[0].body.operationId, kind: 'steer', agentInstanceId: 'agent-002', steeringAccepted: true }) };
  };
  const harness = loadPage({ fetchImpl, storage });
  await flush();
  const form = harness.nodesById.get('session-steer');
  const instruction = harness.nodesById.get('steer-instruction');
  const send = harness.nodesById.get('steer-send');
  const status = harness.nodesById.get('steer-status');
  assert.equal(form.hidden, false, 'a managed, unfinished agent offers steering on its own timeline');
  assert.equal(send.disabled, true, 'an empty instruction is not sendable');

  instruction.value = 'Prefer the durable store over the UI.';
  instruction.dispatch('input');
  assert.equal(send.disabled, false);
  form.dispatch('submit', { preventDefault() {} });
  await flush();
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].headers['X-RefAInery-Request'], 'steer');
  assert.deepEqual(attempts[0].body, { operationId: 'steer-op-1', message: 'Prefer the durable store over the UI.' });
  assert.equal(storage.has(`refainery.noc.steer.${key}`), true,
    'the unconfirmed command is saved before it could be mistaken for delivered');
  assert.match(status.textContent, /outcome unknown/i);
  assert.match(storage.get(`refainery.noc.steer.${key}`), /"operationId":"steer-op-1"/);

  // The retry replays the exact saved bytes under the same operation identifier.
  lost = false;
  form.dispatch('submit', { preventDefault() {} });
  await flush();
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[1].body, attempts[0].body, 'the retry never generates a second operation id');
  assert.equal(storage.size, 0, 'an accepted steer leaves nothing pending');
  assert.equal(status.textContent, '');
  assert.equal(instruction.value, '', 'the accepted instruction is cleared from the form');
});

test('the timeline page offers steering only for an unfinished agent of a running request', async () => {
  const page = async (summary, job) => {
    const harness = loadPage({ fetchImpl: async url => {
      const target = new URL(url, 'http://noc.test');
      if (target.pathname === `/api/pi-sessions/${key}`) {
        return { ok: true, json: async () => childPage([entry(1)], { summary, job }) };
      }
      throw new Error(`unexpected read of ${target.pathname}`);
    } });
    await flush();
    return harness.nodesById.get('session-steer').hidden;
  };
  assert.equal(await page(undefined, undefined), true, 'an ordinary session has nothing to steer');
  assert.equal(await page({ managed }, { status: 'running', cancelRequested: false }), true,
    'an agent state the coordinator does not report as unfinished gets no entry');
  assert.equal(await page({ managed: { ...managed, status: 'completed' } }, { status: 'running', cancelRequested: false }), true,
    'a settled agent is not steerable');
  assert.equal(await page({ managed: { ...managed, status: 'running' } }, { status: 'running', cancelRequested: true }), true,
    'a cancelling request is not steerable');
  assert.equal(await page({ managed: { ...managed, status: 'waiting' } }, { status: 'running', cancelRequested: false }), false,
    'a waiting agent still accepts steering for its next phase');
});
// @relation(RF-SWT-FLOOR-174, scope=range_end, role=Test)

// @relation(RF-SWT-NOC-028, scope=range_start, role=Test)
test('the timeline offers a managed reply and resends the exact message after an unknown outcome', async () => {
  const storage = new Map(), attempts = [];
  let lost = true, canReply = true;
  const fetchImpl = async (url, init) => {
    const target = new URL(url, 'http://noc.test');
    if (target.pathname === `/api/pi-sessions/${key}`) {
      return { ok: true, json: async () => childPage([entry(1)],
        { summary: { managed }, job: { status: canReply ? 'completed' : 'running', cancelRequested: false }, canReply }) };
    }
    assert.equal(target.pathname, `/api/pi-sessions/${key}/reply`);
    assert.equal(init.method, 'POST');
    attempts.push({ headers: init.headers, body: JSON.parse(init.body) });
    if (lost) throw new Error('lost reply');
    canReply = false;
    return { ok: true, status: 202, json: async () => ({ requestId: 'request-1', replyAccepted: true }) };
  };
  const harness = loadPage({ fetchImpl, storage });
  await flush();
  const form = harness.nodesById.get('session-followup');
  const send = harness.nodesById.get('followup-send');
  const status = harness.nodesById.get('followup-status');
  const draft = harness.nodesById.get('followup-prompt');
  assert.equal(form.hidden, false);
  assert.equal(send.disabled, true);
  draft.value = 'One more thing\nKeep this verbatim.';
  draft.dispatch('input', {});
  form.dispatch('submit', { preventDefault() {} });
  await flush();
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].headers['X-Refainery-Request'], 'reply');
  assert.deepEqual(attempts[0].body, { operationId: 'steer-op-1', message: draft.value });
  assert.equal(draft.readOnly, true);
  assert.equal(storage.has(`refainery.noc.reply.${key}`), true);
  assert.match(status.textContent, /outcome unknown/i);
  lost = false;
  form.dispatch('submit', { preventDefault() {} });
  await flush();
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[1].body, attempts[0].body);
  assert.equal(storage.size, 0);
  assert.equal(draft.value, '');
  assert.equal(form.hidden, true, 'a running managed reply is no longer sendable');
});
// @relation(RF-SWT-NOC-028, scope=range_end, role=Test)

// ---- The persistent bottom toolbar ----

/** A detail page for one summary/job/followup shape, with every read scripted. */
function detailHarness(summary, job, followup = null, storage, outcome) {
  const reads = [];
  const harness = loadPage({
    storage,
    fetchImpl: async url => {
      const target = new URL(url, 'http://noc.test');
      if (target.pathname === `/api/pi-sessions/${key}`) {
        reads.push(target);
        return { ok: true, json: async () => childPage([entry(1)], { summary, job, followup, outcome }) };
      }
      throw new Error(`unexpected read of ${target.pathname}`);
    },
  });
  return { ...harness, reads };
}

const runChip = harness => harness.nodesById.get('session-run-status').firstElementChild;
const chipText = chip => chip.children.filter(child => child.className === 'detail-status-label')
  .map(child => child.textContent).join('');
const chipClasses = chip => chip.className.split(/\s+/);
const form_submit = form => form.dispatch('submit', { preventDefault() {} });

// @relation(RF-SWT-NOC-024, RF-SYST-041, scope=range_start, role=Test)
test('the toolbar run status names the run outcome, colour-coded, and pulses only while active', async () => {
  const managedRun = status => ({ managed: { ...managed, status }, title: 'Run', cwd: '/tmp' });
  const cases = [
    [managedRun('running'), { status: 'running', cancelRequested: false }, 'is-live', 'Running'],
    [managedRun('starting'), { status: 'starting', cancelRequested: false }, 'is-live', 'Starting'],
    [managedRun('completed'), { status: 'completed', cancelRequested: false }, 'is-success', 'Completed'],
    [managedRun('complete'), { status: 'complete', cancelRequested: false }, 'is-success', 'Completed'],
    [managedRun('failed'), { status: 'failed', cancelRequested: false }, 'is-failure', 'Failed'],
    [managedRun('blocked'), { status: 'blocked', cancelRequested: false }, 'is-failure', 'Blocked'],
    [managedRun('cancelled'), { status: 'cancelled', cancelRequested: false }, 'is-cancelled', 'Cancelled'],
    [managedRun('running'), { status: 'running', cancelRequested: true }, 'is-cancelled', 'Cancelling'],
    [managedRun('starting'), { status: 'starting', cancelRequested: true }, 'is-cancelled', 'Cancelling'],
    [managedRun('staged'), null, 'is-live', 'Staged'],
    [managedRun('ready'), null, 'is-live', 'Queued'],
    [managedRun('waiting'), null, 'is-live', 'Waiting'],
    [managedRun('interrupted'), null, 'is-failure', 'Interrupted'],
    [{ title: 'Ordinary chat', cwd: '/tmp' }, null, 'is-muted', 'Idle'],
  ];
  for (const [summary, job, outcome, label] of cases) {
    const harness = detailHarness(summary, job);
    await flush();
    const chip = runChip(harness);
    assert.ok(chip, `a status chip renders for ${JSON.stringify(job)}`);
    const classes = chipClasses(chip);
    assert.ok(classes.includes(`detail-status-chip`) && classes.includes(outcome),
      `the ${JSON.stringify(job)} run is classed ${outcome}, got ${chip.className}`);
    assert.equal(chipText(chip), label, `the ${JSON.stringify(job)} run is labelled ${label}`);
    const dot = chip.children.find(child => child.className === 'detail-status-dot');
    assert.ok(dot && dot.attributes['aria-hidden'] === 'true', 'the status dot is decorative');
    const explanation = chip.parent.children[1];
    assert.ok(explanation.textContent);
    assert.equal(chip.attributes['aria-describedby'], explanation.id);
    if (label === 'Waiting') assert.match(explanation.textContent, /subagent/i);
    const active = ['running', 'starting', 'waiting'].includes(job?.status ?? summary.managed?.status) && !job?.cancelRequested;
    assert.equal(classes.includes('is-pulsing'), active,
      `only an active, non-cancelling run pulses (${JSON.stringify(job)})`);
  }
});

test('Pi replies show one Failed status with the saved reason, and live replies take priority', async () => {
  const summary = { title: 'Ordinary chat', cwd: '/tmp' };
  for (const [followup, outcome, expected, description] of [
    ['idle', { title: 'Response aborted', reason: 'Operation aborted' }, 'Failed', /Response aborted.*Operation aborted/],
    ['idle', { title: 'Response limit reached' }, 'Failed', /length limit/],
    ['failed', { title: 'Response failed', reason: 'Provider unavailable' }, 'Failed', /Provider unavailable/],
    ['failed', undefined, 'Failed', /did not finish/],
    ['running', { title: 'Response aborted' }, 'Running', /in progress/],
  ]) {
    const harness = detailHarness(summary, null, followup, undefined, outcome);
    await flush();
    const chip = runChip(harness);
    assert.equal(chipText(chip), expected);
    assert.match(chip.parent.children[1].textContent, description);
    assert.equal(chipClasses(chip).includes('is-pulsing'), expected === 'Running');
    if (expected === 'Failed') {
      harness.page.renderRunStatus(summary, null, 'idle', { title: 'Response failed', reason: 'A newer failure' });
      assert.match(runChip(harness).parent.children[1].textContent, /A newer failure/);
    }
  }
});

test('the status explanation opens on hover, keyboard focus and tap', async () => {
  const harness = detailHarness({ title: 'Ordinary chat' }, null, 'idle');
  await flush();
  const chip = runChip(harness);
  const tooltip = chip.parent.children[1];
  assert.equal(chip.tagName, 'button');
  assert.equal(tooltip.hidden, true);
  chip.parent.onpointerenter({ pointerType: 'mouse' });
  assert.equal(tooltip.hidden, false);
  chip.parent.onpointerleave({ pointerType: 'mouse' });
  assert.equal(tooltip.hidden, true);
  chip.dispatch('focus');
  assert.equal(tooltip.hidden, false);
  harness.document.dispatch('keydown', { key: 'Escape' });
  assert.equal(tooltip.hidden, true);
  chip.dispatch('blur');
  chip.dispatch('click');
  assert.equal(tooltip.hidden, false);
  chip.dispatch('click');
  assert.equal(tooltip.hidden, true);
  chip.dispatch('click');
  harness.document.dispatch('pointerdown', { target: harness.nodesById.get('session-header') });
  assert.equal(tooltip.hidden, true);
});

test('the toolbar run status tracks the live run and stays quiet while unchanged', async () => {
  const harness = detailHarness({ managed: { ...managed, status: 'running' }, title: 'Run' },
    { status: 'running', cancelRequested: false });
  await flush();
  const first = runChip(harness);
  // A settled run replaces the chip once.
  harness.page.renderRunStatus({ managed: { ...managed, status: 'completed' } }, { status: 'completed', cancelRequested: false });
  const settled = runChip(harness);
  assert.notEqual(settled, first, 'the chip is replaced when the outcome changes');
  assert.ok(chipClasses(settled).includes('is-success'));
  assert.equal(chipText(settled), 'Completed');
  // The same outcome again keeps the very same node: no aria-live chatter, no DOM churn.
  harness.page.renderRunStatus({ managed: { ...managed, status: 'completed' } }, { status: 'completed', cancelRequested: false });
  assert.equal(runChip(harness), settled, 'an unchanged status is not re-rendered');
});

test('the session header no longer repeats the run status the toolbar owns', async () => {
  const running = detailHarness({ managed: { ...managed, status: 'running' }, title: 'Run', cwd: '/tmp' },
    { status: 'running', cancelRequested: false });
  await flush();
  const header = running.nodesById.get('session-header');
  assert.ok(walk(header).every(node => !(node.className ?? '').includes('text-capitalize')),
    'the old status span is gone from the header metadata');
  assert.doesNotMatch(text(header), /running/i, 'the header does not repeat the run status');
  assert.equal(chipText(runChip(running)), 'Running', 'the toolbar renders the one status');
  // The Cancelling case moved with it.
  const cancelling = detailHarness({ managed: { ...managed, status: 'running' }, title: 'Run' },
    { status: 'running', cancelRequested: true });
  await flush();
  assert.doesNotMatch(text(cancelling.nodesById.get('session-header')), /cancelling/i);
  assert.equal(chipText(runChip(cancelling)), 'Cancelling');
  // The header keeps the genuinely different information.
  assert.match(text(header), /agent-002/, 'the agent id stays in the header');
  assert.match(text(header), /Modified/, 'the modified time stays in the header');
  assert.match(text(header), /Never read/, 'the read receipt stays in the header');
  assert.match(text(header), /\/tmp/, 'the cwd stays in the header');
});
// @relation(RF-SWT-NOC-024, RF-SYST-041, scope=range_end)

// @relation(RF-SWT-NOC-025, RF-SYST-041, scope=range_start, role=Test)
test('the toolbar composer serves both session kinds with one message box and the original rules', async () => {
  // Ordinary Pi session: the follow-up box is the composer.
  const prompts = [];
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const ordinary = loadPage({
    fetchImpl: async (url, init) => {
      const target = new URL(url, 'http://noc.test');
      if (target.pathname === `/api/pi-sessions/${key}`) {
        return { ok: true, json: async () => childPage([entry(1)], { summary: { title: 'Chat' }, job: null, followup: 'idle' }) };
      }
      assert.equal(target.pathname, `/api/pi-sessions/${key}/prompt`);
      prompts.push({ headers: init.headers, body: JSON.parse(init.body) });
      await held;
      return { ok: true, status: 202, json: async () => ({ accepted: true }) };
    },
  });
  await flush();
  const followupForm = ordinary.nodesById.get('session-followup');
  const steerForm = ordinary.nodesById.get('session-steer');
  assert.equal(followupForm.hidden, false, 'an ordinary session gets the follow-up composer');
  assert.equal(steerForm.hidden, true, 'an ordinary session gets no steering box: exactly one message box');
  const prompt = ordinary.nodesById.get('followup-prompt');
  const send = ordinary.nodesById.get('followup-send');
  const statusLine = ordinary.nodesById.get('followup-status');
  assert.equal(send.textContent, 'Reply');
  assert.equal(send.disabled, true, 'an empty prompt is not sendable');
  prompt.value = 'Keep going.';
  prompt.dispatch('input');
  assert.equal(send.disabled, false);
  form_submit(followupForm);
  assert.equal(send.disabled, true, 'the button locks while the reply is in flight');
  assert.equal(statusLine.textContent, 'Sending…');
  release();
  await flush();
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].headers['X-Refainery-Request'], 'submit', 'the original request-integrity header is kept');
  assert.deepEqual(prompts[0].body, { prompt: 'Keep going.' });
  assert.equal(prompt.value, '', 'an accepted prompt is cleared');
  assert.equal(send.disabled, true, 'an emptied prompt is not sendable again');

  // Managed session: the steering box is the composer, with the retry-safe flow.
  const storage = new Map();
  const attempts = [];
  let lost = true;
  const managedPage = loadPage({
    storage,
    fetchImpl: async (url, init) => {
      const target = new URL(url, 'http://noc.test');
      if (target.pathname === `/api/pi-sessions/${key}`) {
        return { ok: true, json: async () => childPage([entry(1)],
          { summary: { managed: { ...managed, status: 'running' }, title: 'Run' }, job: { status: 'running', cancelRequested: false } }) };
      }
      assert.equal(target.pathname, '/api/requests/request-1/agents/agent-002/steer');
      attempts.push(JSON.parse(init.body));
      if (lost) throw new Error('lost reply');
      return { ok: true, status: 202, json: async () => ({ steeringAccepted: true }) };
    },
  });
  await flush();
  const steer = managedPage.nodesById.get('session-steer');
  const steerPrompt = managedPage.nodesById.get('steer-instruction');
  const steerSend = managedPage.nodesById.get('steer-send');
  assert.equal(steer.hidden, false, 'a running managed agent offers steering in the toolbar');
  assert.equal(managedPage.nodesById.get('session-followup').hidden, true,
    'a managed session gets no follow-up box: exactly one message box');
  assert.equal(steerSend.disabled, true, 'an empty instruction is not sendable');
  steerPrompt.value = 'Prefer the durable store.';
  steerPrompt.dispatch('input');
  assert.equal(steerSend.disabled, false);
  assert.equal(steerSend.textContent, 'Steer');
  form_submit(steer);
  await flush();
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].operationId, 'steer-op-1');
  assert.match(storage.get(`refainery.noc.steer.${key}`), /"operationId":"steer-op-1"/,
    'the unconfirmed steer is saved for a retry');
  assert.equal(steerSend.textContent, 'Retry steering', 'the label swaps for the retry');
  lost = false;
  form_submit(steer);
  await flush();
  assert.deepEqual(attempts[1], attempts[0], 'the retry replays the exact saved command');
  assert.equal(storage.size, 0, 'an accepted steer leaves nothing pending');
});
// @relation(RF-SWT-NOC-025, RF-SYST-041, scope=range_end)

// @relation(RF-SWT-NOC-025, RF-SYST-041, scope=range_start, role=Test)
// @relation(RF-SWT-NOC-034, scope=line, role=Test)
test('the view settings popover holds the relocated controls and still drives the filters', async () => {
  const harness = detailHarness({ title: 'Chat', cwd: '/tmp' }, null);
  await flush();
  const toggle = harness.nodesById.get('session-view-toggle');
  const panel = harness.nodesById.get('session-view-panel');
  // The stub DOM carries no static HTML attributes; the markup test below owns
  // the initial collapsed state (hidden + aria-expanded="false"), so only the
  // transitions are checked here.
  toggle.dispatch('click');
  assert.equal(panel.hidden, false, 'the button opens the popover');
  assert.equal(toggle.attributes['aria-expanded'], 'true');

  // (The stub DOM has no HTML tree; the markup test below owns the fact that
  // every relocated control sits inside the popover panel.)
  const tier = harness.nodesById.get('session-tier');
  const order = harness.nodesById.get('session-order');

  // Changing tier and order updates the request filters and URL. The
  // browser no longer offers either low-tier override.
  assert.deepEqual(Object.fromEntries(harness.page.filters()),
    { tier: '2', order: 'asc', errors: '0' }, 'the default view filters');
  tier.value = '4';
  order.value = 'desc';
  const before = harness.reads.length;
  tier.dispatch('change');
  order.dispatch('change');
  await flush();
  assert.ok(harness.reads.length > before, 'each control change re-reads the transcript');
  const last = new URL(harness.reads.at(-1), 'http://noc.test').searchParams;
  assert.deepEqual(Object.fromEntries(last), { tier: '4', order: 'desc', errors: '0' });
  assert.equal(harness.location.search, '?tier=4&order=desc');
  const reopened = loadPage({ ...fixture(), search: '?tier=2&errors=1&usage=1' });
  await flush();
  assert.deepEqual(Object.fromEntries(reopened.page.filters()), { tier: '2', order: 'asc', errors: '0' },
    'legacy URL overrides are no longer applied by the browser');

  // Escape closes the popover and returns focus to the button.
  let focused = false;
  toggle.focus = () => { focused = true; };
  harness.document.dispatch('keydown', { key: 'Escape' });
  assert.equal(panel.hidden, true, 'Escape closes the popover');
  assert.equal(toggle.attributes['aria-expanded'], 'false');
  assert.equal(focused, true, 'focus returns to the View button');

  // A press outside the view cluster closes it; a press inside keeps it open.
  // (The stub DOM has no HTML tree, so an inside press uses a node parented in the panel.)
  const insideControl = makeNode('select');
  panel.append(insideControl);
  toggle.dispatch('click');
  harness.document.dispatch('pointerdown', { target: makeNode('outside') });
  assert.equal(panel.hidden, true, 'a click outside closes the popover');
  toggle.dispatch('click');
  harness.document.dispatch('pointerdown', { target: insideControl });
  assert.equal(panel.hidden, false, 'interacting with the controls keeps the popover open');

  // The exported helper closes with focus restored, too.
  harness.page.setViewPanel(false, true);
  assert.equal(panel.hidden, true);
});
// @relation(RF-SWT-NOC-025, RF-SYST-041, scope=range_end)

// @relation(RF-SWT-NOC-025, RF-SYST-041, scope=range_start, role=Test)
test('detail toolbar moves from compact View to inline filters without reloading', async () => {
  const harness = detailHarness({ title: 'Chat' }, null, 'idle');
  await flush();
  const node = id => harness.document.getElementById(id);
  const toolbar = node('session-toolbar'), view = node('session-view-panel'), viewToggle = node('session-view-toggle');
  const tier = node('session-tier'), branch = node('branch-tip'), draft = node('followup-prompt');
  view.append(tier, branch);
  tier.focus = () => { harness.document.activeElement = tier; };
  const reads = harness.reads.length;
  draft.value = 'Keep the draft';
  tier.value = '3';
  branch.value = '2';

  assert.equal(toolbar.dataset.layout, 'compact');
  assert.equal(view.hidden, true);
  viewToggle.dispatch('click');
  assert.equal(view.hidden, false);
  harness.document.activeElement = viewToggle;
  harness.wideToolbar.resize(true);
  assert.equal(toolbar.dataset.layout, 'wide');
  assert.equal(harness.document.activeElement, tier, 'the retiring View button hands focus to an inline control');
  assert.equal(viewToggle.hidden, true);
  assert.equal(view.hidden, false, 'tier, order and any available branch are inline in wide mode');
  harness.document.dispatch('keydown', { key: 'Escape' });
  assert.equal(view.hidden, false, 'Escape does not hide the inline controls');
  harness.document.activeElement = branch;
  harness.wideToolbar.resize(false);
  assert.equal(view.hidden, false, 'compact View stays open if a focused setting needs it');
  assert.equal(harness.document.activeElement, branch);
  assert.equal(tier.value, '3');
  assert.equal(branch.value, '2');
  assert.equal(draft.value, 'Keep the draft');
  assert.equal(harness.reads.length, reads, 'responsive state alone does not fetch a transcript');
  harness.document.dispatch('focusin', { target: draft });
  assert.equal(view.hidden, true, 'moving focus outside dismisses the panel');
});

test('the toolbar measures itself into the reserved page height', async () => {
  const harness = detailHarness({ title: 'Chat' }, null);
  await flush();
  const properties = harness.document.documentElement.style.properties;
  assert.equal(properties.get('--session-toolbar-height'), '10px', 'the initial measure reserves the bar height');
  // A resize (or any reflow the ResizeObserver reports) re-measures.
  const toolbarNode = harness.nodesById.get('session-toolbar');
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
// @relation(RF-SWT-NOC-025, RF-SYST-041, scope=range_end)

// @relation(RF-SWT-NOC-025, RF-SYST-041, scope=range_start, role=Test)
test('the toolbar markup is the single home of the moved controls', () => {
  const html = source('session-detail.html');
  const occurrences = pattern => (html.match(pattern) ?? []).length;
  // Every relocated control appears exactly once in the page.
  for (const id of ['session-tier', 'session-order', 'branch-tip', 'branch-control',
    'tier-guide', 'session-followup', 'followup-prompt', 'followup-send', 'followup-status',
    'session-steer', 'steer-instruction', 'steer-send', 'steer-status']) {
    assert.equal(occurrences(new RegExp(`id="${id}"`, 'g')), 1, `#${id} occurs exactly once`);
  }
  // The composer limits and the collapsed popover state are markup facts.
  assert.match(html, /id="followup-prompt"[^>]*maxlength="65536"/);
  assert.match(html, /id="steer-instruction"[^>]*maxlength="4096"/);
  assert.doesNotMatch(html, /id="session-(?:errors|usage)"/);
  assert.match(html, /id="session-outcome"[^>]*role="status"/);
  assert.equal(occurrences(/class="transcript-controls"/g), 0, 'the old transcript-controls section is gone');
  assert.equal(occurrences(/id="session-toolbar"/g), 1, 'the toolbar is one region');
  // The popover is wired for assistive technology and starts collapsed.
  assert.match(html, /id="session-view-toggle"[^>]*aria-expanded="false"[^>]*aria-controls="session-view-panel"/);
  assert.match(html, /id="session-view-panel"[^>]*aria-label="View settings"[^>]*hidden/);
  assert.match(html, /<label for="session-tier" class="visually-hidden">Detail tier<\/label>/);
  assert.match(html, /<label for="session-order" class="visually-hidden">Order<\/label>/);
  assert.doesNotMatch(html, /id="session-advanced-(?:toggle|panel)"/);
  // The composer forms and the view controls live inside the toolbar element,
  // and every relocated view control lives inside the popover panel.
  const toolbarEnd = html.lastIndexOf('</div>') + 6;
  const toolbar = html.slice(html.indexOf('<div id="session-toolbar"'), toolbarEnd);
  for (const marker of ['id="session-followup"', 'id="session-steer"', 'id="session-tier"', 'id="session-order"',
    'id="branch-tip"', 'id="tier-guide"']) {
    assert.ok(toolbar.includes(marker), `${marker} is inside the toolbar`);
  }
  // The view cluster is the toolbar's last cluster, so the panel runs to the
  // toolbar's own closing tag. Both message boxes close before that cluster
  // opens, which is what keeps them out of the popover slice below. (The slice
  // ends on a tag rather than on a traceability marker so that this test file
  // never spells marker syntax out loud for the StrictDoc scanner.)
  const panelStart = html.indexOf('<div id="session-view-panel"');
  assert.ok(html.lastIndexOf('</form>') < html.indexOf('<div class="detail-view">'),
    'the composer forms close before the view cluster opens');
  const panel = html.slice(panelStart, toolbarEnd);
  for (const marker of ['id="session-tier"', 'id="session-order"', 'id="branch-tip"', 'id="branch-control"',
    'id="tier-guide"']) {
    assert.ok(panel.includes(marker), `${marker} is inside the view popover`);
  }
  // The composer forms sit in the toolbar but outside the view popover.
  for (const marker of ['id="session-followup"', 'id="session-steer"']) {
    assert.ok(!panel.includes(marker), `${marker} is not a view setting`);
  }
  // The page keeps the information the toolbar does not own.
  for (const id of ['session-header', 'session-statistics', 'session-entries', 'session-live-entries',
    'session-more', 'session-new', 'detail-mark-read', 'detail-refresh']) {
    assert.ok(html.includes(`id="${id}"`), `#${id} stays on the page`);
  }
});
// @relation(RF-SWT-NOC-025, RF-SYST-041, scope=range_end)
