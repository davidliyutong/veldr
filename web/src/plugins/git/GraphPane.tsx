// The Git graph pane ({view: {plugin: 'git', kind: 'graph', repo}}), as
// the Git Graph extension of VS Code: the history of all branches (or one)
// with its lanes (graph.ts), the working tree's changes on top and the
// stashes, badges for HEAD, branches, remote branches and tags, a search
// that dims the other commits, and pages loaded as the list scrolls. A
// click shows a commit's details under it (its message and files; a file
// opens its diff), a Cmd/Ctrl-click on a second commit compares the two,
// and context menus on commits, badges and stashes act on them.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Archive, ChevronDown, ChevronUp, GitBranch, GitCommitHorizontal, RefreshCw, Search, Tag as TagIcon } from 'lucide-react';
import { loadPref, savePref, useStore } from '../../state/store';
import { useSettings } from '../../settings';
import { Picker, type PickerItem } from '../../components/Picker';
import { useSize } from '../../lib/sizes';
import { useScrollView } from '../../lib/windowed';
import { openMenu, type MenuEntry } from '../../contextMenu';
import { paneFindKey, useFindTarget } from '../../findTarget';
import { t } from '../../i18n';
import * as L from '../../term/layout';
import type { PaneViewProps } from '../api';
import type { Commit, Ref, Stash, StatusFile } from './api';
import { layoutGraph, type GraphCommit } from './graph';
import { GraphCell, LANE_COLORS, laneColor } from './GraphCell';
import { GRAPH_MAX_BADGES, badgeRef, badgeSummary, menuAnchorOf, refOverflowEntries, splitBadges, useGitLog } from './logModel';
import { checkoutRemote, copy, discard, deleteBranch, deleteTag, renameBranch, short, stashDrop, stashParams, stashPush } from './ops';
import { fmtDate, type Badge } from './shared';
import { changed, runGit, useRepo } from './state';
import { pushTag, pushTo, remoteOf } from './pickers';
import { Detail } from './GraphDetail';
import { commitEntries, rebaseOnto } from './commitMenu';
import { requestJump, useGraphJump } from './graphJump';
import { showPanel } from '../../panelPanes';
import { isMac } from '../../keys';
import { RefBadge } from './RefBadge';
import { EmptyState, ErrorState, LoadingState, usePersistentState } from '../../ui';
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

/** The most refs the filter holds (the machine's log takes 100). */
export const MAX_FILTER = 100;

/** Where a repository's branch filter is kept, per browser. */
export const filterKey = (m: string, repo: string) => `git.graphFilter:${m}:${repo}`;

/** The branch filter's rows: local branches, each remote's branches under
 * its name, tags; values are the refs' full names. */
export function filterItems(refs: readonly Ref[], remotes: readonly string[]): PickerItem[] {
  const local: PickerItem[] = [];
  const remote: PickerItem[] = [];
  const tags: PickerItem[] = [];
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

/** The graph's rows: the working tree's changes (always visible at the top
 * when non-ignored changes exist, linked to HEAD when present in commits else
 * standalone parent []), the commits, and the stashes whose base is shown,
 * each above the first commit older than it and never below its base. */
export function graphRows(commits: Commit[], stashes: Stash[], head: string | undefined, changes: StatusFile[]): Row[] {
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
  const shown = changes.filter((f) => f.kind !== 'ignored');
  if (shown.length) {
    const parents = head && index.has(head) ? [head] : [];
    rows.unshift({ kind: 'uncommitted', hash: UNCOMMITTED, parents, files: shown });
  }
  return rows;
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

export function GraphPane({ m, view }: PaneViewProps) {
  // Rows are --h-row high, which scales with the UI font size.
  const ROW_H = useSize('row');
  const repo = String(view.repo ?? '');
  const st = useRepo(m, repo);
  const viewOnly = useStore((s) => s.viewOnly);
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
  const [selected, setSelected] = usePersistentState<string | undefined>('git.graph.selected', undefined, {
    backing: 'session',
    scope: view.id,
  });
  const [compare, setCompare] = useState<string>();
  // Drawn for a view 600 high until the list is measured.
  const scroll = useScrollView(600, ROW_H, 10);
  const rootRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  // The log follows the refs (HEAD, branches, tags, stashes), not the
  // working tree: the uncommitted row comes from the status.
  const version = st?.refs ?? 0;

  const log = useGitLog({
    m,
    repo,
    version,
    pageSize: pageLimit,
    scopeKey: `${m}\u0000${repo}\u0000${filterKeyNow}\u0000${remotes}`,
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

  const rows = useMemo(
    () => (loaded ? graphRows(commits, stashes, head, st?.status?.files ?? []) : []),
    [loaded, commits, stashes, head, st?.status],
  );
  const unplacedStashes = useMemo(() => (loaded ? hiddenStashes(stashes, commits) : []), [loaded, stashes, commits]);
  const graph = useMemo(() => layoutGraph(rows as GraphCommit[], LANE_COLORS), [rows]);
  const hits = useMemo(() => (query ? rows.flatMap((r, i) => (matches(r, query) ? [i] : [])) : []), [rows, query]);
  const [hit, setHit] = useState(0);

  useFindTarget(paneFindKey(m, L.viewKey(view.id)), rootRef, {
    open(seed?: string) {
      if (seed) {
        setQuery(seed);
        setHit(0);
      }
      searchRef.current?.focus({ preventScroll: true });
      searchRef.current?.select();
    },
    next() {
      if (!query) {
        searchRef.current?.focus({ preventScroll: true });
        searchRef.current?.select();
        return;
      }
      if (hits.length) setHit((h) => (h + 1) % hits.length);
    },
    previous() {
      if (!query) {
        searchRef.current?.focus({ preventScroll: true });
        searchRef.current?.select();
        return;
      }
      if (hits.length) setHit((h) => (h + hits.length - 1) % hits.length);
    },
    close() {
      if (query) {
        setQuery('');
        setHit(0);
      }
    },
  });

  // Layout: rows of ROW_H, the selected row's details under it.
  const selIndex = selected ? rows.findIndex((r) => r.hash === selected) : -1;
  const top = (i: number) => i * ROW_H + (selIndex >= 0 && i > selIndex ? DETAIL_H : 0);
  const total = rows.length * ROW_H + (selIndex >= 0 ? DETAIL_H : 0);
  const graphW = Math.min(graph.width, 24) * LANE_W + 4;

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
    const i = rows.findIndex((r) => r.hash === jump.hash);
    requestJump(undefined);
    if (i < 0) return;
    setCompare(undefined);
    setSelected(jump.hash);
    scrollTo(i);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jump, m, repo, loaded, rows]);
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
  for (let i = first; i < rows.length && top(i) < scroll.top + scroll.height + 10 * ROW_H; i++) visible.push(i);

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
        viewOnly,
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
      { label: t('git.stageAll'), disabled: viewOnly || !unstaged.length, run: () => run('stage', { all: true }) },
      { label: t('git.unstageAll'), disabled: viewOnly || !staged, run: () => run('unstage', { all: true }) },
      { label: t('git.stash.push'), disabled: viewOnly, run: () => void stashPush(m, repo) },
      'sep',
      { label: t('git.discardAll'), danger: true, disabled: viewOnly || !unstaged.length, run: () => void discard(m, repo, unstaged) },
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
          disabled: viewOnly || b.current,
          run: () => run('checkout', { name: b.name }),
        },
        {
          label: t('git.graph.mergeInto', { branch: b.name, current: current ?? 'HEAD' }),
          disabled: viewOnly || b.current,
          run: () => run('merge', { ref: b.name }),
        },
        {
          label: t('git.graph.rebaseOnto', { branch: b.name, current: current ?? 'HEAD' }),
          disabled: viewOnly || b.current || !current,
          run: () => void (current && rebaseOnto(m, repo, b.name, current)),
        },
        'sep',
        { label: t('git.branch.rename'), disabled: viewOnly, run: () => void renameBranch(m, repo, b.name) },
        { label: t('git.branch.delete'), danger: true, disabled: viewOnly || b.current, run: () => void deleteBranch(m, repo, b.name) },
        'sep',
        {
          label: pushLabel('git.graph.pushBranch'),
          disabled: viewOnly || !remoteNames.length,
          run: () => void pushTo(m, repo, at, st?.info, b.name),
        },
        { label: t('git.graph.copyName'), run: () => copy(b.name) },
      ];
    } else if (b.kind === 'remote') {
      const remote = remoteOf(b.name, remoteNames);
      items = [
        {
          label: t('git.graph.checkoutRemote', { branch: b.name }),
          disabled: viewOnly,
          run: () => void checkoutRemote(m, repo, b.name, remote),
        },
        {
          label: t('git.graph.mergeInto', { branch: b.name, current: current ?? 'HEAD' }),
          disabled: viewOnly,
          run: () => run('merge', { ref: b.name }),
        },
        'sep',
        { label: t('git.graph.fetchRemote', { remote }), disabled: viewOnly, run: () => run('fetch', { remote, prune: true }) },
        {
          label: t('git.branch.deleteRemoteItem'),
          danger: true,
          disabled: viewOnly,
          run: () => void deleteBranch(m, repo, b.name.slice(remote.length + 1), remote),
        },
        { label: t('git.graph.copyName'), run: () => copy(b.name) },
      ];
    } else if (b.kind === 'tag') {
      items = [
        { label: t('git.tag.delete'), danger: true, disabled: viewOnly, run: () => void deleteTag(m, repo, b.name) },
        {
          label: pushLabel('git.graph.pushTag'),
          disabled: viewOnly || !remoteNames.length,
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
    { label: t('git.stash.apply'), disabled: viewOnly, run: () => run('stashApply', stashParams(s)) },
    { label: t('git.stash.pop'), disabled: viewOnly, run: () => run('stashPop', stashParams(s)) },
    { label: t('git.stash.drop'), danger: true, disabled: viewOnly, run: () => void stashDrop(m, repo, s) },
    { label: t('git.graph.copyHash'), run: () => copy(s.hash) },
  ];

  const stashMenu = (e: React.MouseEvent, s: Stash) => {
    e.preventDefault();
    openMenu(e, stashEntries(s));
  };

  const openStashesMenu = (e: React.MouseEvent<HTMLButtonElement>) => {
    const placedIndex = new Map<string, number>();
    rows.forEach((r, i) => {
      if (r.kind === 'stash') placedIndex.set(r.hash, i);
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
      entries.push('sep', { label: t('git.graph.showAllBranches'), run: () => setFilter([]) });
    }
    openMenu(menuAnchorOf(e), entries);
  };

  const click = (e: React.MouseEvent, r: Row) => {
    if ((e.metaKey || e.ctrlKey) && selected && selected !== r.hash && r.kind !== 'uncommitted' && selected !== UNCOMMITTED) {
      setCompare(r.hash);
      return;
    }
    setCompare(undefined);
    setSelected(selected === r.hash ? undefined : r.hash);
  };

  return (
    <div className="git-graph" ref={rootRef}>
      <div className="git-graph-bar">
        <GitBranch className="muted" />
        <Picker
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
        <label className="small git-check">
          <input type="checkbox" checked={remotes} onChange={(e) => setRemotes(e.target.checked)} /> {t('git.graph.showRemotes')}
        </label>
        {stashes.length > 0 && (
          <button
            type="button"
            className={`git-graph-stashes${unplacedStashes.length > 0 ? ' filtered' : ''}`}
            aria-haspopup="menu"
            title={
              unplacedStashes.length > 0
                ? t('git.graph.stashesFiltered', { shown: stashes.length - unplacedStashes.length, hidden: unplacedStashes.length })
                : t('git.graph.stashesTitle')
            }
            onClick={openStashesMenu}
          >
            <Archive />
            <span>{stashes.length === 1 ? t('git.graph.stashOne') : t('git.graph.stashes', { n: stashes.length })}</span>
          </button>
        )}
        <span className="spacer" />
        <span className="git-search">
          <Search />
          <input
            ref={searchRef}
            value={query}
            placeholder={t('git.graph.search')}
            aria-label={t('git.graph.search')}
            onChange={(e) => (setQuery(e.target.value), setHit(0))}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && hits.length) setHit((h) => (h + (e.shiftKey ? hits.length - 1 : 1)) % hits.length);
              if (e.key === 'Escape') setQuery('');
            }}
          />
          {query && (
            <>
              <span className="muted small">{hits.length ? `${Math.min(hit, hits.length - 1) + 1}/${hits.length}` : '0'}</span>
              <button
                className="icon"
                title={t('git.graph.previousMatch')}
                aria-label={t('git.graph.previousMatch')}
                onClick={() => hits.length && setHit((h) => (h + hits.length - 1) % hits.length)}
              >
                <ChevronUp />
              </button>
              <button
                className="icon"
                title={t('git.graph.nextMatch')}
                aria-label={t('git.graph.nextMatch')}
                onClick={() => hits.length && setHit((h) => (h + 1) % hits.length)}
              >
                <ChevronDown />
              </button>
            </>
          )}
        </span>
        <button
          className="icon"
          title={t('git.refresh')}
          aria-label={t('git.refresh')}
          onClick={() => void changed(m, repo, { all: true })}
        >
          <RefreshCw />
        </button>
      </div>
      {error && <ErrorState onRetry={() => void changed(m, repo, { all: true })}>{error}</ErrorState>}
      {!loaded && !error && <LoadingState>{t('git.loading')}</LoadingState>}
      {loaded && !rows.length && <EmptyState>{t('git.noCommits')}</EmptyState>}
      <div className="git-graph-list" ref={setList} onScroll={scroll.onScroll}>
        <div style={{ height: total, position: 'relative' }}>
          {visible.map((i) => {
            const r = rows[i];
            const dim = !!query && !matches(r, query);
            const sel = r.hash === selected || r.hash === compare;
            const kind = r.kind === 'uncommitted' ? 'uncommitted' : r.kind === 'stash' ? 'stash' : r.hash === head ? 'head' : 'commit';
            const allBadges = r.kind === 'commit' ? (badges.get(r.hash) ?? []) : [];
            const { visible: visibleBadges, overflow: overflowBadges } = splitBadges(allBadges, GRAPH_MAX_BADGES);
            return [
              <div
                key={r.hash}
                className={`git-graph-row${sel ? ' sel' : ''}${dim ? ' dim' : ''}${hits[hit] === i && query ? ' hit' : ''}`}
                style={{ top: top(i), height: ROW_H }}
                onClick={(e) => click(e, r)}
                title={
                  r.kind === 'commit' && selected && selected !== r.hash && selected !== UNCOMMITTED
                    ? t('git.graph.compareHint', { key: isMac ? '⌘' : 'Ctrl' })
                    : undefined
                }
                onContextMenu={(e) =>
                  r.kind === 'commit' ? commitMenu(e, r.c) : r.kind === 'stash' ? stashMenu(e, r.s) : uncommittedMenu(e, r.files)
                }
              >
                <span className="git-graph-lanes" style={{ width: graphW }}>
                  <GraphCell row={graph.rows[i]} width={graph.width} height={ROW_H} lane={LANE_W} kind={kind} />
                </span>
                <span className="git-graph-desc ellipsis">
                  {r.kind === 'commit' &&
                    visibleBadges.map((b) => (
                      <RefBadge
                        key={b.kind + b.name}
                        b={b}
                        color={laneColor(graph.rows[i].color)}
                        onContextMenu={(e) => badgeMenu(e, b)}
                        onDoubleClick={(e) => (e.stopPropagation(), b.kind === 'branch' && !viewOnly && run('checkout', { name: b.name }))}
                        hint={b.kind === 'branch' && !b.current && !viewOnly ? t('git.graph.checkoutHint') : undefined}
                      />
                    ))}
                  {overflowBadges.length > 0 && (
                    <button
                      type="button"
                      className="git-ref-more"
                      aria-label={t('git.refs.more', { n: allBadges.length })}
                      aria-haspopup="menu"
                      title={t('git.refs.moreTitle', { n: overflowBadges.length, refs: badgeSummary(overflowBadges) })}
                      onClick={(e) => openRefOverflow(e, allBadges)}
                      onContextMenu={(e) => openRefOverflow(e, allBadges)}
                    >
                      +{overflowBadges.length}
                    </button>
                  )}
                  {r.kind === 'stash' && (
                    <RefBadge b={{ kind: 'stash', name: `stash@{${r.s.index}}` }} color={laneColor(graph.rows[i].color)} />
                  )}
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
              </div>,
              i === selIndex ? (
                <div key={'detail'} className="git-graph-detail" style={{ top: top(i) + ROW_H, height: DETAIL_H }}>
                  <span className="git-graph-lanes" style={{ width: graphW }}>
                    <GraphCell row={graph.rows[i]} width={graph.width} height={DETAIL_H} lane={LANE_W} through />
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
    </div>
  );
}
