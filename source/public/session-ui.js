const byId = id => document.getElementById(id);
const sessionKeyPattern = /^[a-f0-9]{64}$/;
const sessionURL = key => `/sessions/${key}`;

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function displayDate(value) {
  const date = new Date(value);
  return value != null && Number.isFinite(date.getTime()) ? date.toLocaleString() : '';
}

function sessionBadge(managed) {
  return element('span', managed ? 'Managed' : 'Pi', `badge session-kind${managed ? ' session-kind-managed' : ''}`);
}

// @relation(RF-SW-FLOOR-085, scope=range_start, role=Implementation)
const rootAgentId = 'agent-001';
const statusLabels = { staged: 'Staged', ready: 'Queued', queued: 'Queued', starting: 'Starting', running: 'Running',
  waiting: 'Waiting on subagents', complete: 'Completed', completed: 'Completed', failed: 'Failed', blocked: 'Blocked',
  cancelled: 'Cancelled', interrupted: 'Interrupted' };
const statusLabel = status => statusLabels[status] ?? String(status).replace(/[-_]/g, ' ');
const isDoneStatus = status => status === 'complete' || status === 'completed';
const isActiveStatus = status => status === 'running' || status === 'starting' || status === 'waiting';
const isBadStatus = status => ['failed', 'blocked', 'cancelled', 'interrupted'].includes(status);
const terminalStatus = status => isDoneStatus(status) || isBadStatus(status);

// @relation(RF-SW-NOC-024, scope=range_start, role=Implementation)
// One statement of a run's status for every surface: the Cancelling override for
// a cancellation-requested run, the badge tone and the live pulse all come from
// here, so the session list cannot drift from the status vocabulary.
function runStatusView(status, cancelRequested) {
  const cancelling = !!cancelRequested && !terminalStatus(status);
  return { cancelling, label: cancelling ? 'Cancelling' : statusLabel(status),
    tone: cancelling ? 'waiting' : status, live: isActiveStatus(status) && !cancelling };
}
// @relation(RF-SW-NOC-024, scope=range_end)

// @relation(RF-SW-FLOOR-177, scope=range_start, role=Implementation)
// The time-bound budget wording shared by the Goal Desk toolbar and the active
// run rows: bound size, remaining budget, soft and hard Wrap up stages and the
// cancellation grace countdown, exactly as the active-request projection serves them.
const boundNames = { '2h': '2 hours', '4h': '4 hours', '8h': '8 hours', unbound: 'unbound' };
const remaining = ms => {
  if (!Number.isFinite(ms)) return '';
  const minutes = Math.ceil(ms / 60_000);
  return minutes >= 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m left` : `${minutes}m left`;
};
const boundText = row => {
  if (!row.timeBound) return '';
  if (row.timeBound === 'unbound') return 'unbound';
  const parts = [`${boundNames[row.timeBound] ?? row.timeBound} bound`];
  if (row.cancellationReason === 'time-bound') parts.push('cancelled after time bound');
  else if (row.timeBoundStage === 'grace') {
    parts.push('hard Wrap up');
    if (Number.isFinite(row.timeBoundCancelRemainingMs)) {
      parts.push(row.timeBoundCancelRemainingMs > 0
        ? `forced cancellation: ${remaining(row.timeBoundCancelRemainingMs)}` : 'forced cancellation due');
    }
  } else if (Number.isFinite(row.timeBoundRemainingMs)) {
    parts.push(remaining(row.timeBoundRemainingMs));
    if (row.timeBoundStage === 'warning') parts.push('soft Wrap up');
    else if (row.timeBoundTriggered) parts.push('expired; wrapping up'); // older FLOOR
  }
  return parts.join(' · ');
};
// @relation(RF-SW-FLOOR-177, scope=range_end)

const recoveryText = ({ status, piAbortRecovery: recovery }) => {
  if (recovery?.reason !== 'unexpected-pi-abort') return '';
  const agents = recovery.agents.join(', ');
  return status === 'interrupted' ? `Pi abort recovery did not complete (${agents}); see the transcript for last progress.`
    : `Recovering (${recovery.attempt}/${recovery.limit}) after an unexpected Pi abort (${agents}).`;
};

// One line per steering or Wrap up operation, shared by the desk's watched
// request and the run rows' expandable detail.
function deliveries(container, operations = []) {
  container.replaceChildren(...operations.map(operation => {
    const line = document.createElement('div');
    const title = document.createElement('strong');
    // @relation(RF-SW-FLOOR-177, scope=line, role=Implementation)
    title.textContent = `${operation.kind === 'wrap-up' ? 'Wrap up' : 'Steering'}${
      operation.trigger === 'time-bound' ? ' (time bound expired)' : ''}: `;
    // @relation(RF-SW-FLOOR-179, scope=line, role=Implementation)
    // A steer names the one agent it was addressed to; only wrap-up fans out.
    const target = agent => `${agent.title} (${agent.id}): ${agent.skipped && agent.state !== 'delivered'
      ? 'skipped before start' : agent.state.replaceAll('-', ' ')}`;
    line.append(title, operation.kind === 'steer'
      ? `to ${operation.targets.map(target).join(', ')}`
      : operation.targets.map(target).join(' · '));
    return line;
  }));
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 1000) return '';
  let rest = Math.floor(ms);
  const parts = [];
  for (const [size, name] of [[864e5, 'd'], [36e5, 'h'], [6e4, 'm'], [1e3, 's']]) {
    const n = Math.floor(rest / size);
    if (n) { parts.push(`${n}${name}`); rest -= n * size; }
    if (parts.length === 2) break;
  }
  return parts.join(' ');
}

const jobDuration = job => job && terminalStatus(job.status)
  ? formatDuration(Date.parse(job.updatedAt) - Date.parse(job.receivedAt)) : '';
const sessionSearchable = (item, query) => [item.title, item.cwd, item.promptPreview, item.answerPreview,
  item.managed?.run?.objective, item.managed?.title, item.managed?.report].join(' ').toLowerCase().includes(query);
const runStatus = item => item.job?.status ?? item.managed?.status;
const isRootSession = item => !!item.managed && (item.managed.isRoot ?? item.managed.agentId === rootAgentId);
const isChildSession = item => !!item.managed && !isRootSession(item);

// Managed sessions sharing a run form one unit: the orchestrator card owns the spawned
// transcripts as visual children. Children whose orchestrator row is absent stay flat.
const expandedRuns = new Set();
// @relation(RF-SW-NOC-026, scope=line, role=Implementation)
// Subagents start collapsed behind the run's count drawer; the drawer is per-run
// page state, not server state, and requests nothing when toggled.
const expandedSubagents = new Set();

function runUnits(items) {
  const flat = item => ({ id: `session:${item.key}`, item, children: [], modified: item.modified });
  const groupID = item => `run:${item.managed.runId}:${item.managed.requestId ?? ''}`;
  const units = [], orphans = [], roots = new Map();
  for (const item of items) {
    if (item.managed && isRootSession(item)) {
      const id = groupID(item);
      // Duplicate roots within one run are anomalies; the first keeps the card, extras stay flat.
      if (roots.has(id)) { units.push(flat(item)); continue; }
      const unit = { id, item, children: [], modified: item.modified };
      roots.set(id, unit);
      units.push(unit);
    } else if (isChildSession(item)) orphans.push(item);
    else units.push(flat(item));
  }
  for (const item of orphans) {
    const unit = roots.get(groupID(item));
    if (unit) unit.children.push(item);
    else units.push(flat(item));
  }
  for (const unit of units) {
    if (!unit.children.length) continue;
    unit.children.sort((a, b) => (a.managed.depth ?? 1) - (b.managed.depth ?? 1) ||
      a.managed.agentId.localeCompare(b.managed.agentId) || b.modified - a.modified);
    unit.modified = unit.children.reduce((latest, child) => Math.max(latest, child.modified), unit.modified);
  }
  return units.sort((a, b) => b.modified - a.modified || a.id.localeCompare(b.id));
}
// @relation(RF-SW-FLOOR-085, scope=range_end)

function modifiedTime(value) {
  const time = element('time', displayDate(value), 'text-body-secondary small');
  if (time.textContent) time.dateTime = new Date(value).toISOString();
  return time;
}

async function read(url, signal) {
  const response = await fetch(url, { signal });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Pi sessions are unavailable.');
  return data;
}

// @relation(RF-SW-FLOOR-027, scope=range_start, role=Implementation)
async function markRead(url) {
  const response = await fetch(url, { method: 'POST', headers: { 'X-Refainery-Request': 'read' } });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'Read state could not be saved.');
  return data;
}

const markSessionRead = key => markRead(`/api/pi-sessions/${key}/read`);
const markAllSessionsRead = () => markRead('/api/pi-sessions/read');
// @relation(RF-SW-FLOOR-027, scope=range_end)

// A fresh stream sends a baseline, so there is no need to buffer events while hidden.
// @relation(RF-SW-FLOOR-060, scope=range_start, role=Implementation)
function visibleSessionStream(url, baseline, handlers, fallback, { fallbackOnError = false } = {}) {
  let stream, timer, ready = false, away = false, frozen = false, recovering = false;
  const visible = () => !document.hidden && !away && !frozen;
  function sync() {
    if (!visible()) {
      stream?.close();
      stream = undefined;
      ready = recovering = false;
      clearInterval(timer);
      return;
    }
    if (stream) return;
    const current = stream = new EventSource(url);
    for (const [name, handler] of Object.entries(handlers)) current.addEventListener(name, event => {
      if (stream !== current || !visible()) return;
      if (name === baseline) { ready = true; recovering = false; }
      handler(JSON.parse(event.data));
    });
    current.onerror = () => {
      if (stream !== current || !visible()) return;
      ready = false;
      if (fallbackOnError && !recovering) {
        recovering = true;
        fallback();
      }
    };
    timer = setInterval(() => {
      if (!visible() || ready) return;
      recovering = true;
      fallback();
      // A 503 during an EventSource reconnect can permanently close it. Keep
      // trying for a fresh baseline, not just polling for the rest of the tab.
      if (current.readyState === EventSource.CLOSED && stream === current) {
        clearInterval(timer);
        stream = undefined;
        sync();
      }
    }, 5000);
  }
  document.addEventListener('visibilitychange', sync);
  document.addEventListener('freeze', () => { frozen = true; sync(); });
  document.addEventListener('resume', () => { frozen = false; sync(); });
  window.addEventListener('pagehide', () => { away = true; sync(); });
  window.addEventListener('pageshow', () => { away = false; sync(); });
  sync();
  return () => ready;
}

// @relation(RF-SW-FLOOR-060, scope=range_end)

const sessionToolbarWide = () => window.matchMedia('(min-width: 66rem)');

function dismissToolbarPopover(active, close) {
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !active()) return;
    event.preventDefault();
    close(true);
  });
  const dismissOutside = ({ target }) => {
    const popup = active();
    if (popup && !popup.panel.contains(target) && !popup.toggle.contains(target)) close(false);
  };
  document.addEventListener('pointerdown', dismissOutside);
  document.addEventListener('focusin', dismissOutside);
}

function reserveSessionToolbar(toolbar) {
  const measure = () => {
    document.documentElement.style.setProperty('--session-toolbar-height', `${toolbar.getBoundingClientRect().height}px`);
  };
  if (typeof ResizeObserver === 'function') new ResizeObserver(measure).observe(toolbar);
  window.addEventListener('resize', measure);
  measure();
}

function unreadBadge() {
  return element('span', 'Unread', 'badge session-unread');
}
