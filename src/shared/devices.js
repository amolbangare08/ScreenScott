/**
 * Device / resolution presets shared by the popup, picker and background.
 *
 * width/height are CSS pixels (the viewport the page sees), scale is the
 * devicePixelRatio, mobile toggles mobile viewport + touch emulation.
 * 'native' means "use the real browser window as-is".
 */

const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const ANDROID_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';
const IPAD_UA = 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

export const DEVICE_PRESETS = [
  { id: 'native',     label: 'Current window',     group: 'Default' },

  { id: 'iphone-15-pro', label: 'iPhone 15 Pro',   group: 'Mobile',  width: 393,  height: 852,  scale: 3,     mobile: true, userAgent: IPHONE_UA },
  { id: 'iphone-se',     label: 'iPhone SE',       group: 'Mobile',  width: 375,  height: 667,  scale: 2,     mobile: true, userAgent: IPHONE_UA },
  { id: 'pixel-8',       label: 'Pixel 8',         group: 'Mobile',  width: 412,  height: 915,  scale: 2.625, mobile: true, userAgent: ANDROID_UA },
  { id: 'galaxy-s23',    label: 'Galaxy S23',      group: 'Mobile',  width: 360,  height: 780,  scale: 3,     mobile: true, userAgent: ANDROID_UA },

  { id: 'ipad-air',      label: 'iPad Air',        group: 'Tablet',  width: 820,  height: 1180, scale: 2,     mobile: true, userAgent: IPAD_UA },
  { id: 'ipad-pro-13',   label: 'iPad Pro 13"',    group: 'Tablet',  width: 1024, height: 1366, scale: 2,     mobile: true, userAgent: IPAD_UA },

  { id: 'macbook-air',   label: 'MacBook Air 13"', group: 'Laptop',  width: 1470, height: 956,  scale: 2 },
  { id: 'macbook-pro-16',label: 'MacBook Pro 16"', group: 'Laptop',  width: 1728, height: 1117, scale: 2 },
  { id: 'laptop-hd',     label: 'Laptop 1366×768', group: 'Laptop',  width: 1366, height: 768,  scale: 1 },

  { id: 'desktop-fhd',   label: 'Desktop 1080p',   group: 'Desktop', width: 1920, height: 1080, scale: 1 },
  { id: 'desktop-qhd',   label: 'Desktop 1440p',   group: 'Desktop', width: 2560, height: 1440, scale: 1 },
];

export function getDevice(id, custom) {
  if (id === 'custom' && custom) return normalizeCustom(custom);
  return DEVICE_PRESETS.find(d => d.id === id) || DEVICE_PRESETS[0];
}

export function normalizeCustom({ width, height, scale, mobile } = {}) {
  const clamp = (v, lo, hi, def) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.min(hi, Math.max(lo, n)) : def;
  };
  const w = Math.round(clamp(width, 200, 3840, 1280));
  const h = Math.round(clamp(height, 200, 2400, 800));
  return {
    id: 'custom',
    label: `Custom ${w}×${h}`,
    group: 'Custom',
    width: w,
    height: h,
    scale: clamp(scale, 0.5, 4, 1),
    mobile: !!mobile,
    userAgent: mobile ? ANDROID_UA : undefined,
  };
}

export function deviceSubtitle(d) {
  if (!d || d.id === 'native') return 'Uses your browser window size';
  return `${d.width}×${d.height} @${d.scale}x`;
}
