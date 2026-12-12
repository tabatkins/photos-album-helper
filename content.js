(() => {
  const HOST_ID = 'photos-album-helper-root';
  if (document.getElementById(HOST_ID)) return;

  const STORAGE_KEY = 'photosAlbumHelperState';
  const FILED_STORAGE_KEY = 'photosAlbumHelperFiled';
  const DARK_BG = 'rgb(27, 28, 31)';
  const DEFAULT_HINT = '/ filter · 1–0 pinned';
  const HOTKEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'];
  const ALBUM_LISTBOX_SELECTOR = 'ul[role="listbox"][aria-label="Album list"]';
  const ALBUM_ROW_SELECTOR = 'li[role="option"]';

  const state = {
    pinned: [],
    others: [],
    autoAdvance: false,
    collapsed: false,
    side: 'left',
    theme: '',
  };

  const filed = Object.create(null);
  const checkedIds = new Set();

  let editing = false;
  let busy = false;
  let filteredAlbums = [];
  let highlightIndex = 0;
  let gridSyncFrame = 0;

  const normalize = (text) => String(text ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

  function parseLines(raw) {
    return raw
      .split(/\r?\n/)
      .map((line) => line.replace(/\s+/g, ' ').trim())
      .filter(Boolean);
  }

  function cleanAlbumLists(rawPinned, rawOthers) {
    const seen = new Set();
    const pinned = [];
    for (const name of rawPinned) {
      const key = normalize(name);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      pinned.push(name);
    }
    const others = [];
    for (const name of rawOthers) {
      const key = normalize(name);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      others.push(name);
    }
    others.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true }));
    return { pinned, others };
  }

  // --- Shadow DOM UI ---

  const host = document.createElement('div');
  host.id = HOST_ID;
  const shadow = host.attachShadow({ mode: 'open' });

  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = chrome.runtime.getURL('sidebar.css');
  shadow.append(link);

  const expandBtn = document.createElement('button');
  expandBtn.type = 'button';
  expandBtn.className = 'expand-btn';
  expandBtn.textContent = 'Albums';
  expandBtn.hidden = true;

  const panel = document.createElement('aside');
  panel.className = 'panel';
  panel.setAttribute('aria-label', 'Photos Album Helper');
  panel.innerHTML = `
    <div class="header">
      <span class="title">Albums</span>
      <div class="header-actions">
        <button type="button" class="icon-btn" data-action="side"></button>
        <button type="button" class="icon-btn" data-action="theme">◐ Theme</button>
        <button type="button" class="icon-btn" data-action="edit">Edit</button>
        <button type="button" class="icon-btn" data-action="collapse" aria-label="Hide sidebar">Hide</button>
      </div>
    </div>
    <div class="controls">
      <input type="search" class="filter-input" placeholder="Filter albums (/)" aria-label="Filter albums" autocomplete="off" spellcheck="false">
      <label class="toggle">
        <input type="checkbox" class="auto-advance">
        <span>Auto-advance in photo view</span>
      </label>
    </div>
    <div class="list-body"></div>
    <form class="editor" hidden>
      <label class="field">
        <span>Pinned (hotkeys 1–9, 0 — one per line)</span>
        <textarea name="pinned" placeholder="Family&#10;Pets&#10;Trips"></textarea>
      </label>
      <label class="field">
        <span>Other albums (one per line, sorted A–Z)</span>
        <textarea name="others" placeholder="Receipts&#10;Screenshots&#10;Wallpapers"></textarea>
      </label>
      <div class="editor-actions">
        <button type="button" class="icon-btn" data-action="cancel">Cancel</button>
        <button type="submit" class="icon-btn primary">Save</button>
      </div>
    </form>
    <div class="status" role="status" aria-live="polite"></div>
  `;

  const toastEl = document.createElement('div');
  toastEl.className = 'toast';
  toastEl.setAttribute('aria-hidden', 'true');
  toastEl.hidden = true;

  shadow.append(expandBtn, panel, toastEl);
  document.documentElement.append(host);

  const controlsEl = panel.querySelector('.controls');
  const filterInput = panel.querySelector('.filter-input');
  const autoAdvanceInput = panel.querySelector('.auto-advance');
  const listBody = panel.querySelector('.list-body');
  const editorForm = panel.querySelector('.editor');
  const pinnedTextarea = editorForm.elements.pinned;
  const othersTextarea = editorForm.elements.others;
  const statusEl = panel.querySelector('.status');
  const editBtn = panel.querySelector('[data-action="edit"]');
  const sideBtn = panel.querySelector('[data-action="side"]');
  const themeBtn = panel.querySelector('[data-action="theme"]');
  const collapseBtn = panel.querySelector('[data-action="collapse"]');
  const cancelBtn = panel.querySelector('[data-action="cancel"]');

  let toastTimer = 0;

  function setStatus(message, kind = '') {
    statusEl.textContent = message;
    statusEl.className = kind ? `status ${kind}` : 'status';
  }

  function showToast(message) {
    toastEl.textContent = message;
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastEl.hidden = true;
    }, 3500);
  }

  function formatAddedMessage(count, albumName, markedCount, startedOnAlbumPage) {
    let base;
    if (count === 1) base = `Added 1 photo to "${albumName}"`;
    else if (count !== null) base = `Added ${count.toLocaleString()} photos to "${albumName}"`;
    else base = `Added photo(s) to "${albumName}" (count unavailable)`;
    if (!startedOnAlbumPage && count !== null && markedCount < count) {
      return `${base} (${markedCount.toLocaleString()} marked locally)`;
    }
    return base;
  }

  function applyThemeClass() {
    host.classList.remove('theme-light', 'theme-dark');
    if (state.theme === 'light' || state.theme === 'dark') {
      host.classList.add(`theme-${state.theme}`);
    }
  }

  function isCurrentlyDark() {
    return getComputedStyle(panel).backgroundColor === DARK_BG;
  }

  function toggleTheme() {
    const wasDark = isCurrentlyDark();
    host.classList.remove('theme-light', 'theme-dark');
    let nextTheme = '';
    if (isCurrentlyDark() === wasDark) {
      nextTheme = wasDark ? 'light' : 'dark';
      host.classList.add(`theme-${nextTheme}`);
    }
    state.theme = nextTheme;
    saveState();
  }

  function makeAlbumButton(name, hotkey = '', highlighted = false) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = highlighted ? 'album-btn highlighted' : 'album-btn';
    btn.title = name;
    if (hotkey) {
      const badge = document.createElement('span');
      badge.className = 'kbd';
      badge.textContent = hotkey;
      btn.append(badge);
    }
    const label = document.createElement('span');
    label.className = 'album-name';
    label.textContent = name;
    btn.append(label);
    btn.addEventListener('click', () => {
      fileIntoAlbum(name, { clearFilter: Boolean(filterInput.value) });
    });
    return btn;
  }

  function appendSection(heading, names, withHotkeys) {
    if (!names.length) return;
    const label = document.createElement('div');
    label.className = 'section-label';
    label.textContent = heading;
    const list = document.createElement('div');
    list.className = 'album-list';
    names.forEach((name, index) => {
      const hotkey = withHotkeys && index < HOTKEYS.length ? HOTKEYS[index] : '';
      list.append(makeAlbumButton(name, hotkey));
    });
    listBody.append(label, list);
  }

  function renderList() {
    listBody.replaceChildren();
    const query = normalize(filterInput.value);
    const allAlbums = [...state.pinned, ...state.others];

    if (!allAlbums.length) {
      filteredAlbums = [];
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = 'No albums configured yet. Click Edit to paste your album names.';
      listBody.append(empty);
      return;
    }

    if (query) {
      const terms = query.split(' ');
      filteredAlbums = allAlbums.filter((name) => {
        const folded = normalize(name);
        return terms.every((term) => folded.includes(term));
      });
      if (!filteredAlbums.length) {
        const empty = document.createElement('div');
        empty.className = 'empty';
        empty.textContent = 'No matching albums.';
        listBody.append(empty);
        return;
      }
      highlightIndex = Math.max(0, Math.min(highlightIndex, filteredAlbums.length - 1));
      const list = document.createElement('div');
      list.className = 'album-list';
      filteredAlbums.forEach((name, index) => {
        const pinnedIndex = state.pinned.indexOf(name);
        const hotkey = pinnedIndex >= 0 && pinnedIndex < HOTKEYS.length ? HOTKEYS[pinnedIndex] : '';
        list.append(makeAlbumButton(name, hotkey, index === highlightIndex));
      });
      listBody.append(list);
      list.children[highlightIndex]?.scrollIntoView({ block: 'nearest' });
      return;
    }

    filteredAlbums = [];
    highlightIndex = 0;
    appendSection('Pinned', state.pinned, true);
    appendSection('Other albums', state.others, false);
  }

  function render() {
    panel.hidden = state.collapsed;
    expandBtn.hidden = !state.collapsed;
    panel.classList.toggle('busy', busy);
    autoAdvanceInput.checked = state.autoAdvance;
    controlsEl.hidden = editing;
    listBody.hidden = editing;
    editorForm.hidden = !editing;
    editBtn.hidden = editing;
    const onRight = state.side === 'right';
    host.classList.toggle('side-right', onRight);
    sideBtn.textContent = onRight ? '←' : '→';
    sideBtn.title = onRight ? 'Move sidebar left' : 'Move sidebar right';
    sideBtn.setAttribute('aria-label', sideBtn.title);
    applyThemeClass();
    if (!editing) renderList();
  }

  function openEditor() {
    editing = true;
    pinnedTextarea.value = state.pinned.join('\n');
    othersTextarea.value = state.others.join('\n');
    render();
    pinnedTextarea.focus();
  }

  function closeEditor() {
    editing = false;
    render();
  }

  async function saveState() {
    await chrome.storage.local.set({ [STORAGE_KEY]: state });
  }

  function photoIdFromHref(href) {
    if (!href || href.includes('/album/')) return null;
    const match = /\/photo\/([^/?#]+)/.exec(href);
    return match ? match[1] : null;
  }

  function isAlbumPage() {
    return /\/album\//.test(location.pathname);
  }

  async function recordFiled(ids, albumName) {
    if (!ids.length) return;
    const albumKey = normalize(albumName);
    let changed = false;
    for (const id of ids) {
      const existing = Object.hasOwn(filed, id) ? filed[id] : [];
      if (existing.some((name) => normalize(name) === albumKey)) continue;
      filed[id] = [...existing, albumName];
      changed = true;
    }
    if (changed) {
      await chrome.storage.local.set({ [FILED_STORAGE_KEY]: { ...filed } });
    }
    syncTileBadges();
  }

  function syncCheckedIds() {
    if (busy || isPhotoView() || isAlbumPage() || isPhotosOverlayOpen()) return;
    const checkboxes = findVisible('[role="checkbox"][aria-checked]');
    const hasAnyChecked = checkboxes.some((cb) => cb.getAttribute('aria-checked') === 'true');
    if (!hasAnyChecked && !findTopToolbarButton('Create or add to album')) {
      checkedIds.clear();
      return;
    }
    for (const cb of checkboxes) {
      const link = cb.parentElement?.querySelector(':scope > a[href*="/photo/"]');
      const id = photoIdFromHref(link?.getAttribute('href'));
      if (!id) continue;
      if (cb.getAttribute('aria-checked') === 'true') checkedIds.add(id);
      else checkedIds.delete(id);
    }
  }

  function syncTileBadges() {
    for (const link of document.querySelectorAll('a[href*="/photo/"]')) {
      if (host.contains(link)) continue;
      const tile = link.parentElement;
      if (!tile || !tile.querySelector(':scope > [role="checkbox"]')) continue;
      const id = photoIdFromHref(link.getAttribute('href'));
      const albums = id && Object.hasOwn(filed, id) ? filed[id] : null;
      const existingBadge = tile.querySelector(':scope > [data-pah-badge]');
      if (albums?.length) {
        const label = albums.join(', ');
        if (tile.dataset.pahFiled !== 'true') tile.dataset.pahFiled = 'true';
        if (existingBadge) {
          if (existingBadge.textContent !== label) existingBadge.textContent = label;
        } else {
          const badge = document.createElement('div');
          badge.setAttribute('data-pah-badge', '');
          badge.textContent = label;
          tile.append(badge);
        }
      } else {
        if (existingBadge) existingBadge.remove();
        if (tile.dataset.pahFiled) delete tile.dataset.pahFiled;
      }
    }
  }

  function syncGrid() {
    syncCheckedIds();
    syncTileBadges();
  }

  function scheduleGridSync() {
    if (gridSyncFrame) return;
    gridSyncFrame = requestAnimationFrame(() => {
      gridSyncFrame = 0;
      syncGrid();
    });
  }

  function isOwnBadgeNode(node) {
    return node instanceof HTMLElement && node.hasAttribute('data-pah-badge');
  }

  function startGridObserver() {
    const observer = new MutationObserver((records) => {
      const relevant = records.some((record) => {
        if (record.type === 'attributes') return !host.contains(record.target);
        return [...record.addedNodes, ...record.removedNodes].some(
          (node) => !isOwnBadgeNode(node) && !host.contains(node),
        );
      });
      if (relevant) scheduleGridSync();
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['href', 'aria-checked'],
    });
    document.addEventListener('click', scheduleGridSync, true);
    syncGrid();
  }

  async function loadState() {
    const stored = await chrome.storage.local.get([STORAGE_KEY, FILED_STORAGE_KEY]);
    const saved = stored[STORAGE_KEY];
    if (saved && typeof saved === 'object') {
      const cleaned = cleanAlbumLists(
        Array.isArray(saved.pinned) ? saved.pinned : [],
        Array.isArray(saved.others) ? saved.others : [],
      );
      state.pinned = cleaned.pinned;
      state.others = cleaned.others;
      state.autoAdvance = Boolean(saved.autoAdvance);
      state.collapsed = Boolean(saved.collapsed);
      state.side = saved.side === 'right' ? 'right' : 'left';
      state.theme = saved.theme === 'light' || saved.theme === 'dark' ? saved.theme : '';
    }
    const savedFiled = stored[FILED_STORAGE_KEY];
    if (savedFiled && typeof savedFiled === 'object') {
      for (const [id, albums] of Object.entries(savedFiled)) {
        if (Array.isArray(albums)) {
          const names = albums.filter((name) => typeof name === 'string' && name.trim());
          if (names.length) filed[id] = names;
        }
      }
    }
    setStatus(DEFAULT_HINT);
    render();
    startGridObserver();
  }

  // --- Google Photos DOM automation ---

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function isPhotoView() {
    return /\/photo\//.test(location.pathname);
  }

  function isVisible(el) {
    if (!el || !el.isConnected || host.contains(el)) return false;
    if (el.closest('[aria-hidden="true"], [inert]')) return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function findVisible(selector, root = document) {
    return Array.from(root.querySelectorAll(selector)).filter(isVisible);
  }

  function findTopToolbarButton(ariaLabel) {
    const matches = findVisible(`button[aria-label="${CSS.escape(ariaLabel)}"]`);
    const inHeader = matches.filter((el) => el.getBoundingClientRect().top < 110);
    return (inHeader.length ? inHeader : matches).at(-1) ?? null;
  }

  function activate(el) {
    const init = { bubbles: true, cancelable: true, view: window };
    el.dispatchEvent(new PointerEvent('pointerdown', init));
    el.dispatchEvent(new MouseEvent('mousedown', init));
    el.dispatchEvent(new PointerEvent('pointerup', init));
    el.dispatchEvent(new MouseEvent('mouseup', init));
    el.click();
  }

  function waitFor(predicate, timeoutMs) {
    const initial = predicate();
    if (initial) return Promise.resolve(initial);
    return new Promise((resolve) => {
      let done = false;
      const check = () => {
        const value = predicate();
        if (value) finish(value);
      };
      const finish = (value) => {
        if (done) return;
        done = true;
        observer.disconnect();
        clearInterval(poll);
        clearTimeout(timer);
        resolve(value);
      };
      const observer = new MutationObserver(check);
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['aria-hidden', 'hidden', 'style', 'class'],
      });
      const poll = setInterval(check, 50);
      const timer = setTimeout(() => finish(predicate() || null), timeoutMs);
    });
  }

  function accessibleText(el) {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const hidden = node.parentElement?.closest('[aria-hidden="true"]');
        return hidden && el.contains(hidden)
          ? NodeFilter.FILTER_REJECT
          : NodeFilter.FILTER_ACCEPT;
      },
    });
    let text = '';
    while (walker.nextNode()) {
      text += walker.currentNode.nodeValue;
    }
    return normalize(text);
  }

  function findMenuItemByText(menu, exactLowerText) {
    return (
      findVisible('[role="menuitem"]', menu).find((el) => accessibleText(el) === exactLowerText) ??
      null
    );
  }

  function isPhotosOverlayOpen() {
    return (
      findVisible(ALBUM_LISTBOX_SELECTOR).length > 0 || findVisible('[role="dialog"]').length > 0
    );
  }

  function hasCheckedPhotos() {
    return findVisible('[role="checkbox"][aria-checked="true"]').length > 0;
  }

  function readSelectedCount(addBtn) {
    let toolbar = addBtn;
    while (toolbar.parentElement && toolbar.parentElement !== document.body) {
      if (toolbar.parentElement.getBoundingClientRect().height > 120) break;
      toolbar = toolbar.parentElement;
    }
    const match = /\b([\d,]+)\s+selected\b/i.exec(toolbar.innerText || '');
    if (!match) return null;
    const count = Number(match[1].replaceAll(',', ''));
    return Number.isInteger(count) && count > 0 ? count : null;
  }

  async function openAlbumListbox(inPhotoView) {
    if (isPhotosOverlayOpen()) {
      throw new Error('Close the open Google Photos dialog first.');
    }

    const beforeMenus = new Set(findVisible('[role="menu"]'));
    const addBtn = findTopToolbarButton('Create or add to album');
    const count = inPhotoView ? 1 : addBtn ? readSelectedCount(addBtn) : null;

    if (addBtn) {
      activate(addBtn);
      const menu = await waitFor(
        () =>
          findVisible('ul[role="menu"][aria-label="Create or add to album menu"]')
            .filter((m) => !beforeMenus.has(m))
            .at(-1) ?? null,
        2500,
      );
      if (!menu) throw new Error('Could not open the "Create or add to album" menu.');

      const albumItem = await waitFor(
        () => findVisible('li[role="menuitem"][aria-label="Album"]', menu).at(-1) ?? null,
        2000,
      );
      if (!albumItem) throw new Error('Could not find the "Album" option in the menu.');
      activate(albumItem);
    } else if (inPhotoView) {
      const moreBtn = findTopToolbarButton('More options');
      if (!moreBtn) throw new Error('Could not find the "More options" button.');
      activate(moreBtn);
      const menu = await waitFor(
        () => findVisible('[role="menu"]').filter((m) => !beforeMenus.has(m)).at(-1) ?? null,
        2500,
      );
      if (!menu) throw new Error('Could not open the "More options" menu.');
      const addToAlbumItem = await waitFor(() => findMenuItemByText(menu, 'add to album'), 2000);
      if (!addToAlbumItem) throw new Error('Could not find "Add to album" in the menu.');
      activate(addToAlbumItem);
    } else if (hasCheckedPhotos()) {
      throw new Error('Could not find the "Create or add to album" toolbar button.');
    } else {
      throw new Error('Select at least one photo first, or open a photo.');
    }

    const listbox = await waitFor(() => findVisible(ALBUM_LISTBOX_SELECTOR).at(-1) ?? null, 3000);
    if (!listbox) throw new Error('The album picker list did not open.');
    return { listbox, count };
  }

  function rowTitle(el) {
    return (el.innerText || '').split('\n').map(normalize).find(Boolean) || '';
  }

  function findScrollableContainer(listbox) {
    for (let el = listbox; el && el !== document.body; el = el.parentElement) {
      const style = getComputedStyle(el);
      const scrollableY = style.overflowY === 'auto' || style.overflowY === 'scroll';
      if (scrollableY && el.scrollHeight > el.clientHeight + 4) return el;
    }
    return null;
  }

  async function findAlbumRowInListbox(listbox, albumName) {
    const target = normalize(albumName);
    const getRows = () => findVisible(ALBUM_ROW_SELECTOR, listbox);
    const matchVisibleRow = () => getRows().find((el) => rowTitle(el) === target) ?? null;

    const initial = await waitFor(() => {
      const match = matchVisibleRow();
      if (match) return { match };
      const scroller = findScrollableContainer(listbox);
      if (scroller) return { scroller };
      return null;
    }, 4000);
    if (!initial) return matchVisibleRow();
    if (initial.match) return initial.match;

    const { scroller } = initial;
    scroller.scrollTop = 0;
    let reswept = false;
    for (let step = 0; step < 40; step += 1) {
      const match = matchVisibleRow();
      if (match) return match;
      const previousTop = scroller.scrollTop;
      const previousHeight = scroller.scrollHeight;
      const previousCount = getRows().length;
      scroller.scrollTop += Math.max(160, Math.floor(scroller.clientHeight * 0.8));
      await sleep(120);
      if (scroller.scrollTop !== previousTop) continue;

      const updated = await waitFor(() => {
        const found = matchVisibleRow();
        if (found) return { found };
        if (scroller.scrollHeight > previousHeight + 4) return { grew: true };
        if (getRows().length !== previousCount) return { changed: true };
        return null;
      }, 3000);
      if (!updated) break;
      if (updated.found) return updated.found;
      if (updated.changed && !reswept) {
        reswept = true;
        scroller.scrollTop = 0;
      } else if (updated.changed) {
        break;
      }
    }
    return matchVisibleRow();
  }

  async function fileIntoAlbum(albumName, { clearFilter = false } = {}) {
    if (busy || editing) return;
    const startedInPhotoView = isPhotoView();
    const startedOnAlbumPage = isAlbumPage();
    let targetIds = [];
    if (!startedOnAlbumPage) {
      if (startedInPhotoView) {
        const id = photoIdFromHref(location.pathname);
        if (id) targetIds = [id];
      } else {
        syncCheckedIds();
        targetIds = [...checkedIds];
      }
    }
    busy = true;
    panel.classList.add('busy');
    setStatus(`Adding to "${albumName}"…`);

    try {
      const { listbox, count } = await openAlbumListbox(startedInPhotoView);
      const row = await findAlbumRowInListbox(listbox, albumName);
      if (!row) throw new Error(`Album not found in list: "${albumName}"`);

      row.scrollIntoView({ block: 'center' });
      activate(row);

      const closed = await waitFor(() => !isVisible(listbox), 4000);
      if (!closed) throw new Error(`Album picker stayed open after selecting "${albumName}".`);

      await recordFiled(targetIds, albumName);
      if (!startedInPhotoView) {
        checkedIds.clear();
        scheduleGridSync();
      }

      if (clearFilter) {
        filterInput.value = '';
        filterInput.blur();
        renderList();
      }
      const message = formatAddedMessage(count, albumName, targetIds.length, startedOnAlbumPage);
      setStatus(message, 'ok');
      showToast(message);

      if (state.autoAdvance && startedInPhotoView && isPhotoView()) {
        await sleep(150);
        const nextBtn = findVisible('button[aria-label="View next photo"]').at(-1);
        if (nextBtn) activate(nextBtn);
      }
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      busy = false;
      panel.classList.remove('busy');
    }
  }

  // --- Events ---

  sideBtn.addEventListener('click', () => {
    state.side = state.side === 'right' ? 'left' : 'right';
    saveState();
    render();
  });

  themeBtn.addEventListener('click', toggleTheme);

  editBtn.addEventListener('click', openEditor);

  cancelBtn.addEventListener('click', closeEditor);

  collapseBtn.addEventListener('click', () => {
    state.collapsed = true;
    saveState();
    render();
  });

  expandBtn.addEventListener('click', () => {
    state.collapsed = false;
    saveState();
    render();
  });

  autoAdvanceInput.addEventListener('change', () => {
    state.autoAdvance = autoAdvanceInput.checked;
    saveState();
  });

  editorForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const cleaned = cleanAlbumLists(
      parseLines(pinnedTextarea.value),
      parseLines(othersTextarea.value),
    );
    state.pinned = cleaned.pinned;
    state.others = cleaned.others;
    await saveState();
    editing = false;
    filterInput.value = '';
    setStatus(`Saved ${state.pinned.length} pinned, ${state.others.length} other.`, 'ok');
    render();
  });

  filterInput.addEventListener('input', () => {
    highlightIndex = 0;
    renderList();
  });

  for (const eventType of ['keydown', 'keyup', 'keypress']) {
    panel.addEventListener(eventType, (event) => {
      if (isEditableTarget(event)) event.stopPropagation();
    });
  }

  editorForm.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeEditor();
    }
  });

  filterInput.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      filterInput.value = '';
      filterInput.blur();
      renderList();
      return;
    }
    if (!filteredAlbums.length) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      highlightIndex = (highlightIndex + 1) % filteredAlbums.length;
      renderList();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      highlightIndex = (highlightIndex - 1 + filteredAlbums.length) % filteredAlbums.length;
      renderList();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      fileIntoAlbum(filteredAlbums[highlightIndex], { clearFilter: true });
    }
  });

  function isEditableTarget(event) {
    const target = event.composedPath()[0];
    if (!(target instanceof HTMLElement)) return false;
    return target.matches('input, textarea, select') || target.isContentEditable;
  }

  window.addEventListener(
    'keydown',
    (event) => {
      if (event.key === 'Escape') scheduleGridSync();
      if (state.collapsed || editing || busy) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (isEditableTarget(event)) return;
      if (isPhotosOverlayOpen()) return;

      if (event.key === '/') {
        event.preventDefault();
        event.stopPropagation();
        filterInput.focus();
        filterInput.select();
        return;
      }

      const hotkeyIndex = HOTKEYS.indexOf(event.key);
      if (hotkeyIndex !== -1 && hotkeyIndex < state.pinned.length) {
        event.preventDefault();
        event.stopPropagation();
        fileIntoAlbum(state.pinned[hotkeyIndex]);
      }
    },
    true,
  );

  loadState();
})();
