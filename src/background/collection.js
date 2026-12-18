/**
 * "Held pages" collection.
 *
 * While browsing, the user can hold (bookmark-for-capture) the page they are
 * on. Held pages are stored by URL so they survive navigation within the same
 * tab; at capture time we reuse an open tab showing that URL or open one.
 */

const KEY = 'ScreenScott_held';

export async function getHeld() {
  const { [KEY]: list } = await chrome.storage.local.get(KEY);
  return Array.isArray(list) ? list : [];
}

async function saveHeld(list) {
  await chrome.storage.local.set({ [KEY]: list });
  await updateBadge(list);
}

export function isHeld(list, url) {
  return list.some(item => item.url === url);
}

export async function toggleHeld(tab, scroll = null) {
  const list = await getHeld();
  const idx = list.findIndex(item => item.url === tab.url);
  if (idx >= 0) {
    list.splice(idx, 1);
  } else {
    list.push({
      id: crypto.randomUUID(),
      url: tab.url,
      title: tab.title || '',
      favIconUrl: tab.favIconUrl || '',
      tabId: tab.id,
      scroll,          // {x, y} where the user was when they held it
      mode: 'full',    // 'full' | 'visible' — editable in the picker
      addedAt: Date.now(),
    });
  }
  await saveHeld(list);
  return { held: idx < 0, count: list.length };
}

export async function setHeldMode(id, mode) {
  const list = await getHeld();
  const item = list.find(h => h.id === id);
  if (item) item.mode = mode === 'visible' ? 'visible' : 'full';
  await saveHeld(list);
  return list;
}

export async function removeHeld(ids) {
  const set = new Set(ids);
  const list = (await getHeld()).filter(item => !set.has(item.id));
  await saveHeld(list);
  return list;
}

export async function clearHeld() {
  await saveHeld([]);
}

export async function updateBadge(list) {
  if (!list) list = await getHeld();
  const n = list.length;
  try {
    await chrome.action.setBadgeBackgroundColor({ color: '#404040' });
    await chrome.action.setBadgeText({ text: n ? String(n) : '' });
  } catch (_) { /* non-fatal */ }
}
