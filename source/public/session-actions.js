// The sessions page's request-row join. The SSE queue/snapshot payload is slim
// ({ id, title, rootAgent, priority, status, runId, cancelRequested }) and
// carries no capability flags, so the rich rows come from the /api/requests
// projection the Goal Desk already fetches every five seconds: desk.js publishes
// what its mandatory refresh fetched, the SSE stream keeps membership honest
// between polls, and the session list renders one row per active managed run.
// This module performs no fetches of its own — zero new HTTP calls.
//
// Top-level bindings rather than a block: session-list.js and sessions.js read
// the join while rendering, and desk.js publishes into it. Block-scoping would
// hide the join from its consumers.

// @relation(RF-SW-FLOOR-064, RF-SW-NOC-024, scope=range_start, role=Implementation)
// requestId → the full /api/requests row. rowsKnown is false until the first
// successful refresh, so the list can tell "no active goals" from "unknown".
const requestRows = new Map();
let rowsKnown = false, deskBusy = false;
// @relation(RF-SW-FLOOR-064, scope=range_start, role=Implementation)
// The stream's own statement of the mutable fields and of membership, pinned
// between queue frames. A stale HTTP publish — a response that was already in
// flight when a newer queue frame arrived — must not roll the join back: the
// pinned fields win over the snapshot, and ids the stream settled stay out
// until the next frame speaks. FLOOR serves both projections from one store
// and the fields only move forward, so the pin can never outrun the truth.
let streamStatement = null;
let streamOmitted = new Set();
// @relation(RF-SW-FLOOR-064, scope=range_end)
// Request ids with a cancel command in flight: the window between the click and
// the next stream tick, when FLOOR may not yet report cancelRequested.
const cancelInFlight = new Set();
const requestRowsKnown = () => rowsKnown;
const requestRowsBusy = () => deskBusy;
// The joined /api/requests row for a managed run's request, when FLOOR still
// reports it active. Child sessions and Pi sessions have none; a settled
// request leaves the map, so its row loses its actions within one stream tick.
const runRequestRow = item => isRootSession(item) && item.managed?.requestId
  ? requestRows.get(item.managed.requestId) : undefined;

// A cancel stays disabled from the click until FLOOR confirms it — the row
// gone from the projection, or cancelRequested set — so the post-acceptance
// window before the next stream tick cannot offer Cancel a second time.
const pruneCancelInFlight = () => {
  for (const id of [...cancelInFlight]) {
    const row = requestRows.get(id);
    if (!row || row.cancelRequested) cancelInFlight.delete(id);
  }
};

window.addEventListener('refainery-request-rows', event => {
  const rows = event.detail?.rows;
  if (!Array.isArray(rows)) { rowsKnown = false; renderList(); return; }
  // @relation(RF-SW-FLOOR-064, scope=range_start, role=Implementation)
  // A stale publish must not replace a newer queue event: the pinned stream
  // fields win over the snapshot's, and ids the stream settled stay out.
  const fresh = new Map();
  for (const row of rows) {
    if (streamOmitted.has(row.id)) continue;
    const stated = streamStatement?.get(row.id);
    fresh.set(row.id, stated ? { ...row, ...stated } : row);
  }
  for (const [id, stated] of streamStatement ?? []) {
    if (!fresh.has(id) && !streamOmitted.has(id)) {
      fresh.set(id, { ...(requestRows.get(id) ?? {}), ...stated });
    }
  }
  // @relation(RF-SW-FLOOR-064, scope=range_end)
  requestRows.clear();
  for (const [id, row] of fresh) requestRows.set(id, row);
  rowsKnown = true;
  pruneCancelInFlight();
  renderList();
});

// The slim stream rows are FLOOR's own statement of which requests are still
// active: merge their cancelRequested/status in, and drop ids the array omits,
// so a cancelled or settled job loses its Cancel button within one stream tick
// rather than one poll.
window.addEventListener('refainery-queue', event => {
  const rows = Array.isArray(event.detail) ? event.detail : [];
  const seen = new Set();
  const statement = new Map();
  for (const row of rows) {
    seen.add(row.id);
    statement.set(row.id, { status: row.status, cancelRequested: row.cancelRequested });
    const current = requestRows.get(row.id);
    requestRows.set(row.id, { ...current, ...row });
  }
  // @relation(RF-SW-FLOOR-064, scope=range_start, role=Implementation)
  const omitted = [...requestRows.keys()].filter(id => !seen.has(id));
  for (const id of requestRows.keys()) if (!seen.has(id)) requestRows.delete(id);
  streamStatement = statement;
  streamOmitted = new Set(omitted);
  // @relation(RF-SW-FLOOR-064, scope=range_end)
  pruneCancelInFlight();
  renderList();
});

// No-baseline recovery: the rows are stale until the desk's next successful
// refresh, so the list renders its action buttons disabled instead of guessing.
window.addEventListener('refainery-queue-fallback', () => { rowsKnown = false; renderList(); });

// The run rows disable their actions exactly when the desk does: a command is
// in flight or its outcome is unknown. Session changes need no listener here —
// applySessions renders the list directly — so the join only re-renders for
// changes to the request rows themselves.
window.addEventListener('refainery-desk-busy', event => {
  const busy = !!event.detail;
  if (busy === deskBusy) return;
  deskBusy = busy;
  renderList();
});

// A run FLOOR reports active but whose root session is absent from the session
// list still renders — the retired active-goals strip covered exactly this gap,
// and the run row now owns it. The synthesized item feeds the ordinary render
// path; once the real session appears it replaces the phantom and gains its
// link. A settled request is skipped: FLOOR returns only active requests, and a
// stale row must not keep a dead run on the page.
function phantomRunItems() {
  const covered = new Set(sessions.map(item => item.managed?.requestId));
  return [...requestRows.values()]
    .filter(row => !covered.has(row.id) && !terminalStatus(row.status))
    // @relation(RF-SW-NOC-026, scope=line, role=Implementation)
    // A phantom is by definition the newest submission — its session has not
    // even appeared yet — so it carries now as its ordering stamp until the
    // real row's receivedAt takes over.
    .map(row => ({ key: `request:${row.id}`, title: row.title, modified: Date.now(),
      managed: { requestId: row.id, runId: row.runId, agentId: rootAgentId, isRoot: true },
      job: { status: row.status, cancelRequested: row.cancelRequested, rootAgent: row.root, priority: row.priority } }));
}
// @relation(RF-SW-FLOOR-064, RF-SW-NOC-024, scope=range_end)

// The row's Wrap up and Cancel ask the desk to run the command; the confirm,
// the retry-safe operation identifier, the routes and the feedback ordering all
// stay in desk.js, which owns the command machine.
function dispatchDeskCommand(type, requestId) {
  const busyBefore = deskBusy;
  window.dispatchEvent(new CustomEvent('refainery-desk-command', { detail: { type, id: requestId } }));
  // A declined confirmation never starts the command; an accepted one locks the
  // desk within this same synchronous dispatch, so this is the one moment a
  // per-request cancel intent can be recorded before FLOOR reports it.
  if (type === 'cancel' && deskBusy && !busyBefore) cancelInFlight.add(requestId);
}
