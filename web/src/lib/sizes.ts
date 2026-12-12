// The design tokens' sizes (spec/tokens.json `size`, and `density` for a
// density other than the base compact one) in CSS pixels at the UI font
// size in use, for code that lays out by number (virtual lists), where CSS
// uses the same sizes in rem (--h-row and the others).
import tokens from '../../../spec/tokens.json';
import { usePrefs, type Prefs } from '../prefs';

type SizeName = keyof typeof tokens.size;

/** The sizes a density changes, by name. */
const densities: Partial<Record<Prefs['density'], Partial<Record<SizeName, number>>>> = tokens.density;

/** A size at a UI font size and density, rounded to whole pixels. */
export function sizePx(name: SizeName, uiFontSize: number, density: Prefs['density'] = 'compact'): number {
  const px = densities[density]?.[name] ?? tokens.size[name];
  return Math.round((px * uiFontSize) / tokens.font.root);
}

/** A size at the UI font size and density in use; it changes with the
 * settings. */
export function useSize(name: SizeName): number {
  const fs = usePrefs((s) => s.prefs.uiFontSize) || tokens.font.root;
  const density = usePrefs((s) => s.prefs.density);
  return sizePx(name, fs, density);
}
