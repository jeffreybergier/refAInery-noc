{
  const queue = byId('active-goals'), list = byId('active-goals-list'), status = byId('active-goals-status');
  let requests = [], version = 0, loading = false;
  function render() {
    status.textContent = '';
    queue.hidden = !requests.length;
    list.replaceChildren(...requests.map(item => {
      const row = element('li', null, 'list-group-item text-break');
      row.append(element('strong', item.title), element('small',
        `${item.cancelRequested ? 'Cancelling' : item.status} · ${item.rootAgent ?? item.root} · ${item.priority}`,
        'd-block text-body-secondary text-capitalize'));
      const session = sessions.find(session => session.managed?.requestId === item.id && session.managed.agentId === 'agent-001');
      if (session) {
        const link = element('a', 'Open session');
        link.href = sessionURL(session.key);
        row.append(link);
      }
      return row;
    }));
  }
  async function reload() {
    if (loading) return;
    loading = true;
    const before = version;
    try {
      const next = await read('/api/requests');
      if (before === version) { requests = next; render(); }
    } catch {
      if (before === version) { queue.hidden = false; status.textContent = 'Active goals are unavailable.'; }
    } finally { loading = false; }
  }
  window.addEventListener('refainery-queue', event => { version++; requests = event.detail; render(); });
  window.addEventListener('refainery-queue-fallback', reload);
  window.addEventListener('refainery-sessions', () => { if (!status.textContent) render(); });
  void reload();
}
