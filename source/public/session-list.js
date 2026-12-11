// @relation(RF-SW-FLOOR-085, scope=range_start, role=Implementation)
// @relation(RF-SW-NOC-026, scope=range_start, role=Implementation)
// The default managed timeline uses the request's receivedAt, the transcript's
// first activity once the request record is gone, then the file mtime. Runs
// don't move on each tool call unless the operator chooses a recency sort.
const submittedAt = item => Date.parse(item.job?.receivedAt ?? '') ||
  (item.digest?.firstActivity ? Date.parse(item.digest.firstActivity) : 0) || item.modified || 0;
// @relation(RF-SW-NOC-026, scope=range_end)

function filterSessionUnits(sessions, scope, query, unreadOnly, sort = scope === 'managed' ? 'submitted' : 'updated') {
  const matches = item => (!unreadOnly || item.unread) && sessionSearchable(item, query);
  const units = runUnits(sessions).flatMap(unit => {
    if ((scope === 'managed' && !unit.item.managed) || (scope === 'pi' && unit.item.managed)) return [];
    const children = unit.children.filter(matches);
    if (!matches(unit.item) && !children.length) return [];
    // @relation(RF-SW-NOC-024, scope=range_start, role=Implementation)
    // The disclosure controls only the ledger, independently of transcript filters.
    const hasDetail = hasRunDetail(unit.item);
    return [{ ...unit, children, hasDetail, open: hasDetail && expandedRuns.has(unit.id) }];
  });
  // @relation(RF-SW-NOC-026, scope=line, role=Implementation)
  if (sort === 'submitted') return units.sort((a, b) => submittedAt(b.item) - submittedAt(a.item) || a.id.localeCompare(b.id));
  if (sort === 'updated-asc') return units.sort((a, b) => a.modified - b.modified || a.id.localeCompare(b.id));
  return units; // runUnits already orders by most recently updated.
  // @relation(RF-SW-NOC-026, scope=end)
}
// @relation(RF-SW-NOC-024, scope=range_end)

// @relation(RF-SW-NOC-024, scope=range_start, role=Implementation)
// A run's joined /api/requests row when it carries expandable detail — a budget
// line, a recovery note or a steering delivery. Search does not index the ledger.
const hasRunDetail = item => {
  const row = runRequestRow(item);
  return !!row && !!(boundText(row) || recoveryText(row) || row.steering?.length);
};

// The run row's expandable detail: recovery notes first, then the steering
// ledger, above the spawned transcripts. Everything unbounded lives here, behind
// the run's one disclosure, so the row face keeps exactly one status statement
// and the unbounded ledger cannot stretch the managed list.
function runDetailNode(item, row) {
  const detail = element('section', null, 'session-run-detail');
  detail.setAttribute('role', 'group');
  detail.setAttribute('aria-label', 'Run detail');
  const recovery = recoveryText(row);
  if (recovery) detail.append(element('p', recovery, 'session-detail-line'));
  if (row.steering?.length) {
    const ledger = element('div', null, 'session-detail-line');
    deliveries(ledger, row.steering);
    detail.append(ledger);
  }
  return detail;
}
// @relation(RF-SW-NOC-024, scope=range_end)

const day = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const datedDay = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
const updatedAt = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
function shortTime(value, showClock = false) {
  const time = modifiedTime(value);
  if (time.dateTime) {
    const date = new Date(value);
    time.title = time.textContent;
    time.textContent = (showClock ? updatedAt : date.getFullYear() === new Date().getFullYear() ? day : datedDay).format(date);
  }
  return time;
}

// The intake select's own words for the priority a run was submitted with.
const priorityLabels = { 'user-initiated': 'Normal', 'user-interactive': 'Interactive', background: 'Background' };

function runProgress(run) {
  if (!run?.spawned) return '';
  return [`${run.done}/${run.spawned} completed`,
    ...['active', 'failed', 'blocked', 'interrupted', 'skipped'].filter(state => run[state]).map(state => `${run[state]} ${state}`)].join(' · ');
}

function listControl(text, className, action) {
  const button = element('button', text, `btn btn-sm ${className}`);
  button.type = 'button';
  button.dataset.action = action;
  return button;
}

function previewLine(label, text) {
  const preview = element('p', null, 'session-preview');
  preview.append(element('strong', `${label}: `), document.createTextNode(text));
  return preview;
}

// @relation(RF-SW-NOC-026, scope=range_start, role=Implementation)
function briefCard(kind, label, content) {
  const card = element('div', null, `session-brief-card session-${kind}`);
  card.append(element('p', label, 'session-kicker'), element('p', content, 'session-brief-text'));
  return card;
}

function runtimeLabel(digest) {
  const span = Date.parse(digest.lastActivity ?? '') - Date.parse(digest.firstActivity ?? '');
  const duration = Number.isFinite(span) ? formatDuration(span) || (span === 0 ? '0s' : '<1s') : '—';
  const runtime = element('span', 'Runtime ', 'session-runtime');
  runtime.append(element('strong', duration));
  runtime.title = 'Time from first to last recorded activity';
  return runtime;
}
// @relation(RF-SW-NOC-026, scope=range_end)

// @relation(RF-SW-FLOOR-061, RF-SW-FLOOR-064, scope=range_start, role=Implementation)
function sessionRow(item, { headingLevel, id, open, hasDetail, showKind } = {}, markSession) {
  const run = isRootSession(item), child = isChildSession(item);
  const status = run ? runStatus(item) : item.managed?.status;
  const statusView = status || (run && item.job?.cancelRequested) ? runStatusView(status, run && item.job?.cancelRequested) : null;
  // @relation(RF-SW-NOC-026, scope=line, role=Implementation)
  // The left rail: one status-colored edge on every managed row, so a scan
  // down the timeline answers "what is alive" without reading a single badge.
  const row = element('article', null, `session-row ${run ? 'session-row--managed session-row--run'
    : child ? 'session-row--managed session-row--child' : 'session-row--pi'}`);
  if (statusView) row.className += ` session-rail session-rail-${statusView.tone}${statusView.live ? ' session-rail-live' : ''}`;
  if (child) row.style.setProperty('--session-depth', Math.min(item.managed.depth ?? 1, 4));
  row.dataset.key = item.key;
  const headingText = run ? item.managed.run?.objective || item.title
    : child ? item.managed.title || item.title
    : (item.hasCustomTitle ? item.title : item.promptPreview || item.title);
  const header = element('div', null, 'session-card-header');
  const heading = element(`h${headingLevel ?? 3}`, null, 'session-card-heading');
  // @relation(RF-SW-FLOOR-064, scope=line, role=Implementation)
  // A synthesized run row has no session to link to yet: FLOOR reports the
  // request active but the root session has not appeared in the list. The link
  // appears with the session itself.
  let link;
  if (sessionKeyPattern.test(item.key)) {
    link = element('a', headingText, `session-link${run ? '' : ' stretched-link'}`);
    link.href = sessionURL(item.key);
  } else link = element('strong', headingText);
  heading.append(link);
  const digest = (run || child) && item.digest;
  const agentType = item.managed?.kind || (run && (item.managed.run?.agent || item.job?.rootAgent));
  if (statusView || digest || agentType) {
    const statusLine = element('div', null, 'session-card-state');
    // @relation(RF-SW-NOC-024, scope=line, role=Implementation)
    if (statusView) statusLine.append(element('span', statusView.label,
      `badge session-status session-status-${statusView.tone}${statusView.live ? ' session-status-live' : ''}`));
    if (digest) statusLine.append(runtimeLabel(digest));
    if (agentType) statusLine.append(element('span', agentType, 'session-agent-type'));
    header.append(statusLine);
  }
  header.append(heading);
  // @relation(RF-SW-FLOOR-063, scope=line, role=Implementation)
  if (item.unread) {
    const unread = element('span', null, 'session-unread');
    unread.title = 'Unread';
    unread.append(element('span', 'Unread', 'visually-hidden'));
    header.append(unread);
  }
  // @relation(RF-SW-NOC-026, scope=range_start, role=Implementation)
  if (run && showKind) header.append(element('div', 'Managed run', 'session-metadata session-card-context'));
  row.append(header);
  if (run || child) {
    if (item.managed.report) row.append(briefCard('outcome', 'Final report', item.managed.report));
    else if (item.lastAnswer) row.append(briefCard('update', 'Latest update', item.lastAnswer));
  } else {
    if (item.promptPreview && headingText !== item.promptPreview) row.append(previewLine('Prompt', item.promptPreview));
    if (item.answerPreview) row.append(previewLine('Latest answer', item.answerPreview));
  }
  // @relation(RF-SW-NOC-026, scope=range_end)

  const footer = element('div', null, 'session-card-footer');
  const metadata = element('div', null, 'session-metadata');
  // @relation(RF-SW-NOC-026, scope=range_start, role=Implementation)
  const updated = shortTime(item.modified, !!item.managed);
  if (run || child) {
    if (item.modified && updated.dateTime) {
      const stamp = element('span', 'Updated ');
      stamp.append(updated);
      metadata.append(stamp);
    }
    const submitted = Date.parse(item.job?.receivedAt ?? '');
    if (run && Number.isFinite(submitted)) {
      const date = element('span', 'Submitted ');
      date.append(shortTime(submitted));
      metadata.append(date);
    }
  } else metadata.append(updated);
  // @relation(RF-SW-NOC-026, scope=range_end)
  // @relation(RF-SW-NOC-024, scope=range_start, role=Implementation)
  // The one bounded exception on the row face: the current budget line, using
  // the shared boundText wording. An unbound job shows nothing.
  const joined = runRequestRow(item);
  const budget = joined && boundText(joined);
  if (budget) {
    const budgetNode = element('span', budget, 'session-budget');
    budgetNode.dataset.bound = item.managed.requestId;
    metadata.append(budgetNode);
  }
  // @relation(RF-SW-NOC-024, scope=range_end)

  // @relation(RF-SW-FLOOR-064, scope=line, role=Implementation)
  // The active run's priority, in the intake select's own words: the retired
  // strip carried it, and the row now owns it.
  if (run && item.job?.priority && !terminalStatus(status)) metadata.append(element('span', priorityLabels[item.job.priority] ?? item.job.priority));
  footer.append(metadata);
  const actions = element('div', null, 'session-actions');
  // @relation(RF-SW-NOC-023, RF-SW-NOC-024, scope=range_start, role=Implementation)
  // @relation(RF-SW-NOC-026, scope=line, role=Implementation)
  // The ledger disclosure is independent of the subagent pull tab.
  if (hasDetail) {
    const toggle = listControl(open ? 'Hide run detail' : 'Show run detail', 'btn-outline-secondary', 'detail');
    toggle.setAttribute('aria-expanded', String(open));
    toggle.addEventListener('click', () => {
      open ? expandedRuns.delete(id) : expandedRuns.add(id);
      renderList();
    });
    actions.append(toggle);
  }
  // @relation(RF-SW-NOC-026, scope=end)
  // @relation(RF-SW-NOC-023, RF-SW-NOC-024, scope=range_end)
  // @relation(RF-SW-NOC-024, scope=range_start, role=Implementation)
  // The active run's own Wrap up and Cancel — the page's only statement of an
  // active run (RF-SW-FLOOR-064). Wrap up rides the projection's canWrapUp;
  // Cancel rides the request's own non-terminal status — FLOOR serves no
  // cancellation-capability flag, and this adds none — and disables while the
  // command is pending, cancellation is already requested, or the desk's command
  // outcome is unknown (RF-SW-FLOOR-065). Both confirm before sending; the
  // confirmations live in desk.js's command listener, with the routes, the
  // retry-safe operation identifier and the feedback ordering unchanged.
  if (run && item.managed?.requestId && !terminalStatus(status)) {
    const requestId = item.managed.requestId;
    const title = item.managed.run?.objective || item.title;
    const degraded = !requestRowsKnown();
    const wrapUp = (degraded || joined?.canWrapUp) && listControl('Wrap up', 'btn-outline-warning', 'wrap-up');
    const cancel = (degraded || (joined && !terminalStatus(joined.status))) && listControl('Cancel', 'btn-outline-danger', 'cancel');
    for (const button of [wrapUp, cancel]) if (button) {
      button.dataset.request = requestId;
      button.setAttribute('aria-label', `${button.textContent}: ${title}`);
      button.disabled = requestRowsBusy() || !requestRowsKnown() || !!joined?.cancelRequested || cancelInFlight.has(requestId);
      if (!requestRowsKnown()) button.title = 'FLOOR request state is unavailable';
      button.addEventListener('click', () => dispatchDeskCommand(button.dataset.action, requestId));
      actions.append(button);
    }
  }
  // @relation(RF-SW-NOC-024, scope=range_end)
  // @relation(RF-SW-FLOOR-063, scope=range_start, role=Implementation)
  if (item.unread && !child) {
    const mark = listControl('Mark read', 'btn-outline-secondary', 'read');
    mark.setAttribute('aria-label', `Mark ${item.title} as read`);
    mark.addEventListener('click', () => markSession(item, mark));
    actions.append(mark);
  }
  // @relation(RF-SW-FLOOR-063, scope=range_end)
  if (actions.childElementCount) footer.append(actions);
  if (metadata.childElementCount || actions.childElementCount) row.append(footer);
  return row;
}
// @relation(RF-SW-FLOOR-061, RF-SW-FLOOR-064, scope=range_end)

// @relation(RF-SW-NOC-026, scope=range_start, role=Implementation)
function createSessionUnit() {
  const node = element('div', null, 'session-run');
  const main = element('div', null, 'session-run-main');
  // @relation(RF-SW-NOC-026, scope=line, role=Implementation)
  // The subagent drawer: one pull tab under the run card naming the count, with
  // an arrow that flips when the transcripts open. Collapsed by default.
  const drawer = element('button', null, 'session-subagent-drawer');
  drawer.type = 'button';
  drawer.dataset.action = 'children';
  const arrow = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  arrow.setAttribute('viewBox', '0 0 16 16');
  arrow.setAttribute('width', '12');
  arrow.setAttribute('height', '12');
  arrow.setAttribute('aria-hidden', 'true');
  arrow.setAttribute('class', 'session-drawer-arrow');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', 'M1.6 5.2 8 11.6l6.4-6.4');
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '2');
  path.setAttribute('stroke-linecap', 'round');
  arrow.append(path);
  const label = element('span', '', 'session-drawer-label');
  drawer.append(label, arrow);
  const team = element('div', null, 'session-children');
  team.setAttribute('role', 'group');
  team.setAttribute('aria-label', 'Spawned agent transcripts');
  team.hidden = true;
  drawer.addEventListener('click', () => {
    expandedSubagents.has(drawer.dataset.run)
      ? expandedSubagents.delete(drawer.dataset.run)
      : expandedSubagents.add(drawer.dataset.run);
    renderList();
  });
  main.append(drawer);
  node.append(main, team);
  return { node, main, drawer, label, team, children: new Map() };
}

function updateSessionUnit(state, unit, locked, markSession) {
  const { item, open: ledgerOpen, showKind } = unit;
  const joined = runRequestRow(item), previous = state.rendered;
  // The snapshot reconciler preserves unchanged session objects. Compare only
  // the live request join by value instead of retaining a JSON copy of every row.
  if (!previous || previous.item !== item || previous.ledgerOpen !== ledgerOpen ||
      previous.locked !== locked || previous.showKind !== showKind ||
      (previous.joined !== joined && JSON.stringify(previous.joined) !== JSON.stringify(joined))) {
    state.rendered = { item, ledgerOpen, locked, showKind, joined };
    state.card?.remove();
    state.card = sessionRow(item, unit, markSession);
    // Leave the tab in place so refreshing the parent card doesn't steal focus.
    state.main.insertBefore(state.card, state.drawer);
    state.detail?.remove();
    // @relation(RF-SW-NOC-024, scope=line, role=Implementation)
    state.detail = ledgerOpen ? runDetailNode(item, joined) : null;
    if (state.detail) state.main.append(state.detail);
  }
  // @relation(RF-SW-NOC-026, scope=line, role=Implementation)
  const open = expandedSubagents.has(unit.id);
  state.drawer.hidden = !unit.children.length;
  state.drawer.dataset.run = unit.id;
  const progress = runProgress(unit.item.managed?.run);
  const label = progress
    ? `${unit.children.length} ${unit.children.length === 1 ? 'subagent' : 'subagents'} · ${progress}`
    : `${unit.children.length} ${unit.children.length === 1 ? 'subagent' : 'subagents'}`;
  if (state.label.textContent !== label) state.label.textContent = label;
  state.drawer.setAttribute('aria-expanded', String(open));
  state.drawer.setAttribute('aria-label', `${open ? 'Hide' : 'Show'} ${label}`);
  state.team.hidden = !unit.children.length || !open;
  if (state.team.hidden) {
    // The list already holds the underlying session data; collapsed DOM is not
    // a second cache. Rebuild it only if the operator opens the tab again.
    if (state.children.size) {
      state.team.replaceChildren();
      state.children.clear();
    }
    return;
  }
  const present = new Set(unit.children.map(child => child.key));
  for (const [key, row] of state.children) if (!present.has(key)) {
    row.node.remove();
    state.children.delete(key);
  }
  // applySessions preserves item identity on no-op stream updates. Reconcile
  // child cards separately so one agent's write doesn't rebuild its siblings.
  let next = state.team.firstElementChild;
  for (const child of unit.children) {
    let row = state.children.get(child.key);
    if (row?.item !== child) {
      if (row && row.node === next) next = next.nextElementSibling;
      row?.node.remove();
      row = { item: child, node: sessionRow(child, { headingLevel: unit.headingLevel + 1 }, markSession) };
      state.children.set(child.key, row);
    }
    if (row.node !== next) state.team.insertBefore(row.node, next);
    next = row.node.nextElementSibling;
  }
}
// @relation(RF-SW-NOC-026, scope=range_end)
// @relation(RF-SW-FLOOR-085, scope=range_end)
