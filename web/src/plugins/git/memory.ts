// What the Git panel shows beyond the repositories' state on the machine
// (state.ts), kept in the page's memory while the panel is away (another
// panel shown, the sidebar hidden, another repository looked at): the
// repository last shown per machine and workspace, the one picked among
// nested ones; per machine and repository, folders collapsed in the tree,
// the view chosen when view only, the rows selected, the commit message, its
// box's height and the Amend box, the lists' scroll positions, the
// history's commits and the one opened, the stashes. Sections' open or
// closed state is kept per browser apart from these (components/tree
// useSectionOpen). The commit message and the Amend box outlive the page
// too, in this browser, while there is one: committing (or emptying the
// box) forgets it; so do the last repositories picked among nested ones.

import { useCallback, useState } from 'react';
import type { Selection } from '../../components/tree';
import { readPersistent, writePersistent } from '../../lib/persistentState';
import type { Change, Commit, Ref, Stash } from './api';

export interface PanelMemory {
  /** Folders of the tree collapsed (their row ids). */
  collapsed: ReadonlySet<string>;
  /** The list or the tree, chosen for this view when view only. */
  view?: string;
  selection: Selection;
  draft: string;
  /** The commit box's height as the user dragged it (CSS). */
  draftHeight?: string;
  amend: boolean;
  /** What checking Amend auto-filled into the draft, so unchecking Amend
   * without editing restores what was there before (and a HEAD move can
   * refresh it). */
  amendPrefill?: { head: string; filled: string; prior: string };
  /** The changes' scroll position. */
  scroll: number;
  history?: { commits: Commit[]; refs: Ref[]; more: boolean };
  /** The commit opened in the history, with its files once read. */
  opened?: string;
  openedFiles?: { hash: string; files: Change[] };
  historyScroll: number;
  stashes?: Stash[];
}

/** The most repositories remembered (the least recently used go first). */
const MAX_REPOS = 32;

const kept = new Map<string, PanelMemory>();

const key = (m: string, root: string) => `${m}\u0000${root}`;

/** What the panel keeps of a machine's repository (made when first asked). */
export function panelMemory(m: string, root: string): PanelMemory {
  const k = key(m, root);
  let mem = kept.get(k);
  if (mem) {
    // The most recent last.
    kept.delete(k);
  } else {
    mem = { collapsed: new Set(), selection: { selection: [] }, draft: '', amend: false, scroll: 0, historyScroll: 0, ...keptDraft(k) };
  }
  kept.set(k, mem);
  while (kept.size > MAX_REPOS) kept.delete(kept.keys().next().value!);
  return mem;
}

/** Where this browser keeps a repository's commit message. */
const DRAFT_KEY = 'git.commitDraft';
/** The repositories whose message this page kept (forgetPanels). */
const draftsKept = new Set<string>();

/** The commit message and Amend box kept for a repository, if any. */
function keptDraft(k: string): Partial<Pick<PanelMemory, 'draft' | 'amend' | 'amendPrefill'>> {
  const v = readPersistent<Record<string, unknown> | undefined>(DRAFT_KEY, undefined, { scope: k });
  if (!v || typeof v !== 'object' || typeof v.draft !== 'string') return {};
  const p = v.amendPrefill as PanelMemory['amendPrefill'];
  const prefill = p && typeof p.head === 'string' && typeof p.filled === 'string' && typeof p.prior === 'string' ? p : undefined;
  return { draft: v.draft, amend: v.amend === true, ...(prefill ? { amendPrefill: prefill } : {}) };
}

/** Keeps the repository's commit message and Amend box in this browser;
 * an empty box and Amend off keep nothing. */
export function keepDraft(m: string, root: string) {
  const mem = panelMemory(m, root);
  const k = key(m, root);
  if (!mem.draft && !mem.amend) {
    writePersistent(DRAFT_KEY, undefined, { scope: k });
    draftsKept.delete(k);
  } else {
    writePersistent(DRAFT_KEY, { draft: mem.draft, amend: mem.amend, amendPrefill: mem.amendPrefill }, { scope: k });
    draftsKept.add(k);
  }
}

type Field = 'collapsed' | 'view' | 'selection' | 'draft' | 'amend' | 'opened';

/** A field of the repository's memory as component state: it starts from
 * what was kept and every change is kept. */
export function useKept<F extends Field>(
  m: string,
  root: string,
  field: F,
): [PanelMemory[F], (v: PanelMemory[F] | ((cur: PanelMemory[F]) => PanelMemory[F])) => void] {
  const [value, setValue] = useState<PanelMemory[F]>(() => panelMemory(m, root)[field]);
  const set = useCallback(
    (v: PanelMemory[F] | ((cur: PanelMemory[F]) => PanelMemory[F])) => {
      if (typeof v !== 'function') panelMemory(m, root)[field] = v;
      const keep = field === 'draft' || field === 'amend';
      if (keep && typeof v !== 'function') keepDraft(m, root);
      setValue((cur) => {
        const next = typeof v === 'function' ? (v as (cur: PanelMemory[F]) => PanelMemory[F])(cur) : v;
        panelMemory(m, root)[field] = next;
        if (keep) keepDraft(m, root);
        return next;
      });
    },
    [m, root, field],
  );
  return [value, set];
}

/** The repositories the panel last showed per machine and workspace
 * (innermost first, none outside repositories). */
export const lastShown = new Map<string, string[]>();
/** Where this browser keeps the repositories picked, and how many. */
const PICKED_KEY = 'git.pickedRepo';
const PICKED_MAX = 32;

/** The repository picked among nested ones, by machine and innermost
 * repository: kept in this browser too, the last PICKED_MAX picks. */
class PickedRepos extends Map<string, string> {
  constructor() {
    super();
    const v = readPersistent<unknown>(PICKED_KEY, []);
    if (Array.isArray(v))
      for (const e of v) if (Array.isArray(e) && typeof e[0] === 'string' && typeof e[1] === 'string') super.set(e[0], e[1]);
  }
  override set(k: string, v: string): this {
    this.delete(k);
    super.set(k, v);
    while (this.size > PICKED_MAX) this.delete(this.keys().next().value!);
    writePersistent(PICKED_KEY, [...this]);
    return this;
  }
}
export const pickedRepo: Map<string, string> = new PickedRepos();

/** Forgets what the panel keeps (tests); with reload, as a reload does:
 * what the browser keeps stays. */
export function forgetPanels(reload = false) {
  if (!reload) {
    for (const k of draftsKept) writePersistent(DRAFT_KEY, undefined, { scope: k });
    writePersistent(PICKED_KEY, undefined);
  }
  draftsKept.clear();
  kept.clear();
  lastShown.clear();
  pickedRepo.clear();
}
