function renderMessBody(message, room, prefix = '') {
  if (!Array.isArray(message.parts) || !message.id?.startsWith('$')) {
    return element('p', `${prefix}${message.text}`, 'mb-0 text-break');
  }
  const body = element('p', prefix, 'mb-0 text-break');
  body.style && (body.style.whiteSpace = 'pre-wrap');
  message.parts.forEach((part, index) => {
    if (typeof part.text === 'string') body.append(element('span', part.text));
    else if (part.available) {
      const image = element('img');
      image.alt = part.emoji;
      image.title = part.emoji;
      image.height = 24;
      image.loading = 'lazy';
      image.addEventListener('error', () => image.replaceWith(element('span', part.emoji)));
      image.src = `/api/mess/media?${new URLSearchParams({ id: room, event: message.id, part: index })}`;
      body.append(image);
    } else body.append(element('span', part.emoji));
  });
  return body;
}

// @relation(RF-SW-MESS-016, scope=range_start, role=Implementation)
function renderMessRich(row, message, room, get, inThread = false) {
  if (message.redacted) return;
  if (message.edited) row.append(element('small', 'Edited', 'text-body-secondary'));
  if (message.media) {
    const { kind, name, available } = message.media;
    const box = element('div', '', 'my-1');
    box.append(element('span', name, 'text-break me-2'));
    if (available) {
      const params = { id: room, event: message.id };
      const url = `/api/mess/media?${new URLSearchParams(params)}`;
      const link = element('a', 'Download', 'me-2');
      link.href = `${url}&download=1`;
      link.download = '';
      box.append(link);
      const tag = new Map([['image', 'img'], ['sticker', 'img'], ['video', 'video'], ['audio', 'audio']]).get(kind);
      if (tag) {
        const button = element('button', 'Show media', 'btn btn-sm btn-outline-secondary');
        button.type = 'button';
        const show = () => {
          if (button.disabled) return;
          button.disabled = true;
          const preview = element(tag, '', 'd-block mw-100 my-1');
          if (tag === 'img') {
            preview.alt = name;
            preview.loading = 'lazy';
            if (kind === 'sticker') preview.width = 160;
          }
          else { preview.controls = true; preview.preload = 'metadata'; }
          const status = element('small', '', 'text-body-secondary');
          status.setAttribute?.('role', 'status');
          preview.addEventListener('error', () => { status.textContent = 'Preview unavailable. The download may still work.'; });
          box.append(preview, status);
          preview.src = url;
        };
        if (kind === 'sticker') show();
        else { box.append(button); button.addEventListener('click', show); }
      }
    } else box.append(element('small', 'Media unavailable.', 'text-body-secondary'));
    row.append(box);
  }
  // The sample preview contains no Matrix event IDs and must never request live details.
  if (!message.id.startsWith('$')) return;
  if (message.replyTo) {
    row.append(messDetails('View reply target', async body => {
      const target = await get('event', { id: room, event: message.replyTo });
      body.replaceChildren(renderMessBody(target, room, `${target.sender}: `));
    }));
  }
  row.append(messRelations('Reactions', 'reactions', room, message.id, get));
  if (!inThread) row.append(messRelations(message.threadRoot ? 'View thread' : 'Thread replies', 'thread', room, message.threadRoot ?? message.id, get));
}

function messDetails(label, load) {
  const details = element('details', '', 'small my-1');
  const body = element('div', '', 'ps-3');
  details.append(element('summary', label), body);
  details.addEventListener('toggle', async () => {
    if (!details.open || details.loading) return;
    details.loading = true;
    body.replaceChildren(element('p', 'Loading…'));
    try { await load(body); }
    catch { body.replaceChildren(element('p', 'Details unavailable. Close and reopen to retry.')); }
    finally { details.loading = false; }
  });
  return details;
}

function messRelations(label, kind, room, event, get) {
  return messDetails(label, async body => {
    const items = new Map(), cursors = new Set();
    let from;
    async function load() {
      const page = await get('relations', { id: room, event, kind, ...(from ? { from } : {}) });
      for (const item of page.items) items.set(item.id, item);
      from = page.next;
      if (cursors.has(from)) from = null;
      if (from) cursors.add(from);
      let rows;
      if (kind === 'reactions') {
        const groups = new Map();
        for (const { key, sender } of items.values()) {
          const senders = groups.get(key) ?? new Set();
          senders.add(sender);
          groups.set(key, senders);
        }
        rows = [...groups].map(([key, senders]) => element('p', `${key} × ${senders.size} — ${[...senders].join(', ')}`, 'mb-0 text-break'));
      } else {
        rows = [...items.values()].sort((a, b) => a.timestamp - b.timestamp).map(item => {
          const line = element('div', '', 'border-bottom py-1');
          line.append(renderMessBody(item, room, `${item.sender}: `));
          // A thread item can contain media without nesting another thread inspector.
          renderMessRich(line, item, room, get, true);
          return line;
        });
      }
      body.replaceChildren(...(rows.length ? rows : [element('p', from ? 'No matches on this page.' : 'None available.', 'mb-0')]));
      if (from) {
        const next = element('button', 'Load more (partial results)', 'btn btn-sm btn-outline-secondary my-1');
        next.type = 'button';
        body.append(next);
        next.addEventListener('click', async () => {
          next.disabled = true;
          try { await load(); }
          catch { next.textContent = 'Could not load more. Retry'; next.disabled = false; }
        });
      }
    }
    await load();
  });
}
// @relation(RF-SW-MESS-016, scope=range_end)
