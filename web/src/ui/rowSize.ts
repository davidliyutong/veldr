// The height of a row (spec/tokens.json `size.row`, or the density's) in
// CSS pixels at the page's root font size, for kit code that lays out by
// number (option lists). Read from the page, not the settings store: the
// kit depends on no store, and the root is the UI font size in the desktop
// UI (appearance.ts) but the touch root in the Mobile PWA (its base.css), so
// the page is the one source that is right in both.
import tokens from '../../../spec/tokens.json';

const densities: Partial<Record<string, Partial<Record<keyof typeof tokens.size, number>>>> = tokens.density;

/** A row's height now, rounded to whole pixels. */
export function rowPx(doc: Document | undefined = typeof document === 'undefined' ? undefined : document): number {
  const root = doc?.documentElement;
  const density = root?.dataset.density;
  const px = (density && densities[density]?.row) || tokens.size.row;
  const fs = root ? parseFloat(getComputedStyle(root).fontSize) : NaN;
  return Math.round((px * (Number.isFinite(fs) && fs > 0 ? fs : tokens.font.root)) / tokens.font.root);
}
