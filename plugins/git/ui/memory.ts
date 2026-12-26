// @state git-commit-drafts | Machine and repository | user edits, Amend and HEAD changes | restore the stored message and refresh untouched prefills | clear only the draft accepted by Git | Repository commit editor
// @state-input persistent-ui | Restore the existing per-repository commit draft when the panel returns
// @state-input write-context | Retire commit decisions after a machine or connection change
// Panel memory survives switching repositories and hiding the sidebar.
// The workspace's last repository is independent of an explicit panel pin.
// Only the commit draft and Amend choice here also survive a page reload.

import { useCallback, useEffect } from 'react';
import { createStore, useStore as useZustandStore } from 'zustand';
import type { PluginContext } from '@host/services';
import type { Selection } from '@host/tree';
import { useStore } from '@host/windowState';
import { readPersistent, restoreRecord, useRememberedState, writePersistent } from '@workspace/ui/persistentState';
import { gitApi, type Change, type Commit, type Ref, type Stash } from './api';
import { repoKey } from './discovery';

export interface PanelMemory {
  /** Folders of the tree collapsed (their row ids). */
  collapsed: ReadonlySet<string>;
  /** The list or the tree, kept locally if saving the setting failed. */
  view?: string;
  selection: Selection;
  commit: ReturnType<typeof commitBox>;
  /** The commit box's height as the user dragged it (CSS). */
  draftHeight?: string;
  /** The changes' scroll position. */
  scroll: number;
  history?: { scope: string; commits: Commit[]; refs: Ref[]; more: boolean };
  /** The commit opened in the history, with its files once read. */
  opened?: string;
  openedFiles?: { hash: string; files: Change[] };
  /** HEAD's files as last read for Amend. */
  lastCommit?: { hash: string; files: Change[]; merge: boolean };
  historyScroll: number;
  stashes?: Stash[];
}

/** The most repositories remembered (the least recently used go first). */
const MAX_REPOS = 32;

const kept = new Map<string, PanelMemory>();

/** What the panel keeps of a machine's repository (made when first asked). */
export function panelMemory(m: string, root: string): PanelMemory {
  const k = repoKey(m, root);
  let mem = kept.get(k);
  if (mem) {
    // The most recent last.
    kept.delete(k);
  } else {
    mem = { collapsed: new Set(), selection: { selection: [] }, commit: commitBox(k), scroll: 0, historyScroll: 0 };
  }
  kept.set(k, mem);
  while (kept.size > MAX_REPOS) kept.delete(kept.keys().next().value!);
  return mem;
}

/** Where this browser keeps a repository's commit message. */
const DRAFT_KEY = 'git.commitDraft';

// Only an automatic message follows HEAD. Editing it, even back to the same
// text, creates a new draft and relinquishes automatic restoration.
type Draft = { kind: 'commit' | 'amend'; message: string } | { kind: 'prefill'; message: string; head: string; prior: string };

const empty = (): Draft => ({ kind: 'commit', message: '' });

function keptDraft(scope: string): Draft {
  const v = restoreRecord(readPersistent(DRAFT_KEY, undefined, { scope }));
  if (typeof v.draft !== 'string') return empty();
  if (v.amend !== true) return { kind: 'commit', message: v.draft };
  const p = restoreRecord(v.amendPrefill);
  if (p.filled === v.draft && typeof p.head === 'string' && typeof p.prior === 'string') {
    return { kind: 'prefill', message: v.draft, head: p.head, prior: p.prior };
  }
  return { kind: 'amend', message: v.draft };
}

function matchesSavedDraft(scope: string, draft: Draft) {
  const saved = keptDraft(scope);
  if (draft.kind !== saved.kind || draft.message !== saved.message) return false;
  return draft.kind !== 'prefill' || (saved.kind === 'prefill' && draft.head === saved.head && draft.prior === saved.prior);
}

function commitBox(scope: string) {
  const store = createStore<{ draft: Draft; pending?: Draft }>(() => ({ draft: keptDraft(scope) }));
  store.subscribe(({ draft, pending }, previous) => {
    if (draft === previous.draft || kept.get(scope)?.commit !== store) return;
    // A delayed reply can also race an edit saved in another window.
    const reply = (previous.pending && !pending) || (draft.kind === 'prefill' && !!draft.head);
    if (reply && !matchesSavedDraft(scope, previous.draft)) return;
    if (draft.kind === 'commit' && !draft.message) {
      writePersistent(DRAFT_KEY, undefined, { scope });
      return;
    }
    // Keep the existing browser format, including a pending prefill on reload.
    const amendPrefill = draft.kind === 'prefill' ? { head: draft.head, filled: draft.message, prior: draft.prior } : undefined;
    writePersistent(DRAFT_KEY, { draft: draft.message, amend: draft.kind !== 'commit', amendPrefill }, { scope });
  });
  return store;
}

/** A submitted draft stays owned by its repository across panel remounts. */
export function useCommitDraft(m: string, root: string, head?: string) {
  const scope = repoKey(m, root);
  const store = panelMemory(m, root).commit;
  const { draft, pending } = useZustandStore(store);
  const current = useCallback(() => kept.get(scope)?.commit === store && store.getState().draft === draft, [scope, store, draft]);
  const amend = draft.kind !== 'commit';

  useEffect(() => {
    if (draft.kind !== 'prefill' || pending || !head || head === draft.head) return;
    const ac = new AbortController();
    void gitApi
      .show(m, root, head, { noFiles: true, signal: ac.signal })
      .then(({ commit }) => {
        if (ac.signal.aborted || !current() || store.getState().pending) return;
        if (commit?.hash === head && typeof commit.message === 'string' && commit.message) {
          store.setState({ draft: { ...draft, head, message: commit.message } });
        }
      })
      .catch(() => {});
    return () => ac.abort();
  }, [m, root, head, current, store, draft, pending]);

  const edit = (message: string) => {
    const { draft: active } = store.getState();
    store.setState({ draft: { kind: active.kind === 'commit' ? 'commit' : 'amend', message } });
  };
  const toggle = (checked: boolean) => {
    const { draft: active } = store.getState();
    const { message } = active;
    if (!checked) store.setState({ draft: { kind: 'commit', message: active.kind === 'prefill' ? active.prior : message } });
    else store.setState({ draft: message.trim() ? { kind: 'amend', message } : { kind: 'prefill', message, head: '', prior: message } });
  };

  async function submit(send: (current: () => boolean) => Promise<boolean | undefined>) {
    if (!current() || store.getState().pending) return;
    store.setState({ pending: draft });
    let accepted = false;
    try {
      accepted = (await send(current)) === true;
    } finally {
      const latest = store.getState();
      if (latest.pending === draft) store.setState({ pending: undefined, draft: accepted && current() ? empty() : latest.draft });
    }
  }
  return { message: draft.message, amend, edit, toggle, pending: !!pending, submit };
}

/** Narrow subscription to Amend and commit-in-flight flags so ChangesView
 * skips re-rendering while the user types a commit message. */
export function useCommitAmend(m: string, root: string): { amend: boolean; pending: boolean } {
  const store = panelMemory(m, root).commit;
  const amend = useZustandStore(store, (s) => s.draft.kind !== 'commit');
  const pending = useZustandStore(store, (s) => !!s.pending);
  return { amend, pending };
}

type Field = 'collapsed' | 'view' | 'selection' | 'opened';

export function useKept<F extends Field>(m: string, root: string, field: F) {
  return useRememberedState<PanelMemory[F]>(
    `${repoKey(m, root)}\u0000${field}`,
    () => panelMemory(m, root)[field],
    (value) => {
      panelMemory(m, root)[field] = value;
    },
  );
}

/** The repositories the panel last showed per machine and workspace
 * (innermost first, none outside repositories). */
export const lastShown = new Map<string, string[]>();
/** Clears in-memory panel state on plugin deactivation or test reload. Browser storage survives. */
export function forgetPanels() {
  kept.clear();
  lastShown.clear();
}

/** Binds panel memory to the Git plugin's activation lifetime: removes
 * `lastShown` entries when a machine leaves or changes identity, and clears
 * all in-memory panel state on deactivation. */
export function bindPanelMemory(ctx: PluginContext): void {
  ctx.onDeactivate(
    useStore.subscribe((next, prev) => {
      if (next.machines === prev.machines || !lastShown.size) return;
      for (const id of Object.keys(prev.machines)) {
        const cur = next.machines[id];
        const before = prev.machines[id];
        if (cur && cur.kind === before?.kind && cur.target === before?.target) continue;
        const prefix = `${id}\0`;
        for (const place of [...lastShown.keys()]) {
          if (place.startsWith(prefix)) lastShown.delete(place);
        }
      }
    }),
  );
  ctx.onDeactivate(forgetPanels);
}
