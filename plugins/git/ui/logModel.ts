// Shared Git commit-log model for History.tsx (panel) and GraphPane.tsx:
// paged abortable log fetching, commit deduplication, ref-badge formatting,
// and interactive "+N" overflow ref menus. Pure TypeScript (no JSX) so tests
// and graph utilities can import it without circular dependencies.

import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { MenuEntry } from '@workspace/ui/contextMenu';
import { t } from '@host/i18n';
import { gitApi, errorText, GitError, type Commit, type LogPage, type Ref, type Stash } from './api';
import { badgesOf, type Badge } from './shared';

/** Maximum commits re-fetched on a first-page refresh (the machine's largest page). */
export const MAX_LOG_RELOAD = 1000;
/** Inline ref badges shown per commit before collapsing into "+N". */
export const HISTORY_MAX_BADGES = 2;
export const GRAPH_MAX_BADGES = 3;

export const RETRY_MORE_MS = 2000;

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
  initial?: Pick<GitLogData, 'commits' | 'refs' | 'more'>;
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

// The server's offset counts even the overlapping commits omitted from
// the view. A failed first page cannot be retried as a continuation.
type Cursor = { data: GitLogData; next: number };
type Page =
  | { kind: 'initial'; previous?: Cursor }
  | { kind: 'failed'; previous?: Cursor; error: string }
  | { kind: 'ready'; cursor: Cursor }
  | { kind: 'loadingMore'; cursor: Cursor }
  | { kind: 'retry'; cursor: Cursor; error: string; retryAt: number };

const visible = (page: Page) => ('cursor' in page ? page.cursor : page.previous);
const blank = emptyLogData();

function received(previous: Cursor | undefined, result: LogPage): Page {
  const data = previous ? { ...previous.data, commits: appendCommits(previous.data.commits, result.commits) } : emptyLogData(result);
  data.more = result.more && result.commits.length > 0;
  return { kind: 'ready', cursor: { data, next: (previous?.next ?? 0) + result.commits.length } };
}

function continuation(page: Page) {
  if (page.kind !== 'ready' && !(page.kind === 'retry' && Date.now() >= page.retryAt)) return;
  if (page.cursor.data.more) return page.cursor;
}

export function useGitLog(opts: UseGitLogOptions): GitLogModel {
  const { m, repo, version, enabled = true, pageSize, scopeKey } = opts;
  const [view, setView] = useState<{ scope: string; page: Page }>(() => ({
    scope: scopeKey,
    page: { kind: 'initial', previous: opts.initial ? { data: emptyLogData(opts.initial), next: opts.initial.commits.length } : undefined },
  }));
  // Scroll events may arrive in the same render. The current request
  // owns the cursor until a refresh or scope change aborts its signal.
  const current = useRef(view);
  const more = useRef<() => Promise<void>>(async () => {});
  const loadMore = useCallback(() => more.current(), []);
  useLayoutEffect(() => {
    const previous = current.current.scope === scopeKey ? visible(current.current.page) : undefined;
    if (current.current.scope !== scopeKey) opts.onScopeChange?.();
    const ac = new AbortController();
    const publish = (page: Page) => {
      current.current = { scope: scopeKey, page };
      setView(current.current);
    };
    publish({ kind: 'initial', previous });
    if (!enabled) return;
    const fetchPage = async (cursor?: Cursor) => {
      try {
        const result = await gitApi.log(m, repo, {
          skip: cursor?.next,
          limit: cursor ? pageSize : Math.min(MAX_LOG_RELOAD, Math.max(pageSize, previous?.next ?? 0)),
          branches: opts.branches?.length ? [...opts.branches] : undefined,
          remotes: opts.fetchRemotes || undefined,
          signal: ac.signal,
        });
        if (!ac.signal.aborted) publish(received(cursor, result));
      } catch (e) {
        if (ac.signal.aborted) return;
        if (cursor) {
          publish({ kind: 'retry', cursor, error: errorText(e), retryAt: Date.now() + RETRY_MORE_MS });
          return;
        }
        if (e instanceof GitError && e.code === 'bad_ref') {
          const outcome = opts.onBadRef?.();
          if (outcome === 'empty') return publish(received(undefined, blank));
          if (outcome === 'handled') return;
        }
        publish({ kind: 'failed', previous, error: errorText(e) });
      }
    };
    more.current = async () => {
      const cursor = continuation(current.current.page);
      if (!cursor || ac.signal.aborted) return;
      publish({ kind: 'loadingMore', cursor });
      await fetchPage(cursor);
    };
    void fetchPage();
    return () => ac.abort();
  }, [m, repo, version, enabled, scopeKey, pageSize]);

  const page: Page = view.scope === scopeKey ? view.page : { kind: 'initial' };
  const data = visible(page)?.data ?? blank;
  const badgeBranch = opts.branch ?? data.branch;
  const badgeHead = opts.head ?? data.head;
  const showRemoteBadges = opts.badgeRemotes ?? !!opts.fetchRemotes;
  const badges = useMemo(
    () => badgesOf(data.refs, badgeBranch, badgeHead, showRemoteBadges),
    [data.refs, badgeBranch, badgeHead, showRemoteBadges],
  );

  return {
    ...data,
    loaded: !!visible(page),
    loadingMore: page.kind === 'loadingMore',
    error: 'error' in page ? page.error : undefined,
    badges,
    loadMore,
  };
}
