const errors = {
  400: 'Invalid request or ineligible root.', 401: 'A valid PAT is required.', 404: 'Not found.',
  409: 'Operation identifier conflicts with an earlier submission.', 503: 'FLOOR is unavailable or not ready.',
  504: 'Submission outcome unknown. Retry with the same operation ID and unchanged content.',
};
export const failure = status => ({ status, body: { error: errors[status] ?? 'Request failed.' } });

export async function intake(hub, type, params, source) {
  if (type === 'status') {
    const status = await hub.status();
    return { status: status.available ? 200 : 503, body: status };
  }
  let method, payload;
  if (type === 'roots') method = 'floor.roots';
  else if (type === 'requests') {
    method = 'floor.requests';
    if (params?.id !== undefined && (typeof params.id !== 'string' || !/^request-[\w-]+$/.test(params.id))) return failure(400);
    payload = { id: params?.id };
  } else if (type === 'submit') {
    const { goal, root, priority, operationId } = params ?? {};
    if (typeof goal !== 'string' || !goal.trim() || goal.length > 65536 ||
        (root !== undefined && (typeof root !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(root))) ||
        (priority !== undefined && !['user-interactive', 'user-initiated', 'background'].includes(priority)) ||
        typeof operationId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(operationId)) return failure(400);
    method = 'floor.submit';
    payload = { goal, root, priority, operationId, source };
  } else return failure(400);
  const { status, result } = await hub.call(method, payload);
  return status ? failure(status) : { status: type === 'submit' ? 202 : 200, body: result };
}

export const bodyLimit = 448 * 1024;