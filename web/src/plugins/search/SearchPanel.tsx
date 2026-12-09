// Project Search's panel in the right sidebar, as VS Code's search view: a
// query with Match Case, Match Whole Word and Use Regular Expression, the
// files to include and to exclude (shown with the details' toggle), the
// folder searched (the focused pane's, as the file explorer follows it,
// or one typed in), and the results by file, each line with its matches
// marked. Typing searches after a pause (Enter at once), a new search
// cancels the one in flight. A click on a line, or Enter, opens the file
// there; the arrows move between rows, ← and → collapse and expand files.

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  CaseSensitive,
  ChevronsDownUp,
  ChevronsUpDown,
  Copy,
  Ellipsis,
  Eraser,
  ExternalLink,
  Eye,
  EyeOff,
  LocateFixed,
  Regex,
  RefreshCw,
  WholeWord,
  X,
} from 'lucide-react';
import { useStore } from '../../state/store';
import { useTerms } from '../../state/terms';
import { current, paneDirectory } from '../../actions';
import { recentSpots } from '../../paneHistory';
import * as L from '../../term/layout';
import { openMenu, type MenuEntry } from '../../contextMenu';
import { panelFindKey, useFindTarget } from '../../findTarget';
import { t } from '../../i18n';
import { useSize } from '../../lib/sizes';
import { revealTop, useScrollView, visibleRange } from '../../lib/windowed';
import { TreeRow } from '../../components/tree/TreeRow';
import { FileIcon } from '../../fileIcons';
import { PathInput } from '../../components/PathInput';
import { FileExplorerService, resolveService, serviceRegistry } from '../platform';
import { copyWithFeedback, EmptyState, ErrorState, LoadingState, PanelActions } from '../../ui';
import { joinPath, matchesOf, resultRows, shortDir, splitPath, stepRow, type Row } from './model';
import { cancelSearch, dismissResult, openMatch, pushHistory, runSearch, setSearch, useSearch } from './state';
import './search.css';

/** How long typing pauses before the search runs. */
export const DEBOUNCE_MS = 300;
/** Debounce window before auto-refreshing active search results after external file activity. */
export const FILE_ACTIVITY_DEBOUNCE_MS = 500;

/** The workspace shown (its id), of the machine shown. */
const placeOf = (): string => {
  const m = useStore.getState().machineId;
  return m ? `${m}\u0000${current()?.ws?.id ?? ''}` : '';
};

const fallbackFollowedDir = (): string | undefined => {
  const c = current();
  if (!c) return undefined;
  const leaf = c.tab && c.focused ? L.leafOf(c.tab.root, c.focused) : null;
  if (!leaf) return c.ws?.cwd || undefined;
  if (L.isTerminalLeaf(leaf) || L.isCodeLeaf(leaf)) return paneDirectory(c.m, leaf) ?? (c.ws?.cwd || undefined);
  return undefined;
};

const fallbackRecentDirectory = (): string | undefined => {
  const c = current();
  if (!c?.ws) return undefined;
  for (const s of recentSpots()) {
    if (s.m !== c.m) continue;
    const leaf = c.ws.tabs.map((tab) => L.leafOf(tab.root, s.pane)).find(Boolean);
    if (leaf && (L.isTerminalLeaf(leaf) || L.isCodeLeaf(leaf))) {
      const dir = paneDirectory(c.m, leaf);
      if (dir) return dir;
    }
  }
  return c.ws.cwd || undefined;
};

const followedDir = () => {
  const explorer = serviceRegistry.peek(FileExplorerService);
  return explorer ? explorer.followedDir() : fallbackFollowedDir();
};

const recentDirectory = () => {
  const explorer = serviceRegistry.peek(FileExplorerService);
  return explorer ? explorer.recentDirectory() : fallbackRecentDirectory();
};

/** The folder the panel follows: the focused terminal's or VS Code pane's,
 * kept while another pane (an editor) has the focus, else the one focused
 * last, the workspace's, the home directory (as the Git panel's). */
function useFollowed(home: string | undefined): string | undefined {
  // Both stores: the focused pane is in the layout, the shown machine in the UI's.
  const paneDir = useTerms(followedDir);
  const paneDir2 = useStore(followedDir);
  const dir = paneDir ?? paneDir2;
  const place = useTerms(placeOf);
  const [last, setLast] = useState<{ place: string; dir: string }>();
  useEffect(() => {
    if (dir) setLast({ place, dir });
  }, [dir, place]);
  return dir ?? (last?.place === place ? last.dir : undefined) ?? recentDirectory() ?? home;
}

export function SearchPanel() {
  // Warm lazy explorer/decorations services when Search mounts so file context
  // menus and file-activity staleness tracking work before FilesPanel opens.
  useEffect(() => {
    if (!serviceRegistry.peek(FileExplorerService)) void resolveService(FileExplorerService);
  }, []);
  const m = useStore((s) => s.machineId) ?? undefined;
  const home = useStore((s) => (s.machineId ? s.machines[s.machineId]?.info?.home : undefined));
  const followed = useFollowed(home);
  const s = useSearch();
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
    !!m,
  );

  // The query field has the keyboard when the panel shows.
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);

  const prevText = useRef({ query: s.query, include: s.include, exclude: s.exclude });
  // A search after a pause in typing (or right away when a folder or option toggles).
  useEffect(() => {
    const typing = prevText.current.query !== s.query || prevText.current.include !== s.include || prevText.current.exclude !== s.exclude;
    prevText.current = { query: s.query, include: s.include, exclude: s.exclude };
    if (!m || !dir) return;
    const timer = setTimeout(() => void runSearch(m, dir), s.query && typing ? DEBOUNCE_MS : 0);
    return () => clearTimeout(timer);
  }, [m, dir, s.query, s.regex, s.caseSensitive, s.wholeWord, s.noIgnore, s.include, s.exclude]);

  // Refresh shown results silently when files inside the searched folder change on disk.
  useEffect(() => {
    if (!s.stale || s.busy || !s.query || !m || !dir) return;
    const timer = setTimeout(() => void runSearch(m, dir, true), FILE_ACTIVITY_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [s.stale, s.busy, s.query, m, dir]);

  const result = s.result && s.result.m === m ? s.result.data : undefined;
  const resultNoIgnore = s.result && s.result.m === m ? !!s.result.noIgnore : s.noIgnore;
  const rows = useMemo(() => resultRows(result, s.collapsed), [result, s.collapsed]);

  // Keep the cursor's row in view.
  useLayoutEffect(() => {
    const el = list.current;
    if (!el || !s.cursor || !el.clientHeight) return;
    const i = rows.findIndex((r) => r.id === s.cursor);
    if (i >= 0) el.scrollTop = revealTop(el.scrollTop, el.clientHeight, i * ROW_HEIGHT, (i + 1) * ROW_HEIGHT);
  }, [s.cursor, rows, ROW_HEIGHT]);

  if (!m) return <EmptyState>{t('search.noMachine')}</EmptyState>;

  const now = () => {
    setHistIdx(-1);
    if (s.query.trim()) pushHistory(s.query);
    if (dir) void runSearch(m, dir, true);
  };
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
  const allCollapsed = !!result?.files.length && result.files.every((f) => s.collapsed[f.path]);
  const collapseAll = () =>
    setSearch({ collapsed: allCollapsed ? {} : Object.fromEntries((result?.files ?? []).map((f) => [f.path, true])) });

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
    const fileItems = explorer?.fileMenuEntries(m, [fullPath], { root: result.dir, omitOpen: true }) ?? [];
    const entries: MenuEntry[] = [
      { label: t('search.menu.open'), icon: <ExternalLink />, run: () => open(row) },
      ...(row.kind === 'match' ? [{ label: t('search.menu.copyLine'), icon: <Copy />, run: () => copy(row.match.preview) }] : []),
      'sep',
      ...(fileItems.length ? fileItems : [{ label: t('search.menu.copyPath'), icon: <Copy />, run: () => copy(fullPath) }]),
      'sep',
      { label: t('search.menu.exclude'), icon: <EyeOff />, run: () => addExclude(row.file.path) },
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
        setSearch({ cursor: stepRow(rows, s.cursor, ev.key === 'ArrowDown' ? 1 : -1) });
        return;
      }
      case 'Home':
      case 'End':
        handled();
        setSearch({ cursor: rows[ev.key === 'Home' ? 0 : rows.length - 1]?.id });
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

  const toggle = (key: 'caseSensitive' | 'wholeWord' | 'regex' | 'noIgnore', label: Parameters<typeof t>[0], Icon: typeof Regex) => (
    <button
      className={`icon ${s[key] ? 'on' : ''}`}
      title={t(label)}
      aria-label={t(label)}
      aria-pressed={s[key]}
      onClick={() => setSearch({ [key]: !s[key] })}
    >
      <Icon />
    </button>
  );

  const matches = result?.matchCount ?? 0;
  const files = result?.files.length ?? 0;
  return (
    <div className="search-panel" ref={rootRef}>
      <PanelActions>
        {s.busy ? (
          <button className="icon" title={t('search.cancel')} aria-label={t('search.cancel')} onClick={cancelSearch}>
            <X />
          </button>
        ) : (
          <button className="icon" title={t('search.refresh')} aria-label={t('search.refresh')} disabled={!s.query} onClick={now}>
            <RefreshCw />
          </button>
        )}
        <button
          className="icon"
          title={t(allCollapsed ? 'search.expandAll' : 'search.collapseAll')}
          aria-label={t(allCollapsed ? 'search.expandAll' : 'search.collapseAll')}
          disabled={!files}
          onClick={collapseAll}
        >
          {allCollapsed ? <ChevronsUpDown /> : <ChevronsDownUp />}
        </button>
        <button
          className="icon"
          title={t('search.clear')}
          aria-label={t('search.clear')}
          disabled={!s.query}
          onClick={() => {
            setHistIdx(-1);
            setSearch({ query: '' });
            input.current?.focus();
          }}
        >
          <Eraser />
        </button>
      </PanelActions>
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
        {toggle('noIgnore', 'search.noIgnore', s.noIgnore ? Eye : EyeOff)}
      </div>
      <div className="search-scope">
        <PathInput
          m={m}
          className="search-dir-field"
          inputClassName="search-input search-dir"
          type="text"
          aria-label={t('search.scope')}
          title={t('search.scope')}
          value={dir ? shortDir(dir, home) : ''}
          onChange={(v) => {
            const abs = home && (v === '~' || v.startsWith('~/')) ? home + v.slice(1) : v;
            setSearch({ scope: { m, dir: abs } });
          }}
          onEnter={now}
        />
        <button
          className={`icon ${scoped === undefined ? 'on' : ''}`}
          title={t('search.follow')}
          aria-label={t('search.follow')}
          aria-pressed={scoped === undefined}
          onClick={() => setSearch({ scope: undefined })}
        >
          <LocateFixed />
        </button>
        <button
          className={`icon ${s.details ? 'on' : ''}`}
          title={t('search.details')}
          aria-label={t('search.details')}
          aria-expanded={s.details}
          onClick={() => setSearch({ details: !s.details })}
        >
          <Ellipsis />
        </button>
      </div>
      {s.details && (
        <div className="search-details">
          <input
            className="search-input"
            type="text"
            placeholder={t('search.include')}
            aria-label={t('search.includeLabel')}
            title={t('search.includeLabel')}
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
            title={t('search.excludeLabel')}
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
            <div className="muted">
              {matches ? (matches === 1 ? t('search.summary.one') : t('search.summary', { matches, files })) : t('search.noResults')}
              {s.busy && ` · ${t('search.searching')}`}
            </div>
            {result.truncated && result.reason && result.reason !== 'long_line' && (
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
            <div className="search-engine muted">
              {t(
                result.engine === 'rg'
                  ? resultNoIgnore
                    ? 'search.engine.rg.noIgnore'
                    : 'search.engine.rg'
                  : resultNoIgnore
                    ? 'search.engine.builtin.noIgnore'
                    : 'search.engine.builtin',
              )}
            </div>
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
        onScroll={view.onScroll}
        onFocus={() => {
          if (!s.cursor && rows.length) setSearch({ cursor: rows[0].id });
        }}
      >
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
      </div>
    </div>
  );
}

/** One search result row (file header or line match). Compiled by React
 * Compiler so unchanged rows skip TreeRow reconciliation without manual memo. */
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
        className="search-row"
        data-row="file"
        style={style}
        depth={0}
        expanded={row.open}
        onToggle={() => onToggleFile(row.file.path)}
        icon={<FileIcon name={name} kind="file" />}
        label={name}
        description={folder || undefined}
        decoration={{ badge: String(matchesOf(row.file)) }}
        title={row.file.path}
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
      className="search-row search-match"
      style={style}
      depth={1}
      label={row.match.preview}
      highlight={row.match.ranges}
      title={t('search.line', { line: row.match.line })}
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
    case 'max_files':
      return 'search.truncated.max_files';
    default:
      return 'search.truncated.max_results';
  }
}
