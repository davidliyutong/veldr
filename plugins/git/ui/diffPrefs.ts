// How diffs (DiffPane.tsx) show a file: unchanged regions collapsed
// (Monaco's hideUnchangedRegions), inline or side by side, and soft-wrapped
// lines (Monaco's diffWordWrap). The settings git.diffCollapseUnchanged,
// git.diffInline and git.diffWordWrap, which the diff toolbar's buttons (and
// Alt+Z) set: UI-owned (owner 'ui'), they are kept by the client's own hub
// (the desktop app's built-in one), so one choice holds in every window,
// remote hubs' too, and after a restart, and open diffs follow a change
// as it is pushed (ui.settings); browser storage would keep one choice per
// origin (each remote hub's windows have their own). A change the hub
// refuses (a viewer's) holds in this window until it reloads.

import { create } from 'zustand';
import { setSetting, useSettings } from '@host/settings';

export interface DiffPrefs {
  /** Unchanged regions collapsed (true by default). */
  fold: boolean;
  /** Inline rather than side by side (false by default). */
  inline: boolean;
  /** Wrap long lines at the viewport width (false by default). */
  diffWordWrap: boolean;
}

export const DIFF_FOLD = 'git.diffCollapseUnchanged';
export const DIFF_INLINE = 'git.diffInline';
export const DIFF_WORD_WRAP = 'git.diffWordWrap';

const SETTING: Record<keyof DiffPrefs, string> = {
  fold: DIFF_FOLD,
  inline: DIFF_INLINE,
  diffWordWrap: DIFF_WORD_WRAP,
};
const DEFAULTS: DiffPrefs = { fold: true, inline: false, diffWordWrap: false };

/** Choices the hub did not keep, for this window. */
type Choices = Partial<Record<keyof DiffPrefs, { value: boolean }>>;
const useRefused = create<Choices>(() => ({}));

function pick(k: keyof DiffPrefs, value: unknown, refused: Choices): boolean {
  return refused[k]?.value ?? (typeof value === 'boolean' ? value : DEFAULTS[k]);
}

/** Reads the current diff preferences outside React hooks. */
export function currentDiffPrefs(): DiffPrefs {
  const values = useSettings.getState().values;
  const refused = useRefused.getState();
  return {
    fold: pick('fold', values[DIFF_FOLD]?.value, refused),
    inline: pick('inline', values[DIFF_INLINE]?.value, refused),
    diffWordWrap: pick('diffWordWrap', values[DIFF_WORD_WRAP]?.value, refused),
  };
}

/** How diffs show files now. */
export function useDiffPrefs(): DiffPrefs {
  const fold = useSettings((s) => s.values[DIFF_FOLD]?.value);
  const inline = useSettings((s) => s.values[DIFF_INLINE]?.value);
  const diffWordWrap = useSettings((s) => s.values[DIFF_WORD_WRAP]?.value);
  const refused = useRefused();
  return {
    fold: pick('fold', fold, refused),
    inline: pick('inline', inline, refused),
    diffWordWrap: pick('diffWordWrap', diffWordWrap, refused),
  };
}

/** Chooses how every diff shows files, and keeps it. */
export async function setDiffPref(k: keyof DiffPrefs, value: boolean) {
  // Repeated toggles can return to the same boolean before the first
  // reply. Only that particular choice can release its local override.
  const choice = { value };
  useRefused.setState({ [k]: choice });
  const error = await setSetting(SETTING[k], value);
  if (!error && useRefused.getState()[k] === choice) useRefused.setState({ [k]: undefined });
}

/** Toggles soft-wrap for every diff and returns the new value. */
export function toggleDiffWordWrap(): boolean {
  const next = !currentDiffPrefs().diffWordWrap;
  void setDiffPref('diffWordWrap', next);
  return next;
}

/** Forgets the choices the hub refused (tests). */
export function resetDiffPrefs() {
  useRefused.setState({ fold: undefined, inline: undefined, diffWordWrap: undefined });
}
