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
      return this.children.includes(candidate) || this.children.some(child => child.contains?.(candidate));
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
function loadPage({ fetchImpl }) {
  const nodesById = new Map();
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
    addEventListener() {},
  };
  const location = { pathname: `/sessions/${key}`, search: '' };
  const streams = [];
  class StubEventSource {
    constructor(url) { this.url = url; this.readyState = 0; streams.push(this); }
    addEventListener() {}
    close() { this.readyState = 2; }
  }
  class StubResizeObserver { observe() {} unobserve() {} }
  const format = value => value == null ? '' : String(value);
  // Locale-independent formatters keep the assertions deterministic.
  const stubIntl = {
    NumberFormat: class { format = format; },
    DateTimeFormat: class { format = value => String(value); },
  };
  const sandbox = {
    document, location,
    history: { state: null, replaceState(_state, _title, url) { location.pathname = url.split('?')[0]; location.search = url.slice(url.indexOf('?')); } },
    window: { addEventListener() {}, getSelection: () => ({ isCollapsed: true }), scrollBy() {} },
    innerHeight: 800,
    EventSource: StubEventSource,
    ResizeObserver: StubResizeObserver,
    Option: function (text, value) { this.textContent = String(text); this.value = String(value); },
    Intl: stubIntl,
    console,
    URL, URLSearchParams, AbortController, AbortSignal,
    setInterval: () => 0, clearInterval: () => {}, queueMicrotask,
    fetch: fetchImpl,
  };
  const context = vm.createContext(sandbox);
  const page = source('session-ui.js') + '\n' + source('session-detail.js') + `
;globalThis.__page = {
  cacheMissNotice, usageStrip, usageView, pageView, entryView, delegationPanel, delegationCards,
  updateDelegations, replaceCards, show, updateLive, element,
};`;
  vm.runInContext(page, context, { filename: 'session-detail-page.js' });
  return { context, page: context.__page, nodesById, streams };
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

test('the child transcript panel loads once and follows live revision changes with after cursors', async () => {
  const replies = [
    childPage([entry(1)], { cursor: 'cursor-1' }),
    childPage([entry(2)], { cursor: 'cursor-2' }),
  ];
  const f = fixture({ childReplies: replies });
  const harness = loadPage(f);
  await flush();

  // The startup page rendered the delegation panel and loaded the child's first page.
  const item = harness.nodesById.get('session-entries').children.find(node => node.dataset.delegation === 'agent-002');
  assert.ok(item, 'the root transcript renders the delegation card');
  const panel = harness.page.delegationCards.get(item);
  const timeline = walk(item).find(node => node.className === 'transcript-timeline transcript-child-timeline');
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
});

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
  const panel = harness.page.delegationCards.get(item);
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
