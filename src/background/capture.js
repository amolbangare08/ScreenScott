/**
 * Capture engines for ScreenScott.
 *
 * Three modes are exposed:
 *   - captureVisible()        : single-shot of the visible viewport via tabs API.
 *   - captureFullPageCDP()    : single-shot full page via Chrome DevTools Protocol.
 *   - captureFullPageStitch() : scroll-and-stitch fallback for restricted pages.
 *
 * The orchestration layer (service-worker.js) decides when to fall back from
 * CDP to stitch — these functions just do their job and throw on failure.
 */

import { sleep } from './util.js';

// Hard cap to avoid OffscreenCanvas allocation failures on extremely tall pages.
// 32767 is the max canvas dimension in most browsers; we leave headroom.
const MAX_CAPTURE_DIMENSION = 30000;

// captureVisibleTab is rate-limited to ~2 calls/sec. Use a generous gap
// to stay comfortably under the limit, especially during batch captures.
const STITCH_CAPTURE_GAP_MS = 1200;
const STITCH_SETTLE_MS = 350;

// Time for a page to re-layout after a device viewport override.
const DEVICE_REFLOW_MS = 700;

// Time for a layout to settle after the viewport is enlarged.
const INNER_SCROLL_SETTLE_MS = 600;

/* ─────────────────────────────────────────────────────────────────────────
   1. Visible-area capture
   ───────────────────────────────────────────────────────────────────────── */

export async function captureVisible(tab, format = 'png') {
  const opts = format === 'jpeg' ? { format: 'jpeg', quality: 100 } : { format: 'png' };
  const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, opts);
  if (!dataUrl) throw new Error('Browser returned an empty capture.');
  return dataUrl;
}

/* ─────────────────────────────────────────────────────────────────────────
   2. Full-page capture via Chrome DevTools Protocol
   ───────────────────────────────────────────────────────────────────────── */

export async function captureFullPageCDP(tab, format = 'png', { onProgress } = {}) {
  const target = { tabId: tab.id };
  const protocolVersion = '1.3';

  // Query the page's actual devicePixelRatio so we render at native resolution.
  // Failure is non-fatal — we fall back to 1.
  let dpr = 1;
  try {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => window.devicePixelRatio || 1,
    });
    if (typeof result === 'number' && result > 0) dpr = result;
  } catch (_) { /* CSP-restricted; default DPR is fine */ }

  // Pre-trigger lazy-loaded content. Best-effort — failure is non-fatal.
  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: triggerLazyLoadInPage,
    });
  } catch (_) { /* CSP may block script injection; capture can still proceed */ }

  onProgress?.({ phase: 'attaching' });
  await chrome.debugger.attach(target, protocolVersion);

  try {
    await chrome.debugger.sendCommand(target, 'Page.enable');

    onProgress?.({ phase: 'measuring' });
    // App-style pages (dashboards) scroll an inner panel instead of the page.
    // Grow the viewport until that panel fits, so its content is captured too.
    const expanded = await expandForInnerScroll(target, { dpr, mobile: false });

    const metrics = await chrome.debugger.sendCommand(target, 'Page.getLayoutMetrics');
    const content = metrics.cssContentSize ?? metrics.contentSize;
    if (!content) throw new Error('Could not read page layout metrics.');

    const cssWidth  = Math.max(1, Math.ceil(content.width));
    const cssHeight = Math.max(1, Math.ceil(content.height), expanded?.height || 0);
    const pxWidth   = Math.round(cssWidth  * dpr);
    const pxHeight  = Math.round(cssHeight * dpr);

    if (pxWidth > MAX_CAPTURE_DIMENSION || pxHeight > MAX_CAPTURE_DIMENSION) {
      throw new Error(
        `Page is too large to capture in one shot (${pxWidth}×${pxHeight}px). ` +
        `Maximum supported is ${MAX_CAPTURE_DIMENSION}px on either side.`
      );
    }

    onProgress?.({ phase: 'capturing' });
    const result = await chrome.debugger.sendCommand(target, 'Page.captureScreenshot', {
      format,
      quality: format === 'jpeg' ? 100 : undefined,
      captureBeyondViewport: true,
      fromSurface: true,
      optimizeForSpeed: false,
      clip: {
        x: 0,
        y: 0,
        width: cssWidth,
        height: cssHeight,
        scale: 1, // Chrome already renders at the page's device pixel ratio
      },
    });

    if (!result?.data) throw new Error('Capture returned no image data.');
    return {
      dataUrl: `data:image/${format};base64,${result.data}`,
      width: pxWidth,
      height: pxHeight,
    };
  } finally {
    try { await chrome.debugger.sendCommand(target, 'Emulation.clearDeviceMetricsOverride'); } catch (_) {}
    try { await chrome.debugger.detach(target); } catch (_) { /* tab may have closed; non-fatal */ }
  }
}

/* ─────────────────────────────────────────────────────────────────────────
   2b. Device-emulated capture (mobile / tablet / laptop presets)
   Uses CDP Emulation to give the page a different viewport + DPR, so
   responsive layouts render exactly as they would on that device.
   ───────────────────────────────────────────────────────────────────────── */

export async function captureWithDevice(tab, format = 'png', device, mode = 'full', { onProgress, scroll } = {}) {
  if (!device || device.id === 'native') throw new Error('No device preset given.');
  const target = { tabId: tab.id };

  onProgress?.({ phase: 'attaching' });
  await chrome.debugger.attach(target, '1.3');

  try {
    await chrome.debugger.sendCommand(target, 'Page.enable');

    onProgress?.({ phase: 'resizing' });
    await chrome.debugger.sendCommand(target, 'Emulation.setDeviceMetricsOverride', {
      width: device.width,
      height: device.height,
      deviceScaleFactor: device.scale,
      mobile: !!device.mobile,
      screenWidth: device.width,
      screenHeight: device.height,
    });
    if (device.mobile) {
      await chrome.debugger.sendCommand(target, 'Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 }).catch(() => {});
    }
    if (device.userAgent) {
      await chrome.debugger.sendCommand(target, 'Emulation.setUserAgentOverride', { userAgent: device.userAgent }).catch(() => {});
    }

    // Let the page reflow for the new viewport (media queries, resize handlers).
    await sleep(DEVICE_REFLOW_MS);

    if (mode === 'full') {
      // Scroll through once so lazy content loads at the new size.
      await chrome.debugger.sendCommand(target, 'Runtime.evaluate', {
        expression: `(${triggerLazyLoadInPage.toString()})()`,
        awaitPromise: true,
      }).catch(() => {});
    }

    if (mode === 'visible' && scroll) {
      await chrome.debugger.sendCommand(target, 'Runtime.evaluate', {
        expression: `window.scrollTo(${Number(scroll.x) || 0}, ${Number(scroll.y) || 0})`,
      }).catch(() => {});
      await sleep(250);
    }

    onProgress?.({ phase: 'measuring' });
    let cssWidth = device.width;
    let cssHeight = device.height;
    if (mode === 'full') {
      const expanded = await expandForInnerScroll(target, {
        dpr: device.scale,
        mobile: !!device.mobile,
        width: device.width,
        height: device.height,
      });
      if (expanded) cssHeight = expanded.height;
      const metrics = await chrome.debugger.sendCommand(target, 'Page.getLayoutMetrics');
      const content = metrics.cssContentSize ?? metrics.contentSize;
      if (content) {
        cssWidth = Math.max(device.width, Math.ceil(content.width));
        cssHeight = Math.max(cssHeight, Math.ceil(content.height));
      }
    }

    // Very long pages at 3x DPR can blow past canvas limits — scale down
    // just enough to fit rather than failing.
    let scale = 1; // relative to emulated DPR (captureScreenshot already applies it)
    const maxSide = Math.max(cssWidth, cssHeight) * device.scale;
    if (maxSide > MAX_CAPTURE_DIMENSION) scale = MAX_CAPTURE_DIMENSION / maxSide;

    onProgress?.({ phase: 'capturing' });
    const result = await chrome.debugger.sendCommand(target, 'Page.captureScreenshot', {
      format,
      quality: format === 'jpeg' ? 100 : undefined,
      captureBeyondViewport: mode === 'full',
      fromSurface: true,
      clip: { x: 0, y: 0, width: cssWidth, height: cssHeight, scale },
    });
    if (!result?.data) throw new Error('Capture returned no image data.');

    return {
      dataUrl: `data:image/${format};base64,${result.data}`,
      width: Math.round(cssWidth * device.scale * scale),
      height: Math.round(cssHeight * device.scale * scale),
    };
  } finally {
    // Detaching the debugger drops every Emulation override, restoring the tab.
    try { await chrome.debugger.sendCommand(target, 'Emulation.clearDeviceMetricsOverride'); } catch (_) {}
    try { await chrome.debugger.detach(target); } catch (_) { /* tab may have closed */ }
  }
}

/* ─────────────────────────────────────────────────────────────────────────
   Inner-scroll expansion
   Many web apps lock <body> to the window height and scroll a panel inside
   it, so the "page" is only one screen tall. We find the tallest scrollable
   panel and enlarge the emulated viewport by the hidden amount, repeating
   until it no longer scrolls. Layouts sized with 100vh / h-screen stretch
   with the viewport, so the whole panel ends up on screen.
   Returns { width, height } in CSS px, or null if nothing needed expanding.
   The override is cleared when the debugger detaches.
   ───────────────────────────────────────────────────────────────────────── */

const INNER_SCROLL_PROBE = `(() => {
  const vw = window.innerWidth, vh = window.innerHeight;
  const doc = document.scrollingElement || document.documentElement;
  const pageScrolls = doc.scrollHeight > vh + 4;
  let extra = 0;
  for (const el of document.querySelectorAll('body *')) {
    if (el.clientHeight < vh * 0.3 || el.clientWidth < vw * 0.3) continue;
    const oy = getComputedStyle(el).overflowY;
    if (!/(auto|scroll|overlay)/.test(oy)) continue;
    const d = el.scrollHeight - el.clientHeight;
    if (d > extra) extra = d;
  }
  return { vw, vh, extra, pageScrolls };
})()`;

async function probeInnerScroll(target) {
  const res = await chrome.debugger.sendCommand(target, 'Runtime.evaluate', {
    expression: INNER_SCROLL_PROBE,
    returnByValue: true,
  });
  return res?.result?.value || null;
}

async function expandForInnerScroll(target, { dpr = 1, mobile = false, width, height } = {}) {
  let probe;
  try { probe = await probeInnerScroll(target); } catch { return null; }
  if (!probe || probe.pageScrolls || probe.extra <= 4) return null;

  const baseWidth = width || probe.vw;
  const maxHeight = Math.floor(MAX_CAPTURE_DIMENSION / Math.max(1, dpr));
  let targetHeight = (height || probe.vh) + probe.extra;

  for (let i = 0; i < 5; i++) {
    targetHeight = Math.min(maxHeight, Math.ceil(targetHeight));
    await chrome.debugger.sendCommand(target, 'Emulation.setDeviceMetricsOverride', {
      width: baseWidth,
      height: targetHeight,
      deviceScaleFactor: dpr,
      mobile,
    });
    await sleep(INNER_SCROLL_SETTLE_MS);
    if (targetHeight >= maxHeight) break;

    const next = await probeInnerScroll(target).catch(() => null);
    if (!next || next.extra <= 4) break;       // panel fits now
    targetHeight += next.extra;                 // content grew (lazy load) — go again
  }

  return { width: baseWidth, height: targetHeight };
}

/* ─────────────────────────────────────────────────────────────────────────
   3. Full-page capture via scroll-and-stitch (fallback)
   ───────────────────────────────────────────────────────────────────────── */

export async function captureFullPageStitch(tab, format = 'png', { onProgress } = {}) {
  onProgress?.({ phase: 'preparing' });

  const [{ result: prep }] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: prepareForStitch,
  });
  if (!prep) throw new Error('Could not measure the page.');

  const { totalWidth, totalHeight, viewportWidth, viewportHeight, dpr } = prep;
  const pxWidth  = Math.round(totalWidth  * dpr);
  const pxHeight = Math.round(totalHeight * dpr);

  if (pxWidth > MAX_CAPTURE_DIMENSION || pxHeight > MAX_CAPTURE_DIMENSION) {
    await restorePage(tab.id);
    throw new Error(
      `Page is too large to capture (${pxWidth}×${pxHeight}px). ` +
      `Maximum supported is ${MAX_CAPTURE_DIMENSION}px on either side.`
    );
  }

  // Pre-scroll to trigger lazy-loaded content.
  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: triggerLazyLoadInPage,
    });
  } catch (_) { /* non-fatal */ }

  const canvas = new OffscreenCanvas(pxWidth, pxHeight);
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    await restorePage(tab.id);
    throw new Error('Could not allocate a canvas for stitching.');
  }

  try {
    const cols = Math.max(1, Math.ceil(totalWidth / viewportWidth));
    const rows = Math.max(1, Math.ceil(totalHeight / viewportHeight));
    const totalSlices = cols * rows;
    let sliceIndex = 0;

    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const requestedX = c * viewportWidth;
        const requestedY = r * viewportHeight;

        // Scroll and read back the *actual* scroll position — pages may clamp.
        const [{ result: scrollPos }] = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: (sx, sy) => {
            window.scrollTo(sx, sy);
            return { x: window.scrollX, y: window.scrollY };
          },
          args: [requestedX, requestedY],
        });

        await sleep(STITCH_SETTLE_MS);

        const sliceDataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
        const blob = await (await fetch(sliceDataUrl)).blob();
        const bitmap = await createImageBitmap(blob);

        ctx.drawImage(
          bitmap,
          Math.round(scrollPos.x * dpr),
          Math.round(scrollPos.y * dpr),
        );
        bitmap.close();

        sliceIndex++;
        onProgress?.({ phase: 'stitching', current: sliceIndex, total: totalSlices });

        // Throttle to stay under captureVisibleTab's rate limit.
        if (sliceIndex < totalSlices) await sleep(STITCH_CAPTURE_GAP_MS);
      }
    }

    onProgress?.({ phase: 'encoding' });
    const blob = await canvas.convertToBlob({
      type: format === 'jpeg' ? 'image/jpeg' : 'image/png',
      quality: format === 'jpeg' ? 1.0 : undefined,
    });
    const dataUrl = await blobToDataUrl(blob);

    return { dataUrl, width: pxWidth, height: pxHeight };
  } finally {
    await restorePage(tab.id);
  }
}

async function restorePage(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, func: restoreAfterStitch });
  } catch (_) { /* tab may have navigated away; non-fatal */ }
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error || new Error('Failed to read blob.'));
    reader.readAsDataURL(blob);
  });
}

/* ─────────────────────────────────────────────────────────────────────────
   In-page helpers (executed via chrome.scripting.executeScript)
   These run as plain functions in the page's isolated world — they must be
   self-contained and free of imports or outer-scope references.
   ───────────────────────────────────────────────────────────────────────── */

function triggerLazyLoadInPage() {
  return new Promise(resolve => {
    const startX = window.scrollX;
    const startY = window.scrollY;
    const totalHeight = Math.max(
      document.documentElement.scrollHeight,
      document.body ? document.body.scrollHeight : 0
    );
    const step = Math.max(200, window.innerHeight);
    let y = 0;
    const id = setInterval(() => {
      window.scrollTo(0, y);
      y += step;
      if (y >= totalHeight) {
        clearInterval(id);
        // Wait one frame for any IntersectionObservers to fire.
        requestAnimationFrame(() => {
          window.scrollTo(startX, startY);
          setTimeout(resolve, 80);
        });
      }
    }, 30);
  });
}

function prepareForStitch() {
  const docEl = document.documentElement;
  const body = document.body;

  const original = {
    scrollX: window.scrollX,
    scrollY: window.scrollY,
    htmlOverflow: docEl.style.overflow,
    htmlScrollBehavior: docEl.style.scrollBehavior,
    bodyOverflow: body ? body.style.overflow : '',
  };

  const modifiedElements = [];
  const all = document.querySelectorAll('*');
  for (let i = 0; i < all.length; i++) {
    const el = all[i];
    const cs = getComputedStyle(el);
    if (cs.position === 'fixed' || cs.position === 'sticky') {
      modifiedElements.push({
        el,
        prevVisibility: el.style.visibility,
      });
      el.style.visibility = 'hidden';
    }
  }

  docEl.style.scrollBehavior = 'auto';

  // Stash on window for the restore call.
  window.__ScreenScott_state__ = { original, modifiedElements };

  return {
    totalWidth: Math.max(
      docEl.scrollWidth,
      body ? body.scrollWidth : 0,
      window.innerWidth,
    ),
    totalHeight: Math.max(
      docEl.scrollHeight,
      body ? body.scrollHeight : 0,
      window.innerHeight,
    ),
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
    dpr: window.devicePixelRatio || 1,
  };
}

function restoreAfterStitch() {
  const state = window.__ScreenScott_state__;
  if (!state) return;

  const { original, modifiedElements } = state;
  for (const item of modifiedElements) {
    item.el.style.visibility = item.prevVisibility;
  }
  document.documentElement.style.scrollBehavior = original.htmlScrollBehavior;
  document.documentElement.style.overflow = original.htmlOverflow;
  if (document.body) document.body.style.overflow = original.bodyOverflow;
  window.scrollTo(original.scrollX, original.scrollY);

  delete window.__ScreenScott_state__;
}
