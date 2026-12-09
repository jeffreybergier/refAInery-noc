// @relation(RF-SW-FLOOR-085, scope=range_start, role=Implementation)
const runSections = ['Needs attention', 'In progress', 'Recent runs'];
const runSection = item => {
  const status = runStatus(item);
  if (['blocked', 'failed', 'interrupted'].includes(status)) return runSections[0];
  if (isActiveStatus(status) || ['queued', 'ready', 'staged'].includes(status)) return runSections[1];
  return runSections[2];
};

function filterSessionUnits(sessions, scope, query, unreadOnly) {
  const matches = item => (!unreadOnly || item.unread) && sessionSearchable(item, query);
  return runUnits(sessions).flatMap(unit => {
    if ((scope === 'managed' && !unit.item.managed) || (scope === 'pi' && unit.item.managed)) return [];
    const children = unit.children.filter(matches);
    if (!matches(unit.item) && !children.length) return [];
    const forcedOpen = !!(query || unreadOnly) && children.length > 0;
    // @relation(RF-SW-NOC-024, scope=range_start, role=Implementation)
    // A run opens for its transcripts or for its joined request detail, so the
    // two checks stay separate: a run with no child transcripts can still open
    // its detail, and only a transcript match can force a unit open (the search
    // index never covers budget or steering text, by design — widening it would
    // silently break the "matching transcripts shown" contract).
    const hasTranscripts = unit.children.length > 0;
    const hasDetail = hasRunDetail(unit.item);
    return [{ ...unit, forcedOpen, hasTranscripts, hasDetail,
      open: (hasTranscripts || hasDetail) && (forcedOpen || expandedRuns.has(unit.id)) }];
  });
}
// @relation(RF-SW-NOC-024, scope=range_end)

// @relation(RF-SW-NOC-024, scope=range_start, role=Implementation)
// A run's joined /api/requests row when it carries expandable detail — a budget
// line, a recovery note or a steering delivery. An unbound run with no ledger
// has nothing to expand, and the search index never covers this text, so only a
// transcript match can force a unit open: widening sessionSearchable would
// silently break the "matching transcripts shown" contract.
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

function shortTime(value) {
  const time = modifiedTime(value);
  if (time.dateTime) {
    const date = new Date(value);
    time.title = time.textContent;
    time.textContent = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric',
      ...(date.getFullYear() !== new Date().getFullYear() && { year: 'numeric' }) }).format(date);
  }
  return time;
}

// The intake select's own words for the priority a run was submitted with.
const priorityLabels = { 'user-initiated': 'Normal', 'user-interactive': 'Interactive', background: 'Background' };

function runProgress(run) {
  if (!run?.spawned) return '';
  return [`${run.done}/${run.spawned} subagents completed`,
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

// @relation(RF-SW-FLOOR-061, RF-SW-FLOOR-064, scope=range_start, role=Implementation)
function sessionRow(item, { children, headingLevel, id, open, forcedOpen, hasTranscripts, hasDetail } = {}, markSession) {
  const run = isRootSession(item), child = isChildSession(item);
  const row = element('article', null, `session-row ${run ? 'session-row--run' : child ? 'session-row--child' : 'session-row--pi'}`);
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
    link = element('a', headingText, 'session-link stretched-link');
    link.href = sessionURL(item.key);
  } else link = element('strong', headingText);
  heading.append(link);
  header.append(heading);
  const status = run ? runStatus(item) : item.managed?.status;
  if (status || (run && item.job?.cancelRequested)) {
    // @relation(RF-SW-NOC-024, scope=line, role=Implementation)
    // One running indicator from the shared status vocabulary: the Cancelling
    // override, the badge tone and the live pulse all come from runStatusView.
    const view = runStatusView(status, run && item.job?.cancelRequested);
    header.append(element('span', view.label,
      `badge session-status session-status-${view.tone}${view.live ? ' session-status-live' : ''}`));
  }
  // @relation(RF-SW-FLOOR-063, scope=line, role=Implementation)
  if (item.unread) {
    const unread = element('span', null, 'session-unread');
    unread.title = 'Unread';
    unread.append(element('span', 'Unread', 'visually-hidden'));
    header.append(unread);
  }
  row.append(header);
  if (run && item.managed.report) row.append(previewLine('Outcome', item.managed.report));
  if (!item.managed && item.promptPreview && headingText !== item.promptPreview) row.append(previewLine('Prompt', item.promptPreview));
  if (!item.managed && item.answerPreview) row.append(previewLine('Latest answer', item.answerPreview));

  const footer = element('div', null, 'session-card-footer');
  const metadata = element('div', null, 'session-metadata');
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
  const progress = run && runProgress(item.managed.run);
  const duration = run && jobDuration(item.job);
  if (progress) metadata.append(element('span', progress));
  if (duration) metadata.append(element('span', `${duration} from submission`));
  if (run && (item.managed.run?.agent || item.job?.rootAgent)) metadata.append(element('span', item.managed.run?.agent || item.job.rootAgent));
  // @relation(RF-SW-FLOOR-064, scope=line, role=Implementation)
  // The active run's priority, in the intake select's own words: the retired
  // strip carried it, and the row now owns it.
  if (run && item.job?.priority && !terminalStatus(status)) metadata.append(element('span', priorityLabels[item.job.priority] ?? item.job.priority));
  if (child) metadata.append(element('span', item.managed.kind || agentLabel(item)));
  if (child && item.managed.report) row.title = item.managed.report;
  metadata.append(shortTime(item.modified));
  footer.append(metadata);
  const actions = element('div', null, 'session-actions');
  // @relation(RF-SW-NOC-023, RF-SW-NOC-024, scope=range_start, role=Implementation)
  // One disclosure per run opens its detail and transcripts together: two nested
  // disclosures at 375px would double the focus-restore cases for no gain. The
  // label names what opens; a forced-open unit says what is shown.
  if (hasTranscripts || hasDetail) {
    const toggle = listControl(open ? 'Hide run detail' : 'Show run detail', 'btn-outline-secondary', 'detail');
    toggle.setAttribute('aria-expanded', String(open));
    if (!forcedOpen) toggle.addEventListener('click', () => {
      open ? expandedRuns.delete(id) : expandedRuns.add(id);
      renderList();
    });
    else { toggle.textContent = hasTranscripts ? 'Matching transcripts shown' : 'Matching run detail shown'; toggle.disabled = true; }
    actions.append(toggle);
  }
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
  if (item.unread) {
    const mark = listControl('Mark read', 'btn-outline-secondary', 'read');
    mark.setAttribute('aria-label', `Mark ${item.title} as read`);
    mark.addEventListener('click', () => markSession(item, mark));
    actions.append(mark);
  }
  // @relation(RF-SW-FLOOR-063, scope=range_end)
  if (actions.childElementCount) footer.append(actions);
  row.append(footer);
  return row;
}
// @relation(RF-SW-FLOOR-061, RF-SW-FLOOR-064, scope=range_end)

function sessionUnitNode(unit, markSession) {
  const card = sessionRow(unit.item, unit, markSession);
  if (!unit.open) return card;
  const wrap = element('div', null, 'session-run');
  wrap.append(card);
  // @relation(RF-SW-NOC-024, scope=range_start, role=Implementation)
  // The detail reads before the transcripts: the ledger explains the run, the
  // transcripts are its evidence.
  const detail = unit.hasDetail && runDetailNode(unit.item, runRequestRow(unit.item));
  if (detail) wrap.append(detail);
  // @relation(RF-SW-NOC-024, scope=range_end)
  if (unit.children.length) {
    const box = element('div', null, 'session-children');
    box.setAttribute('role', 'group');
    box.setAttribute('aria-label', 'Spawned agent transcripts');
    box.append(...unit.children.map(child => sessionRow(child, { headingLevel: unit.headingLevel + 1 }, markSession)));
    wrap.append(box);
  }
  return wrap;
}
// @relation(RF-SW-FLOOR-085, scope=range_end)
