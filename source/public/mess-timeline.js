// Walk the latest history backwards to the already rendered interval. Matrix
// pages are oldest-first individually, but the newest page is fetched first.
async function readMessTimeline(fetchPage, seen) {
  const pages = [], cursors = new Set(), updates = new Map();
  let from, page, overlap;
  do {
    page = await fetchPage(from);
    let anchor = -1;
    for (let i = page.messages.length - 1; i >= 0; i--) {
      const message = page.messages[i];
      if (!seen.has(message.id)) continue;
      if (anchor < 0) anchor = i;
      if (!updates.has(message.id)) updates.set(message.id, message);
    }
    overlap = anchor >= 0;
    pages.push(page.messages.slice(anchor + 1));
    from = page.next;
    if (!from || cursors.has(from) || overlap || !seen.size) break;
    cursors.add(from);
  } while (true);
  const ids = new Set(seen.keys()), messages = [];
  for (const message of pages.reverse().flat()) {
    if (ids.has(message.id)) continue;
    ids.add(message.id);
    messages.push(message);
  }
  return { ...page, messages, overlap, updates: [...updates.values()] };
}
