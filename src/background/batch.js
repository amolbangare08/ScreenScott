/**
 * Batch capture orchestrator.
 *
 * Iterates a list of tab IDs, activating each in turn and capturing it with
 * the requested engine. Streams per-tab progress events back via
 * chrome.runtime.sendMessage so the picker UI can render them live.
 *
 * Cancellable: a shared in-flight token can be flipped from outside (the
 * picker disconnect or an explicit cancel message) to abort between captures.
 */

import {
  captureVisible,
  captureFullPageCDP,
  captureFullPageStitch,
  captureWithDevice,
} from './capture.js';
import { isRestrictedUrl, safeFilenameStem, sleep } from './util.js';
import { ZipBuilder, sanitizeFilename, uniquifyFilename, dataUrlToBytes } from './zip.js';

const PROGRESS_CHANNEL = 'ScreenScott-batch-progress';

// Settle time after activating a tab — gives the renderer time to paint fully.
// Longer = better quality; shorter = faster batch. 1200ms is a safe default.
const TAB_ACTIVATE_SETTLE_MS = 1200;

// Gap between consecutive tab captures to stay under Chrome's
// captureVisibleTab rate limit (2 calls/sec across all calls).
const INTER_TAB_GAP_MS = 1000;

/**
 * Run the batch.
 *
 * @param {object} opts
 * @param {Array<{key:string|number, tabId?:number, url?:string, title?:string}>} opts.items
 *        Pages to capture, in order. Items with a tabId use that tab; items with
 *        only a url reuse an open tab on that URL or open a temporary one.
 * @param {Array<object>} [opts.devices]  Device presets; native/omitted = window as-is.
 * @param {'full'|'visible'} opts.mode
 * @param {'png'|'jpeg'} opts.format
 * @param {() => boolean} [opts.isCancelled]  Polled between captures.
 */
export async function runBatch({ items, tabIds, devices, mode = 'full', format = 'png', isCancelled }) {
  if (!items && Array.isArray(tabIds)) items = tabIds.map(id => ({ key: id, tabId: id }));
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error('No pages selected.');
  }
  if (!Array.isArray(devices) || devices.length === 0) devices = [{ id: 'native', label: 'Current window' }];

  const ext = format === 'jpeg' ? 'jpg' : 'png';
  const useFolders = devices.length > 1;
  const usedNames = new Set();
  const results = [];
  const zip = new ZipBuilder();
  const total = items.length;

  const originalActiveTab = await getActiveTabSafely();

  try {
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const key = item.key ?? item.tabId ?? item.url;

      if (isCancelled?.()) {
        emit({ phase: 'cancelled', current: i, total });
        return { ok: false, results, cancelled: true };
      }

      let tab;
      let tempTab = false;
      try {
        ({ tab, temp: tempTab } = await resolveTab(item));
      } catch (err) {
        const error = err?.message || 'Could not open page.';
        results.push({ tabId: key, ok: false, name: item.title, error });
        emit({ phase: 'tab-failed', tabId: key, current: i + 1, total, error });
        continue;
      }

      try {
        if (isRestrictedUrl(tab.url)) {
          results.push({ tabId: key, ok: false, name: tab.title, error: 'Restricted page.' });
          emit({ phase: 'tab-failed', tabId: key, current: i + 1, total, error: 'Restricted page.' });
          continue;
        }

        emit({ phase: 'tab-start', tabId: key, current: i + 1, total, title: tab.title, url: tab.url });

        await activateAndSettle(tab);

        // Held pages carry their own mode and the scroll position they were held at.
        const itemMode = item.mode === 'visible' || item.mode === 'full' ? item.mode : mode;
        const scroll = itemMode === 'visible' ? item.scroll : null;

        const names = [];
        const errors = [];
        for (let d = 0; d < devices.length; d++) {
          const device = devices[d];
          if (isCancelled?.()) break;
          if (devices.length > 1) {
            emit({ phase: 'tab-device', tabId: key, device: device.label, current: i + 1, total });
          }
          try {
            const captureResult = await captureOne(tab, itemMode, format, device, scroll);
            let baseName = makeFileName(tab, ext, useFolders ? null : device);
            if (useFolders) baseName = `${sanitizeFilename(device.label, 40)}/${baseName}`;
            const finalName = uniquifyFilename(baseName, usedNames);
            await zip.addFile(finalName, dataUrlToBytes(captureResult.dataUrl), new Date());
            names.push(finalName);
          } catch (err) {
            errors.push(`${device.label}: ${err?.message || err}`);
          }
          if (d < devices.length - 1) await sleep(INTER_TAB_GAP_MS / 2);
        }

        if (names.length > 0) {
          results.push({ tabId: key, ok: true, name: names.join(', '), partialErrors: errors });
          emit({
            phase: 'tab-done', tabId: key, current: i + 1, total,
            name: names[0],
            note: errors.length ? `${names.length}/${devices.length} sizes` : (devices.length > 1 ? `${names.length} sizes` : ''),
          });
        } else {
          const error = errors.join(' · ') || 'Capture failed.';
          results.push({ tabId: key, ok: false, name: tab.title, error });
          emit({ phase: 'tab-failed', tabId: key, current: i + 1, total, error });
        }

        if (i < items.length - 1) await sleep(INTER_TAB_GAP_MS);
      } finally {
        if (tempTab) {
          try { await chrome.tabs.remove(tab.id); } catch { /* already closed */ }
        }
      }
    }

    const successes = results.filter(r => r.ok).length;
    if (successes === 0) {
      emit({ phase: 'done-empty', total, results });
      return { ok: false, results, error: 'No pages were captured.' };
    }

    emit({ phase: 'packaging', total, results });
    const blob = zip.build();
    const filename = makeArchiveName();

    emit({ phase: 'done', total, results, filename, size: blob.size });

    return { ok: true, blob, filename, results };
  } finally {
    if (originalActiveTab) {
      try { await chrome.tabs.update(originalActiveTab.id, { active: true }); }
      catch { /* tab may have closed */ }
    }
  }
}

/**
 * Find a tab for a batch item: the given tab if it still shows that page,
 * otherwise any open tab on the URL, otherwise a new temporary tab.
 */
async function resolveTab(item) {
  if (item.tabId != null) {
    try {
      const t = await chrome.tabs.get(item.tabId);
      if (!item.url || t.url === item.url) return { tab: t, temp: false };
    } catch { /* tab closed — fall through to URL lookup */ }
  }
  if (!item.url) throw new Error('Tab no longer exists.');

  const all = await chrome.tabs.query({});
  const open = all.find(t => t.url === item.url);
  if (open) return { tab: open, temp: false };

  if (isRestrictedUrl(item.url)) throw new Error('Restricted page.');
  const created = await chrome.tabs.create({ url: item.url, active: true });
  await waitForTabReady(created.id, 20000);
  return { tab: await chrome.tabs.get(created.id), temp: true };
}

/* ─────────── helpers ─────────── */

async function captureOne(tab, mode, format, device, scroll) {
  if (device && device.id !== 'native') {
    return await captureWithDevice(tab, format, device, mode, { scroll });
  }
  if (scroll) await scrollTabTo(tab.id, scroll);
  if (mode === 'visible') {
    const dataUrl = await captureVisible(tab, format);
    return { dataUrl };
  }
  // Full page: try CDP, fall back to stitch.
  try {
    return await captureFullPageCDP(tab, format);
  } catch (err) {
    console.warn('[ScreenScott] CDP failed for tab', tab.id, '→ stitch', err);
    return await captureFullPageStitch(tab, format);
  }
}

async function scrollTabTo(tabId, { x = 0, y = 0 } = {}) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: (sx, sy) => {
        document.documentElement.style.scrollBehavior = 'auto';
        window.scrollTo(sx, sy);
      },
      args: [Number(x) || 0, Number(y) || 0],
    });
    await sleep(300);
  } catch { /* non-fatal: capture from wherever the page is */ }
}

async function activateAndSettle(tab) {
  // Bring the tab to focus in its window. Required for captureVisibleTab and
  // also helps the renderer wake up if the tab was discarded.
  await chrome.tabs.update(tab.id, { active: true });
  // If the window is minimized/background, focus it too.
  try { await chrome.windows.update(tab.windowId, { focused: true }); }
  catch { /* non-fatal */ }

  // Wait for the tab to be in a usable state (not discarded, complete-ish).
  await waitForTabReady(tab.id);

  // Brief settle so any animation-on-focus has time to begin/end.
  await sleep(TAB_ACTIVATE_SETTLE_MS);
}

function waitForTabReady(tabId, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const start = Date.now();
    const tick = async () => {
      try {
        const t = await chrome.tabs.get(tabId);
        if (!t.discarded && (t.status === 'complete' || Date.now() - start > timeoutMs)) {
          return resolve();
        }
      } catch {
        return resolve(); // tab gone; let caller handle it
      }
      setTimeout(tick, 120);
    };
    tick();
  });
}

async function getActiveTabSafely() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return tab || null;
  } catch {
    return null;
  }
}

function makeFileName(tab, ext, device) {
  const rawTitle = (tab.title || '').replace(/^\(\d+\)\s*/, ''); // strip e.g. "(143) "
  const titlePart = sanitizeFilename(rawTitle, 60);
  const hostPart  = safeFilenameStem(tab.url || '');
  const devPart   = device && device.id !== 'native' ? ` — ${sanitizeFilename(device.label, 30)}` : '';
  return `${titlePart} — ${hostPart}${devPart}.${ext}`;
}

function makeArchiveName(when = new Date()) {
  const pad = n => String(n).padStart(2, '0');
  const stamp = `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())}` +
                `_${pad(when.getHours())}-${pad(when.getMinutes())}-${pad(when.getSeconds())}`;
  return `ScreenScott_batch_${stamp}.zip`;
}

function emit(payload) {
  chrome.runtime.sendMessage({ type: PROGRESS_CHANNEL, payload }).catch(() => {});
}
