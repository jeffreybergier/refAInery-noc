const errors = {
  400: 'Invalid request or ineligible root.', 401: 'A valid PAT is required.', 404: 'Not found.',
  409: 'Operation identifier conflicts with earlier work, or the request is no longer active.',
  503: 'FLOOR is unavailable or not ready.',
  504: 'Command outcome unknown. Retry with the same operation ID and unchanged content.',
};
export const failure = status => ({ status, body: { error: errors[status] ?? 'Request failed.' } });

const operationKey = id => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(id);
const requestId = id => typeof id === 'string' && /^request-[\w-]+$/.test(id);

export async function intake(hub, type, params, source) {
  if (type === 'status') {
    const status = await hub.status();
    return { status: status.available ? 200 : 503, body: status };
  }
  let method, payload;
  if (type === 'roots') method = 'floor.roots';
  else if (type === 'requests' || type === 'request-state') {
    method = type === 'requests' ? 'floor.requests' : 'floor.requestState';
    if ((type === 'request-state' || params?.id !== undefined) && !requestId(params?.id)) return failure(400);
    payload = { id: params?.id };
  } else if (type === 'cancel') {
    if (!requestId(params?.id) || !operationKey(params?.operationId)) return failure(400);
    method = 'floor.cancel';
    payload = { requestId: params.id, operationId: params.operationId };
  } else if (type === 'steer' || type === 'wrap-up') {
    const { id, operationId, message } = params ?? {};
    if (!requestId(id) || !operationKey(operationId) || (type === 'steer'
      ? typeof message !== 'string' || !message.trim() || message.length > 4096 : message !== undefined)) return failure(400);
    method = 'floor.steer';
    payload = { requestId: id, operationId, kind: type, message };
  } else if (type === 'submit') {
    // @relation(RF-SW-FLOOR-177, scope=range_start, role=Implementation)
    const { goal, root, priority, timeBound, operationId } = params ?? {};
    if (typeof goal !== 'string' || !goal.trim() || goal.length > 65536 ||
        (root !== undefined && (typeof root !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(root))) ||
        (priority !== undefined && !['user-interactive', 'user-initiated', 'background'].includes(priority)) ||
        (timeBound !== undefined && !['2h', '4h', '8h', 'unbound'].includes(timeBound)) ||
        !operationKey(operationId)) return failure(400);
    method = 'floor.submit';
    payload = { goal, root, priority, timeBound, operationId, source };
    // @relation(RF-SW-FLOOR-177, scope=range_end)
  } else return failure(400);
  const durable = ['submit', 'cancel', 'steer', 'wrap-up'].includes(type);
  try {
    const { status, result } = await hub.call(method, payload);
    return status ? failure(status) : { status: durable ? 202 : 200, body: result };
  } catch (error) {
    if (durable) return failure(504);
    throw error;
  }
}

export const bodyLimit = 448 * 1024;