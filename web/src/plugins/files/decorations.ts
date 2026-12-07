// Decorations of the file explorer's rows that other plugins provide (the
// state of files in version control): a color for the name, a short badge
// and a tooltip. A provider answers for the entries of one directory; it
// calls refreshDecorations when its answers change.

import { create } from 'zustand';
import { onFileActivity } from './gone';
import {
  FileDecorationsService,
  serviceRegistry,
  type DecorationProvider,
  type FileDecoration,
  type FileDecorationsApi,
  type FileTreeOptions,
} from '../platform';

export type { DecorationProvider, FileDecoration };

const providers = new Set<DecorationProvider>();

/** Bumped when providers or their answers change; the tree re-renders. */
export const useDecorationVersion = create<{ v: number }>(() => ({ v: 0 }));

/** Adds a provider; returns the function that removes it. */
export function registerFileDecorations(provider: DecorationProvider): () => void {
  providers.add(provider);
  refreshDecorations();
  return () => {
    providers.delete(provider);
    refreshDecorations();
  };
}

/** Tells the tree that decorations changed. */
export function refreshDecorations() {
  useDecorationVersion.setState((s) => ({ v: s.v + 1 }));
}

/** The decorations of a directory's entries: the providers' answers, the
 * later provider's fields winning. */
export function decorationsOf(m: string, dir: string): Record<string, FileDecoration> {
  const out: Record<string, FileDecoration> = {};
  for (const p of providers) {
    let got: Record<string, FileDecoration> | undefined;
    try {
      got = p(m, dir);
    } catch {
      continue;
    }
    for (const [name, d] of Object.entries(got ?? {})) out[name] = { ...out[name], ...d };
  }
  return out;
}

/** The directories the explorer shows while it is open (its root and the
 * expanded ones not in a collapsed folder, tree.ts shownDirs), for
 * providers that follow them (Git watches their
 * repositories); none while it is closed. */
export const useShownDirs = create<{ m?: string; dirs: readonly string[] }>(() => ({ dirs: [] }));

const refreshers = new Set<() => void>();

/** Runs fn when the explorer lists its directories again (Refresh, its
 * machine back online), for providers that read more than the listings
 * (Git: the repositories below a folder); returns the function that stops
 * it. */
export function onExplorerRefresh(fn: () => void): () => void {
  refreshers.add(fn);
  return () => refreshers.delete(fn);
}

/** Tells the providers that the explorer was refreshed (tree.ts). */
export function explorerRefreshed() {
  for (const fn of refreshers) fn();
}

/** Short notes providers show under the explorer's rows, by provider (Git:
 * not every repository below a folder shows its status). */
export const useTreeNotes = create<{ notes: Readonly<Record<string, string>> }>(() => ({ notes: {} }));

/** Sets provider id's note (none: removes it). */
export function setTreeNote(id: string, text: string | undefined) {
  const cur = useTreeNotes.getState().notes;
  if (cur[id] === text) return;
  const notes = { ...cur };
  if (text) notes[id] = text;
  else delete notes[id];
  useTreeNotes.setState({ notes });
}

interface TreeBridge {
  isExcluded(patterns: readonly string[] | undefined, name: string): boolean;
  getTreeOptions(): FileTreeOptions;
  onTreeOptionsChange(fn: (next: FileTreeOptions, prev: FileTreeOptions) => void): () => void;
  listedNames(m: string, dir: string): readonly string[];
}

let treeBridge: TreeBridge | undefined;
let offTreeBridge: (() => void) | undefined;
const treeOptionsListeners = new Set<(next: FileTreeOptions, prev: FileTreeOptions) => void>();

/** Wires files/tree.ts metadata into FileDecorationsService without creating an
 * import cycle (tree.ts imports decorations.ts). */
export function attachTreeBridge(bridge: TreeBridge): void {
  offTreeBridge?.();
  treeBridge = bridge;
  offTreeBridge = bridge.onTreeOptionsChange((next, prev) => {
    for (const fn of [...treeOptionsListeners]) fn(next, prev);
  });
}

export const fileDecorationsApi: FileDecorationsApi = {
  registerProvider: registerFileDecorations,
  refresh: refreshDecorations,
  onExplorerRefresh,
  setTreeNote,
  useShownDirs,
  useDecorationVersion,
  isExcluded: (patterns, name) => treeBridge?.isExcluded(patterns, name) ?? false,
  getTreeOptions: () => treeBridge?.getTreeOptions() ?? { hidden: false, exclude: [] },
  onTreeOptionsChange: (fn) => {
    treeOptionsListeners.add(fn);
    return () => {
      treeOptionsListeners.delete(fn);
    };
  },
  listedNames: (m, dir) => treeBridge?.listedNames(m, dir) ?? [],
  onFileActivity,
};

serviceRegistry.provide(FileDecorationsService, fileDecorationsApi);
