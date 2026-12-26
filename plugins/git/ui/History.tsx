// The Git panel's History tab: every commit of the repository's branches,
// newest first, with the graph's lanes and the branches and tags at each
// commit, in the kit's Table (which the graph pane is to share), loaded a
// page at a time as it scrolls; only the rows in view are drawn. Its bar
// chooses all branches or the current one, and whether remote-tracking
// branches count. A click (or Enter) shows a commit's files under it, a
// file opens its diff; a commit's menu is the graph's (one object, one
// menu); the selection mode copies several commits' hashes or subjects.

import { localPreferences } from '@workspace/client-core/preferences';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Check, Copy, GitBranch, GitCommitHorizontal, GitGraph, Tag as TagIcon } from 'lucide-react';
import { RefBadge } from './RefBadge';
import { openMenu, type MenuEntry } from '@workspace/ui/contextMenu';
import { commandItem, commandsFor } from '@host/commands';
import { t } from '@host/i18n';
import { useSize } from '@host/sizes';
import type { ObjectRef } from '@workspace/ui/objects';

import { pluginMenuEntries } from '@host/registry';
import { gitApi, errorText, type Change, type Commit } from './api';
import { layoutGraphIncremental, type Graph, type GraphCommit, type GraphState } from './graph';
import { GraphCell, laneColor } from './GraphCell';
import { HISTORY_MAX_BADGES, badgeSummary, menuAnchorOf, refOverflowEntries, splitBadges, useGitLog } from './logModel';
import { ago, folderOf, leafName, letterColor, type Badge } from './shared';
import { FileIcon } from '@workspace/session-views/fileIcons';
import { checkoutRemote, copy, deleteTag, join, openDiff, openGraph, short } from './ops';
import { remoteOf } from './pickers';
import { changedFileEntries, commitEntries } from './commitMenu';
import { panelMemory, useKept } from './memory';
import { repoKey, runGit, useGit } from './state';
import {
  EmptyState,
  ErrorState,
  Segmented,
  Spinner,
  Switch,
  Table,
  Tooltip,
  usePanelShown,
  useWhenShown,
  type CollectionTargets,
  type SelectionModeControl,
  type TableColumn,
} from '@workspace/ui';

/** The commits of a page. */
export const PAGE = 200;
const gitStore = useGit;
/** A lane's width in pixels. */
const LANE = 12;
/** The most of a row the lanes take (many branches open at once): the
 * lanes beyond are cut off, the subject keeps the rest; the graph pane
 * shows them all. */
const GRAPH_MAX = '33%';
/** Persisted branch scope ('all' | 'current') and remote-tracking toggle. */
export const HISTORY_SCOPE_KEY = 'git.historyScope';
export const HISTORY_REMOTES_KEY = 'git.historyRemotes';
/** How near its end (rows) the list asks for the next page. */
const MORE_AHEAD = 20;

export type HistoryScope = 'all' | 'current';

function loadScope(): HistoryScope {
  return localPreferences.read(HISTORY_SCOPE_KEY, 'all') === 'current' ? 'current' : 'all';
}

function loadRemotes(): boolean {
  const v = localPreferences.read(HISTORY_REMOTES_KEY, true);
  return typeof v === 'boolean' ? v : true;
}

/** A row of the history: a commit, a file of the commit opened, a note in
 * its place (loading, failed), and the next page asked for. */
type Line =
  | { kind: 'commit'; key: string; i: number; c: Commit }
  | { kind: 'file'; key: string; i: number; f: Change; hash: string; multi: boolean }
  | { kind: 'note'; key: string; i: number; text: string }
  | { kind: 'more'; key: string };

function visibleRangeForScroll(linesLength: number, top: number, height: number, rowH: number): [number, number] {
  const first = Math.max(0, Math.floor(top / rowH) - 10);
  const last = Math.min(linesLength, Math.ceil((top + (height || 600)) / rowH) + 10);
  return [first, last];
}

function visibleLanesForRange(lines: readonly Line[], graphRows: readonly { width?: number }[], first: number, last: number): number {
  let lanes = 1;
  for (let k = first; k < last; k++) {
    const l = lines[k];
    if (l.kind === 'commit') lanes = Math.max(lanes, graphRows[l.i]?.width ?? 1);
  }
  return lanes;
}

function useIncrementalGraph(commits: readonly GraphCommit[], scopeKey: string): Graph {
  'use no memo';
  const prevGraphStateRef = useRef<{ scopeKey: string; state: GraphState } | undefined>(undefined);
  const prev = prevGraphStateRef.current;
  const nextState = useMemo(
    () => layoutGraphIncremental(commits, prev && prev.scopeKey === scopeKey ? prev.state : undefined),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [commits, scopeKey],
  );
  useLayoutEffect(() => {
    prevGraphStateRef.current = { scopeKey, state: nextState };
  }, [scopeKey, nextState]);
  return nextState.graph;
}

/** version is the repository's refs version (state.ts): the list is read
 * again when it moves. mode is the list's selection mode (the header's
 * Select). */
export function History({
  m,
  root,
  version,
  branch,
  head,
  mode,
}: {
  m: string;
  root: string;
  version: number;
  branch?: string;
  head?: string;
  mode?: SelectionModeControl;
}) {
  const rowH = useSize('row');
  const shown = usePanelShown();

  const remoteNames = useWhenShown(gitStore, (s) => s.repos[repoKey(m, root)]?.info?.remotes, shown);
  const [scope, setScope] = useState<HistoryScope>(loadScope);
  const [remotes, setRemotes] = useState<boolean>(loadRemotes);
  const logScopeKey = `${m}\u0000${root}\u0000${scope}\u0000${scope === 'all' ? remotes : ''}`;
  // The list, the commit opened and the scroll position are kept while the
  // panel is away (memory.ts): shown again at once if the filter matches, then
  // read again.
  const mem = panelMemory(m, root);
  const [expanded, setExpanded] = useKept(m, root, 'opened');
  const [files, setFiles] = useState<{ hash: string; files?: Change[]; error?: string } | undefined>(() =>
    mem.openedFiles && mem.openedFiles.hash === expanded ? mem.openedFiles : undefined,
  );
  const box = useRef<HTMLDivElement>(null);
  /** The rows' scroller (the Table's). */
  const scroller = () => box.current?.querySelector<HTMLElement>('[data-collection-rows]') ?? null;
  const scrollBandRef = useRef<{ first: number; last: number; lines?: Line[] }>({ first: -1, last: -1 });

  const log = useGitLog({
    m,
    repo: root,
    version,
    enabled: shown,
    pageSize: PAGE,
    scopeKey: logScopeKey,
    branches: scope === 'current' ? ['HEAD'] : undefined,
    fetchRemotes: scope === 'all' && remotes,
    badgeRemotes: remotes,
    branch,
    head,
    initial: mem.history?.scope === logScopeKey ? mem.history : undefined,
    onScopeChange: () => {
      panelMemory(m, root).historyScroll = 0;
      scrollBandRef.current = { first: -1, last: -1 };
      const el = scroller();
      if (el) el.scrollTop = 0;
    },
    // On an unborn branch, HEAD points to no commit yet: show an empty list cleanly.
    onBadRef: () => (scope === 'current' ? 'empty' : undefined),
  });
  const { commits, refs, more, loaded, loadingMore, error, badges, loadMore } = log;

  useEffect(() => {
    if (loaded) panelMemory(m, root).history = { scope: logScopeKey, commits, refs, more };
  }, [m, root, logScopeKey, loaded, commits, refs, more]);

  const updateScope = (next: HistoryScope) => {
    setScope(next);
    localPreferences.write(HISTORY_SCOPE_KEY, next);
  };
  const updateRemotes = (next: boolean) => {
    setRemotes(next);
    localPreferences.write(HISTORY_REMOTES_KEY, next);
  };

  // A commit's files, under it (a commit never changes: those kept are
  // shown again).
  useEffect(() => {
    if (!expanded) return setFiles(undefined);
    const kept = panelMemory(m, root).openedFiles;
    if (kept?.hash === expanded) return setFiles(kept);
    const ac = new AbortController();
    setFiles({ hash: expanded });
    gitApi
      .show(m, root, expanded, { signal: ac.signal })
      .then((s) => {
        if (ac.signal.aborted) return;
        panelMemory(m, root).openedFiles = { hash: expanded, files: s.files };
        setFiles({ hash: expanded, files: s.files });
      })
      .catch((e) => !ac.signal.aborted && setFiles({ hash: expanded, error: errorText(e) }));
    return () => {
      ac.abort();
    };
  }, [m, root, expanded]);

  const graph = useIncrementalGraph(commits, logScopeKey);
  const lines = useMemo(() => {
    const out: Line[] = [];
    commits.forEach((c, i) => {
      out.push({ kind: 'commit', key: `c:${c.hash}`, i, c });
      if (c.hash !== expanded) return;
      if (files?.error) out.push({ kind: 'note', key: `n:${c.hash}`, i, text: files.error });
      else if (!files?.files) out.push({ kind: 'note', key: `n:${c.hash}`, i, text: t('git.loading') });
      else
        for (const f of files.files)
          out.push({ kind: 'file', key: `f:${c.hash}:${f.path}`, i, f, hash: c.hash, multi: c.parents.length > 1 });
    });
    // The next page, coming.
    if (more) out.push({ kind: 'more', key: 'more' });
    return out;
  }, [commits, expanded, files, more]);

  // The lanes as wide as the rows in view need, not the whole history.
  const defaultLanes = useMemo(() => {
    const [first, last] = visibleRangeForScroll(lines.length, panelMemory(m, root).historyScroll, 0, rowH);
    return visibleLanesForRange(lines, graph.rows, first, last);
  }, [lines, graph, m, root, rowH]);
  const [scrolledLanes, setScrolledLanes] = useState<{ lines: Line[]; rowH: number; value: number } | undefined>(undefined);
  const lanes = scrolledLanes && scrolledLanes.lines === lines && scrolledLanes.rowH === rowH ? scrolledLanes.value : defaultLanes;
  const scrollMetaRef = useRef({ lines, graphRows: graph.rows, rowH, more, loadMore, lanes });
  useLayoutEffect(() => {
    scrollMetaRef.current = { lines, graphRows: graph.rows, rowH, more, loadMore, lanes };
  }, [lines, graph, rowH, more, loadMore, lanes]);

  // Where the list was scrolled to when it was last shown.
  useLayoutEffect(() => {
    const el = scroller();
    const top = panelMemory(m, root).historyScroll;
    if (el) {
      el.scrollTop = top;
      if (el.clientHeight > 0) {
        const meta = scrollMetaRef.current;
        const [first, last] = visibleRangeForScroll(meta.lines.length, top, el.clientHeight, meta.rowH);
        scrollBandRef.current = { first, last, lines: meta.lines };
        const nextLanes = visibleLanesForRange(meta.lines, meta.graphRows, first, last);
        if (nextLanes !== meta.lanes) {
          meta.lanes = nextLanes;
          setScrolledLanes({ lines: meta.lines, rowH: meta.rowH, value: nextLanes });
        }
      }
    }
    // Once, for the repository shown.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [m, root]);
  // The Table's rows scroll: quantized to row boundaries so sub-row scroll
  // pixels trigger zero React renders; state updates only when integer lane
  // width changes, and loadMore fires imperatively near the end.
  const onScroll = useCallback(
    (el: HTMLElement) => {
      const top = el.scrollTop;
      const height = el.clientHeight;
      panelMemory(m, root).historyScroll = top;
      const meta = scrollMetaRef.current;
      if (meta.more && top + height > (meta.lines.length - MORE_AHEAD) * meta.rowH) void meta.loadMore();
      const [first, last] = visibleRangeForScroll(meta.lines.length, top, height, meta.rowH);
      const prevBand = scrollBandRef.current;
      if (prevBand.first === first && prevBand.last === last && prevBand.lines === meta.lines) return;
      scrollBandRef.current = { first, last, lines: meta.lines };
      const nextLanes = visibleLanesForRange(meta.lines, meta.graphRows, first, last);
      if (nextLanes !== meta.lanes) {
        meta.lanes = nextLanes;
        setScrolledLanes({ lines: meta.lines, rowH: meta.rowH, value: nextLanes });
      }
    },
    [m, root],
  );
  // The next page, if the initial or newly loaded page still sits near the end.
  useEffect(() => {
    if (!more || loadingMore) return;
    const el = scroller();
    const top = el?.scrollTop ?? panelMemory(m, root).historyScroll;
    const height = el?.clientHeight ?? 0;
    if (top + height > (lines.length - MORE_AHEAD) * rowH) void loadMore();
  }, [more, lines, loadingMore, rowH, loadMore, m, root]);

  const refActions = (b: Badge): MenuEntry[] => {
    if (b.kind === 'branch') {
      return [
        {
          label: t('git.graph.checkoutBranch', { branch: b.name }),
          disabled: b.current,
          run: () => void runGit(m, root, 'checkout', { name: b.name }),
        },
        { label: t('git.graph.copyName'), run: () => copy(b.name) },
        { label: t('git.openGraph'), run: () => void openGraph(m, root) },
      ];
    }
    if (b.kind === 'remote') {
      const remote = remoteOf(b.name, remoteNames ?? []);
      return [
        {
          label: t('git.graph.checkoutRemote', { branch: b.name }),
          run: () => void checkoutRemote(m, root, b.name, remote),
        },
        { label: t('git.graph.copyName'), run: () => copy(b.name) },
      ];
    }
    if (b.kind === 'tag') {
      return [
        { label: t('git.graph.checkout'), run: () => void runGit(m, root, 'checkout', { rev: b.name }) },
        { label: t('git.tag.delete'), danger: true, run: () => void deleteTag(m, root, b.name) },
        { label: t('git.graph.copyName'), run: () => copy(b.name) },
      ];
    }
    return [{ label: t('git.graph.copyName'), run: () => copy(b.name) }];
  };

  const refIcon = (b: Badge) => (b.kind === 'tag' ? <TagIcon /> : b.kind === 'head' ? <GitCommitHorizontal /> : <GitBranch />);

  const openRefOverflow = (e: React.MouseEvent<HTMLButtonElement>, all: readonly Badge[]) => {
    e.stopPropagation();
    e.preventDefault();
    openMenu(menuAnchorOf(e), refOverflowEntries(all, { actionsFor: refActions, iconFor: refIcon }));
  };

  const openChanges = (l: Extract<Line, { kind: 'file' }>) =>
    void openDiff(m, { repo: root, path: l.f.path, orig: l.f.orig, mode: 'commit', rev: l.hash, parent: l.multi ? 1 : undefined });

  const graphCell = (l: Line): ReactNode => {
    if (l.kind === 'more') return null;
    return (
      <span className="git-history-lanes">
        {l.kind === 'commit' ? (
          <GraphCell row={graph.rows[l.i]} width={lanes} height={rowH} lane={LANE} kind={l.c.hash === head ? 'head' : 'commit'} />
        ) : (
          <GraphCell row={graph.rows[l.i]} width={lanes} height={rowH} lane={LANE} through />
        )}
      </span>
    );
  };

  const subjectCell = (l: Line): ReactNode => {
    if (l.kind === 'more') return <Spinner label={t('git.loading')} />;
    if (l.kind === 'note') return <span className="git-history-note muted ellipsis">{l.text}</span>;
    if (l.kind === 'file') {
      const f = l.f;
      return (
        <Tooltip content={f.orig ? `${f.orig} → ${f.path}` : f.path}>
          <span className="git-history-file" data-history="file">
            <FileIcon name={leafName(f.path)} kind="file" />
            <span className={`ellipsis${f.status === 'D' ? ' git-deleted' : ''}`} style={{ color: letterColor(f.status) }}>
              {leafName(f.path)}
            </span>
            <span className="git-path ellipsis muted">{folderOf(f.path)}</span>
            <span className="spacer" />
            {!f.binary && (
              <span className="git-stat">
                <span className="add">+{f.added}</span> <span className="del">−{f.deleted}</span>
              </span>
            )}
          </span>
        </Tooltip>
      );
    }
    const c = l.c;
    const row = graph.rows[l.i];
    const allBadges = badges.get(c.hash) ?? [];
    const { visible, overflow } = splitBadges(allBadges, HISTORY_MAX_BADGES);
    return (
      <span className="git-history-commit" data-history="commit" data-hash={c.hash}>
        <Tooltip content={`${short(c.hash)} · ${c.author} · ${new Date(c.date * 1000).toLocaleString()}\n${c.subject}`}>
          <span className="git-history-subject ellipsis">{c.subject}</span>
        </Tooltip>
        {visible.map((x) => (
          <RefBadge
            key={x.kind + x.name}
            b={x}
            color={laneColor(row?.color ?? 0)}
            onContextMenu={(e) => {
              // The ref's menu, not the commit's.
              e.stopPropagation();
              openMenu(e, refActions(x));
            }}
          />
        ))}
        {overflow.length > 0 && (
          <Tooltip content={t('git.refs.moreTitle', { n: overflow.length, refs: badgeSummary(overflow) })}>
            <button
              type="button"
              className="git-ref-more"
              aria-label={t('git.refs.more', { n: allBadges.length })}
              aria-haspopup="menu"
              onClick={(e) => openRefOverflow(e, allBadges)}
              onContextMenu={(e) => openRefOverflow(e, allBadges)}
            >
              +{overflow.length}
            </button>
          </Tooltip>
        )}
      </span>
    );
  };

  const whenCell = (l: Line): ReactNode => {
    if (l.kind === 'commit') return <span className="git-history-meta">{ago(l.c.date)}</span>;
    if (l.kind === 'file')
      return (
        <span className="git-letter" style={{ color: letterColor(l.f.status) }}>
          {l.f.status}
        </span>
      );
    return null;
  };

  const columns: TableColumn<Line>[] = [
    { key: 'graph', header: '', width: `min(${lanes * LANE}px, ${GRAPH_MAX})`, cell: graphCell },
    { key: 'subject', header: t('git.history.commit'), cell: subjectCell },
    { key: 'when', header: t('git.history.when'), width: '5.5rem', align: 'end', cell: whenCell },
  ];

  const refOf = (l: Line): ObjectRef =>
    l.kind === 'file'
      ? { kind: 'file', m, path: join(root, l.f.path) }
      : { kind: 'commit', m, repo: root, hash: l.kind === 'commit' ? l.c.hash : '' };

  const rowMenu = ({ items, refs }: CollectionTargets<Line>): MenuEntry[] => {
    const l = items[0];
    if (!l) return [];
    // Commands and plugins' items for the objects (commits, files).
    const extra = (rs: readonly ObjectRef[], one: ObjectRef | undefined = rs.length === 1 ? rs[0] : undefined): MenuEntry[] => {
      const cmds = commandsFor(rs).map((id) => commandItem(id, rs));
      const plugin = one ? pluginMenuEntries(one) : [];
      return cmds.length || plugin.length ? ['sep', ...cmds, ...plugin] : [];
    };
    if (l.kind === 'commit') {
      const commitsOnly = items.filter((x): x is Extract<Line, { kind: 'commit' }> => x.kind === 'commit');
      if (commitsOnly.length > 1) return [...batchEntries(commitsOnly), ...extra(refs.filter((r) => r.kind === 'commit'))];
      return [
        ...commitEntries(m, root, l.c, {
          current: branch,
          head,
          more: [{ label: t('git.graph.showInGraph'), run: () => void openGraph(m, root, l.c.hash) }],
        }),
        ...extra([], refs[0]),
      ];
    }
    if (l.kind === 'file') return changedFileEntries(m, root, l.f.path, { openChanges: () => openChanges(l), deleted: l.f.status === 'D' });
    return [];
  };

  /** What several commits selected take: their hashes, their subjects. */
  const batchEntries = (cs: Extract<Line, { kind: 'commit' }>[]): MenuEntry[] => [
    { label: t('git.history.copyHashes', { n: cs.length }), icon: <Copy />, run: () => copy(cs.map((x) => x.c.hash).join('\n')) },
    { label: t('git.history.copySubjects', { n: cs.length }), run: () => copy(cs.map((x) => x.c.subject).join('\n')) },
  ];
  const batchActions = ({ items }: CollectionTargets<Line>): ReactNode => {
    const cs = items.filter((x): x is Extract<Line, { kind: 'commit' }> => x.kind === 'commit');
    if (!cs.length) return null;
    return <HistoryBatch actions={batchEntries(cs)} />;
  };

  return (
    <div
      className="git-history"
      aria-label={t('git.group.recent')}
      ref={box}
      onScrollCapture={(e) => {
        const el = e.target as HTMLElement;
        if (el.matches?.('[data-collection-rows]')) onScroll(el);
      }}
    >
      <div className="git-history-bar" role="toolbar" aria-label={t('git.history.filter')}>
        <Segmented<HistoryScope>
          size="sm"
          aria-label={t('git.history.scope')}
          value={scope}
          onChange={updateScope}
          options={[
            { value: 'all', label: t('git.history.allBranches'), title: t('git.history.allBranchesTitle') },
            {
              value: 'current',
              label: t('git.history.currentBranch'),
              title: branch ? t('git.history.currentBranchName', { branch }) : t('git.history.currentBranchTitle'),
            },
          ]}
        />
        <label className="small git-history-remotes">
          <Switch checked={remotes} onChange={updateRemotes} title={t('git.history.remotesTitle')} aria-label={t('git.history.remotes')} />
          <span className="ellipsis">{t('git.history.remotes')}</span>
        </label>
      </div>
      {error && <ErrorState>{error}</ErrorState>}
      <Table<Line>
        label={t('git.group.recent')}
        items={lines}
        columns={columns}
        getKey={(l) => l.key}
        textValue={(l) => (l.kind === 'commit' ? l.c.subject : l.kind === 'file' ? leafName(l.f.path) : '')}
        refOf={refOf}
        currentKey={expanded ? `c:${expanded}` : undefined}
        onAction={(_key, l) => {
          if (l.kind === 'commit') setExpanded(l.c.hash === expanded ? undefined : l.c.hash);
          else if (l.kind === 'file') openChanges(l);
        }}
        multiple
        selectionMode={mode}
        batchActions={batchActions}
        rowMenu={rowMenu}
        // The empty space's menu: the graph, and what the list shows.
        blankMenu={() => [
          { label: t('git.openGraph'), icon: <GitGraph />, run: () => void openGraph(m, root) },
          'sep',
          { label: t('git.history.allBranchesTitle'), icon: scope === 'all' ? <Check /> : undefined, run: () => updateScope('all') },
          {
            label: branch ? t('git.history.currentBranchName', { branch }) : t('git.history.currentBranchTitle'),
            icon: scope === 'current' ? <Check /> : undefined,
            run: () => updateScope('current'),
          },
          { label: t('git.history.remotesTitle'), icon: remotes ? <Check /> : undefined, run: () => updateRemotes(!remotes) },
        ]}
        loading={!loaded && !error}
        empty={loaded && !error ? <EmptyState>{t('git.noCommits')}</EmptyState> : undefined}
        windowed={{ rowHeight: rowH }}
      />
    </div>
  );
}

/** The selection bar's actions on commits (as buttons). */
function HistoryBatch({ actions }: { actions: MenuEntry[] }) {
  const items = actions.filter((a): a is Exclude<MenuEntry, 'sep'> => a !== 'sep');
  return (
    <>
      {items.map((a) => (
        <button key={a.label} type="button" className="sm" onClick={() => a.run?.()}>
          {a.label}
        </button>
      ))}
    </>
  );
}
