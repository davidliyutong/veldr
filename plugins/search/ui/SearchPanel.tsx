// Project Search's panel, as VS Code's search view: a query with Match
// Case, Match Whole Word and Use Regular Expression, the files to include
// and to exclude (shown with the details' toggle), and the results by file,
// each line with its matches marked. What it searches is in its header's
// third row (docs/features/41-project-search.md): the machine (following
// the pane, or pinned) and the folder (the focused pane's, as the file
// explorer follows it, or one typed in). Typing searches after a pause
// (Enter at once), a new search cancels the one in flight. A click on a
// line, or Enter, opens the file there; the arrows move between rows, ← and
// → collapse and expand files. Nothing in it assumes the right sidebar: it
// fills whatever holds it (a pane, the dock).

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  CaseSensitive,
  FilterX,
  ChevronsDownUp,
  ChevronsUpDown,
  Copy,
  Eraser,
  ExternalLink,
  EyeOff,
  FolderSync,
  ListFilter,
  Regex,
  RefreshCw,
  SearchX,
  WholeWord,
  X,
} from 'lucide-react';
import { useWorkbenchTarget } from '@host/panelScope';
import { openMenu, type MenuEntry } from '@workspace/ui/contextMenu';
import { panelFindKey, useFindTarget } from '@host/findTarget';
import { t } from '@host/i18n';
import { useSize } from '@host/sizes';
import { revealTop, useScrollView, visibleRange } from '@workspace/ui/windowed';
import { TreeRow, TreeRowHints } from '@host/treeRow';
import { FileIcon } from '@workspace/session-views/fileIcons';
import { PathInput } from '@host/pathInput';
import { useStore } from '@host/windowState';
import { MachineScope } from '@host/machineScope';
import { FileExplorerService, resolveService, serviceRegistry } from '@host/services';
import {
  copyWithFeedback,
  EmptyState,
  ErrorState,
  IconButton,
  LoadingState,
  usePanelHeader,
  usePanelShown,
  useWhenShown,
  type ActionBarItem,
  type DisabledReason,
} from '@workspace/ui';
import { allResultsText, joinPath, matchesOf, resultRows, shortDir, splitPath, stepRow, type Row } from './model';
import { cancelSearch, dismissResult, loadMore, openMatch, pushHistory, runSearch, setSearch, useSearch } from './state';
import './search.css';

/** How long typing pauses before the search runs. */
export const DEBOUNCE_MS = 300;
/** Debounce window before auto-refreshing active search results after external file activity. */
export const FILE_ACTIVITY_DEBOUNCE_MS = 500;
/** How many rows ahead of the bottom scroll-loading requests the next page. */
export const MORE_AHEAD = 30;

const searchStore = useSearch;
const appStore = useStore;

export function SearchPanel() {
  const shown = usePanelShown();
  // Warm lazy explorer/decorations services when Search mounts so file context
  // menus and file-activity staleness tracking work before FilesPanel opens.
  useEffect(() => {
    if (!serviceRegistry.peek(FileExplorerService)) void resolveService(FileExplorerService);
  }, []);
  // Target machine and workspace directory from the unified platform scope:
  // tracks the target machine's active workspace directory even when locked
  // to a background machine.
  const scope = useWorkbenchTarget('search', { enabled: shown });
  const s = useWhenShown(searchStore, (st) => st, shown);
  const requested = s.scope?.m;
  const target = useWhenShown(appStore, (st) => (requested ? st.machines[requested] : undefined), shown);
  const m = requested ? target?.id : scope.m;
  const home = requested ? target?.info?.home : scope.home;
  const followed = scope.cwd;
  const scoped = s.scope && s.scope.m === m ? s.scope.dir : undefined;
  const dir = scoped ?? followed;
  const rootRef = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement | null>(null);
  const [histIdx, setHistIdx] = useState(-1);
  const draftRef = useRef('');
  const ROW_HEIGHT = useSize('row');
  const view = useScrollView(0, ROW_HEIGHT);

  useFindTarget(
    panelFindKey('search'),
    rootRef,
    {
      open(seed?: string) {
        if (seed) setSearch({ query: seed.replace(/[\r\n]/g, '') });
        input.current?.focus({ preventScroll: true });
        input.current?.select();
      },
      close() {
        if (useSearch.getState().query) setSearch({ query: '' });
      },
    },
    !!m && shown,
  );

  // The query field has the keyboard when the panel shows (and when shown again).
  useEffect(() => {
    if (!shown) return;
    input.current?.focus();
    input.current?.select();
  }, [shown]);

  const prevText = useRef({
    query: s.query,
    include: s.include,
    exclude: s.exclude,
  });
  // A search after a pause in typing (or right away when a folder or option toggles).
  useEffect(() => {
    const typing = prevText.current.query !== s.query || prevText.current.include !== s.include || prevText.current.exclude !== s.exclude;
    prevText.current = {
      query: s.query,
      include: s.include,
      exclude: s.exclude,
    };
    if (!shown || !m || !dir) return;
    const timer = setTimeout(() => void runSearch(m, dir), s.query && typing ? DEBOUNCE_MS : 0);
    return () => clearTimeout(timer);
  }, [shown, m, dir, s.query, s.regex, s.caseSensitive, s.wholeWord, s.noIgnore, s.include, s.exclude]);

  // Refresh shown results silently when files inside the searched folder change on disk.
  useEffect(() => {
    if (!shown || !s.stale || s.busy || s.loadingMore || !s.query || !m || !dir) return;
    const timer = setTimeout(() => void runSearch(m, dir, true), FILE_ACTIVITY_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [shown, s.stale, s.busy, s.loadingMore, s.query, m, dir]);

  const activeResult = s.result && s.result.m === m && (s.result.dir ?? s.result.data.dir) === dir ? s.result : undefined;
  const result = activeResult?.data;
  const resultKey = activeResult?.key ?? '';
  const hasMore = !!result?.nextCursor;
  const resultNoIgnore = activeResult ? !!activeResult.noIgnore : s.noIgnore;
  const rows = useMemo(() => resultRows(result, s.collapsed), [result, s.collapsed]);

  // Reset scroll to the top when a new search replaces the displayed results.
  const prevResultKey = useRef(resultKey);
  const autoFillRef = useRef<{ key: string; rows: number }>({ key: '', rows: -1 });
  useLayoutEffect(() => {
    if (prevResultKey.current !== resultKey) {
      prevResultKey.current = resultKey;
      autoFillRef.current = { key: resultKey, rows: -1 };
      if (list.current) list.current.scrollTop = 0;
    }
  }, [resultKey]);

  // Auto-load the next page if the loaded rows do not yet fill the viewport
  // (e.g. a single wide line filled the first page), stopping if a page added
  // no visible rows (e.g. all incoming matches belong to a collapsed file).
  useEffect(() => {
    if (!shown || !hasMore || s.busy || s.loadingMore || s.loadMoreError) return;
    const el = list.current;
    if (!el || !el.clientHeight) return;
    if (el.scrollTop + el.clientHeight < (rows.length - MORE_AHEAD) * ROW_HEIGHT) return;
    if (autoFillRef.current.key === resultKey && rows.length <= autoFillRef.current.rows) return;
    autoFillRef.current = { key: resultKey, rows: rows.length };
    void loadMore();
  }, [shown, hasMore, s.busy, s.loadingMore, s.loadMoreError, rows.length, ROW_HEIGHT, resultKey]);

  // Keep the cursor's row in view.
  useLayoutEffect(() => {
    const el = list.current;
    if (!el || !s.cursor || !el.clientHeight) return;
    const i = rows.findIndex((r) => r.id === s.cursor);
    if (i >= 0) el.scrollTop = revealTop(el.scrollTop, el.clientHeight, i * ROW_HEIGHT, (i + 1) * ROW_HEIGHT);
  }, [s.cursor, rows, ROW_HEIGHT]);

  const now = () => {
    setHistIdx(-1);
    if (s.query.trim()) pushHistory(s.query);
    if (m && dir) void runSearch(m, dir, true);
  };
  const clear = () => {
    setHistIdx(-1);
    setSearch({ query: '' });
    input.current?.focus();
  };
  const files = result?.files.length ?? 0;
  const allCollapsed = !!files && result!.files.every((f) => s.collapsed[f.path]);
  const expandAll = () => setSearch({ collapsed: {} });
  const collapseAll = () =>
    setSearch({
      collapsed: Object.fromEntries((result?.files ?? []).map((f) => [f.path, true])),
    });
  const noQuery: DisabledReason | undefined = s.query ? undefined : { text: t('search.reason.noQuery') };
  const noResults: DisabledReason | undefined = files ? undefined : { text: t('search.reason.noResults') };

  // The results' menu (the header's "⋯" and the empty space of the
  // results): their view, copying them, what is searched, the search.
  const menu = (): MenuEntry[] => [
    {
      label: t('search.expandAll'),
      icon: <ChevronsUpDown />,
      disabled: !!noResults,
      disabledReason: noResults,
      run: expandAll,
    },
    {
      label: t('search.collapseAll'),
      icon: <ChevronsDownUp />,
      disabled: !!noResults,
      disabledReason: noResults,
      run: collapseAll,
    },
    {
      label: t('search.menu.copyAll'),
      icon: <Copy />,
      disabled: !!noResults,
      disabledReason: noResults,
      run: () => result && void copyWithFeedback(allResultsText(result)),
    },
    'sep',
    {
      label: t('search.refresh'),
      icon: <RefreshCw />,
      disabled: !!noQuery,
      disabledReason: noQuery,
      run: now,
    },
    {
      label: t('search.clear'),
      icon: <Eraser />,
      disabled: !!noQuery,
      disabledReason: noQuery,
      run: clear,
    },
  ];
  const actions: ActionBarItem[] = [
    s.busy || s.loadingMore
      ? {
          id: 'search.cancel',
          label: t('search.cancel'),
          icon: X,
          priority: 30,
          onPress: cancelSearch,
        }
      : {
          id: 'search.refresh',
          label: t('search.refresh'),
          icon: RefreshCw,
          priority: 30,
          disabledReason: noQuery,
          inMenu: true,
          onPress: now,
        },
    allCollapsed
      ? {
          id: 'search.expandAll',
          label: t('search.expandAll'),
          icon: ChevronsUpDown,
          priority: 20,
          disabledReason: noResults,
          inMenu: true,
          onPress: expandAll,
        }
      : {
          id: 'search.collapseAll',
          label: t('search.collapseAll'),
          icon: ChevronsDownUp,
          priority: 20,
          disabledReason: noResults,
          inMenu: true,
          onPress: collapseAll,
        },
    {
      id: 'search.clear',
      label: t('search.clear'),
      icon: Eraser,
      priority: 10,
      disabledReason: noQuery,
      inMenu: true,
      onPress: clear,
    },
  ];
  usePanelHeader({
    actions: m ? actions : undefined,
    menu: m ? menu : undefined,
    scope: (
      <>
        <MachineScope
          scope={
            requested
              ? {
                  ...scope,
                  following: false,
                  pinned: { m: requested },
                  pin: (p) => {
                    setSearch({ scope: undefined });
                    scope.pin(p);
                  },
                }
              : scope
          }
        />
        {m && (
          <>
            <PathInput
              m={m}
              className="search-dir-field"
              inputClassName="search-dir"
              type="text"
              aria-label={t('search.scope')}
              value={dir ? shortDir(dir, home) : ''}
              onChange={(v) => {
                const abs = home && (v === '~' || v.startsWith('~/')) ? home + v.slice(1) : v;
                setSearch({ scope: { m, dir: abs } });
              }}
              onEnter={now}
            />
            <IconButton
              icon={FolderSync}
              label={t('search.follow')}
              pressed={scoped === undefined}
              onPress={() => setSearch({ scope: undefined })}
            />
          </>
        )}
      </>
    ),
  });

  if (!m) return <EmptyState>{t(requested ? 'search.error.offline' : 'search.noMachine')}</EmptyState>;

  const stepHistory = (step: 1 | -1): boolean => {
    const hist = useSearch.getState().history;
    if (!hist.length) return false;
    if (step === 1) {
      if (histIdx === -1) draftRef.current = s.query;
      const next = Math.min(histIdx + 1, hist.length - 1);
      setHistIdx(next);
      setSearch({ query: hist[next] });
      return true;
    }
    if (histIdx === -1) return false;
    if (histIdx === 0) {
      setHistIdx(-1);
      setSearch({ query: draftRef.current });
      return true;
    }
    const next = histIdx - 1;
    setHistIdx(next);
    setSearch({ query: hist[next] });
    return true;
  };
  const toggleFile = (path: string, open?: boolean) => {
    const collapsed = { ...useSearch.getState().collapsed };
    if (open ?? collapsed[path]) delete collapsed[path];
    else collapsed[path] = true;
    setSearch({ collapsed });
  };

  const open = (row: Row) => {
    if (!result) return;
    const path = joinPath(result.dir, row.file.path);
    if (row.kind === 'match') void openMatch(m, path, row.match.line, row.match.col);
    else void openMatch(m, path);
  };

  const addExclude = (relPath: string) => {
    const cur = useSearch.getState().exclude;
    const existing = cur
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean);
    if (existing.includes(relPath)) {
      setSearch({ details: true });
      return;
    }
    setSearch({ exclude: [...existing, relPath].join(', '), details: true });
  };

  const onRowContextMenu = (ev: React.MouseEvent, row: Row) => {
    if (!result) return;
    setSearch({ cursor: row.id });
    const fullPath = joinPath(result.dir, row.file.path);
    const copy = (value: string) => void copyWithFeedback(value);
    // The explorer's entries for the file (Open to the Side, Open in VS
    // Code, Copy Relative Path, Download, Reveal…), its Open aside: this
    // one opens at the line.
    const explorer = serviceRegistry.peek(FileExplorerService);
    const fileItems =
      explorer?.fileMenuEntries(m, [fullPath], {
        root: result.dir,
        omitOpen: true,
      }) ?? [];
    const entries: MenuEntry[] = [
      {
        label: t('search.menu.open'),
        icon: <ExternalLink />,
        run: () => open(row),
      },
      ...(row.kind === 'match'
        ? [
            {
              label: t('search.menu.copyLine'),
              icon: <Copy />,
              run: () => copy(row.match.preview),
            },
          ]
        : []),
      'sep',
      ...(fileItems.length
        ? fileItems
        : [
            {
              label: t('search.menu.copyPath'),
              icon: <Copy />,
              run: () => copy(fullPath),
            },
          ]),
      'sep',
      {
        label: t('search.menu.exclude'),
        icon: <EyeOff />,
        run: () => addExclude(row.file.path),
      },
      {
        label: t('search.menu.dismiss'),
        icon: <X />,
        run: () => dismissResult(row.file.path, row.kind === 'match' ? row.index : undefined),
      },
    ];
    openMenu(ev, entries);
  };

  const onListKey = (ev: React.KeyboardEvent) => {
    const cur = rows.find((r) => r.id === s.cursor);
    const handled = () => {
      ev.preventDefault();
      ev.stopPropagation();
    };
    switch (ev.key) {
      case 'ArrowDown':
      case 'ArrowUp': {
        handled();
        if (ev.key === 'ArrowUp' && rows[0]?.id === s.cursor) return input.current?.focus();
        const next = stepRow(rows, s.cursor, ev.key === 'ArrowDown' ? 1 : -1);
        setSearch({ cursor: next });
        if (ev.key === 'ArrowDown' && hasMore && !s.busy && !s.loadingMore && next) {
          const idx = rows.findIndex((r) => r.id === next);
          if (idx >= rows.length - MORE_AHEAD) void loadMore();
        }
        return;
      }
      case 'Home':
      case 'End':
        handled();
        setSearch({
          cursor: rows[ev.key === 'Home' ? 0 : rows.length - 1]?.id,
        });
        if (ev.key === 'End' && hasMore && !s.busy && !s.loadingMore) void loadMore();
        return;
      case 'ArrowLeft':
        if (!cur) return;
        handled();
        if (cur.kind === 'file' && cur.open) toggleFile(cur.file.path, false);
        else if (cur.kind === 'match') setSearch({ cursor: `f:${cur.file.path}` });
        return;
      case 'ArrowRight':
        if (cur?.kind !== 'file') return;
        handled();
        if (!cur.open) toggleFile(cur.file.path, true);
        return;
      case 'Enter':
      case ' ':
        if (!cur) return;
        handled();
        if (cur.kind === 'file' && ev.key === ' ') toggleFile(cur.file.path);
        else open(cur);
        return;
      case 'Escape':
        handled();
        input.current?.focus();
        return;
    }
  };

  const [first, last] = visibleRange(rows.length, ROW_HEIGHT, view.top, view.height || rows.length * ROW_HEIGHT);

  // The match options: toggles in the query's field, their names in their
  // tooltips.
  const toggle = (key: 'caseSensitive' | 'wholeWord' | 'regex' | 'noIgnore', label: Parameters<typeof t>[0], Icon: typeof Regex) => (
    <IconButton icon={Icon} label={t(label)} pressed={s[key]} onPress={() => setSearch({ [key]: !s[key] })} />
  );

  const matches = result?.matchCount ?? 0;
  const none = !!result && !s.error && !matches && !hasMore;
  const summaryText = hasMore
    ? files === 1
      ? t('search.summary.more.oneFile', { matches })
      : t('search.summary.more', { matches, files })
    : matches === 1
      ? t('search.summary.one')
      : t('search.summary', { matches, files });
  return (
    <div className="search-panel" ref={rootRef}>
      <div className="search-query">
        <div className={`search-field ${s.error ? 'error' : ''}`}>
          <input
            ref={input}
            className="search-input"
            type="text"
            placeholder={t('search.query')}
            aria-label={t('search.query')}
            value={s.query}
            spellCheck={false}
            onChange={(e) => {
              setHistIdx(-1);
              setSearch({ query: e.target.value.replace(/[\r\n]/g, '') });
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                now();
              } else if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.key === 'ArrowUp') {
                e.preventDefault();
                stepHistory(1);
              } else if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.key === 'ArrowDown') {
                e.preventDefault();
                stepHistory(-1);
              } else if (!e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.key === 'ArrowUp') {
                if (useSearch.getState().history.length) {
                  e.preventDefault();
                  stepHistory(1);
                }
              } else if (!e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.key === 'ArrowDown') {
                if (histIdx >= 0) {
                  e.preventDefault();
                  stepHistory(-1);
                } else if (rows.length) {
                  e.preventDefault();
                  if (!s.cursor) setSearch({ cursor: rows[0].id });
                  list.current?.focus();
                } else if (useSearch.getState().history.length) {
                  e.preventDefault();
                }
              } else if (e.key === 'Escape' && s.query) {
                e.preventDefault();
                e.stopPropagation();
                setHistIdx(-1);
                setSearch({ query: '' });
              }
            }}
          />
          {toggle('caseSensitive', 'search.matchCase', CaseSensitive)}
          {toggle('wholeWord', 'search.wholeWord', WholeWord)}
          {toggle('regex', 'search.regex', Regex)}
          {toggle('noIgnore', 'search.noIgnore', FilterX)}
        </div>
        <IconButton
          icon={ListFilter}
          label={t('search.details')}
          expanded={s.details}
          pressed={s.details}
          onPress={() => setSearch({ details: !s.details })}
        />
      </div>
      {s.details && (
        <div className="search-details">
          <input
            className="search-input"
            type="text"
            placeholder={t('search.include')}
            aria-label={t('search.includeLabel')}
            value={s.include}
            spellCheck={false}
            onChange={(e) => setSearch({ include: e.target.value })}
            onKeyDown={(e) => e.key === 'Enter' && now()}
          />
          <input
            className="search-input"
            type="text"
            placeholder={t('search.exclude')}
            aria-label={t('search.excludeLabel')}
            value={s.exclude}
            spellCheck={false}
            onChange={(e) => setSearch({ exclude: e.target.value })}
            onKeyDown={(e) => e.key === 'Enter' && now()}
          />
        </div>
      )}
      <div className="search-status small" aria-live="polite">
        {s.error ? (
          <ErrorState onRetry={s.query ? now : undefined}>{s.error}</ErrorState>
        ) : s.busy && !result ? (
          <LoadingState>{t('search.searching')}</LoadingState>
        ) : !s.query ? (
          <div className="muted">{t(s.noIgnore ? 'search.hint.noIgnore' : 'search.hint')}</div>
        ) : result ? (
          <>
            {matches > 0 && (
              <div className="muted">
                {summaryText}
                {(s.busy || s.loadingMore) && ` · ${t('search.searching')}`}
              </div>
            )}
            {result.truncated && result.reason && result.reason !== 'long_line' && !hasMore && (
              <div className="search-warning">{t(truncatedKey(result.reason), { n: matches })}</div>
            )}
            {!!result.skippedLongLines && (
              <div className="search-warning">
                {t(result.skippedLongLines === 1 ? 'search.truncated.long_line.one' : 'search.truncated.long_line', {
                  n: result.skippedLongLines,
                })}
              </div>
            )}
            {result.truncated && result.reason === 'long_line' && !result.skippedLongLines && (
              <div className="search-warning">{t('search.truncated.long_line.one')}</div>
            )}
            <div className="search-engine muted">{t(resultNoIgnore ? 'search.engine.native.noIgnore' : 'search.engine.native')}</div>
          </>
        ) : null}
      </div>
      <div
        ref={(el) => {
          list.current = el;
          view.ref(el);
        }}
        className="tree search-results"
        role="tree"
        tabIndex={0}
        aria-label={t('search.results')}
        onKeyDown={onListKey}
        onScroll={(e) => {
          view.onScroll(e);
          const el = e.currentTarget;
          if (
            hasMore &&
            !s.busy &&
            !s.loadingMore &&
            (el.clientHeight > 0 || el.scrollTop > 0) &&
            el.scrollTop + el.clientHeight >= (rows.length - MORE_AHEAD) * ROW_HEIGHT
          ) {
            void loadMore();
          }
        }}
        onFocus={() => {
          if (!s.cursor && rows.length) setSearch({ cursor: rows[0].id });
        }}
        // The empty space's menu: the results' (a row's opened its own).
        onContextMenu={(ev) => {
          if (!ev.defaultPrevented) openMenu(ev, menu());
        }}
      >
        <TreeRowHints container={list} />
        {none ? (
          <EmptyState icon={<SearchX />}>{t('search.noResults')}</EmptyState>
        ) : (
          <>
            <div className="search-rows" style={{ height: rows.length * ROW_HEIGHT }}>
              {rows.slice(first, last).map((r, i) => (
                <SearchResultRow
                  key={r.id}
                  row={r}
                  index={first + i}
                  rowHeight={ROW_HEIGHT}
                  cursor={r.id === s.cursor}
                  onToggleFile={toggleFile}
                  onOpen={open}
                  onContextMenu={onRowContextMenu}
                />
              ))}
            </div>
            {s.loadingMore && (
              <div className="search-footer">
                <LoadingState>{t('search.loadingMore')}</LoadingState>
              </div>
            )}
            {s.loadMoreError && (
              <div className="search-footer">
                <ErrorState onRetry={() => void loadMore(true)}>{s.loadMoreError}</ErrorState>
              </div>
            )}
            {hasMore && !s.loadingMore && !s.loadMoreError && (
              <div className="search-footer">
                <button type="button" className="ghost sm" data-action="load-more" onClick={() => void loadMore(true)}>
                  {t('search.loadMore')}
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

/** One search result row (file header or line match), its path or line
 * in its tooltip. Compiled by React Compiler so unchanged rows skip
 * TreeRow reconciliation without manual memo. */
function SearchResultRow({
  row,
  index,
  rowHeight,
  cursor,
  onToggleFile,
  onOpen,
  onContextMenu,
}: {
  row: Row;
  index: number;
  rowHeight: number;
  cursor: boolean;
  onToggleFile: (path: string) => void;
  onOpen: (row: Row) => void;
  onContextMenu: (ev: React.MouseEvent, row: Row) => void;
}) {
  const style = { top: index * rowHeight, height: rowHeight };
  if (row.kind === 'file') {
    const { name, folder } = splitPath(row.file.path);
    return (
      <TreeRow
        fullPath={row.file.path}
        className="search-row"
        data-row="file"
        data-path={row.file.path}
        style={style}
        depth={0}
        expanded={row.open}
        onToggle={() => onToggleFile(row.file.path)}
        icon={<FileIcon name={name} kind="file" />}
        label={name}
        description={folder || undefined}
        decoration={{ badge: String(matchesOf(row.file)) }}
        cursor={cursor}
        selected={cursor}
        onClick={() => {
          setSearch({ cursor: row.id });
          onToggleFile(row.file.path);
        }}
        onContextMenu={(ev) => onContextMenu(ev, row)}
      />
    );
  }
  return (
    <TreeRow
      detail={t('search.line', { line: row.match.line })}
      className="search-row search-match"
      data-line={row.match.line}
      style={style}
      depth={1}
      label={row.match.preview}
      highlight={row.match.ranges}
      cursor={cursor}
      selected={cursor}
      onClick={() => {
        setSearch({ cursor: row.id });
        onOpen(row);
      }}
      onContextMenu={(ev) => onContextMenu(ev, row)}
    />
  );
}

/** The message of a search that stopped early, by its reason. */
function truncatedKey(reason: string): Parameters<typeof t>[0] {
  switch (reason) {
    case 'timeout':
      return 'search.truncated.timeout';
    case 'rules':
      return 'search.truncated.rules';
    case 'max_files':
      return 'search.truncated.max_files';
    default:
      return 'search.truncated.max_results';
  }
}
