export interface WallpaperPalette {
  primary: string;
  secondary: string;
  accent: string;
  contrast: '#020617' | '#ffffff';
  softBg: string;
  borderTint: string;
  chartAccent: string;
}

interface RgbColor {
  r: number;
  g: number;
  b: number;
}

const DEFAULT_FALLBACK_PALETTE: WallpaperPalette = createPaletteFromRgb(
  { r: 16, g: 185, b: 129 },
  { r: 14, g: 165, b: 233 },
  { r: 52, g: 211, b: 153 }
);

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function rgbToHex({ r, g, b }: RgbColor): string {
  const toHex = (v: number) => clampByte(v).toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

export function hexToRgb(hex: string): RgbColor | null {
  const clean = hex.trim().replace(/^#/, '');
  if (/^[0-9a-f]{3}$/i.test(clean)) {
    return {
      r: parseInt(clean[0] + clean[0], 16),
      g: parseInt(clean[1] + clean[1], 16),
      b: parseInt(clean[2] + clean[2], 16)
    };
  }
  if (/^[0-9a-f]{6}$/i.test(clean)) {
    return {
      r: parseInt(clean.slice(0, 2), 16),
      g: parseInt(clean.slice(2, 4), 16),
      b: parseInt(clean.slice(4, 6), 16)
    };
  }
  return null;
}

function getRelativeLuminance({ r, g, b }: RgbColor): number {
  const channel = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function getSaturation({ r, g, b }: RgbColor): number {
  const max = Math.max(r, g, b) / 255;
  const min = Math.min(r, g, b) / 255;
  if (max === min) return 0;
  const l = (max + min) / 2;
  const d = max - min;
  return l > 0.5 ? d / (2 - max - min) : d / (max + min);
}

function rgbDistance(a: RgbColor, b: RgbColor): number {
  const dr = a.r - b.r;
  const dg = a.g - b.g;
  const db = a.b - b.b;
  return Math.sqrt(dr * dr + dg * dg + db * db);
}

/**
 * Ensures an extracted color stays visually rich and legible when used as a UI accent.
 */
function normalizeAccentColor(rgb: RgbColor): RgbColor {
  const lum = getRelativeLuminance(rgb);
  const sat = getSaturation(rgb);
  // If too dark (<0.08 luminance), lift brightness gently toward vibrant midtone
  if (lum < 0.08) {
    const boost = 1.8;
    const minFloor = sat > 0.2 ? 40 : 90;
    return {
      r: clampByte(Math.max(minFloor, rgb.r * boost + 28)),
      g: clampByte(Math.max(minFloor, rgb.g * boost + 28)),
      b: clampByte(Math.max(minFloor, rgb.b * boost + 28))
    };
  }
  // If near pure white (>0.85 luminance), pull slightly down so it retains hue & presence
  if (lum > 0.85) {
    return {
      r: clampByte(rgb.r * 0.82),
      g: clampByte(rgb.g * 0.82),
      b: clampByte(rgb.b * 0.82)
    };
  }
  return { r: clampByte(rgb.r), g: clampByte(rgb.g), b: clampByte(rgb.b) };
}

export function createPaletteFromRgb(
  rawPrimary: RgbColor,
  rawSecondary?: RgbColor,
  rawAccent?: RgbColor
): WallpaperPalette {
  const primaryRgb = normalizeAccentColor(rawPrimary);
  const secondaryRgb = normalizeAccentColor(
    rawSecondary || {
      r: clampByte(primaryRgb.r * 0.78 + 20),
      g: clampByte(primaryRgb.g * 0.86 + 24),
      b: clampByte(Math.min(255, primaryRgb.b * 1.1 + 30))
    }
  );
  const accentRgb = normalizeAccentColor(
    rawAccent || {
      r: clampByte(Math.min(255, primaryRgb.r + 24)),
      g: clampByte(Math.min(255, primaryRgb.g + 24)),
      b: clampByte(Math.min(255, primaryRgb.b + 24))
    }
  );

  const primaryHex = rgbToHex(primaryRgb);
  const secondaryHex = rgbToHex(secondaryRgb);
  const accentHex = rgbToHex(accentRgb);
  const lum = getRelativeLuminance(primaryRgb);
  const contrast: '#020617' | '#ffffff' = lum > 0.38 ? '#020617' : '#ffffff';

  return {
    primary: primaryHex,
    secondary: secondaryHex,
    accent: accentHex,
    contrast,
    softBg: `rgba(${primaryRgb.r}, ${primaryRgb.g}, ${primaryRgb.b}, 0.16)`,
    borderTint: `rgba(${primaryRgb.r}, ${primaryRgb.g}, ${primaryRgb.b}, 0.34)`,
    chartAccent: accentHex
  };
}

export function buildFallbackPalette(accentHex?: string): WallpaperPalette {
  const rgb = accentHex ? hexToRgb(accentHex) : null;
  if (!rgb) return DEFAULT_FALLBACK_PALETTE;
  return createPaletteFromRgb(rgb);
}

/**
 * Parses RGB / RGBA / HEX colors directly out of a CSS gradient string and renders
 * a quantized sampling pass on an offscreen canvas.
 */
function samplePaletteFromCssGradient(cssGradient: string, fallbackAccent?: string): WallpaperPalette {
  const colorTokens: RgbColor[] = [];

  const rgbaMatches = cssGradient.matchAll(
    /rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*[\d.]+)?\s*\)/gi
  );
  for (const m of rgbaMatches) {
    colorTokens.push({
      r: clampByte(Number(m[1])),
      g: clampByte(Number(m[2])),
      b: clampByte(Number(m[3]))
    });
  }

  const hexMatches = cssGradient.matchAll(/#([0-9a-f]{3,6})\b/gi);
  for (const m of hexMatches) {
    const parsed = hexToRgb(m[0]);
    if (parsed) colorTokens.push(parsed);
  }

  if (colorTokens.length === 0) {
    return buildFallbackPalette(fallbackAccent);
  }

  // Prefer chromatic stops over deep neutral dark background stops
  const sorted = [...colorTokens].sort((a, b) => {
    const scoreA = getSaturation(a) * 2 + (getRelativeLuminance(a) > 0.05 ? 0.5 : 0);
    const scoreB = getSaturation(b) * 2 + (getRelativeLuminance(b) > 0.05 ? 0.5 : 0);
    return scoreB - scoreA;
  });

  const primary = sorted[0];
  const secondary = sorted.find(c => rgbDistance(c, primary) > 36) || sorted[1] || primary;
  const accent =
    sorted.find(c => rgbDistance(c, primary) > 20 && getSaturation(c) >= 0.35) ||
    sorted[0];

  return createPaletteFromRgb(primary, secondary, accent);
}

function samplePaletteFromCanvasData(data: Uint8ClampedArray, fallbackAccent?: string): WallpaperPalette {
  const buckets = new Map<
    string,
    { rSum: number; gSum: number; bSum: number; count: number; weightSum: number }
  >();

  for (let i = 0; i < data.length; i += 4) {
    const a = data[i + 3];
    if (a < 120) continue;
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];

    const lum = getRelativeLuminance({ r, g, b });
    const sat = getSaturation({ r, g, b });

    // Quantize to 24-step buckets to group dominant tones cleanly
    const qr = Math.round(r / 24) * 24;
    const qg = Math.round(g / 24) * 24;
    const qb = Math.round(b / 24) * 24;
    const key = `${qr},${qg},${qb}`;

    // Favor mid-luminance & saturated tones over near-black shadows / blown highlights
    const chromaBoost = 0.25 + sat * 2.2;
    const lumWeight = lum > 0.04 && lum < 0.88 ? 1.0 : 0.25;
    const weight = chromaBoost * lumWeight;

    const existing = buckets.get(key) || { rSum: 0, gSum: 0, bSum: 0, count: 0, weightSum: 0 };
    existing.rSum += r;
    existing.gSum += g;
    existing.bSum += b;
    existing.count += 1;
    existing.weightSum += weight;
    buckets.set(key, existing);
  }

  if (buckets.size === 0) {
    return buildFallbackPalette(fallbackAccent);
  }

  const ranked = Array.from(buckets.values())
    .map(b => ({
      rgb: {
        r: Math.round(b.rSum / b.count),
        g: Math.round(b.gSum / b.count),
        b: Math.round(b.bSum / b.count)
      },
      score: b.weightSum
    }))
    .sort((a, b) => b.score - a.score);

  const primary = ranked[0].rgb;
  const secondaryCandidate =
    ranked.find(entry => rgbDistance(entry.rgb, primary) > 48)?.rgb ||
    ranked[1]?.rgb ||
    primary;
  const accentCandidate =
    [...ranked]
      .sort(
        (a, b) =>
          getSaturation(b.rgb) * (getRelativeLuminance(b.rgb) > 0.12 ? 1.5 : 0.6) -
          getSaturation(a.rgb) * (getRelativeLuminance(a.rgb) > 0.12 ? 1.5 : 0.6)
      )[0]?.rgb || primary;

  return createPaletteFromRgb(primary, secondaryCandidate, accentCandidate);
}

/**
 * Extracts dominant primary, secondary, and accent colors from a wallpaper image or CSS gradient
 * using an offscreen HTML5 <canvas>, with safe CORS/load fallback.
 */
export async function extractPaletteFromWallpaper(
  source: string,
  fallbackAccent?: string
): Promise<WallpaperPalette> {
  const cleanSrc = (source || '').trim();
  if (!cleanSrc) {
    return buildFallbackPalette(fallbackAccent);
  }

  if (cleanSrc.startsWith('radial-gradient(') || cleanSrc.startsWith('linear-gradient(')) {
    return samplePaletteFromCssGradient(cleanSrc, fallbackAccent);
  }

  // Strip wrapping url("...") if passed
  const unwrapped = cleanSrc.startsWith('url(')
    ? cleanSrc.replace(/^url\(["']?/, '').replace(/["']?\)$/, '')
    : cleanSrc;

  if (typeof document === 'undefined') {
    return buildFallbackPalette(fallbackAccent);
  }

  return new Promise<WallpaperPalette>(resolve => {
    const img = new Image();
    if (/^https?:\/\//i.test(unwrapped)) {
      img.crossOrigin = 'anonymous';
    }

    const finishFallback = () => resolve(buildFallbackPalette(fallbackAccent));

    const timer = window.setTimeout(finishFallback, 3500);

    img.onload = () => {
      window.clearTimeout(timer);
      try {
        const canvas = document.createElement('canvas');
        const size = 48;
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) {
          finishFallback();
          return;
        }
        ctx.drawImage(img, 0, 0, size, size);
        const imageData = ctx.getImageData(0, 0, size, size).data;
        resolve(samplePaletteFromCanvasData(imageData, fallbackAccent));
      } catch {
        // Likely SecurityError if external server lacks CORS headers -> graceful fallback
        finishFallback();
      }
    };

    img.onerror = () => {
      window.clearTimeout(timer);
      finishFallback();
    };

    img.src = unwrapped;
  });
}

const PALETTE_STORAGE_KEY = 'axion_wallpaper_palette';
const WALLPAPER_STORAGE_KEY = 'axion_custom_wallpaper';
const WALLPAPER_LEGACY_KEY = 'custom_wallpaper_url';
const WALLPAPER_SIG_KEY = 'axion_wallpaper_source_sig';
export const WALLPAPER_MARKER_IDB = '__idb__';
export const WALLPAPER_MARKER_LOCAL = '__local__';

const IDB_NAME = 'axion_media_cache';
const IDB_STORE = 'kv';
const IDB_WALLPAPER_KEY = 'custom_wallpaper';

let inMemoryCachedWallpaper: string | null = null;

function isMarkerValue(val: string | null | undefined): boolean {
  const clean = (val || '').trim();
  return !clean || clean === WALLPAPER_MARKER_IDB || clean === WALLPAPER_MARKER_LOCAL;
}

export function computeWallpaperSignature(source: string): string {
  const s = (source || '').trim();
  if (!s) return '';
  let hash = 2166136261;
  const step = Math.max(1, Math.floor(s.length / 256));
  for (let i = 0; i < s.length; i += step) {
    hash ^= s.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `${s.length}:${(hash >>> 0).toString(36)}:${s.slice(0, 32)}:${s.slice(-24)}`;
}

export function hasCachedPaletteForSource(source: string): boolean {
  if (isMarkerValue(source)) return false;
  try {
    const sig = localStorage.getItem(WALLPAPER_SIG_KEY);
    const rawPalette = localStorage.getItem(PALETTE_STORAGE_KEY);
    if (!sig || !rawPalette) return false;
    return sig === computeWallpaperSignature(source);
  } catch {
    return false;
  }
}

export function saveWallpaperSourceSignature(source: string): void {
  if (isMarkerValue(source)) return;
  try {
    localStorage.setItem(WALLPAPER_SIG_KEY, computeWallpaperSignature(source));
  } catch {}
}

function openWallpaperDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise(resolve => {
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbGetWallpaper(): Promise<string> {
  const db = await openWallpaperDb();
  if (!db) return '';
  return new Promise(resolve => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const store = tx.objectStore(IDB_STORE);
      const req = store.get(IDB_WALLPAPER_KEY);
      req.onsuccess = () => resolve(typeof req.result === 'string' ? req.result : '');
      req.onerror = () => resolve('');
    } catch {
      resolve('');
    }
  });
}

async function idbSetWallpaper(val: string): Promise<void> {
  const db = await openWallpaperDb();
  if (!db) return;
  return new Promise(resolve => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      const store = tx.objectStore(IDB_STORE);
      if (!val) {
        store.delete(IDB_WALLPAPER_KEY);
      } else {
        store.put(val, IDB_WALLPAPER_KEY);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export function loadLocalWallpaperSync(): string {
  if (inMemoryCachedWallpaper && !isMarkerValue(inMemoryCachedWallpaper)) {
    return inMemoryCachedWallpaper;
  }
  try {
    const raw =
      localStorage.getItem(WALLPAPER_STORAGE_KEY) ||
      localStorage.getItem(WALLPAPER_LEGACY_KEY) ||
      '';
    if (!isMarkerValue(raw)) {
      inMemoryCachedWallpaper = raw;
      return raw;
    }
  } catch {}
  return '';
}

export async function loadLocalWallpaperAsync(): Promise<string> {
  const syncVal = loadLocalWallpaperSync();
  if (syncVal) return syncVal;
  const fromIdb = await idbGetWallpaper();
  if (fromIdb && !isMarkerValue(fromIdb)) {
    inMemoryCachedWallpaper = fromIdb;
    return fromIdb;
  }
  return '';
}

export async function saveLocalWallpaperCache(source: string): Promise<void> {
  const cleanSource = (source || '').trim();
  if (isMarkerValue(cleanSource)) return;
  inMemoryCachedWallpaper = cleanSource;

  const isCssFunction =
    cleanSource.startsWith('url(') ||
    cleanSource.startsWith('radial-gradient(') ||
    cleanSource.startsWith('linear-gradient(');
  const resolvedCss = isCssFunction ? cleanSource : `url("${cleanSource}")`;

  // Large custom data URLs (>150KB) go to IndexedDB so localStorage quota isn't exhausted
  if (cleanSource.length > 150000) {
    try {
      localStorage.setItem(WALLPAPER_STORAGE_KEY, WALLPAPER_MARKER_IDB);
      localStorage.removeItem(WALLPAPER_LEGACY_KEY);
    } catch {}
    await idbSetWallpaper(cleanSource);
    return;
  }

  try {
    localStorage.setItem(WALLPAPER_STORAGE_KEY, cleanSource);
    localStorage.setItem(WALLPAPER_LEGACY_KEY, resolvedCss);
    idbSetWallpaper('').catch(() => {});
  } catch {
    // Fallback to IndexedDB on localStorage QuotaExceededError
    try {
      localStorage.setItem(WALLPAPER_STORAGE_KEY, WALLPAPER_MARKER_IDB);
      localStorage.removeItem(WALLPAPER_LEGACY_KEY);
    } catch {}
    await idbSetWallpaper(cleanSource);
  }
}

export function loadStoredWallpaperPalette(): WallpaperPalette {
  try {
    const raw = localStorage.getItem(PALETTE_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.primary && parsed.softBg && parsed.borderTint) {
        return parsed as WallpaperPalette;
      }
    }
    const legacyColor = localStorage.getItem('custom_wallpaper_color');
    if (legacyColor) {
      return buildFallbackPalette(legacyColor);
    }
  } catch {}
  return DEFAULT_FALLBACK_PALETTE;
}

export function applyWallpaperPaletteToCSS(palette: WallpaperPalette): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.style.setProperty('--accent-primary', palette.primary);
  root.style.setProperty('--accent-secondary', palette.secondary);
  root.style.setProperty('--accent-soft', palette.softBg);
  root.style.setProperty('--accent-contrast', palette.contrast);
  root.style.setProperty('--border-tint', palette.borderTint);
  root.style.setProperty('--chart-accent', palette.chartAccent);
  root.style.setProperty('--theme-primary', palette.primary);

  try {
    localStorage.setItem(PALETTE_STORAGE_KEY, JSON.stringify(palette));
    localStorage.setItem('custom_wallpaper_color', palette.primary);
  } catch {}
}
