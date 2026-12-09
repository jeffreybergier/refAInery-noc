const errors = {
  400: 'Invalid request or ineligible root.', 401: 'A valid PAT is required.', 404: 'Not found.',
  // @relation(RF-SW-NOC-006, scope=line, role=Implementation)
  409: 'Operation identifier conflicts with earlier work, or the request is no longer active.',
  // @relation(RF-SW-NOC-007, scope=range_start, role=Implementation)
  503: 'FLOOR is unavailable or not ready.',
  504: 'Command outcome unknown. Retry with the same operation ID and unchanged content.',
// @relation(RF-SW-NOC-007, scope=range_end)
};
export const failure = status => ({ status, body: { error: errors[status] ?? 'Request failed.' } });

// @relation(RF-SW-NOC-005, RF-SW-NOC-006, scope=range_start, role=Implementation)
const operationKey = id => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(id);
const requestId = id => typeof id === 'string' && /^request-[\w-]+$/.test(id);
// @relation(RF-SW-NOC-016, RF-SW-FLOOR-183, scope=range_start, role=Implementation)
/** Shape check only: FLOOR owns reachability and per-model level validation. */
const thinkingLevelNames = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const thinkingOverrideMap = value => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.entries(value).length <= 64 && Object.entries(value).every(([kind, level]) =>
    /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(kind) && thinkingLevelNames.includes(level));
// @relation(RF-SW-NOC-016, RF-SW-FLOOR-183, scope=range_end)

// @relation(RF-SW-NOC-005, RF-SW-NOC-006, scope=range_end)
export async function intake(hub, type, params, source) {
  if (type === 'status') {
    const status = await hub.status();
    return { status: status.available ? 200 : 503, body: status };
  }
  let method, payload;
  if (type === 'roots') method = 'floor.roots';
  // @relation(RF-SW-NOC-005, scope=range_start, role=Implementation)
  else if (type === 'requests' || type === 'request-state') {
    method = type === 'requests' ? 'floor.requests' : 'floor.requestState';
    if ((type === 'request-state' || params?.id !== undefined) && !requestId(params?.id)) return failure(400);
    payload = { id: params?.id };
  // @relation(RF-SW-NOC-005, scope=range_end)
  // @relation(RF-SW-NOC-005, RF-SW-NOC-006, scope=range_start, role=Implementation)
  } else if (type === 'cancel') {
    if (!requestId(params?.id) || !operationKey(params?.operationId)) return failure(400);
    method = 'floor.cancel';
    payload = { requestId: params.id, operationId: params.operationId };
  // @relation(RF-SW-NOC-005, RF-SW-NOC-006, scope=range_end)
  // @relation(RF-SW-NOC-025, scope=range_start, role=Implementation)
  } else if (type === 'resume') {
    if (!requestId(params?.id) || !operationKey(params?.operationId)) return failure(400);
    method = 'floor.resume';
    payload = { requestId: params.id, operationId: params.operationId, source };
  // @relation(RF-SW-NOC-025, scope=range_end)
  // @relation(RF-SW-NOC-005, RF-SW-NOC-006, scope=range_start, role=Implementation)
  } else if (type === 'steer' || type === 'wrap-up') {
    // @relation(RF-SW-FLOOR-179, scope=range_start, role=Implementation)
    // Steering is addressed to exactly one agent instance of the request; wrap-up
    // keeps its whole-tree shape and rejects agent addressing.
    const { id, agentId, operationId, message } = params ?? {};
    if (!requestId(id) || !operationKey(operationId) || (type === 'steer'
      ? typeof message !== 'string' || !message.trim() || message.length > 4096 ||
        typeof agentId !== 'string' || !/^agent-\d{3,6}$/.test(agentId)
      : message !== undefined || agentId !== undefined)) return failure(400);
    method = 'floor.steer';
    payload = { requestId: id, operationId, kind: type, message,
      ...(type === 'steer' ? { agentInstanceId: agentId } : {}) };
    // @relation(RF-SW-FLOOR-179, scope=range_end)
  // @relation(RF-SW-NOC-005, RF-SW-NOC-006, scope=range_end)
  } else if (type === 'submit') {
    // @relation(RF-SW-NOC-005, RF-SW-NOC-006, scope=range_start, role=Implementation)
    // @relation(RF-SW-FLOOR-177, scope=range_start, role=Implementation)
    // @relation(RF-SW-NOC-016, RF-SW-FLOOR-183, scope=range_start, role=Implementation)
    const { goal, root, priority, timeBound, operationId, thinkingLevels } = params ?? {};
    if (typeof goal !== 'string' || !goal.trim() || goal.length > 65536 ||
        (root !== undefined && (typeof root !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(root))) ||
        (priority !== undefined && !['user-interactive', 'user-initiated', 'background'].includes(priority)) ||
        (timeBound !== undefined && !['2h', '4h', '8h', 'unbound'].includes(timeBound)) ||
        (thinkingLevels !== undefined && !thinkingOverrideMap(thinkingLevels)) ||
        !operationKey(operationId)) return failure(400);
    method = 'floor.submit';
    payload = { goal, root, priority, timeBound, thinkingLevels, operationId, source };
    // @relation(RF-SW-NOC-016, RF-SW-FLOOR-183, scope=range_end)
    // @relation(RF-SW-FLOOR-177, scope=range_end)
  // @relation(RF-SW-NOC-005, RF-SW-NOC-006, scope=range_end)
  // @relation(RF-SW-NOC-005, scope=line, role=Implementation)
  } else return failure(400);
  // @relation(RF-SW-NOC-007, scope=line, role=Implementation)
  const durable = ['submit', 'cancel', 'resume', 'steer', 'wrap-up'].includes(type);
  try {
    // @relation(RF-SW-NOC-005, RF-SW-NOC-007, scope=line, role=Implementation)
    const { status, result } = await hub.call(method, payload);
    // @relation(RF-SW-NOC-007, scope=line, role=Implementation)
    return status ? failure(status) : { status: durable ? 202 : 200, body: result };
  } catch (error) {
    // @relation(RF-SW-NOC-007, scope=line, role=Implementation)
    if (durable) return failure(504);
    throw error;
  }
}

export const bodyLimit = 448 * 1024;