/**
 * ScreenScott popup controller.
 *
 * - Tracks the user's preferred output format in chrome.storage.sync.
 * - Sends capture requests to the service worker.
 * - Reflects progress / error states inline; the success path closes the popup
 *   automatically when Chrome focuses the new viewer tab.
 */

import { DEVICE_PRESETS, getDevice, deviceSubtitle } from '../shared/devices.js';

const PROGRESS_CHANNEL = 'ScreenScott-progress';
const DEVICE_KEY = 'ScreenScott_device';
const CUSTOM_KEY = 'ScreenScott_customDevice';
const FORMAT_KEY = 'ScreenScott_format';

const els = {
  status:        document.getElementById('status'),
  statusText:    document.getElementById('status-text'),
  progress:      document.getElementById('progress'),
  toast:         document.getElementById('toast'),
  formatHint:    document.getElementById('format-hint'),
  formatGroup:   document.querySelector('.seg'),
  formatOptions: document.querySelectorAll('.seg-option'),
  captureButtons: document.querySelectorAll('.capture-btn'),
  holdBtn:       document.getElementById('hold-btn'),
  holdLabel:     document.getElementById('hold-label'),
  heldBtn:       document.getElementById('held-btn'),
  heldCount:     document.getElementById('held-count'),
  device:        document.getElementById('device'),
  deviceHint:    document.getElementById('device-hint'),
  customBox:     document.getElementById('custom-device'),
  customW:       document.getElementById('custom-w'),
  customH:       document.getElementById('custom-h'),
  customS:       document.getElementById('custom-s'),
  customM:       document.getElementById('custom-m'),
};

const PHASE_TEXT = {
  attaching:  'Connecting to page…',
  measuring:  'Measuring page…',
  resizing:   'Preparing surface…',
  capturing:  'Capturing screenshot…',
  preparing:  'Preparing page…',
  stitching:  'Stitching slices…',
  fallback:   'Switching to fallback engine…',
  encoding:   'Encoding image…',
  opening:    'Opening viewer…',
};

let busy = false;

/* ─────────────────────────────────────────────────────────────────────────
   Init
   ───────────────────────────────────────────────────────────────────────── */

(async function init() {
  await loadFormat();
  await loadDevice();
  bindEvents();
  refreshHold();
  listenToProgress();
})();

/* ─────────────────────────────────────────────────────────────────────────
   Format preference
   ───────────────────────────────────────────────────────────────────────── */

async function loadFormat() {
  const { [FORMAT_KEY]: stored } = await chrome.storage.sync.get(FORMAT_KEY);
  const format = (stored === 'jpeg' || stored === 'png') ? stored : 'png';
  setFormat(format, { persist: false });
}

async function setFormat(format, { persist = true } = {}) {
  els.formatGroup.dataset.active = format;
  els.formatOptions.forEach(opt => {
    const active = opt.dataset.format === format;
    opt.classList.toggle('is-active', active);
    opt.setAttribute('aria-checked', active ? 'true' : 'false');
  });
  els.formatHint.textContent = format === 'png'
    ? 'Lossless'
    : 'Smaller files';
  if (persist) await chrome.storage.sync.set({ [FORMAT_KEY]: format });
}

function getFormat() {
  return els.formatGroup.dataset.active === 'jpeg' ? 'jpeg' : 'png';
}

/* ─────────────────────────────────────────────────────────────────────────
   Device preset
   ───────────────────────────────────────────────────────────────────────── */

async function loadDevice() {
  const groups = new Map();
  for (const d of DEVICE_PRESETS) {
    if (!groups.has(d.group)) {
      const og = document.createElement('optgroup');
      og.label = d.group;
      groups.set(d.group, og);
      els.device.append(og);
    }
    const opt = document.createElement('option');
    opt.value = d.id;
    opt.textContent = d.label;
    groups.get(d.group).append(opt);
  }
  const custom = document.createElement('option');
  custom.value = 'custom';
  custom.textContent = 'Custom size…';
  els.device.append(custom);

  const { [DEVICE_KEY]: id, [CUSTOM_KEY]: c } = await chrome.storage.sync.get([DEVICE_KEY, CUSTOM_KEY]);
  if (c) {
    els.customW.value = c.width ?? '';
    els.customH.value = c.height ?? '';
    els.customS.value = c.scale ?? '';
    els.customM.checked = !!c.mobile;
  }
  els.device.value = id && (id === 'custom' || DEVICE_PRESETS.some(d => d.id === id)) ? id : 'native';
  updateDeviceUi();
}

function readCustom() {
  return {
    width: els.customW.value,
    height: els.customH.value,
    scale: els.customS.value,
    mobile: els.customM.checked,
  };
}

function updateDeviceUi() {
  const isCustom = els.device.value === 'custom';
  els.customBox.hidden = !isCustom;
  els.deviceHint.textContent = deviceSubtitle(getDevice(els.device.value, readCustom()));
}

function saveDevice() {
  updateDeviceUi();
  chrome.storage.sync.set({ [DEVICE_KEY]: els.device.value, [CUSTOM_KEY]: readCustom() }).catch(() => {});
}

/* ─────────────────────────────────────────────────────────────────────────
   Hold this page
   ───────────────────────────────────────────────────────────────────────── */

async function refreshHold() {
  const tab = await getActiveTab();
  const res = await chrome.runtime.sendMessage({ type: 'heldState', tabId: tab?.id });
  if (!res?.ok) return;
  renderHold(res.currentHeld, res.held.length);
  const restricted = !tab?.url || /^(chrome|edge|about|chrome-extension|view-source|devtools|file):/i.test(tab.url);
  els.holdBtn.disabled = restricted;
  if (restricted) els.holdLabel.textContent = "Can't hold this page";
}

function renderHold(isHeld, count) {
  els.holdBtn.setAttribute('aria-pressed', isHeld ? 'true' : 'false');
  els.holdLabel.textContent = isHeld ? 'Held · release' : 'Hold this page';
  els.heldCount.textContent = String(count);
  els.heldBtn.disabled = count === 0;
}

async function onHoldClick() {
  const tab = await getActiveTab();
  if (!tab) return;
  const res = await chrome.runtime.sendMessage({ type: 'toggleHeld', tabId: tab.id });
  if (!res) {
    showToast('Extension was updated — reload it at chrome://extensions, then try again.', 'error');
    return;
  }
  if (!res.ok) { showToast(res.error || 'Could not hold this page.', 'error'); return; }
  renderHold(res.held, res.count);
  showToast(res.held ? `Page held · ${res.count} waiting` : 'Page released', res.held ? 'success' : 'info');
}

async function onHeldCaptureClick() {
  const res = await chrome.runtime.sendMessage({ type: 'openPicker', held: true });
  if (!res?.ok) showToast(res?.error || 'Could not open the picker.', 'error');
}

/* ─────────────────────────────────────────────────────────────────────────
   Events
   ───────────────────────────────────────────────────────────────────────── */

function bindEvents() {
  els.formatOptions.forEach(opt => {
    opt.addEventListener('click', () => setFormat(opt.dataset.format));
  });

  els.captureButtons.forEach(btn => {
    btn.addEventListener('click', () => onCaptureClick(btn));
  });

  els.holdBtn.addEventListener('click', onHoldClick);
  els.heldBtn.addEventListener('click', onHeldCaptureClick);
  els.device.addEventListener('change', saveDevice);
  [els.customW, els.customH, els.customS, els.customM].forEach(el => el.addEventListener('change', saveDevice));

  // Keyboard: Enter on focused button is native; add `1` and `2` as quick keys.
  document.addEventListener('keydown', (e) => {
    if (busy) return;
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
    if (e.key === 'h' || e.key === 'H') { onHoldClick(); return; }
    if (e.key === '1') document.querySelector('[data-action="full"]')?.click();
    if (e.key === '2') document.querySelector('[data-action="visible"]')?.click();
    if (e.key === '3') document.querySelector('[data-action="batch"]')?.click();
  });
}

async function onCaptureClick(btn) {
  if (busy) return;
  const action = btn.dataset.action; // 'full' | 'visible' | 'batch'

  if (action === 'batch') {
    setBusy(true, 'Opening tab picker…');
    try {
      const response = await chrome.runtime.sendMessage({ type: 'openPicker' });
      if (!response?.ok) throw new Error(response?.error || 'Could not open the picker.');
      // Popup closes automatically as the new tab takes focus.
    } catch (err) {
      setBusy(false);
      setStatus('error', truncate(err.message || 'Could not open the picker.', 80));
      showToast(err.message || 'Could not open the picker.', 'error');
    }
    return;
  }

  const format = getFormat();
  setBusy(true, action === 'full' ? 'Starting full-page capture…' : 'Capturing visible area…');

  try {
    const tab = await getActiveTab();
    if (!tab) throw new Error('No active tab to capture.');

    const response = await chrome.runtime.sendMessage({
      type: 'capture',
      mode: action === 'full' ? 'full' : 'visible',
      format,
      tabId: tab.id,
      deviceId: els.device.value,
      customDevice: readCustom(),
    });

    if (!response?.ok) throw new Error(response?.error || 'Capture failed.');
    setStatus('done', 'Opening viewer…');
  } catch (err) {
    setBusy(false);
    setStatus('error', truncate(err.message || 'Something went wrong.', 80));
    showToast(err.message || 'Capture failed.', 'error');
  }
}

/* ─────────────────────────────────────────────────────────────────────────
   Service-worker progress
   ───────────────────────────────────────────────────────────────────────── */

function listenToProgress() {
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type !== PROGRESS_CHANNEL) return;
    const phase = msg.payload?.phase;
    if (!phase) return;

    let text = PHASE_TEXT[phase] || 'Working…';
    if (phase === 'stitching' && msg.payload?.total) {
      text = `Stitching slice ${msg.payload.current} of ${msg.payload.total}…`;
    }
    setStatus('busy', text);
  });
}

/* ─────────────────────────────────────────────────────────────────────────
   UI helpers
   ───────────────────────────────────────────────────────────────────────── */

function setBusy(value, text) {
  busy = value;
  els.captureButtons.forEach(btn => { btn.disabled = value; });
  if (value) {
    setStatus('busy', text || 'Working…');
  }
}

function setStatus(state, text) {
  els.status.dataset.state = state;
  els.statusText.textContent = text;
  els.progress.hidden = state !== 'busy';
}

let toastTimer;
function showToast(message, tone = 'info') {
  els.toast.hidden = false;
  els.toast.dataset.tone = tone;
  els.toast.textContent = message;
  // Force reflow so the transition runs.
  void els.toast.offsetWidth;
  els.toast.classList.add('is-visible');

  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.toast.classList.remove('is-visible');
    setTimeout(() => { els.toast.hidden = true; }, 220);
  }, 3500);
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

function truncate(str, max) {
  if (!str) return '';
  return str.length > max ? str.slice(0, max - 1) + '…' : str;
}
