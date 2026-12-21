import { commandWindow } from '../window';
// The height of a row (CSS `--h-row` on the page's root, else
// spec/tokens.json `size.row` or the density's scaled by the root font size)
// in CSS pixels, for kit code that lays out by number (option lists,
// windowed lists). Read from the page, not the settings store: the kit
// depends on no store, and each client sets its own root and `--h-row` (the
// UI font size and density in the desktop UI, the touch root and
// `--ds-touch-row` in the Cloud Portal under a coarse pointer, the touch root
// in the Mobile PWA), so the page is the one source that matches every client.
import tokens from '../../../../spec/tokens.json';

const densities: Partial<Record<string, Partial<Record<keyof typeof tokens.size, number>>>> = tokens.density;

/** Resolves a CSS length (`px`, `rem`, `em`) or `var(--name[, fallback])`
 * chain against `style`, returning CSS pixels or `undefined` if unparseable. */
function cssLengthPx(raw: string, fs: number, style: CSSStyleDeclaration, depth = 0): number | undefined {
  const s = raw.trim();
  if (!s || depth > 8) return undefined;
  const v = /^var\(\s*(--[A-Za-z0-9_-]+)\s*(?:,\s*([^)]+))?\)$/.exec(s);
  if (v) {
    const resolved = style.getPropertyValue(v[1]).trim();
    if (resolved) return cssLengthPx(resolved, fs, style, depth + 1);
    return v[2] ? cssLengthPx(v[2], fs, style, depth + 1) : undefined;
  }
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+))(px|rem|em)$/.exec(s);
  if (!m) return undefined;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return m[2] === 'px' ? n : n * fs;
}

function rootFontSize(root: HTMLElement | undefined): number {
  const fs = root ? parseFloat(getComputedStyle(root).fontSize) : NaN;
  return Number.isFinite(fs) && fs > 0 ? fs : tokens.font.root;
}

/** A row's height now, rounded to whole pixels. Reads `--h-row` on `:root`
 * when set (matching touch overrides such as the Cloud Portal's 44 px
 * `--ds-touch-row`), falling back to the token size scaled by root font size. */
export function rowPx(
  doc: Document | undefined = typeof commandWindow()?.document === 'undefined' ? undefined : commandWindow()?.document,
): number {
  const root = doc?.documentElement;
  const fs = rootFontSize(root);
  if (root) {
    const style = getComputedStyle(root);
    const cssRow = cssLengthPx(style.getPropertyValue('--h-row'), fs, style);
    if (cssRow !== undefined) return Math.round(cssRow);
  }
  const density = root?.dataset.density;
  const px = (density && densities[density]?.row) || tokens.size.row;
  return Math.round((px * fs) / tokens.font.root);
}

/** An option row's height in pixels: `rowPx()` for a fine pointer, or at least
 * the touch row height (`tokens.touch.size.row`, scaled by the root font size)
 * for a coarse pointer, without inflating pages whose `--h-row` is already
 * sized for touch. */
export function optionRowPx(
  touch: boolean,
  doc: Document | undefined = typeof commandWindow()?.document === 'undefined' ? undefined : commandWindow()?.document,
): number {
  const base = rowPx(doc);
  if (!touch) return base;
  const fs = rootFontSize(doc?.documentElement);
  const touchMin = Math.round((tokens.touch.size.row * fs) / tokens.touch.root);
  return Math.max(base, touchMin);
}
