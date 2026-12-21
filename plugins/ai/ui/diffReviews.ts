// @state assistant-diff-reviews | Git registration and comparison | machine, session or registration replacement | reopen the diff and probe the hub cache | abort retired runs and expire idle cards | Shared reviews and submitted cache deletions
// @state-input plugin-activation | Losing the assistant or its Git service retires all comparisons
// @state-input machine-list | Replacing a target retires only its comparisons
// @state-input window-access | Discard reviews on identity changes
// A pane owns its confirmation. Once submitted, a cache deletion can
// commit after its pane closes, as can an explanation in another tab.
import { create } from 'zustand';
import { useAccess } from '@host/access';
import { useStore } from '@host/windowState';
import type { GitDiffReviewContext } from '@host/services';
import { aiApi, aiErrorText, type ReviewItemResult } from './api';
import { chunkReviewFiles, hunkKey, type ReviewHunk } from './hunks';

type ClearTarget = { scope: 'file' } | { scope: 'hunk'; hunkDigest: string };

export interface DiffReviewState {
  /** Explanations by hunkKey(hunkId, contentHash). */
  items: Record<string, ReviewItemResult>;
  /** The hunks being explained. */
  loadingKeys: ReadonlySet<string>;
  /** Whether a review of the file runs. */
  fileBusy: boolean;
  error?: string;
  /** The hunks whose cards are open. */
  expanded: ReadonlySet<string>;
  /** Counts the answers that wrote fresh explanations to the hub's cache. */
  wrote: number;
  /** Invalidates outstanding cache probes in every pane of this diff. */
  cleared: number;
  clearing?: ClearTarget;
}

export const EMPTY_REVIEW: DiffReviewState = {
  items: {},
  loadingKeys: new Set(),
  fileBusy: false,
  expanded: new Set(),
  wrote: 0,
  cleared: 0,
};

/** How long a diff's reviews are kept once no pane shows it and nothing runs. */
export const IDLE_MS = 10 * 60_000;
/** The most idle diffs kept. */
export const MAX_IDLE = 16;

export type ReviewScope = 'hunk' | 'file';

/** A diff's identity: what its pane shows, not which pane. */
export function reviewKey(c: Pick<GitDiffReviewContext, 'machine' | 'repo' | 'path' | 'mode' | 'rev' | 'rev2' | 'parent'>): string {
  return [c.machine, c.repo, c.path, c.mode, c.rev ?? '', c.rev2 ?? '', c.parent ?? ''].join('\0');
}

export const useDiffReviews = create<{ diffs: Readonly<Record<string, DiffReviewState>> }>(() => ({ diffs: {} }));

/** A diff's review state, as panes show it. */
export function useDiffReview(key: string): DiffReviewState {
  return useDiffReviews((s) => s.diffs[key] ?? EMPTY_REVIEW);
}

export function diffReview(key: string): DiffReviewState {
  return useDiffReviews.getState().diffs[key] ?? EMPTY_REVIEW;
}

interface Run {
  scope: ReviewScope;
  keys: readonly string[];
}

interface Entry {
  /** The panes showing it. */
  viewers: number;
  runs: Map<AbortController, Run>;
  lifetime: AbortController;
  idleSince?: number;
  timer?: ReturnType<typeof setTimeout>;
}

const entries = new Map<string, Entry>();

function entryOf(key: string): Entry {
  let e = entries.get(key);
  if (!e) {
    e = { viewers: 0, runs: new Map(), lifetime: new AbortController() };
    entries.set(key, e);
  }
  return e;
}

function setState(key: string, fn: (s: DiffReviewState) => DiffReviewState) {
  useDiffReviews.setState((st) => ({ diffs: { ...st.diffs, [key]: fn(st.diffs[key] ?? EMPTY_REVIEW) } }));
}

/** Changes a diff's state (its cards, items read from the cache). */
export function updateDiffReview(key: string, fn: (s: DiffReviewState) => DiffReviewState) {
  entryOf(key);
  setState(key, fn);
  settle(key);
}

/** The hunks and the file review that the diff's running reviews ask for. */
function syncRuns(key: string, e: Entry, patch?: Pick<DiffReviewState, 'error'>) {
  if (entries.get(key) !== e) return;
  const loading = new Set<string>();
  let fileBusy = false;
  for (const r of e.runs.values()) {
    for (const k of r.keys) loading.add(k);
    if (r.scope === 'file') fileBusy = true;
  }
  setState(key, (s) => ({ ...s, ...patch, loadingKeys: loading, fileBusy }));
}

function drop(key: string, e: Entry) {
  if (entries.get(key) !== e) return;
  if (e.timer) clearTimeout(e.timer);
  entries.delete(key);
  useDiffReviews.setState((st) => {
    if (!(key in st.diffs)) return st;
    const diffs = { ...st.diffs };
    delete diffs[key];
    return { diffs };
  });
  retire(e);
}

/** Marks a diff idle, or busy again, and drops the idle diffs beyond the bounds. */
function settle(key: string) {
  const e = entries.get(key);
  if (!e) return;
  if (e.timer) clearTimeout(e.timer);
  e.timer = undefined;
  if (e.viewers > 0 || e.runs.size > 0 || diffReview(key).clearing) {
    e.idleSince = undefined;
    return;
  }
  e.idleSince ??= Date.now();
  e.timer = setTimeout(() => drop(key, e), Math.max(0, e.idleSince + IDLE_MS - Date.now()));
  const idle = [...entries].filter(([, x]) => x.idleSince !== undefined).sort((a, b) => a[1].idleSince! - b[1].idleSince!);
  for (const [k, old] of idle.slice(0, Math.max(0, idle.length - MAX_IDLE))) if (old.idleSince !== undefined) drop(k, old);
}

/** A pane shows the diff while the returned function is not called. */
export function watchDiffReview(key: string, onRetire?: () => void): () => void {
  const e = entryOf(key);
  if (onRetire) e.lifetime.signal.addEventListener('abort', onRetire, { once: true });
  e.viewers++;
  settle(key);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    if (onRetire) e.lifetime.signal.removeEventListener('abort', onRetire);
    e.viewers--;
    if (entries.get(key) === e) settle(key);
  };
}

export interface ReviewRequest {
  machine: string;
  repo: string;
  path: string;
  mode: GitDiffReviewContext['mode'];
  rev?: string;
  rev2?: string;
  language: string;
  scope: ReviewScope;
  hunks: readonly ReviewHunk[];
}

/** Explains hunks of a diff: a hunk being explained is not asked again,
 * and a file review does not start while one runs. Resolves when it ends. */
export async function startReview(key: string, req: ReviewRequest): Promise<void> {
  const { clearing, fileBusy, loadingKeys } = diffReview(key);
  if (clearing || (req.scope === 'file' && fileBusy)) return;
  const hunks = req.hunks.filter((h) => !loadingKeys.has(hunkKey(h.hunkId, h.contentHash)));
  if (hunks.length === 0) return;
  const e = entryOf(key);
  const ac = new AbortController();
  e.runs.set(ac, { scope: req.scope, keys: hunks.map((h) => hunkKey(h.hunkId, h.contentHash)) });
  settle(key);
  // Publish admission and the cleared error together. A subscriber can
  // synchronously request the same hunk on this notification.
  syncRuns(key, e, { error: undefined });
  try {
    const chunks = chunkReviewFiles([{ path: req.path, mode: req.mode, rev: req.rev, rev2: req.rev2, hunks: [...hunks] }]);
    for (const chunk of chunks) {
      if (ac.signal.aborted) return;
      const res = await aiApi.runReview(
        { machine: req.machine, repo: req.repo, language: req.language, scope: req.scope, files: chunk },
        ac.signal,
      );
      if (ac.signal.aborted) return;
      const items: Record<string, ReviewItemResult> = {};
      const open: string[] = [];
      for (const it of res.items) {
        const hk = hunkKey(it.hunkId, it.contentHash);
        items[hk] = it;
        if (it.summary) open.push(hk);
      }
      // A fresh explanation was written to the hub's cache.
      const wrote = res.items.some((it) => it.status === 'ok');
      setState(key, (s) => ({
        ...s,
        items: { ...s.items, ...items },
        expanded: open.length > 0 ? new Set([...s.expanded, ...open]) : s.expanded,
        wrote: wrote ? s.wrote + 1 : s.wrote,
      }));
    }
  } catch (err) {
    if (!ac.signal.aborted) setState(key, (s) => ({ ...s, error: aiErrorText(err) }));
  } finally {
    // Cancelled or dropped: already taken off.
    if (e.runs.delete(ac) && entries.get(key) === e) {
      syncRuns(key, e);
      settle(key);
    }
  }
}

/** Stops the diff's reviews. */
export function cancelDiffReview(key: string) {
  const e = entries.get(key);
  if (!e || e.runs.size === 0) return;
  const runs = [...e.runs.keys()];
  e.runs.clear();
  for (const ac of runs) ac.abort();
  syncRuns(key, e);
  settle(key);
}

export async function clearDiffCache(ctx: GitDiffReviewContext, target: ClearTarget) {
  const key = reviewKey(ctx);
  const entry = entries.get(key);
  if (!entry || diffReview(key).clearing) return;
  const { signal } = entry.lifetime;
  setState(key, (s) => ({ ...s, clearing: target, error: undefined }));
  if (signal.aborted) return;
  // A file run still producing explanations must not restore cleared cards.
  // Regenerating a cached hunk leaves unrelated reviews running.
  if (target.scope === 'file') cancelDiffReview(key);
  if (signal.aborted) return;
  try {
    const { machine, repo, path } = ctx;
    const { removed } = await aiApi.clearCache({ ...target, machine, repo, path }, signal);
    if (signal.aborted) return;
    setState(key, (s) => {
      const items =
        target.scope === 'file'
          ? {}
          : Object.fromEntries(Object.entries(s.items).filter(([, item]) => item.contentHash !== target.hunkDigest));
      const expanded = new Set([...s.expanded].filter((hk) => hk in items));
      return { ...s, items, expanded, clearing: undefined, cleared: s.cleared + 1 };
    });
    return removed;
  } catch (error) {
    if (!signal.aborted) setState(key, (s) => ({ ...s, clearing: undefined, error: aiErrorText(error) }));
  } finally {
    if (!signal.aborted) settle(key);
  }
}

function retire(entry: Entry) {
  if (entry.timer) clearTimeout(entry.timer);
  entry.lifetime.abort();
  for (const ac of entry.runs.keys()) ac.abort();
  entry.runs.clear();
}

/** Detach first. Aborting can synchronously create a successor under the same key. */
export function resetDiffReviews() {
  const retired = [...entries.values()];
  entries.clear();
  useDiffReviews.setState({ diffs: {} });
  for (const entry of retired) retire(entry);
}

/** A mounted assistant overlay can outlive Git or disappear before it. */
let binding: symbol | undefined;
export function bindDiffReviews() {
  const owner = (binding = Symbol());
  const offAccess = useAccess.subscribe(() => {
    if (binding === owner) resetDiffReviews();
  });
  const offWindow = useStore.subscribe((next, prev) => {
    if (binding !== owner) return;
    if (next.connected !== prev.connected) return resetDiffReviews();
    if (next.machines === prev.machines) return;
    for (const [key, entry] of [...entries]) {
      const machine = key.split('\0', 1)[0]!;
      const a = prev.machines[machine];
      const b = next.machines[machine];
      if (a?.kind !== b?.kind || a?.target !== b?.target || a?.status !== b?.status) drop(key, entry);
    }
  });
  return () => {
    offAccess();
    offWindow();
    if (binding !== owner) return;
    binding = undefined;
    resetDiffReviews();
  };
}
