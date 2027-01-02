// The Git graph pane ({view: {plugin: 'git', kind: 'graph', repo}}), as
// the Git Graph extension of VS Code: the history of all branches (or one)
// with its lanes (graph.ts), the working tree's changes on top and the
// stashes, badges for HEAD, branches, remote branches and tags, a search
// that dims the other commits, and pages loaded as the list scrolls. A
// click shows a commit's details under it (its message and files; a file
// opens its diff), a Cmd/Ctrl-click on a second commit compares the two,
// and context menus on commits, badges and stashes act on them.
//
// Its header is one row (docs/features/31-git.md#the-graph-panes-header-and-rows): the
// branches shown (a dropdown of several), remote branches on or off, the
// stashes, find and refresh, folding by priority; the search is the app's
// find bar (the find key, Cmd/Ctrl+F), with its match count, floating at the
// pane's top right. Its rows stay its own (not the kit's Table, which the
// panel's History tab uses): a commit's details open under it, taller than
// a row, which the Table's windowing (rows of one height) does not allow.

import { usePersistentState, restoreOptionalString } from '@workspace/ui/persistentState';
import { useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Archive, GitBranch, GitCommitHorizontal, RefreshCw, Search, Tag as TagIcon } from 'lucide-react';
import { loadPref, savePref, useStore } from '@host/windowState';
import { useSettings } from '@host/settings';
import { useSize } from '@host/sizes';
import { useScrollView } from '@workspace/ui/windowed';
import { openMenu, type MenuEntry } from '@workspace/ui/contextMenu';
import { paneFindKey, useFindTarget } from '@host/findTarget';
import { PaneFindBar } from '@host/findBar';
import { t } from '@host/i18n';
import * as L from '@host/layout';
import type { PaneViewProps } from '@host/contributions';
import type { Commit, Ref, Stash, StatusFile } from './api';
import { layoutGraphIncremental, type Graph, type GraphCommit, type GraphRow, type GraphState } from './graph';
import { GraphCell, LANE_COLORS, laneColor } from './GraphCell';
import { GRAPH_MAX_BADGES, badgeRef, badgeSummary, menuAnchorOf, refOverflowEntries, splitBadges, useGitLog } from './logModel';
import { checkoutRemote, copy, discard, deleteBranch, deleteTag, renameBranch, short, stashDrop, stashParams, stashPush } from './ops';
import { fmtDate, type Badge } from './shared';
import { changed, runGit, useRepo } from './state';
import { pushTag, pushTo, remoteOf } from './pickers';
import { Detail } from './GraphDetail';
import { commitEntries, rebaseOnto } from './commitMenu';
import { requestJump, useGraphJump } from './graphJump';
import { showPanel } from '@host/panelPanes';
import { isMac } from '@workspace/input/keys';
import { RefBadge } from './RefBadge';
import {
  Dropdown,
  EmptyState,
  ErrorState,
  LoadingState,
  PaneHeaderActions,
  Tooltip,
  type ActionBarItem,
  type DropdownItem,
} from '@workspace/ui';
import './git.css';

export { badgeRef };

export const LANE_W = 14;
export const DETAIL_H = 300;
/** The commits of a page (the setting git.graphPageSize's default). */
export const PAGE = 300;
/** The setting: the commits of a page. */
export const GRAPH_PAGE_SIZE = 'git.graphPageSize';

/** The page size the setting gives, within the machine's bounds. */
export function pageSize(v: unknown): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : PAGE;
  return Math.min(1000, Math.max(50, n));
}

/** How long the graph's controls stay as its header narrows, against the
 * pane's own (split 20, maximize 30, move 40): the branches shown longest,
 * then remote branches; the stashes, find and refresh fold first (the find
 * key and the empty space's menu reach them too). */
export const GRAPH_PRIORITY = { branches: 48, remotes: 42, stashes: 15, find: 12, refresh: 10 } as const;

/** The most refs the filter holds (the machine's log takes 100). */
export const MAX_FILTER = 100;

/** Where a repository's branch filter is kept, per browser. */
export const filterKey = (m: string, repo: string) => `git.graphFilter:${m}:${repo}`;

/** The branch filter's rows: local branches, each remote's branches under
 * its name, tags; values are the refs' full names. */
export function filterItems(refs: readonly Ref[], remotes: readonly string[]): DropdownItem[] {
  const local: DropdownItem[] = [];
  const remote: DropdownItem[] = [];
  const tags: DropdownItem[] = [];
  for (const r of refs) {
    if (r.name.startsWith('refs/heads/'))
      local.push({ value: r.name, label: r.name.slice(11), icon: <GitBranch />, group: t('git.pick.branches') });
    else if (r.name.startsWith('refs/remotes/')) {
      const name = r.name.slice(13);
      remote.push({ value: r.name, label: name, icon: <GitBranch />, group: t('git.pick.remote', { remote: remoteOf(name, remotes) }) });
    } else if (r.name.startsWith('refs/tags/'))
      tags.push({ value: r.name, label: r.name.slice(10), icon: <TagIcon />, group: t('git.pick.tags') });
  }
  return [...local, ...remote, ...tags];
}
/** The ref of the working tree's row and its hash in the graph. */
export const UNCOMMITTED = '*';

export type Row =
  | { kind: 'uncommitted'; hash: string; parents: string[]; files: StatusFile[] }
  | { kind: 'commit'; hash: string; parents: string[]; c: Commit }
  | { kind: 'stash'; hash: string; parents: string[]; s: Stash };

const EMPTY_FILES: readonly StatusFile[] = [];
const EMPTY_HITS: number[] = [];

/** The commits and placed stashes without working-tree changes, so commit
 * graph topology stays independent of `st?.status` edits. */
export function commitRows(commits: Commit[], stashes: Stash[]): Row[] {
  const rows: Row[] = commits.map((c) => ({ kind: 'commit', hash: c.hash, parents: c.parents, c }));
  const index = new Map(commits.map((c, i) => [c.hash, i]));
  const placed = [...stashes]
    .filter((s) => index.has(s.base))
    .map((s) => {
      const base = index.get(s.base)!;
      let at = commits.findIndex((c) => c.date < s.date);
      if (at < 0 || at > base) at = base;
      return { at, s };
    })
    .sort((a, b) => b.at - a.at || a.s.index - b.s.index);
  for (const { at, s } of placed) rows.splice(at, 0, { kind: 'stash', hash: s.hash, parents: [s.base], s });
  return rows;
}

/** The graph's rows: the working tree's changes (always visible at the top
 * when non-ignored changes exist, linked to HEAD when present in commits else
 * standalone parent []), the commits, and the stashes whose base is shown,
 * each above the first commit older than it and never below its base. */
export function graphRows(commits: Commit[], stashes: Stash[], head: string | undefined, changes: StatusFile[]): Row[] {
  const rows = commitRows(commits, stashes);
  const shown = changes.filter((f) => f.kind !== 'ignored');
  if (shown.length) {
    const hasHead = !!head && commits.some((c) => c.hash === head);
    rows.unshift({ kind: 'uncommitted', hash: UNCOMMITTED, parents: hasHead ? [head] : [], files: shown });
  }
  return rows;
}

export interface UncommittedGraphOverlay {
  /** GraphRow for visual row 0 (the uncommitted working-tree entry). */
  readonly topRow: GraphRow;
  /** Replacement GraphRows for `baseGraph.rows[0..headIndex]` carrying the
   * connector from row 0 down into HEAD (empty when HEAD is absent). */
  readonly patched: readonly GraphRow[];
  /** Effective max lane width across the uncommitted row and `baseGraph`. */
  readonly width: number;
}

/** Builds an O(headIndex + 1) overlay prepending the working-tree row onto a
 * precomputed commit/stash `baseGraph`, avoiding full `layoutGraph` rebuilds
 * over hundreds or thousands of commits whenever working-tree status changes. */
export function buildUncommittedOverlay(baseGraph: Graph, headIndex: number, colors = LANE_COLORS): UncommittedGraphOverlay {
  if (headIndex < 0 || headIndex >= baseGraph.rows.length) {
    return {
      topRow: { lane: 0, color: 0, up: [], down: [], width: 1 },
      patched: [],
      width: Math.max(baseGraph.width, 1),
    };
  }
  const headRow = baseGraph.rows[headIndex];
  const usedAbove = new Set<number>();
  for (let i = 0; i < headIndex; i++) {
    const r = baseGraph.rows[i];
    usedAbove.add(r.lane);
    for (const s of r.up) {
      usedAbove.add(s.from);
      usedAbove.add(s.to);
    }
    for (const s of r.down) {
      usedAbove.add(s.from);
      usedAbove.add(s.to);
    }
  }
  let lane = headRow.lane;
  let color = headRow.color;
  if (usedAbove.has(lane)) {
    lane = 0;
    while (usedAbove.has(lane)) lane++;
    color = (headRow.color + 1) % colors;
  }
  const topWidth = lane + 1;
  const topRow: GraphRow = {
    lane,
    color,
    up: [],
    down: [{ from: lane, to: lane, color }],
    width: topWidth,
  };
  const patched: GraphRow[] = [];
  let maxWidth = Math.max(baseGraph.width, topWidth);
  const passSeg = { from: lane, to: lane, color };
  for (let i = 0; i < headIndex; i++) {
    const r = baseGraph.rows[i];
    const w = Math.max(r.width, topWidth);
    maxWidth = Math.max(maxWidth, w);
    patched.push({
      lane: r.lane,
      color: r.color,
      up: [...r.up, passSeg],
      down: [...r.down, passSeg],
      width: w,
    });
  }
  const headWidth = Math.max(headRow.width, lane + 1, headRow.lane + 1);
  maxWidth = Math.max(maxWidth, headWidth);
  patched.push({
    lane: headRow.lane,
    color: headRow.color,
    up: [...headRow.up, { from: lane, to: headRow.lane, color }],
    down: headRow.down,
    width: headWidth,
  });
  return { topRow, patched, width: maxWidth };
}

/** Stashes whose base commit is not present in the currently loaded/filtered commits. */
export function hiddenStashes(stashes: readonly Stash[], commits: readonly Commit[]): Stash[] {
  if (!stashes.length) return [];
  const hashes = new Set(commits.map((c) => c.hash));
  return stashes.filter((s) => !hashes.has(s.base));
}

/** Whether a row matches a search (subject, author, e-mail, hash). */
export function matches(r: Row, q: string): boolean {
  if (!q) return true;
  const s = q.toLowerCase();
  if (r.kind === 'commit') {
    const c = r.c;
    return (
      c.subject.toLowerCase().includes(s) || c.author.toLowerCase().includes(s) || c.email.toLowerCase().includes(s) || c.hash.startsWith(s)
    );
  }
  if (r.kind === 'stash') return r.s.message.toLowerCase().includes(s) || r.hash.startsWith(s);
  return false;
}

function useIncrementalGraph(commits: readonly GraphCommit[], scopeKey: string, colors: number): Graph {
  'use no memo';
  const prevGraphStateRef = useRef<{ scopeKey: string; state: GraphState } | undefined>(undefined);
  const prev = prevGraphStateRef.current;
  const nextState = useMemo(
    () => layoutGraphIncremental(commits, prev && prev.scopeKey === scopeKey ? prev.state : undefined, colors),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [commits, scopeKey, colors],
  );
  useLayoutEffect(() => {
    prevGraphStateRef.current = { scopeKey, state: nextState };
  }, [scopeKey, nextState]);
  return nextState.graph;
}

export function GraphPane({ m, view, shown = true }: PaneViewProps) {
  // Rows are --h-row high, which scales with the UI font size.
  const ROW_H = useSize('row');
  const repo = String(view.repo ?? '');
  const st = useRepo(m, repo, shown);

  // The refs shown (none: every branch), kept per repository.
  const [filter, setFilterNow] = useState<string[]>(() => loadPref<string[]>(filterKey(m, repo), []));
  const setFilter = (f: string[]) => {
    // The machine takes the history of at most MAX_FILTER refs at once.
    if (f.length > MAX_FILTER) {
      useStore.getState().toast(t('git.graph.filterMax', { n: MAX_FILTER }));
      f = f.slice(0, MAX_FILTER);
    }
    setFilterNow(f);
    savePref(filterKey(m, repo), f);
  };
  const filterKeyNow = filter.join('\n');
  const pageLimit = pageSize(useSettings((s) => s.values[GRAPH_PAGE_SIZE]?.value));
  // Remote branches shown or not, kept in this browser; the commit selected,
  // kept for this pane in this window.
  const [remotes, setRemotes] = usePersistentState('git.graph.remotes', true);
  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query);
  const [selected, setSelected] = usePersistentState<string | undefined>('git.graph.selected', undefined, {
    restore: restoreOptionalString,
    backing: 'session',
    scope: view.id,
  });
  const [compare, setCompare] = useState<string>();
  // Drawn for a view 600 high until the list is measured.
  const scroll = useScrollView(600, ROW_H, 10);
  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  // The find bar: shown, and a counter that puts the keyboard in its field.
  const [finding, setFinding] = useState(false);
  const [focusSeq, setFocusSeq] = useState(0);
  // The log follows the refs (HEAD, branches, tags, stashes), not the
  // working tree: the uncommitted row comes from the status.
  const version = st?.refs ?? 0;

  const logScopeKey = `${m}\u0000${repo}\u0000${filterKeyNow}\u0000${remotes}`;
  const log = useGitLog({
    m,
    repo,
    version,
    enabled: shown,
    pageSize: pageLimit,
    scopeKey: logScopeKey,
    branches: filter.length ? filter : undefined,
    fetchRemotes: remotes,
    badgeRemotes: remotes,
    // A ref of the filter is gone (deleted elsewhere): reset to every branch.
    onBadRef: () => {
      if (!filter.length) return undefined;
      setFilter([]);
      useStore.getState().toast(t('git.graph.filterGone'));
      return 'handled';
    },
  });
  const { commits, refs, stashes, more, head, branch: current, loaded, loadingMore, error, badges, loadMore } = log;

  // Refs of the filter deleted since: dropped from it.
  useEffect(() => {
    if (!loaded || !filter.length) return;
    const known = new Set(refs.map((r) => r.name));
    const kept = filter.filter((f) => known.has(f));
    if (kept.length !== filter.length) setFilter(kept);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded, refs]);

  // Separate commit/stash topology from working-tree row 0 (`st?.status`) so
  // editing/saving files never recomputes `layoutGraphIncremental` over all commits.
  const historyRows = useMemo(() => (loaded ? commitRows(commits, stashes) : []), [loaded, commits, stashes]);
  const unplacedStashes = useMemo(() => (loaded ? hiddenStashes(stashes, commits) : []), [loaded, stashes, commits]);
  const baseGraph = useIncrementalGraph(historyRows as GraphCommit[], logScopeKey, LANE_COLORS);
  const headIndex = useMemo(() => (head ? historyRows.findIndex((r) => r.kind === 'commit' && r.hash === head) : -1), [historyRows, head]);
  const uncommittedFiles = useMemo(() => {
    if (!loaded) return EMPTY_FILES;
    const shown = (st?.status?.files ?? EMPTY_FILES).filter((f) => f.kind !== 'ignored');
    return shown.length ? shown : EMPTY_FILES;
  }, [loaded, st?.status]);
  const uncommittedRow = useMemo<Row | undefined>(
    () =>
      uncommittedFiles.length
        ? { kind: 'uncommitted', hash: UNCOMMITTED, parents: headIndex >= 0 ? [head!] : [], files: uncommittedFiles as StatusFile[] }
        : undefined,
    [uncommittedFiles, headIndex, head],
  );
  const hasUncommitted = uncommittedRow !== undefined;
  const rowOffset = hasUncommitted ? 1 : 0;
  const rowCount = historyRows.length + rowOffset;
  const uncommittedOverlay = useMemo(
    () => (hasUncommitted ? buildUncommittedOverlay(baseGraph, headIndex, LANE_COLORS) : undefined),
    [hasUncommitted, baseGraph, headIndex],
  );
  const graphWidth = uncommittedOverlay ? uncommittedOverlay.width : baseGraph.width;
  const rowAt = (i: number): Row => (hasUncommitted ? (i === 0 ? uncommittedRow : historyRows[i - 1]) : historyRows[i]);
  const graphRowAt = (i: number): GraphRow => {
    if (!uncommittedOverlay) return baseGraph.rows[i];
    if (i === 0) return uncommittedOverlay.topRow;
    const hi = i - 1;
    return hi < uncommittedOverlay.patched.length ? uncommittedOverlay.patched[hi] : baseGraph.rows[hi];
  };
  // Search matches only commits and stashes (`matches` is false for uncommitted),
  // deferred so typing in PaneFindBar stays instant on large histories.
  const baseHits = useMemo(
    () => (deferredQuery ? historyRows.flatMap((r, i) => (matches(r, deferredQuery) ? [i] : [])) : EMPTY_HITS),
    [historyRows, deferredQuery],
  );
  const hits = useMemo(() => (rowOffset && baseHits.length ? baseHits.map((i) => i + rowOffset) : baseHits), [baseHits, rowOffset]);
  const [hit, setHit] = useState(0);

  /** Opens the find bar (the keyboard in its field), with seed found. */
  const openFind = (seed?: string) => {
    if (seed) {
      setQuery(seed);
      setHit(0);
    }
    setFinding(true);
    setFocusSeq((n) => n + 1);
  };
  const step = (by: 1 | -1) => {
    if (!finding || !query) return openFind();
    if (hits.length) setHit((h) => (h + hits.length + by) % hits.length);
  };
  /** Closes it: the commits show undimmed, the keyboard goes to the list. */
  const closeFind = () => {
    setFinding(false);
    setQuery('');
    setHit(0);
    listRef.current?.focus({ preventScroll: true });
  };
  useFindTarget(
    paneFindKey(m, L.viewKey(view.id)),
    rootRef,
    {
      open: openFind,
      next: () => step(1),
      previous: () => step(-1),
      close: closeFind,
    },
    shown,
  );

  // Layout: rows of ROW_H, the selected row's details under it.
  const selIndex = !selected
    ? -1
    : selected === UNCOMMITTED
      ? hasUncommitted
        ? 0
        : -1
      : (() => {
          const idx = historyRows.findIndex((r) => r.hash === selected);
          return idx >= 0 ? idx + rowOffset : -1;
        })();
  const top = (i: number) => i * ROW_H + (selIndex >= 0 && i > selIndex ? DETAIL_H : 0);
  const total = rowCount * ROW_H + (selIndex >= 0 ? DETAIL_H : 0);
  const graphW = Math.min(graphWidth, 24) * LANE_W + 4;

  const scrollTo = (i: number) => {
    const el = listRef.current;
    if (!el) return;
    const y = top(i);
    if (y < el.scrollTop || y + ROW_H > el.scrollTop + el.clientHeight) el.scrollTop = Math.max(0, y - el.clientHeight / 3);
  };
  // Show in Graph of a commit or stash (graphJump.ts): selected once its
  // row is there.
  const jump = useGraphJump((s) => s.jump);
  useEffect(() => {
    if (!jump || jump.m !== m || jump.repo !== repo || !loaded) return;
    const i =
      jump.hash === UNCOMMITTED
        ? hasUncommitted
          ? 0
          : -1
        : (() => {
            const idx = historyRows.findIndex((r) => r.hash === jump.hash);
            return idx >= 0 ? idx + rowOffset : -1;
          })();
    requestJump(undefined);
    if (i < 0) return;
    setCompare(undefined);
    setSelected(jump.hash);
    scrollTo(i);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jump, m, repo, loaded, historyRows, hasUncommitted, rowOffset]);
  useEffect(() => {
    if (hits.length) scrollTo(hits[Math.min(hit, hits.length - 1)]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hits, hit]);

  const setList = useCallback(
    (el: HTMLDivElement | null) => {
      listRef.current = el;
      scroll.ref(el);
    },
    [scroll.ref],
  );
  // Near the end: the next page.
  useEffect(() => {
    if (more && scroll.top + scroll.height > total - 20 * ROW_H) void loadMore();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scroll.top, scroll.height, total, more]);

  const first = Math.max(0, Math.floor((scroll.top - (selIndex >= 0 && scroll.top > top(selIndex) ? DETAIL_H : 0)) / ROW_H) - 10);
  const visible: number[] = [];
  for (let i = first; i < rowCount && top(i) < scroll.top + scroll.height + 10 * ROW_H; i++) visible.push(i);

  const remoteList = st?.info?.remotes;
  const refItems = useMemo(() => filterItems(refs, remoteList ?? []), [refs, remoteList]);

  const run = (action: string, params: Record<string, unknown> = {}) => void runGit(m, repo, action, params);
  const remoteNames = st?.info?.remotes ?? [];
  /** Push to the only remote, or To… one chosen (several). */
  const pushLabel = (key: 'git.graph.pushBranch' | 'git.graph.pushTag') =>
    remoteNames.length === 1 ? t(key, { remote: remoteNames[0] }) : t('git.pushTo');

  const commitMenu = (e: React.MouseEvent, c: Commit) => {
    e.preventDefault();
    // Another commit selected: compare with it (as ⌘/Ctrl+click does).
    const other = selected && selected !== c.hash && selected !== UNCOMMITTED ? selected : undefined;
    openMenu(
      e,
      commitEntries(m, repo, c, {
        current,
        head,
        more: [
          {
            label: t('git.graph.compareHead'),
            disabled: c.hash === head || !head,
            run: () => (setSelected(c.hash), setCompare(head)),
          },
          ...(other ? [{ label: t('git.graph.compareSelected', { hash: short(other) }), run: () => setCompare(c.hash) }] : []),
        ],
      }),
    );
  };

  /** The working tree's row: stage, unstage or discard everything, stash
   * it, or show it in the Git panel. */
  const uncommittedMenu = (e: React.MouseEvent, files: StatusFile[]) => {
    e.preventDefault();
    const staged = files.some((f) => f.x !== '.' && f.x !== '?' && f.kind !== 'unmerged');
    const unstaged = files.filter((f) => f.y !== '.');
    openMenu(e, [
      { label: t('git.stageAll'), disabled: !unstaged.length, run: () => run('stage', { all: true }) },
      { label: t('git.unstageAll'), disabled: !staged, run: () => run('unstage', { all: true }) },
      { label: t('git.stash.push'), run: () => void stashPush(m, repo) },
      'sep',
      { label: t('git.discardAll'), danger: true, disabled: !unstaged.length, run: () => void discard(m, repo, unstaged) },
      'sep',
      { label: t('git.graph.showInPanel'), run: () => showPanel('git') },
    ]);
  };

  const badgeActions = (b: Badge, at: { x: number; y: number }): MenuEntry[] => {
    let items: MenuEntry[] = [];
    const ref = badgeRef(b);
    const inFilter = !!ref && filter.includes(ref);
    const filterEntries: MenuEntry[] = ref
      ? [
          'sep',
          { label: t('git.graph.showOnly'), disabled: filter.length === 1 && inFilter, run: () => setFilter([ref]) },
          inFilter
            ? { label: t('git.graph.removeFromFilter'), run: () => setFilter(filter.filter((f) => f !== ref)) }
            : { label: t('git.graph.addToFilter'), disabled: !filter.length, run: () => setFilter([...filter, ref]) },
        ]
      : [];
    if (b.kind === 'branch') {
      items = [
        {
          label: t('git.graph.checkoutBranch', { branch: b.name }),
          disabled: b.current,
          run: () => run('checkout', { name: b.name }),
        },
        {
          label: t('git.graph.mergeInto', { branch: b.name, current: current ?? 'HEAD' }),
          disabled: b.current,
          run: () => run('merge', { ref: b.name }),
        },
        {
          label: t('git.graph.rebaseOnto', { branch: b.name, current: current ?? 'HEAD' }),
          disabled: b.current || !current,
          run: () => void (current && rebaseOnto(m, repo, b.name, current)),
        },
        'sep',
        { label: t('git.branch.rename'), run: () => void renameBranch(m, repo, b.name) },
        { label: t('git.branch.delete'), danger: true, disabled: b.current, run: () => void deleteBranch(m, repo, b.name) },
        'sep',
        {
          label: pushLabel('git.graph.pushBranch'),
          disabled: !remoteNames.length,
          run: () => void pushTo(m, repo, at, st?.info, b.name),
        },
        { label: t('git.graph.copyName'), run: () => copy(b.name) },
      ];
    } else if (b.kind === 'remote') {
      const remote = remoteOf(b.name, remoteNames);
      items = [
        {
          label: t('git.graph.checkoutRemote', { branch: b.name }),
          run: () => void checkoutRemote(m, repo, b.name, remote),
        },
        {
          label: t('git.graph.mergeInto', { branch: b.name, current: current ?? 'HEAD' }),
          run: () => run('merge', { ref: b.name }),
        },
        'sep',
        { label: t('git.graph.fetchRemote', { remote }), run: () => run('fetch', { remote, prune: true }) },
        {
          label: t('git.branch.deleteRemoteItem'),
          danger: true,
          run: () => void deleteBranch(m, repo, b.name.slice(remote.length + 1), remote),
        },
        { label: t('git.graph.copyName'), run: () => copy(b.name) },
      ];
    } else if (b.kind === 'tag') {
      items = [
        { label: t('git.tag.delete'), danger: true, run: () => void deleteTag(m, repo, b.name) },
        {
          label: pushLabel('git.graph.pushTag'),
          disabled: !remoteNames.length,
          run: () => void pushTag(m, repo, at, st?.info, b.name),
        },
        { label: t('git.graph.copyName'), run: () => copy(b.name) },
      ];
    } else {
      return [{ label: t('git.graph.copyName'), run: () => copy(b.name) }];
    }
    return [...items, ...filterEntries];
  };

  const badgeMenu = (e: React.MouseEvent, b: Badge) => {
    if (b.kind === 'head') return;
    e.preventDefault();
    e.stopPropagation();
    openMenu(e, badgeActions(b, { x: e.clientX, y: e.clientY }));
  };

  const refIcon = (b: Badge) => (b.kind === 'tag' ? <TagIcon /> : b.kind === 'head' ? <GitCommitHorizontal /> : <GitBranch />);

  const openRefOverflow = (e: React.MouseEvent<HTMLButtonElement>, all: readonly Badge[]) => {
    e.stopPropagation();
    const anchor = menuAnchorOf(e);
    const at = { x: anchor.clientX, y: anchor.clientY };
    openMenu(anchor, refOverflowEntries(all, { actionsFor: (b) => badgeActions(b, at), iconFor: refIcon }));
  };

  const stashEntries = (s: Stash): MenuEntry[] => [
    { label: t('git.stash.apply'), run: () => run('stashApply', stashParams(s)) },
    { label: t('git.stash.pop'), run: () => run('stashPop', stashParams(s)) },
    { label: t('git.stash.drop'), danger: true, run: () => void stashDrop(m, repo, s) },
    { label: t('git.graph.copyHash'), run: () => copy(s.hash) },
  ];

  const stashMenu = (e: React.MouseEvent, s: Stash) => {
    e.preventDefault();
    openMenu(e, stashEntries(s));
  };

  /** The stashes' menu (the header's Stashes): each with its actions and,
   * when it is in the graph, Jump to Stash; with a filter that hides some,
   * Show All Branches. */
  const stashesEntries = (): MenuEntry[] => {
    const placedIndex = new Map<string, number>();
    historyRows.forEach((r, i) => {
      if (r.kind === 'stash') placedIndex.set(r.hash, i + rowOffset);
    });
    const entries: MenuEntry[] = stashes.map((s) => {
      const idx = placedIndex.get(s.hash);
      const submenu: MenuEntry[] = [
        ...(idx !== undefined
          ? [
              {
                label: t('git.graph.jumpToStash'),
                run: () => {
                  setCompare(undefined);
                  setSelected(s.hash);
                  scrollTo(idx);
                },
              },
              'sep' as const,
            ]
          : []),
        ...stashEntries(s),
      ];
      return {
        label: `stash@{${s.index}}: ${s.message}`,
        hint: short(s.hash),
        icon: <Archive />,
        keywords: `${s.message} ${s.hash}`,
        submenu,
      };
    });
    if (filter.length > 0 && unplacedStashes.length > 0) {
      entries.push('sep', {
        label: t('git.graph.showAllBranches'),
        hint: t('git.graph.stashesFiltered', { shown: stashes.length - unplacedStashes.length, hidden: unplacedStashes.length }),
        run: () => setFilter([]),
      });
    }
    return entries;
  };

  const click = (e: React.MouseEvent, r: Row) => {
    if ((e.metaKey || e.ctrlKey) && selected && selected !== r.hash && r.kind !== 'uncommitted' && selected !== UNCOMMITTED) {
      setCompare(r.hash);
      return;
    }
    setCompare(undefined);
    setSelected(selected === r.hash ? undefined : r.hash);
  };

  // ---- the pane's header (one row) ----
  const headerItems: ActionBarItem[] = [
    {
      id: 'git.graph.branches',
      kind: 'custom',
      label: t('git.graph.branches'),
      priority: GRAPH_PRIORITY.branches,
      render: () => (
        <Dropdown
          multiple
          className="git-graph-filter"
          aria-label={t('git.graph.branches')}
          label={t('git.graph.branches')}
          placeholder={t('git.graph.filterPlaceholder')}
          noneLabel={t('git.graph.allBranches')}
          items={refItems}
          value={filter}
          onChange={setFilter}
        />
      ),
    },
    {
      id: 'git.graph.remotes',
      kind: 'text',
      label: t('git.graph.showRemotes'),
      pressed: remotes,
      priority: GRAPH_PRIORITY.remotes,
      onPress: () => setRemotes(!remotes),
    },
  ];
  if (stashes.length > 0) {
    headerItems.push({
      id: 'git.graph.stashes',
      kind: 'text',
      icon: Archive,
      label: stashes.length === 1 ? t('git.graph.stashOne') : t('git.graph.stashes', { n: stashes.length }),
      priority: GRAPH_PRIORITY.stashes,
      menu: stashesEntries,
    });
  }
  headerItems.push(
    {
      id: 'git.graph.find',
      label: t('git.graph.search'),
      icon: Search,
      command: 'find.open',
      priority: GRAPH_PRIORITY.find,
      onPress: () => openFind(),
    },
    {
      id: 'git.refresh',
      label: t('git.refresh'),
      icon: RefreshCw,
      priority: GRAPH_PRIORITY.refresh,
      onPress: () => void changed(m, repo, { all: true }),
    },
  );
  const shownHit = hits.length ? Math.min(hit, hits.length - 1) : undefined;

  return (
    <div className="git-graph" ref={rootRef}>
      <PaneHeaderActions config={{ actions: headerItems }} label={t('pane.actions')} />
      {error && <ErrorState onRetry={() => void changed(m, repo, { all: true })}>{error}</ErrorState>}
      {!loaded && !error && <LoadingState>{t('git.loading')}</LoadingState>}
      {loaded && !rowCount && <EmptyState>{t('git.noCommits')}</EmptyState>}
      <div className="git-graph-list" ref={setList} tabIndex={-1} onScroll={scroll.onScroll}>
        <div style={{ height: total, position: 'relative' }}>
          {visible.map((i) => {
            const r = rowAt(i);
            const gRow = graphRowAt(i);
            const dim = finding && !!deferredQuery && !matches(r, deferredQuery);
            const sel = r.hash === selected || r.hash === compare;
            const kind = r.kind === 'uncommitted' ? 'uncommitted' : r.kind === 'stash' ? 'stash' : r.hash === head ? 'head' : 'commit';
            const allBadges = r.kind === 'commit' ? (badges.get(r.hash) ?? []) : [];
            const { visible: visibleBadges, overflow: overflowBadges } = splitBadges(allBadges, GRAPH_MAX_BADGES);
            return [
              <Tooltip
                key={r.hash}
                content={
                  r.kind === 'commit' && selected && selected !== r.hash && selected !== UNCOMMITTED
                    ? t('git.graph.compareHint', { key: isMac ? '⌘' : 'Ctrl' })
                    : undefined
                }
              >
                <div
                  className={`git-graph-row${sel ? ' sel' : ''}${dim ? ' dim' : ''}${shownHit !== undefined && hits[shownHit] === i ? ' hit' : ''}`}
                  style={{ top: top(i), height: ROW_H }}
                  onClick={(e) => click(e, r)}
                  onContextMenu={(e) =>
                    r.kind === 'commit' ? commitMenu(e, r.c) : r.kind === 'stash' ? stashMenu(e, r.s) : uncommittedMenu(e, r.files)
                  }
                >
                  <span className="git-graph-lanes" style={{ width: graphW }}>
                    <GraphCell row={gRow} width={graphWidth} height={ROW_H} lane={LANE_W} kind={kind} />
                  </span>
                  <span className="git-graph-desc ellipsis">
                    {r.kind === 'commit' &&
                      visibleBadges.map((b) => (
                        <RefBadge
                          key={b.kind + b.name}
                          b={b}
                          color={laneColor(gRow.color)}
                          onContextMenu={(e) => badgeMenu(e, b)}
                          onDoubleClick={(e) => (e.stopPropagation(), b.kind === 'branch' && run('checkout', { name: b.name }))}
                          hint={b.kind === 'branch' && !b.current ? t('git.graph.checkoutHint') : undefined}
                        />
                      ))}
                    {overflowBadges.length > 0 && (
                      <Tooltip content={t('git.refs.moreTitle', { n: overflowBadges.length, refs: badgeSummary(overflowBadges) })}>
                        <button
                          type="button"
                          className="git-ref-more"
                          aria-label={t('git.refs.more', { n: allBadges.length })}
                          aria-haspopup="menu"
                          onClick={(e) => openRefOverflow(e, allBadges)}
                          onContextMenu={(e) => openRefOverflow(e, allBadges)}
                        >
                          +{overflowBadges.length}
                        </button>
                      </Tooltip>
                    )}
                    {r.kind === 'stash' && <RefBadge b={{ kind: 'stash', name: `stash@{${r.s.index}}` }} color={laneColor(gRow.color)} />}
                    <span className={r.kind === 'uncommitted' ? 'muted' : ''}>
                      {r.kind === 'commit'
                        ? r.c.subject
                        : r.kind === 'stash'
                          ? r.s.message
                          : t('git.graph.uncommitted', { n: r.files.length })}
                    </span>
                  </span>
                  <span className="git-graph-date muted">
                    {r.kind === 'commit' ? fmtDate(r.c.date) : r.kind === 'stash' ? fmtDate(r.s.date) : ''}
                  </span>
                  <span className="git-graph-author ellipsis muted">{r.kind === 'commit' ? r.c.author : ''}</span>
                  <span className="git-graph-hash muted">{r.kind === 'uncommitted' ? '' : short(r.hash)}</span>
                </div>
              </Tooltip>,
              i === selIndex ? (
                <div key={'detail'} className="git-graph-detail" style={{ top: top(i) + ROW_H, height: DETAIL_H }}>
                  <span className="git-graph-lanes" style={{ width: graphW }}>
                    <GraphCell row={gRow} width={graphWidth} height={DETAIL_H} lane={LANE_W} through />
                  </span>
                  <Detail
                    m={m}
                    repo={repo}
                    row={r}
                    compare={compare}
                    onClose={() => (setSelected(undefined), setCompare(undefined))}
                    onSelect={(h) => (setSelected(h), setCompare(undefined))}
                  />
                </div>
              ) : null,
            ];
          })}
        </div>
        {loadingMore && <LoadingState>{t('git.loading')}</LoadingState>}
      </div>
      <PaneFindBar
        open={finding}
        query={query}
        onQueryChange={(q) => {
          setQuery(q);
          setHit(0);
        }}
        total={hits.length}
        selected={shownHit}
        focusSeq={focusSeq}
        label={t('git.graph.search')}
        placeholder={t('git.graph.search')}
        previousLabel={t('git.graph.previousMatch')}
        nextLabel={t('git.graph.nextMatch')}
        onPrevious={() => step(-1)}
        onNext={() => step(1)}
        onClose={closeFind}
      />
    </div>
  );
}
