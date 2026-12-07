// Shared Git commit-log model for History.tsx (panel) and GraphPane.tsx:
// paged abortable log fetching, commit deduplication, ref-badge formatting,
// and interactive "+N" overflow ref menus. Pure TypeScript (no JSX) so tests
// and graph utilities can import it without circular dependencies.

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { MenuEntry } from '../../contextMenu';
import { t } from '../../i18n';
import { gitApi, errorText, GitError, type Commit, type Ref, type Stash } from './api';
import { badgesOf, type Badge } from './shared';

/** Maximum commits re-fetched on a first-page refresh (the machine's largest page). */
export const MAX_LOG_RELOAD = 1000;
/** Inline ref badges shown per commit before collapsing into "+N". */
export const HISTORY_MAX_BADGES = 2;
export const GRAPH_MAX_BADGES = 3;

/** The paging of a list of commits read page by page: where the next page
 * starts on the machine (pages it gave, not the commits kept), whether
 * the first page arrived, one is being read, or one failed (no more are
 * asked until the list is read again). A list read again gets a new one;
 * an answer for an older one is dropped. */
/** Cooldown before retrying a failed log pagination request on scroll. */
export const RETRY_MORE_MS = 2000;

export interface Paging {
  next: number;
  ready: boolean;
  loading: boolean;
  failed: boolean;
  failedAt?: number;
}

export const newPaging = (): Paging => ({ next: 0, ready: false, loading: false, failed: false });

/** A page appended to the commits loaded, without those already there (a
 * page overlaps the last when new commits arrived meanwhile). */
export function appendCommits<T extends { hash: string }>(have: readonly T[], page: readonly T[]): T[] {
  const seen = new Set(have.map((c) => c.hash));
  const out = [...have];
  for (const c of page) {
    if (seen.has(c.hash)) continue;
    seen.add(c.hash);
    out.push(c);
  }
  return out;
}

/** A ref's full name from a badge: what the branch filter holds (full
 * names, which no branch and tag of one name confuse). */
export function badgeRef(b: Badge): string | undefined {
  switch (b.kind) {
    case 'branch':
      return `refs/heads/${b.name}`;
    case 'remote':
      return `refs/remotes/${b.name}`;
    case 'tag':
      return `refs/tags/${b.name}`;
  }
  return undefined;
}

/** Splits a commit's sorted ref badges into the inline visible subset and the
 * overflow remainder shown via the interactive "+N" button. */
export function splitBadges(badges: readonly Badge[], maxVisible: number): { visible: readonly Badge[]; overflow: readonly Badge[] } {
  const cap = Math.max(0, maxVisible);
  if (badges.length <= cap) return { visible: badges, overflow: [] };
  return { visible: badges.slice(0, cap), overflow: badges.slice(cap) };
}

/** Concise comma-separated ref list for overflow tooltips. */
export function badgeSummary(badges: readonly Badge[]): string {
  return badges.map((b) => b.name).join(', ');
}

/** Localized short label for a badge's ref kind. */
export function badgeKindLabel(b: Badge): string {
  switch (b.kind) {
    case 'head':
      return t('git.refs.head');
    case 'branch':
      return t('git.refs.branch');
    case 'remote':
      return t('git.refs.remote');
    case 'tag':
      return t('git.refs.tag');
  }
}

/** Builds an openMenu-compatible pointer anchor from a click or keyboard activation
 * event (falling back to the trigger element's bottom-left when clientX/Y are 0). */
export function menuAnchorOf(ev: {
  clientX: number;
  clientY: number;
  currentTarget: Element;
  preventDefault(): void;
  stopPropagation(): void;
}) {
  if (ev.clientX !== 0 || ev.clientY !== 0) return ev;
  const r = ev.currentTarget.getBoundingClientRect();
  return {
    clientX: r.left,
    clientY: r.bottom,
    preventDefault: () => ev.preventDefault(),
    stopPropagation: () => ev.stopPropagation(),
  };
}

/** Menu entries for the "+N" ref overflow popover: lists every ref on the commit
 * with its kind hint and an actionable submenu so users can inspect and act on
 * all branches and tags on crowded commits. */
export function refOverflowEntries(
  badges: readonly Badge[],
  o: { actionsFor(b: Badge): MenuEntry[]; iconFor?(b: Badge): ReactNode },
): MenuEntry[] {
  return badges.map((b) => {
    const actions = o.actionsFor(b);
    return {
      label: b.name,
      hint: b.current && b.kind !== 'head' ? 'HEAD' : badgeKindLabel(b),
      icon: o.iconFor?.(b),
      keywords: `${b.kind} ${b.name}`,
      ...(actions.length ? { submenu: actions } : {}),
    };
  });
}

export interface GitLogData {
  commits: Commit[];
  refs: Ref[];
  stashes: Stash[];
  more: boolean;
  head?: string;
  branch?: string;
}

export interface UseGitLogOptions {
  m: string;
  repo: string;
  /** Refs version (state.ts): reloads the first page whenever it moves. */
  version: number;
  /** When false, pauses fetching (used by collapsed History). Defaults to true. */
  enabled?: boolean;
  /** Commits fetched per page. */
  pageSize: number;
  /** Identifies repo + filter combination; changing it resets paging to pageSize. */
  scopeKey: string;
  /** Optional ref filter passed to gitApi.log (undefined = all branches). */
  branches?: readonly string[];
  /** Pass remotes=true to gitApi.log. */
  fetchRemotes?: boolean;
  /** Show remote badges in the computed badges map (defaults to fetchRemotes). */
  badgeRemotes?: boolean;
  /** Override current branch/HEAD for badge calculation when provided externally. */
  branch?: string;
  head?: string;
  /** Optional hydrated initial data (e.g. panelMemory in History). */
  initial?: Partial<GitLogData> & { loaded?: boolean };
  /** Invoked when scopeKey changes after mount (e.g. to reset scroll position). */
  onScopeChange?: () => void;
  /** Invoked when gitApi.log fails with code 'bad_ref'. Return 'empty' to settle as
   * an empty list without error, or 'handled' if the caller updated the filter. */
  onBadRef?: () => 'empty' | 'handled' | void;
}

export interface GitLogModel extends GitLogData {
  loaded: boolean;
  loadingMore: boolean;
  error?: string;
  badges: Map<string, Badge[]>;
  loadMore: () => Promise<void>;
}

const emptyLogData = (init?: Partial<GitLogData>): GitLogData => ({
  commits: init?.commits ?? [],
  refs: init?.refs ?? [],
  stashes: init?.stashes ?? [],
  more: init?.more ?? false,
  head: init?.head,
  branch: init?.branch,
});

/** Shared abortable, paged Git log state hook used by both History and GraphPane. */
export function useGitLog(opts: UseGitLogOptions): GitLogModel {
  const { m, repo, version, enabled = true, pageSize, scopeKey } = opts;
  const optsRef = useRef(opts);
  optsRef.current = opts;

  const [data, setData] = useState<GitLogData>(() => emptyLogData(opts.initial));
  const [loaded, setLoaded] = useState(() => !!opts.initial?.loaded);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string>();

  const moreRef = useRef(data.more);
  moreRef.current = data.more;

  const page = useRef<Paging>({ ...newPaging(), next: opts.initial?.loaded ? (opts.initial.commits?.length ?? 0) : 0 });
  const abortRef = useRef<AbortController | undefined>(undefined);
  const prevScope = useRef(scopeKey);

  useEffect(() => {
    if (!enabled) return;
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;

    const sameScope = prevScope.current === scopeKey;
    prevScope.current = scopeKey;
    if (!sameScope) optsRef.current.onScopeChange?.();

    const limit = sameScope ? Math.min(MAX_LOG_RELOAD, Math.max(pageSize, page.current.next)) : pageSize;
    const pg = newPaging();
    page.current = pg;
    setLoadingMore(false);

    const o = optsRef.current;
    gitApi
      .log(m, repo, {
        limit,
        branches: o.branches?.length ? [...o.branches] : undefined,
        remotes: o.fetchRemotes || undefined,
        signal: ac.signal,
      })
      .then((l) => {
        if (page.current !== pg || ac.signal.aborted) return;
        pg.next = l.commits.length;
        pg.ready = true;
        setData({
          commits: l.commits,
          more: l.more,
          refs: l.refs ?? [],
          stashes: l.stashes ?? [],
          head: l.head,
          branch: l.branch,
        });
        setLoaded(true);
        setError(undefined);
      })
      .catch((e) => {
        if (page.current !== pg || ac.signal.aborted) return;
        if (e instanceof GitError && e.code === 'bad_ref') {
          const outcome = optsRef.current.onBadRef?.();
          if (outcome === 'empty') {
            pg.next = 0;
            pg.ready = true;
            setData(emptyLogData());
            setLoaded(true);
            setError(undefined);
            return;
          }
          if (outcome === 'handled') return;
        }
        setError(errorText(e));
      });
    return () => ac.abort();
  }, [m, repo, version, enabled, scopeKey, pageSize]);

  const loadMore = useCallback(async () => {
    const pg = page.current;
    if (!moreRef.current || !pg.ready || pg.loading) return;
    if (pg.failed && pg.failedAt !== undefined && Date.now() - pg.failedAt < RETRY_MORE_MS) return;
    pg.failed = false;
    pg.failedAt = undefined;
    pg.loading = true;
    setLoadingMore(true);
    const signal = abortRef.current?.signal;
    const o = optsRef.current;
    try {
      const l = await gitApi.log(o.m, o.repo, {
        skip: pg.next,
        limit: o.pageSize,
        branches: o.branches?.length ? [...o.branches] : undefined,
        remotes: o.fetchRemotes || undefined,
        signal,
      });
      if (page.current !== pg || signal?.aborted) return;
      pg.next += l.commits.length;
      setError(undefined);
      setData((d) => ({
        ...d,
        commits: appendCommits(d.commits, l.commits),
        more: l.more && l.commits.length > 0,
      }));
    } catch (e) {
      if (page.current !== pg || signal?.aborted) return;
      pg.failed = true;
      pg.failedAt = Date.now();
      setError(errorText(e));
    } finally {
      pg.loading = false;
      if (page.current === pg) setLoadingMore(false);
    }
  }, []);

  const badgeBranch = opts.branch ?? data.branch;
  const badgeHead = opts.head ?? data.head;
  const showRemoteBadges = opts.badgeRemotes ?? !!opts.fetchRemotes;
  const badges = useMemo(
    () => badgesOf(data.refs, badgeBranch, badgeHead, showRemoteBadges),
    [data.refs, badgeBranch, badgeHead, showRemoteBadges],
  );

  return {
    ...data,
    loaded,
    loadingMore,
    error,
    badges,
    loadMore,
  };
}
