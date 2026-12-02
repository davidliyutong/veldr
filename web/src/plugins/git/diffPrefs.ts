// How diffs (DiffPane.tsx) show a file: unchanged regions collapsed
// (Monaco's hideUnchangedRegions) and inline or side by side. The settings
// git.diffCollapseUnchanged and git.diffInline, which the diff toolbar's
// buttons set: UI-owned (owner 'ui'), they are kept by the client's own hub
// (the desktop app's built-in one), so one choice holds in every window,
// remote hubs' too, and after a restart, and open diffs follow a change
// as it is pushed (ui.settings); browser storage would keep one choice per
// origin (each remote hub's windows have their own). A change the hub
// refuses (a viewer's) holds in this window until it reloads.

import { create } from 'zustand';
import { setSetting, useSettings } from '../../settings';

export interface DiffPrefs {
  /** Unchanged regions collapsed (true by default). */
  fold: boolean;
  /** Inline rather than side by side (false by default). */
  inline: boolean;
}

export const DIFF_FOLD = 'git.diffCollapseUnchanged';
export const DIFF_INLINE = 'git.diffInline';

const SETTING: Record<keyof DiffPrefs, string> = { fold: DIFF_FOLD, inline: DIFF_INLINE };
const DEFAULTS: DiffPrefs = { fold: true, inline: false };

/** Choices the hub did not keep, for this window. */
const useRefused = create<Partial<DiffPrefs>>(() => ({}));

function pick(k: keyof DiffPrefs, value: unknown, refused: Partial<DiffPrefs>): boolean {
  return refused[k] ?? (typeof value === 'boolean' ? value : DEFAULTS[k]);
}

/** How diffs show files now. */
export function useDiffPrefs(): DiffPrefs {
  const fold = useSettings((s) => s.values[DIFF_FOLD]?.value);
  const inline = useSettings((s) => s.values[DIFF_INLINE]?.value);
  const refused = useRefused();
  return { fold: pick('fold', fold, refused), inline: pick('inline', inline, refused) };
}

/** Chooses how every diff shows files, and keeps it. */
export function setDiffPref<K extends keyof DiffPrefs>(k: K, v: DiffPrefs[K]) {
  useRefused.setState({ [k]: v } as Pick<DiffPrefs, K>);
  void setSetting(SETTING[k], v).then((err) => {
    if (!err && useRefused.getState()[k] === v) useRefused.setState({ [k]: undefined });
  });
}

/** Forgets the choices the hub refused (tests). */
export function resetDiffPrefs() {
  useRefused.setState({ fold: undefined, inline: undefined });
}
