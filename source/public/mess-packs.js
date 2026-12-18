function createMessPackPicker(onPick) {
  const panel = document.getElementById('mess-packs');
  const closeButton = document.getElementById('mess-packs-close');
  const choices = document.getElementById('mess-pack-list');
  const importButton = document.getElementById('mess-pack-import');
  const grid = document.getElementById('mess-pack-assets');
  const more = document.getElementById('mess-pack-more');
  const status = document.getElementById('mess-pack-status');
  const api = '/api/mess/line-packs';
  let room, library = [], pack, assets = [], shown = 0, revision = 0;

  function node(type, text) {
    const value = document.createElement(type);
    if (text) value.textContent = text;
    return value;
  }
  async function get(id, pack) {
    const response = await fetch(`${api}?${new URLSearchParams({ id, ...(pack && { pack }) })}`);
    if (response.status === 401) { location.reload(); return; }
    if (!response.ok) throw new Error('pack read failed');
    return response.json();
  }
  function close() { room = undefined; revision++; panel.hidden = true; grid.replaceChildren(); }
  function clearAssets() { grid.replaceChildren(); more.hidden = true; assets = []; shown = 0; }
  function showMore() {
    const current = revision;
    const images = [];
    for (const asset of assets.slice(shown, shown + 16)) {
      const button = node('button', asset.name);
      button.type = 'button';
      button.className = 'btn btn-outline-secondary btn-sm';
      button.title = asset.name;
      button.addEventListener('click', () => {
        if (onPick(pack, asset)) close();
        else status.textContent = 'Could not select that artwork. Remove the current sticker or use fewer custom emoji.';
      });
      const img = node('img');
      img.alt = '';
      img.width = img.height = pack.kind === 'sticker' ? 56 : 24;
      images.push([img, button, `${api}/media?${new URLSearchParams({ id: room, pack: pack.id, asset: asset.id })}`]);
      grid.append(button);
    }
    async function previews() {
      while (images.length && current === revision) {
        const [img, button, url] = images.shift();
        await new Promise(resolve => {
          img.addEventListener('load', () => { if (current === revision) button.prepend(img); resolve(); }, { once: true });
          img.addEventListener('error', resolve, { once: true });
          img.src = url;
        });
      }
    }
    shown += images.length;
    more.hidden = shown >= assets.length;
    void previews(); void previews();
  }
  async function showPack() {
    const current = ++revision;
    pack = library.find(item => item.id === choices.value);
    clearAssets();
    importButton.hidden = !pack || pack.imported;
    importButton.disabled = false;
    if (!pack) { status.textContent = library.length ? 'Choose a pack.' : 'No owned LINE packs found.'; return; }
    if (!pack.imported) { status.textContent = 'Import this pack privately before using it.'; return; }
    status.textContent = 'Loading artwork…';
    try {
      const data = await get(room, pack.id);
      if (current !== revision || !data) return;
      assets = data.assets;
      status.textContent = assets.length ? 'Choose artwork. Nothing is sent until you press Send.' : 'No artwork is available in this pack.';
      showMore();
    } catch { if (current === revision) status.textContent = 'Could not read this pack. Reopen the picker to try again.'; }
  }
  function showLibrary(data, selected) {
    library = data.packs;
    const empty = node('option', 'Choose a pack'); empty.value = '';
    choices.replaceChildren(empty);
    for (const pack of library) {
      const option = node('option', `${pack.name} (${pack.kind === 'sticker' ? 'stickers' : 'emoji'}${pack.imported ? ', imported' : ''})`);
      option.value = pack.id;
      choices.append(option);
    }
    choices.disabled = !library.length;
    choices.value = selected ?? '';
    if (selected || data.available !== false) void showPack();
    else status.textContent = 'LINE inventory is unavailable. Previously imported packs are still listed.';
  }
  async function open(id) {
    room = id;
    const current = ++revision;
    panel.hidden = false;
    choices.disabled = true;
    choices.replaceChildren();
    importButton.hidden = true;
    clearAssets();
    status.textContent = 'Loading owned LINE packs…';
    try {
      const data = await get(id);
      if (current === revision && data) showLibrary(data);
    } catch { if (current === revision) status.textContent = 'LINE packs are unavailable. Plain-text sending still works.'; }
  }
  importButton.addEventListener('click', async () => {
    if (!room || !pack || pack.imported || importButton.disabled) return;
    const id = room, selecting = pack, current = revision;
    choices.disabled = importButton.disabled = true;
    status.textContent = 'Importing to your private Matrix space…';
    try {
      const response = await fetch(api, { method: 'POST', headers: { 'Content-Type': 'application/json',
        'X-RefAInery-Request': 'mess-packs' }, body: JSON.stringify({ id, pack: selecting.id }) });
      if (response.status === 401) { location.reload(); return; }
      if (!response.ok) throw new Error('import failed');
      if (current !== revision) return;
      selecting.imported = true;
      showLibrary({ packs: library }, selecting.id);
    } catch { if (current === revision) status.textContent = 'Import could not be confirmed. Try reopening the picker.'; }
    finally { if (current === revision) choices.disabled = importButton.disabled = false; }
  });
  closeButton.addEventListener('click', close);
  choices.addEventListener('change', showPack);
  more.addEventListener('click', showMore);
  return { open, close };
}
