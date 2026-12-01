// How the diff pane (DiffPane.tsx) shows a file, as last chosen in any
// diff pane: unchanged regions folded (Monaco's hideUnchangedRegions) and
// inline or side by side. Kept per client (state/store.ts loadPref and
// savePref: git.diff.fold, git.diff.inline), as the explorer's word-wrap
// toggle is: every open diff follows a change, and diffs opened later,
// also after a restart, start with it.

import { create } from 'zustand';
import { loadPref, savePref } from '../../state/store';

export interface DiffPrefs {
  /** Unchanged regions folded (true by default). */
  fold: boolean;
  /** Inline rather than side by side (false by default). */
  inline: boolean;
}

const DEFAULTS: DiffPrefs = { fold: true, inline: false };

function read(): DiffPrefs {
  const get = (k: keyof DiffPrefs) => {
    const v = loadPref<unknown>(`git.diff.${k}`, DEFAULTS[k]);
    return typeof v === 'boolean' ? v : DEFAULTS[k];
  };
  return { fold: get('fold'), inline: get('inline') };
}

export const useDiffPrefs = create<DiffPrefs>(read);

/** Chooses how diffs are shown, in every diff pane, and keeps it. */
export function setDiffPref<K extends keyof DiffPrefs>(k: K, v: DiffPrefs[K]) {
  savePref(`git.diff.${k}`, v);
  useDiffPrefs.setState({ [k]: v } as Pick<DiffPrefs, K>);
}

/** Reads what this browser keeps again (as a new start does; tests). */
export function reloadDiffPrefs() {
  useDiffPrefs.setState(read());
}
