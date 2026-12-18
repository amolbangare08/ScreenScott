/**
 * ScreenScott batch-capture picker.
 *
 * Loads the user's open tabs, lets them choose which to capture, what mode
 * (Full Page / Visible Area), and what format. Streams progress from the
 * service worker into a per-tab status list and shows a final report.
 */

import { DEVICE_PRESETS, getDevice, deviceSubtitle } from '../shared/devices.js';

const PROGRESS_CHANNEL = 'ScreenScott-batch-progress';
const DEVICES_KEY = 'ScreenScott_batchDevices';
const CUSTOM_KEY = 'ScreenScott_customDevice';
const HELD_PREFIX = 'h:';
const OPEN_HELD = new URLSearchParams(location.search).get('held') === '1';
const FORMAT_KEY = 'ScreenScott_format';

const els = {
  search:        document.getElementById('search'),
  selectAll:     document.getElementById('select-all'),
  selectNone:    document.getElementById('select-none'),
  invert:        document.getElementById('invert'),
  list:          document.getElementById('tab-list'),
  loading:       document.getElementById('loading'),

  modeRadios:    document.querySelectorAll('input[name="mode"]'),

  segGroup:      document.querySelector('.seg'),
  segOptions:    document.querySelectorAll('.seg-option'),
  formatHint:    document.getElementById('format-hint'),

  summary:       document.getElementById('summary'),
  summaryCount:  document.getElementById('summary-count'),

  run:           document.getElementById('run'),

  overlay:       document.getElementById('overlay'),
  overlayTitle:  document.getElementById('overlay-title'),
  overlaySub:    document.getElementById('overlay-sub'),
  overlayCounter:document.getElementById('overlay-counter'),
  progressFill:  document.getElementById('progress-fill'),
  progressList:  document.getElementById('progress-list'),
  overlayCancel: document.getElementById('overlay-cancel'),
  overlayClose:  document.getElementById('overlay-close'),

  toast:         document.getElementById('toast'),
  deviceGrid:    document.getElementById('device-grid'),
};

const state = {
  tabs: [],                      // all tabs (excluding picker itself)
  held: [],                      // held pages (may or may not be open)
  deviceIds: new Set(['native']),
  customDevice: null,
  firstLoad: true,
  selectedIds: new Set(),
  windowOrder: [],               // window IDs in display order
  currentWindowId: null,
  filter: '',
  format: 'png',
  inProgress: false,
  progressMap: new Map(),        // tabId -> {state, name?, error?}
};

/* ─────────── Init ─────────── */

(async function init() {
  await loadFormat();
  await loadDevices();
  bindEvents();
  listenToProgress();
  await refreshTabs();
})();

/* ─────────── Tabs ─────────── */

async function refreshTabs() {
  els.loading.style.display = '';
  const response = await chrome.runtime.sendMessage({ type: 'listTabs' });
  if (!response?.ok) {
    showToast(response?.error || 'Could not load tabs.', 'error');
    return;
  }
  state.tabs = response.tabs;
  state.held = response.held || [];
  state.currentWindowId = response.currentWindowId;
  state.windowOrder = computeWindowOrder(state.tabs, state.currentWindowId);

  if (state.firstLoad) {
    state.firstLoad = false;
    if (OPEN_HELD && state.held.length) {
      // Opened via "Capture held" — select only the held pages.
      state.selectedIds = new Set(state.held.map(h => HELD_PREFIX + h.id));
    } else {
      // Pre-select all eligible (non-restricted) tabs in the user's current window.
      state.selectedIds = new Set(
        state.tabs
          .filter(t => t.windowId === state.currentWindowId && !t.restricted)
          .map(t => t.id)
      );
    }
  } else {
    // Keep the selection, dropping anything that disappeared.
    const valid = new Set([...state.tabs.map(t => t.id), ...state.held.map(h => HELD_PREFIX + h.id)]);
    state.selectedIds = new Set([...state.selectedIds].filter(id => valid.has(id)));
  }

  renderList();
  updateSummary();
}

function computeWindowOrder(tabs, currentId) {
  const seen = new Set();
  const order = [];
  if (currentId != null) {
    order.push(currentId);
    seen.add(currentId);
  }
  for (const t of tabs) {
    if (!seen.has(t.windowId)) {
      seen.add(t.windowId);
      order.push(t.windowId);
    }
  }
  return order;
}

function renderList() {
  const filter = state.filter.toLowerCase();
  const matches = (t) =>
    !filter ||
    (t.title || '').toLowerCase().includes(filter) ||
    (t.url || '').toLowerCase().includes(filter);

  const fragment = document.createDocumentFragment();
  let totalShown = 0;

  const heldItems = state.held.map(heldAsRow).filter(matches);
  if (heldItems.length) {
    totalShown += heldItems.length;
    const group = document.createElement('section');
    group.className = 'window-group window-group--held';
    const header = document.createElement('header');
    header.className = 'window-header';
    const title = document.createElement('span');
    title.textContent = `Held pages · ${heldItems.length}`;
    const actions = document.createElement('span');
    const toggle = document.createElement('button');
    toggle.className = 'link-btn';
    toggle.type = 'button';
    toggle.textContent = allWindowSelected(heldItems) ? 'Deselect held' : 'Select held';
    toggle.addEventListener('click', () => toggleWindow(heldItems));
    const clear = document.createElement('button');
    clear.className = 'link-btn';
    clear.type = 'button';
    clear.textContent = 'Clear held';
    clear.style.marginLeft = '10px';
    clear.addEventListener('click', clearAllHeld);
    actions.append(toggle, clear);
    header.append(title, actions);
    group.append(header);
    for (const h of heldItems) group.append(renderTabRow(h));
    fragment.append(group);
  }

  for (let wIdx = 0; wIdx < state.windowOrder.length; wIdx++) {
    const wId = state.windowOrder[wIdx];
    const tabsInWindow = state.tabs
      .filter(t => t.windowId === wId && matches(t))
      .sort((a, b) => a.index - b.index);

    if (tabsInWindow.length === 0) continue;
    totalShown += tabsInWindow.length;

    const group = document.createElement('section');
    group.className = 'window-group';
    group.dataset.windowId = String(wId);

    const header = document.createElement('header');
    header.className = 'window-header';

    const title = document.createElement('span');
    title.textContent = wId === state.currentWindowId
      ? `Current window · ${tabsInWindow.length} tabs`
      : `Window ${wIdx + 1} · ${tabsInWindow.length} tabs`;

    const action = document.createElement('button');
    action.className = 'link-btn';
    action.textContent = allWindowSelected(tabsInWindow) ? 'Deselect window' : 'Select window';
    action.type = 'button';
    action.addEventListener('click', () => toggleWindow(tabsInWindow));

    header.append(title, action);
    group.append(header);

    for (const tab of tabsInWindow) group.append(renderTabRow(tab));
    fragment.append(group);
  }

  els.list.replaceChildren();
  els.loading.remove();

  if (totalShown === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    const txt = document.createElement('p');
    txt.textContent = state.filter ? 'No tabs match your search.' : 'No open tabs found.';
    empty.append(txt);
    els.list.append(empty);
  } else {
    els.list.append(fragment);
  }

  els.list.setAttribute('aria-busy', 'false');
}

function renderTabRow(tab) {
  const row = document.createElement('div');
  row.className = 'tab-row';
  row.dataset.tabId = String(tab.id);
  row.role = 'listitem';
  if (tab.restricted) row.classList.add('is-restricted');
  if (state.selectedIds.has(tab.id)) row.classList.add('is-selected');

  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.className = 'tab-checkbox';
  checkbox.checked = state.selectedIds.has(tab.id);
  checkbox.disabled = tab.restricted;
  checkbox.addEventListener('change', (e) => {
    e.stopPropagation();
    toggleSelected(tab.id, checkbox.checked);
  });

  const favWrap = document.createElement('div');
  favWrap.className = 'tab-favicon';
  if (tab.favIconUrl) {
    const img = document.createElement('img');
    img.src = tab.favIconUrl;
    img.alt = '';
    img.loading = 'lazy';
    img.addEventListener('error', () => { favWrap.replaceChildren(makeFaviconFallback(tab)); });
    favWrap.append(img);
  } else {
    favWrap.append(makeFaviconFallback(tab));
  }

  const info = document.createElement('div');
  info.className = 'tab-info';
  const title = document.createElement('span');
  title.className = 'tab-title';
  title.textContent = cleanTabTitle(tab.title) || '(untitled tab)';
  const url = document.createElement('span');
  url.className = 'tab-url';
  url.textContent = formatUrl(tab.url);
  info.append(title, url);
  if (!tab.isHeld && state.held.some(h => h.url === tab.url)) {
    const tag = document.createElement('span');
    tag.className = 'held-tag';
    tag.textContent = 'Held';
    title.append(tag);
  }

  row.append(checkbox, favWrap, info);

  if (tab.isHeld) {
    row.append(renderHeldMode(tab));
    const remove = document.createElement('button');
    remove.className = 'held-remove';
    remove.type = 'button';
    remove.title = 'Release this page';
    remove.setAttribute('aria-label', 'Release this held page');
    remove.textContent = '×';
    remove.addEventListener('click', async (e) => {
      e.stopPropagation();
      await chrome.runtime.sendMessage({ type: 'removeHeld', ids: [tab.heldId] });
      state.selectedIds.delete(tab.id);
      await refreshTabs();
    });
    row.append(remove);
  }

  // Clicking the row (not the checkbox) toggles selection.
  row.addEventListener('click', (e) => {
    if (tab.restricted) return;
    if (e.target === checkbox) return;
    const next = !state.selectedIds.has(tab.id);
    checkbox.checked = next;
    toggleSelected(tab.id, next);
  });

  return row;
}

function makeFaviconFallback(tab) {
  const span = document.createElement('span');
  span.textContent = (tab.title?.[0] || tab.url?.[8] || '·').toUpperCase();
  return span;
}

function toggleSelected(tabId, value) {
  if (value) state.selectedIds.add(tabId);
  else       state.selectedIds.delete(tabId);
  const row = els.list.querySelector(`.tab-row[data-tab-id="${CSS.escape(String(tabId))}"]`);
  if (row) row.classList.toggle('is-selected', value);
  updateSummary();
}

function toggleWindow(tabsInWindow) {
  const allSelected = allWindowSelected(tabsInWindow);
  for (const t of tabsInWindow) {
    if (t.restricted) continue;
    if (allSelected) state.selectedIds.delete(t.id);
    else             state.selectedIds.add(t.id);
  }
  renderList();
  updateSummary();
}

function allWindowSelected(tabsInWindow) {
  const selectable = tabsInWindow.filter(t => !t.restricted);
  if (selectable.length === 0) return false;
  return selectable.every(t => state.selectedIds.has(t.id));
}

function updateSummary() {
  const n = state.selectedIds.size;
  const d = state.deviceIds.size;
  let text = n === 1 ? '1 page selected' : `${n} pages selected`;
  if (n > 0 && d > 1) text += ` × ${d} sizes = ${n * d} screenshots`;
  els.summaryCount.textContent = text;
  els.run.disabled = n === 0 || d === 0 || state.inProgress;
}

function renderHeldMode(tab) {
  const seg = document.createElement('div');
  seg.className = 'row-mode';
  seg.role = 'radiogroup';
  seg.setAttribute('aria-label', 'Capture mode for this page');
  for (const [value, label] of [['full', 'Full'], ['visible', 'Visible']]) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.role = 'radio';
    const active = (tab.mode || 'full') === value;
    b.className = active ? 'is-active' : '';
    b.setAttribute('aria-checked', active ? 'true' : 'false');
    if (value === 'visible') {
      b.title = tab.scroll && tab.scroll.y > 0
        ? 'Capture the part of the page you were looking at when you held it'
        : 'Capture the top of the page, one screen high';
    } else {
      b.title = 'Capture the whole page top to bottom';
    }
    b.addEventListener('click', async (e) => {
      e.stopPropagation();
      if ((tab.mode || 'full') === value) return;
      tab.mode = value;
      const h = state.held.find(x => x.id === tab.heldId);
      if (h) h.mode = value;
      for (const btn of seg.children) {
        const on = btn === b;
        btn.classList.toggle('is-active', on);
        btn.setAttribute('aria-checked', on ? 'true' : 'false');
      }
      await chrome.runtime.sendMessage({ type: 'setHeldMode', id: tab.heldId, mode: value });
    });
    seg.append(b);
  }
  return seg;
}

function heldAsRow(h) {
  return {
    mode: h.mode || 'full',
    scroll: h.scroll || null,
    id: HELD_PREFIX + h.id,
    heldId: h.id,
    isHeld: true,
    title: h.title,
    url: h.url,
    favIconUrl: h.favIconUrl,
    tabId: h.tabId,
    restricted: false,
  };
}

async function clearAllHeld() {
  await chrome.runtime.sendMessage({ type: 'clearHeld' });
  for (const id of [...state.selectedIds]) {
    if (typeof id === 'string' && id.startsWith(HELD_PREFIX)) state.selectedIds.delete(id);
  }
  await refreshTabs();
  showToast('Held pages cleared');
}

/* ─────────── Devices ─────────── */

async function loadDevices() {
  const { [DEVICES_KEY]: stored, [CUSTOM_KEY]: custom } = await chrome.storage.sync.get([DEVICES_KEY, CUSTOM_KEY]);
  const presets = [...DEVICE_PRESETS];
  if (custom && custom.width && custom.height) {
    state.customDevice = custom;
    presets.push(getDevice('custom', custom));
  }
  if (Array.isArray(stored) && stored.length) {
    const ok = stored.filter(id => presets.some(p => p.id === id));
    if (ok.length) state.deviceIds = new Set(ok);
  }

  els.deviceGrid.replaceChildren();
  for (const d of presets) {
    const chip = document.createElement('label');
    chip.className = 'device-chip';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.value = d.id;
    cb.checked = state.deviceIds.has(d.id);
    cb.addEventListener('change', () => {
      if (cb.checked) state.deviceIds.add(d.id);
      else state.deviceIds.delete(d.id);
      chrome.storage.sync.set({ [DEVICES_KEY]: [...state.deviceIds] }).catch(() => {});
      updateSummary();
    });
    const name = document.createElement('span');
    name.className = 'dc-name';
    name.textContent = d.label;
    const size = document.createElement('span');
    size.className = 'dc-size';
    size.textContent = d.id === 'native' ? 'Window as-is' : deviceSubtitle(d);
    chip.append(cb, name, size);
    els.deviceGrid.append(chip);
  }
}

/* ─────────── Format & mode ─────────── */

async function loadFormat() {
  const { [FORMAT_KEY]: stored } = await chrome.storage.sync.get(FORMAT_KEY);
  setFormat(stored === 'jpeg' ? 'jpeg' : 'png', { persist: false });
}

function setFormat(format, { persist = true } = {}) {
  state.format = format;
  els.segGroup.dataset.active = format;
  els.segOptions.forEach(opt => {
    const active = opt.dataset.format === format;
    opt.classList.toggle('is-active', active);
    opt.setAttribute('aria-checked', active ? 'true' : 'false');
  });
  els.formatHint.textContent = format === 'png'
    ? 'Lossless. Best for text and UI.'
    : 'Smaller files. Best for photos.';
  if (persist) chrome.storage.sync.set({ [FORMAT_KEY]: format }).catch(() => {});
}

function getMode() {
  const checked = Array.from(els.modeRadios).find(r => r.checked);
  return checked?.value === 'visible' ? 'visible' : 'full';
}

/* ─────────── Events ─────────── */

function bindEvents() {
  els.search.addEventListener('input', () => {
    state.filter = els.search.value;
    renderList();
  });

  els.selectAll.addEventListener('click', () => {
    for (const t of state.tabs) if (!t.restricted) state.selectedIds.add(t.id);
    for (const h of state.held) state.selectedIds.add(HELD_PREFIX + h.id);
    renderList(); updateSummary();
  });
  els.selectNone.addEventListener('click', () => {
    state.selectedIds.clear();
    renderList(); updateSummary();
  });
  els.invert.addEventListener('click', () => {
    for (const t of state.tabs) {
      if (t.restricted) continue;
      if (state.selectedIds.has(t.id)) state.selectedIds.delete(t.id);
      else state.selectedIds.add(t.id);
    }
    for (const h of state.held) {
      const k = HELD_PREFIX + h.id;
      if (state.selectedIds.has(k)) state.selectedIds.delete(k);
      else state.selectedIds.add(k);
    }
    renderList(); updateSummary();
  });

  els.segOptions.forEach(opt => opt.addEventListener('click', () => setFormat(opt.dataset.format)));

  els.run.addEventListener('click', startBatch);
  els.overlayCancel.addEventListener('click', cancelBatch);
  els.overlayClose.addEventListener('click', closeOverlay);

  // React to tabs being closed/opened while picker is open.
  chrome.tabs.onRemoved.addListener(handleTabsChanged);
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.ScreenScott_held) handleTabsChanged();
  });
  chrome.tabs.onCreated.addListener(handleTabsChanged);
  chrome.tabs.onUpdated.addListener((_id, info) => {
    if (info.title || info.url || info.favIconUrl) handleTabsChanged();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !els.overlay.hidden && els.overlayClose.hidden) {
      // Don't close while batch is still in flight.
      return;
    }
    if (e.key === 'Escape' && !els.overlay.hidden) closeOverlay();
  });
}

let refreshTimer;
function handleTabsChanged() {
  if (state.inProgress) return; // don't disrupt during batch
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(refreshTabs, 200);
}

/* ─────────── Run ─────────── */

function startBatch() {
  const tabIds = [...state.selectedIds];
  if (tabIds.length === 0 || state.deviceIds.size === 0) return;

  // Held pages first (in the order they were held), then picked tabs.
  const items = [];
  for (const h of state.held) {
    const key = HELD_PREFIX + h.id;
    if (state.selectedIds.has(key)) {
      items.push({ key, tabId: h.tabId, url: h.url, title: h.title, mode: h.mode || 'full', scroll: h.scroll || null });
    }
  }
  for (const id of tabIds) {
    if (typeof id === 'number') items.push({ key: id, tabId: id });
  }

  state.inProgress = true;
  els.run.disabled = true;
  prepareOverlay(items.map(it => it.key));
  els.overlay.hidden = false;

  // Fire-and-forget: MV3 service workers can be terminated during long batches,
  // which silently drops the sendMessage response channel. Completion is signalled
  // via batch-result / batch-error progress messages instead.
  chrome.runtime.sendMessage({
    type: 'batchCapture',
    items,
    deviceIds: [...state.deviceIds],
    customDevice: state.customDevice,
    mode: getMode(),
    format: state.format,
  }).catch((err) => {
    // Only fires if the service worker couldn't be reached at all.
    finalizeOverlay({ ok: false, error: err?.message || 'Could not reach the extension.', results: [] });
    state.inProgress = false;
    updateSummary();
  });
}

async function cancelBatch() {
  await chrome.runtime.sendMessage({ type: 'cancelBatch' }).catch(() => {});
  showToast('Cancelling…');
}

function closeOverlay() {
  els.overlay.hidden = true;
  els.overlayClose.hidden = true;
  els.overlayCancel.hidden = false;
  els.progressList.replaceChildren();
  state.progressMap.clear();
}

/* ─────────── Overlay rendering ─────────── */

function prepareOverlay(tabIds) {
  els.overlayTitle.textContent = 'Capturing pages…';
  els.overlaySub.textContent = 'Please wait — this may take a moment.';
  els.overlayCounter.textContent = `0 / ${tabIds.length}`;
  els.progressFill.style.width = '0%';
  els.overlayClose.hidden = true;
  els.overlayCancel.hidden = false;

  els.progressList.replaceChildren();
  state.progressMap.clear();

  for (const id of tabIds) {
    const tab = typeof id === 'string'
      ? state.held.find(h => HELD_PREFIX + h.id === id)
      : state.tabs.find(t => t.id === id);
    const li = document.createElement('li');
    li.className = 'progress-item';
    li.dataset.tabId = String(id);
    li.dataset.state = 'pending';

    const status = document.createElement('span');
    status.className = 'pi-status';

    const title = document.createElement('span');
    title.className = 'pi-title';
    title.textContent = cleanTabTitle(tab?.title) || `Tab ${id}`;

    const meta = document.createElement('span');
    meta.className = 'pi-meta';
    meta.textContent = '';

    li.append(status, title, meta);
    els.progressList.append(li);
    state.progressMap.set(id, { state: 'pending' });
  }
}

function listenToProgress() {
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type !== PROGRESS_CHANNEL) return;
    const p = msg.payload || {};
    const total = p.total ?? state.progressMap.size;
    const current = p.current ?? 0;

    if (p.tabId != null) {
      const li = els.progressList.querySelector(`.progress-item[data-tab-id="${CSS.escape(String(p.tabId))}"]`);
      if (li) {
        if (p.phase === 'tab-start')  setItemState(li, 'active', '');
        if (p.phase === 'tab-device') setItemState(li, 'active', p.device || '');
        if (p.phase === 'tab-done') {
          setItemState(li, 'success', p.note || '\u2713');
          state.progressMap.set(p.tabId, { state: 'success' });
        }
        if (p.phase === 'tab-failed') {
          setItemState(li, 'failed', p.error || 'failed');
          state.progressMap.set(p.tabId, { state: 'failed' });
        }
      }
      // Compute progress from local state — reliable even if messages arrive out of order.
      const done = [...state.progressMap.values()].filter(v => v.state === 'success' || v.state === 'failed').length;
      const tot  = state.progressMap.size;
      if (tot > 0) {
        els.overlayCounter.textContent = `${done} / ${tot}`;
        els.progressFill.style.width   = `${Math.round(done / tot * 100)}%`;
      }
    }

    if (p.phase === 'packaging') {
      els.overlayTitle.textContent = 'Packaging ZIP…';
      els.overlaySub.textContent = 'Building the archive.';
    }
    if (p.phase === 'cancelled') {
      els.overlayTitle.textContent = 'Cancelled';
      els.overlaySub.textContent = `Stopped after ${current} of ${total} tabs.`;
    }

    // Batch completion signals (fire-and-forget pattern).
    if (p.phase === 'batch-result') {
      const n = p.results?.length ?? state.progressMap.size;
      const ok = p.results?.filter(r => r.ok).length ?? n;
      // Ensure counter and bar reflect completion before finalizing.
      els.overlayCounter.textContent = `${n} / ${n}`;
      els.progressFill.style.width = '100%';
      finalizeOverlay({ ok: true, filename: p.filename, downloadId: p.downloadId, results: p.results || [] });
      state.inProgress = false;
      updateSummary();
    }
    if (p.phase === 'batch-error') {
      const n = state.progressMap.size;
      els.overlayCounter.textContent = `${n} / ${n}`;
      finalizeOverlay({ ok: false, error: p.error || 'Batch failed.', results: p.results || [] });
      state.inProgress = false;
      updateSummary();
    }
  });
}

function setItemState(li, st, metaText) {
  li.dataset.state = st;
  const meta = li.querySelector('.pi-meta');
  if (meta) meta.textContent = metaText || '';
  const status = li.querySelector('.pi-status');
  if (status) {
    status.replaceChildren();
    if (st === 'success') status.textContent = '✓';
    if (st === 'failed')  status.textContent = '!';
  }
}

function finalizeOverlay({ ok, error, results = [], filename, downloadId }) {
  const successCount = results.filter(r => r.ok).length;
  const failCount = results.filter(r => !r.ok).length;

  if (ok && filename) {
    els.overlayTitle.textContent = 'Done';
    els.overlaySub.textContent =
      failCount === 0
        ? `Captured ${successCount} page${successCount === 1 ? '' : 's'} into ${filename}.`
        : `Captured ${successCount} of ${successCount + failCount} pages into ${filename}.`;
    els.progressFill.style.width = '100%';
    showToast(`Saved ${filename} to Downloads`, 'success');
  } else {
    els.overlayTitle.textContent = failCount && successCount === 0 ? 'No tabs captured' : 'Stopped';
    els.overlaySub.textContent = error || 'Some tabs could not be captured.';
  }

  els.overlayCancel.hidden = true;
  els.overlayClose.hidden = false;
}

/* ─────────── Helpers ─────────── */

function formatUrl(url) {
  if (!url) return '';
  try {
    const u = new URL(url);
    let path = u.pathname + (u.search ? u.search : '');
    if (path.length > 60) path = path.slice(0, 59) + '\u2026';
    return u.host + (path === '/' ? '' : path);
  } catch {
    return url;
  }
}

/**
 * Strip leading notification-count prefix like "(143) " that browsers
 * (e.g. YouTube) prepend to the page title when there are unread items.
 */
function cleanTabTitle(title) {
  return (title || '').replace(/^\(\d+\)\s*/, '');
}

let toastTimer;
function showToast(message, tone = 'info') {
  els.toast.hidden = false;
  els.toast.dataset.tone = tone;
  els.toast.textContent = message;
  void els.toast.offsetWidth;
  els.toast.classList.add('is-visible');

  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.toast.classList.remove('is-visible');
    setTimeout(() => { els.toast.hidden = true; }, 220);
  }, 2400);
}
