// The file explorer's panel in the right sidebar: a tree of the shown
// machine's files rooted at the focused terminal's directory (or a
// directory chosen in the breadcrumb), as VS Code's explorer is: expand and
// collapse, a filter, hidden files on or off, the keyboard (arrows, Enter,
// Space, F2, Delete), a context menu, drags that move files and drops from
// the computer that upload them, and under it how many rows are selected.
// A click shows a file in Quick Look, a double click (or Enter) opens it in
// the editor pane.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronsDownUp, Ellipsis, Eye, EyeOff, FilePlus, FolderPlus, Info, LocateFixed, RefreshCw, Regex } from 'lucide-react';
import { current, paneDirectory } from '../../actions';
import { recentSpots } from '../../paneHistory';
import { useStore } from '../../state/store';
import { useTerms } from '../../state/terms';
import * as L from '../../term/layout';
import { openMenu } from '../../contextMenu';
import { carriesFiles } from '../../drop';
import { carriesPaths, endPathsDrag, PATHS_TYPE, startPathsDrag } from '../../pathsDrag';
import { InlineRename } from '../../ui/InlineRename';
import { APP_SLUG } from '../../brand';
import { t } from '../../i18n';
import { isMac } from '../../keys';
import { isDeleteKey, isRenameKey, isToggleKey } from '../../rowKeys';
import { useSize } from '../../lib/sizes';
import { revealTop, useScrollView, visibleRange } from '../../lib/windowed';
import { TreeRow } from '../../components/tree/TreeRow';
import { TypeAhead, clickAdds, clickSelection, navigationKey, selectBand, stepId, type Selection } from '../../ui/selection';
import { Marquee, useMarquee } from '../../ui/useMarquee';
import { FileIcon } from '../../fileIcons';
import { PathBar } from '../../components/PathBar';
import { EmptyState, ErrorState, LoadingState, PanelActions } from '../../ui';
import { decorationsOf, useDecorationVersion, useShownDirs, useTreeNotes } from './decorations';
import {
  baseName,
  clearSelection,
  collapseAll,
  compileFilter,
  filterHighlight,
  filterSearchKey,
  getLastAutoRevealed,
  getScrollMemory,
  navRows,
  parentOf,
  poll,
  polledDirs,
  followDirs,
  refresh,
  revealVisiblePath,
  rowIds,
  select,
  selectAllRows,
  setClipboard,
  setEdit,
  setExpanded,
  setFilter,
  setFilterRegex,
  setFollow,
  setHidden,
  setLastAutoRevealed,
  setScrollMemory,
  setSelection,
  showRoot,
  shownDirs,
  shownError,
  treeRows,
  useReveal,
  useTree,
  within,
  type Row,
  type TreeState,
} from './tree';
import {
  attachFollowedDir,
  copyInto,
  create,
  dirOf,
  dropFiles,
  loadRevealable,
  menuFor,
  moveInto,
  openFiles,
  openPath,
  panelMenu,
  paste,
  pasteFiles,
  quickLook,
  remove,
  rename,
  trash,
} from './ops';
import { hasClipboardFiles } from './upload';
import { canDownload } from '../../download';
import { downloadUrl } from '../../lib/files';
import { isPushed, onPushChange } from './gone';
import { startPolling } from './poller';
import { selectionCounts, selectionText, showProperties } from './properties';
import { EDITOR_VIEW, FILES_PLUGIN } from './view';
import './files.css';

/** How often the shown directories are checked for changes. */
export const POLL_MS = 2000;
/** Clipboard marker written on in-app copy/cut so an earlier OS file copy
 * does not shadow a more recent in-app copy/cut on paste. */
const CLIP_TYPE = `application/x-${APP_SLUG}-clipboard`;

/** The DownloadURL of rows dragged out of the page ("type:name:url", as
 * Chromium takes it): one file as itself, anything else as the zip the
 * hub makes, named as the hub names it. */
export function dragOutUrl(m: string, paths: string[], isDir: (p: string) => boolean): string | undefined {
  if (!paths.length) return undefined;
  let name: string;
  if (paths.length === 1) name = baseName(paths[0]) + (isDir(paths[0]) ? '.zip' : '');
  else {
    let dir = parentOf(paths[0]);
    for (const p of paths) while (dir !== '/' && !p.startsWith(dir + '/')) dir = parentOf(dir);
    name = dir === '/' ? 'download.zip' : baseName(dir) + '.zip';
  }
  // A colon would end the name early.
  return `application/octet-stream:${name.replace(/:/g, '_')}:${location.origin}${downloadUrl(m, paths)}`;
}

/** The directory the tree follows: the focused terminal's (a VS Code
 * pane's folder), the workspace's without a focused pane; undefined while
 * another pane (a preview, an editor) has the focus, which keeps the tree
 * where it is in that workspace (another workspace or machine takes
 * recentDirectory instead). */
export function followedDir(): string | undefined {
  const c = current();
  if (!c) return undefined;
  const leaf = c.tab && c.focused ? L.leafOf(c.tab.root, c.focused) : null;
  if (!leaf) return c.ws?.cwd || undefined;
  if (L.isTerminalLeaf(leaf) || L.isCodeLeaf(leaf)) return paneDirectory(c.m, leaf) ?? (c.ws?.cwd || undefined);
  return undefined;
}

/** The directory of the terminal or VS Code pane of the workspace shown
 * that had the focus last (the focus history, paneHistory.ts), for a
 * panel drawn while a pane without one has the focus: a panel opened as a
 * pane, in a tab of its own, follows the pane the user was in. */
export function recentDirectory(): string | undefined {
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
}

attachFollowedDir(followedDir, recentDirectory);

/** The workspace shown (its id), of the machine shown. */
const shownWorkspace = (): string | undefined => current()?.ws?.id;

/** Where the tree is rooted for machine m and workspace ws, from where it
 * is (st) and the directory followed. In the workspace the root was taken
 * for, it follows the focused terminal or VS Code pane and stays where it
 * is while another pane has the focus; another workspace or machine takes
 * the directory of its terminal or VS Code pane focused last
 * (recentDirectory), else its own, so the tree never shows another
 * workspace's or machine's directory. Without following, the root stays
 * where the user put it on its machine, and another machine starts at its
 * workspace's directory (recentDirectory). */
export function rootFor(
  st: Pick<TreeState, 'm' | 'ws' | 'root' | 'follow'>,
  m: string,
  ws: string | undefined,
  followed: string | undefined,
  home: string | undefined,
): string {
  const sameMachine = st.m === m;
  const samePlace = sameMachine && st.ws === ws;
  const here = st.follow ? (followed ?? (samePlace ? st.root : undefined)) : sameMachine ? st.root : undefined;
  return here ?? recentDirectory() ?? home ?? '/';
}

export function FilesPanel() {
  const m = useStore((s) => s.machineId);
  const home = useStore((s) => (s.machineId ? s.machines[s.machineId]?.info?.home : undefined));
  const machineStatus = useStore((s) => (s.machineId ? s.machines[s.machineId]?.status : undefined));
  const viewOnly = useStore((s) => s.viewOnly);
  const layout = useTerms((s) => (m ? s.machines[m]?.layout : undefined));
  // Both stores: the focused pane is in the layout, the shown machine in the UI's.
  const paneDir = useTerms(followedDir);
  const paneDir2 = useStore(followedDir);
  const followed = paneDir ?? paneDir2;
  const ws1 = useTerms(shownWorkspace);
  const ws2 = useStore(shownWorkspace);
  const ws = ws1 ?? ws2;
  const s = useTree();
  const revealTick = useReveal((r) => r.seq);
  const revealTarget = useReveal((r) => r.path);
  useDecorationVersion((d) => d.v);
  const treeNotes = useTreeNotes((n) => n.notes);
  const treeRef = useRef<HTMLDivElement>(null);
  const [drop, setDrop] = useState<string>();
  // Rows are --h-row high, which scales with the UI font size.
  const ROW_HEIGHT = useSize('row');
  const view = useScrollView(0, ROW_HEIGHT);
  const typeahead = useMemo(() => new TypeAhead(), []);

  // The active editor file in the currently shown workspace/tab, if any.
  const activeEditor = useMemo(() => {
    if (!m || !layout) return undefined;
    const selectedWs = L.selectedWorkspace(layout);
    const tab = selectedWs?.tabs[selectedWs.selected];
    if (!tab?.focused) return undefined;
    const leaf = L.leafOf(tab.root, tab.focused);
    if (!leaf || !L.isPluginLeaf(leaf) || leaf.view.plugin !== FILES_PLUGIN || leaf.view.kind !== EDITOR_VIEW) return undefined;
    const path = typeof leaf.view.path === 'string' ? leaf.view.path : '';
    return path ? { pane: tab.focused, path } : undefined;
  }, [m, layout]);

  // The directories shown, for decoration providers.
  const shownKey = s.m === m && s.root ? shownDirs(s).sort().join('\n') : '';
  useEffect(() => {
    useShownDirs.setState({ m: shownKey ? m : undefined, dirs: shownKey ? shownKey.split('\n') : [] });
  }, [m, shownKey]);
  useEffect(() => () => useShownDirs.setState({ m: undefined, dirs: [] }), []);

  // The root (rootFor), taken before the panel is painted: another
  // machine's tree is never drawn, nor asked about, under this one's.
  useLayoutEffect(() => {
    if (m) showRoot(m, rootFor(useTree.getState(), m, ws, followed, home), ws);
  }, [m, ws, followed, s.follow, home]);

  // Auto-reveal and highlight the active editor file when it changes (while
  // staying within the current root, without changing the user's root).
  useEffect(() => {
    if (!activeEditor) {
      setLastAutoRevealed(undefined);
      return;
    }
    if (!m || s.m !== m || !s.root) return;
    if (!within(activeEditor.path, s.root) || activeEditor.path === s.root) {
      setLastAutoRevealed(undefined);
      return;
    }
    const key = `${m}\u0000${s.root}\u0000${activeEditor.pane}\u0000${activeEditor.path}`;
    if (key === getLastAutoRevealed()) return;
    setLastAutoRevealed(key);
    revealVisiblePath(activeEditor.path);
  }, [m, s.m, s.root, activeEditor]);

  // While the panel is shown and the page visible, check only directories not
  // yet push-watched by the hub (or awaiting their first mtime), one poll at a
  // time. Stop the 2s timer completely once every shown directory is pushed.
  useEffect(() => {
    let stopPoll: (() => void) | undefined;
    const sync = () => {
      const st = useTree.getState();
      const tm = st.m;
      const need = !!tm && polledDirs(st).some((p) => !(p in st.mtimes) || !isPushed(tm, p));
      if (need && !stopPoll) stopPoll = startPolling(POLL_MS, poll);
      else if (!need && stopPoll) {
        stopPoll();
        stopPoll = undefined;
      }
    };
    const offTree = useTree.subscribe(sync);
    const offPush = onPushChange(sync);
    sync();
    return () => {
      offTree();
      offPush();
      stopPoll?.();
      stopPoll = undefined;
    };
  }, []);
  // The hub's watches of the shown directories tell their changes sooner,
  // and spare their polls (tree.ts followDirs).
  useEffect(() => followDirs(), []);
  const prevMachine = useRef({ m, status: machineStatus });
  useEffect(() => {
    const prev = prevMachine.current;
    prevMachine.current = { m, status: machineStatus };
    if (m && prev.m === m && prev.status !== 'ready' && machineStatus === 'ready') refresh();
  }, [m, machineStatus]);
  // Whether its menus offer Reveal in Finder.
  useEffect(() => loadRevealable(m ?? undefined), [m]);

  const rows = useMemo(
    () => treeRows(s),
    [s.m, s.root, s.dirs, s.expanded, s.hidden, s.filter, s.filterRegex, s.filterSearch, s.edit, s.exclude, s.sort],
  );
  const kinds = useMemo(() => new Map(rows.map((r) => [r.path, r.dir])), [rows]);
  const isDir = (p: string) => kinds.get(p) ?? p === s.root;

  // Scroll position memory across unmounts and tab/root switches. The
  // tree's scroll events record where the user has it, for the root they
  // show; nothing reads the position after the tree shows another root,
  // where the browser has clamped it to the new rows' height already. A
  // root's remembered position is restored once its rows reach it (or are
  // all listed).
  const pendingScroll = useRef<number | undefined>(undefined);
  /** Where the tree was scrolled as last seen: put there by a restore,
   * found there under a root just shown, or recorded from a scroll event.
   * A scroll event that finds it still there is the browser's (its clamp
   * to a shorter root's rows, a restore), not the user's, and records
   * nothing. */
  const lastScroll = useRef(0);
  const pendingReveal = useRef<string | undefined>(undefined);
  const prevCursor = useRef<string | undefined>(s.cursor);
  const prevRevealSeq = useRef(revealTick);

  /** Whether the rows reach top: the tree can be scrolled to it. */
  const reaches = (el: HTMLElement, top: number) => top === 0 || rows.length * ROW_HEIGHT - el.clientHeight >= top;
  /** Scrolls the tree to the remembered position, pending no more. */
  const restoreScroll = (el: HTMLElement, top: number) => {
    el.scrollTop = top;
    lastScroll.current = el.scrollTop;
    pendingScroll.current = undefined;
  };

  useLayoutEffect(() => {
    if (!m || s.m !== m || !s.root) return;
    const saved = getScrollMemory(m, s.root);
    pendingScroll.current = saved;
    prevCursor.current = useTree.getState().cursor;
    const el = treeRef.current;
    if (!el) return;
    // Where the browser left it under this root's rows.
    lastScroll.current = el.scrollTop;
    if (reaches(el, saved)) {
      restoreScroll(el, saved);
      view.ref(el);
    }
    // Only run on (m, root) identity changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [m, s.m, s.root]);

  useLayoutEffect(() => {
    const saved = pendingScroll.current;
    const el = treeRef.current;
    if (saved === undefined || !el) return;
    const st = useTree.getState();
    const listed = shownDirs(st).every((d) => !st.dirs[d]?.loading && (d === st.root || !!st.dirs[d]));
    if (!reaches(el, saved) && !listed) return;
    restoreScroll(el, saved);
    view.ref(el);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, ROW_HEIGHT, view.ref]);

  const setTreeEl = useCallback(
    (el: HTMLDivElement | null) => {
      // A tree element comes with the panel or with another (m, root),
      // whose layout effect above restores its scroll position.
      treeRef.current = el;
      view.ref(el);
    },
    [view.ref],
  );

  // Keep the cursor's row (or an explicitly/auto-revealed row) in view.
  useEffect(() => {
    if (revealTick !== prevRevealSeq.current) {
      prevRevealSeq.current = revealTick;
      pendingReveal.current = revealTarget;
      prevCursor.current = s.cursor;
    } else if (s.cursor !== prevCursor.current) {
      prevCursor.current = s.cursor;
      pendingReveal.current = s.cursor;
    }
    const el = treeRef.current;
    const target = pendingReveal.current;
    if (!el || !target || !el.clientHeight) return;
    const i = rows.findIndex((r) => r.path === target);
    if (i >= 0) {
      el.scrollTop = revealTop(el.scrollTop, el.clientHeight, i * ROW_HEIGHT, (i + 1) * ROW_HEIGHT);
      pendingReveal.current = undefined;
    }
  }, [s.cursor, revealTick, revealTarget, rows, ROW_HEIGHT]);

  // ---- a band dragged from the tree's empty space selects the rows it
  // covers; the rows themselves are dragged (moved, copied, dropped into a
  // terminal). Rows out of view have no elements: the band is measured
  // against the rows' heights. ----
  const bandBase = useRef<Selection>({ selection: [] });
  const marquee = useMarquee({
    scroller: treeRef,
    rowSelector: '.tree-row',
    rowsIn: (top, bottom) =>
      rows
        .slice(Math.max(0, Math.floor(top / ROW_HEIGHT)), Math.max(0, Math.ceil(bottom / ROW_HEIGHT)))
        .filter((r) => !r.creating)
        .map((r) => r.path),
    onStart: () => {
      const st = useTree.getState();
      bandBase.current = { selection: st.selection, cursor: st.cursor, anchor: st.anchor };
      treeRef.current?.focus();
    },
    onBand: (ids, additive) => setSelection(selectBand(bandBase.current, ids, additive)),
    onCancel: () => setSelection(bandBase.current),
  });

  if (!m || !s.root || s.m !== m) return <EmptyState>{t('files.noMachine')}</EmptyState>;
  const root = s.root;
  const rootDir = s.dirs[root];
  const rootError = shownError(rootDir);

  const targets = (path?: string): string[] => {
    if (!path) return [];
    const sel = useTree.getState().selection;
    return sel.includes(path) ? [path, ...sel.filter((p) => p !== path)] : [path];
  };

  const onKey = (ev: React.KeyboardEvent) => {
    if (ev.target !== ev.currentTarget) return;
    const st = useTree.getState();
    const cur = st.cursor;
    const row = rows.find((r) => r.path === cur);
    const mod = isMac ? ev.metaKey : ev.ctrlKey;
    const handled = () => {
      ev.preventDefault();
      ev.stopPropagation();
    };
    // Arrows, pages, Home, End, ← → on folders, ⌘/Ctrl+A, type-ahead.
    const height = view.height || treeRef.current?.clientHeight;
    const page = height ? Math.floor(height / ROW_HEIGHT) - 1 : undefined;
    const nav = navigationKey(ev, navRows(rows), cur, { page, multi: true, typeahead });
    if (nav) {
      handled();
      if (nav.kind === 'move') select(nav.to, nav.extend ? 'range' : 'only', rows);
      else if (nav.kind === 'expand' || nav.kind === 'collapse') setExpanded(nav.id, nav.kind === 'expand');
      else if (nav.kind === 'selectAll') selectAllRows(rows);
      return;
    }
    const plain = !ev.metaKey && !ev.ctrlKey && !ev.altKey && !ev.shiftKey;
    const openKey =
      (!isMac && plain && ev.key === 'Enter') ||
      (isMac && ev.metaKey && !ev.ctrlKey && !ev.altKey && !ev.shiftKey && (ev.key.toLowerCase() === 'o' || ev.key === 'ArrowDown'));
    switch (true) {
      case isRenameKey(ev): {
        handled();
        if (!viewOnly && row) setEdit({ kind: 'rename', path: row.path });
        return;
      }
      case openKey: {
        handled();
        // On a selection of several, its files open; else the cursor's row.
        const files = st.selection.filter((p) => kinds.get(p) === false);
        if (row && st.selection.length > 1 && st.selection.includes(row.path)) void openFiles(m, files);
        else if (row) void openPath(m, row.path, row.dir);
        return;
      }
      // Ctrl+Space adds the keyboard's row to the selection or takes it out.
      case isToggleKey(ev):
        handled();
        if (row) select(row.path, 'toggle', rows);
        return;
      case ev.key === ' ':
        handled();
        if (row && !row.dir) void quickLook(m, row.path, treeRef.current);
        return;
      // Escape undoes one thing at a time: what was copied or cut, then
      // the filter, then the selection.
      case ev.key === 'Escape':
        if (st.clipboard) setClipboard(undefined);
        else if (st.filter) setFilter('');
        else if (st.selection.length) clearSelection();
        else return;
        return handled();
    }
    if (viewOnly) return;
    // Only rows shown: a selection the tree does not show is not acted on.
    const sel = (st.selection.length ? st.selection : cur ? [cur] : []).filter((p) => kinds.has(p));
    if (isDeleteKey(ev) && sel.length) {
      handled();
      if (ev.shiftKey) void remove(m, sel);
      else void trash(m, sel);
    } else if (mod && !ev.shiftKey && !ev.altKey && (ev.key === 'c' || ev.key === 'x') && sel.length) {
      // Do not preventDefault: let native copy/cut fire onCopy/onCut to update
      // the system clipboard marker.
      setClipboard({ m, paths: sel, cut: ev.key === 'x' });
    }
  };

  const onCopyCut = (ev: React.ClipboardEvent<HTMLDivElement>, cut: boolean) => {
    if (useStore.getState().viewOnly) return;
    if (ev.target instanceof HTMLElement && ev.target.closest('input, textarea, [contenteditable]')) return;
    const st = useTree.getState();
    const cur = st.cursor;
    const sel = (st.selection.length ? st.selection : cur ? [cur] : []).filter((p) => kinds.has(p));
    if (!sel.length) return;
    ev.preventDefault();
    ev.stopPropagation();
    setClipboard({ m, paths: sel, cut });
    ev.clipboardData?.setData(CLIP_TYPE, JSON.stringify({ m, paths: sel, cut }));
  };

  const onPaste = (ev: React.ClipboardEvent<HTMLDivElement>) => {
    if (useStore.getState().viewOnly) return;
    if (ev.target instanceof HTMLElement && ev.target.closest('input, textarea, [contenteditable]')) return;
    const st = useTree.getState();
    const cur = st.cursor;
    const row = cur ? rows.find((r) => r.path === cur) : undefined;
    const dir = row ? dirOf(row.path, row.dir) : root;
    const dt = ev.clipboardData;
    const hasInAppMarker = !!dt?.types && Array.from(dt.types).includes(CLIP_TYPE);
    if (hasInAppMarker && st.clipboard?.m === m) {
      ev.preventDefault();
      ev.stopPropagation();
      void paste(m, dir);
      return;
    }
    if (hasClipboardFiles(dt)) {
      ev.preventDefault();
      ev.stopPropagation();
      void pasteFiles(m, dir, dt);
      return;
    }
    if (st.clipboard?.m === m) {
      ev.preventDefault();
      ev.stopPropagation();
      void paste(m, dir);
    }
  };

  const onRowClick = (ev: React.MouseEvent, row: Row) => {
    treeRef.current?.focus();
    const how = clickSelection(ev);
    if (how !== 'only') return select(row.path, how === 'range' && clickAdds(ev) ? 'addRange' : how, rows);
    select(row.path);
    if (row.dir) setExpanded(row.path, !row.expanded);
    // A click shows the file in the preview editor; a double click keeps it
    // open (onDoubleClick), in the same pane.
    else void quickLook(m, row.path, treeRef.current);
  };

  // ---- drags ----
  const dropDir = (row?: Row) => (row ? dirOf(row.path, row.dir) : root);
  const onDragStart = (ev: React.DragEvent, row: Row) => {
    const paths = targets(row.path);
    const out = canDownload(m) ? dragOutUrl(m, paths, isDir) : undefined;
    if (viewOnly && !out) return ev.preventDefault();
    // Rows move or copy inside the tree, and their paths go into a
    // terminal or chat of the machine they are dropped on (drop.ts);
    // dropped on the computer (where the browser takes DownloadURL:
    // Chromium's), they download.
    if (!viewOnly) startPathsDrag(ev.dataTransfer, { m, paths, dirs: paths.filter(isDir) });
    if (out) ev.dataTransfer.setData('DownloadURL', out);
    ev.dataTransfer.effectAllowed = viewOnly ? 'copy' : 'copyMove';
  };
  const accepts = (dt: DataTransfer) => !viewOnly && (carriesPaths(dt) || carriesFiles(dt));
  const onDragOver = (ev: React.DragEvent, row?: Row) => {
    if (!accepts(ev.dataTransfer)) return;
    ev.preventDefault();
    ev.stopPropagation();
    const internal = carriesPaths(ev.dataTransfer);
    ev.dataTransfer.dropEffect = internal && !ev.altKey ? 'move' : 'copy';
    setDrop(dropDir(row));
  };
  const onDrop = (ev: React.DragEvent, row?: Row) => {
    if (!accepts(ev.dataTransfer)) return;
    ev.preventDefault();
    ev.stopPropagation();
    setDrop(undefined);
    const dir = dropDir(row);
    const raw = ev.dataTransfer.getData(PATHS_TYPE);
    if (raw) {
      try {
        const d = JSON.parse(raw) as { m: string; paths: string[] };
        if (d.m !== m) return;
        if (ev.altKey) void copyInto(m, d.paths, dir);
        else void moveInto(m, d.paths, dir);
      } catch {
        /* not ours */
      }
      return;
    }
    void dropFiles(m, dir, ev.dataTransfer.items);
  };

  // ---- rows, windowed: only those in view are drawn (all of them
  // until the tree is measured) ----
  const [first, last] = visibleRange(rows.length, ROW_HEIGHT, view.top, view.height || rows.length * ROW_HEIGHT);
  const decorations = new Map<string, ReturnType<typeof decorationsOf>>();
  const decorationOf = (row: Row) => {
    const dir = parentOf(row.path);
    if (!decorations.has(dir)) decorations.set(dir, decorationsOf(m, dir));
    return decorations.get(dir)![row.name];
  };
  const selected = new Set(s.selection);
  const compiledFilter = compileFilter(s.filter, s.filterRegex);
  const activeSearchKey = compiledFilter.active ? filterSearchKey(s) : '';
  const activeSearch = compiledFilter.active && s.filterSearch?.key === activeSearchKey ? s.filterSearch : undefined;
  const filterError = compiledFilter.error
    ? t('files.error.bad_regex')
    : activeSearch?.errorCode === 'bad_regex'
      ? t('files.error.bad_regex')
      : activeSearch?.error;
  const filterLoading = !!activeSearch?.loading;
  const filterTruncated = !filterError && !filterLoading && !!activeSearch?.truncated && (activeSearch?.matches?.length ?? 0) > 0;
  // The filter's text or regular expression in each name, marked.
  const matched = (name: string): Array<[number, number]> | undefined => filterHighlight(name, s.filter, s.filterRegex);
  const cut = new Set(s.clipboard?.cut && s.clipboard.m === m ? s.clipboard.paths : []);
  // The rows selected, counted under the tree once there are several.
  const shownSelection = s.selection.filter((p) => kinds.has(p));

  const drawRow = (row: Row, index: number) => {
    const style = { top: index * ROW_HEIGHT, height: ROW_HEIGHT };
    if (row.creating) {
      return (
        <TreeRow
          key={`new:${row.path}`}
          className="files-row editing"
          style={style}
          role="none"
          depth={row.depth}
          expanded={undefined}
          icon={<FileIcon name="" kind={row.creating === 'folder' ? 'dir' : 'file'} />}
          label=""
          editor={
            <InlineRename
              value=""
              className="files-edit"
              onDone={(name) => {
                setEdit(undefined);
                treeRef.current?.focus();
                if (name) void create(m, row.path, name, row.creating!);
              }}
            />
          }
        />
      );
    }
    const deco = decorationOf(row);
    const renaming = s.edit?.kind === 'rename' && s.edit.path === row.path;
    const isActive = activeEditor?.path === row.path;
    return (
      <TreeRow
        key={row.path}
        className={isActive ? 'files-row active' : 'files-row'}
        style={style}
        depth={row.depth}
        expanded={row.dir ? row.expanded : undefined}
        icon={<FileIcon name={row.name} kind={row.dir ? 'dir' : 'file'} open={row.dir && row.expanded} link={row.link} />}
        label={row.name}
        highlight={matched(row.name)}
        decoration={deco}
        selected={selected.has(row.path)}
        cursor={s.cursor === row.path}
        dropTarget={drop === row.path && row.dir}
        dimmed={cut.has(row.path)}
        data-path={row.path}
        data-active={isActive ? 'true' : undefined}
        title={deco?.tooltip ? `${row.path}\n${deco.tooltip}` : row.path}
        draggable={!renaming && (!viewOnly || canDownload(m))}
        onClick={(ev) => onRowClick(ev, row)}
        onDoubleClick={() => {
          if (!row.dir) void openPath(m, row.path, false);
        }}
        onContextMenu={(ev) => {
          if (!useTree.getState().selection.includes(row.path)) select(row.path);
          openMenu(ev, menuFor(m, targets(row.path), isDir, treeRef.current));
        }}
        onDragStart={(ev) => onDragStart(ev, row)}
        onDragEnd={endPathsDrag}
        onDragOver={(ev) => onDragOver(ev, row)}
        onDrop={(ev) => onDrop(ev, row)}
        editor={
          renaming ? (
            <InlineRename
              value={row.name}
              className="files-edit"
              // A file's name without its extension, as Finder and VS Code.
              select={row.dir ? 'all' : 'stem'}
              onDone={(name) => {
                setEdit(undefined);
                treeRef.current?.focus();
                if (name) void rename(m, row.path, name);
              }}
            />
          ) : undefined
        }
      />
    );
  };

  return (
    <div className="files-panel">
      <PanelActions>
        {!viewOnly && (
          <>
            <button
              className="icon"
              title={t('files.newFile')}
              aria-label={t('files.newFile')}
              onClick={() => setEdit({ kind: 'file', path: newDir() })}
            >
              <FilePlus />
            </button>
            <button
              className="icon"
              title={t('files.newFolder')}
              aria-label={t('files.newFolder')}
              onClick={() => setEdit({ kind: 'folder', path: newDir() })}
            >
              <FolderPlus />
            </button>
          </>
        )}
        <button className="icon" title={t('files.refresh')} aria-label={t('files.refresh')} onClick={refresh}>
          <RefreshCw />
        </button>
        <button className="icon" title={t('files.collapseAll')} aria-label={t('files.collapseAll')} onClick={collapseAll}>
          <ChevronsDownUp />
        </button>
        <button
          className={`icon ${s.hidden ? 'on' : ''}`}
          title={t(s.hidden ? 'files.hideHidden' : 'files.showHidden')}
          aria-label={t('files.showHidden')}
          aria-pressed={s.hidden}
          onClick={() => setHidden(!s.hidden)}
        >
          {s.hidden ? <Eye /> : <EyeOff />}
        </button>
        <button
          className={`icon ${s.follow ? 'on' : ''}`}
          title={t('files.follow')}
          aria-label={t('files.follow')}
          aria-pressed={s.follow}
          onClick={() => setFollow(!s.follow)}
        >
          <LocateFixed />
        </button>
        <button
          className="icon"
          title={t('files.more')}
          aria-label={t('files.more')}
          aria-haspopup="menu"
          onClick={(ev) => {
            const r = ev.currentTarget.getBoundingClientRect();
            openMenu({ clientX: r.left, clientY: r.bottom, preventDefault: () => {}, stopPropagation: () => {} }, panelMenu(m, isDir));
          }}
        >
          <Ellipsis />
        </button>
      </PanelActions>
      <div className="files-crumbs-row">
        <PathBar
          className="files-crumbs"
          path={root}
          home={home}
          label={t('files.breadcrumb')}
          onGo={(p) => {
            setFollow(false);
            showRoot(m, p);
          }}
          crumb={(p) => ({
            onDragOver: (ev) => onDragOver(ev, { path: p, name: baseName(p), depth: 0, dir: true, expanded: false }),
            onDrop: (ev) => onDrop(ev, { path: p, name: baseName(p), depth: 0, dir: true, expanded: false }),
          })}
        />
      </div>
      <div className={`files-filter-field${filterError ? ' error' : ''}`}>
        <input
          className="files-filter"
          type="search"
          placeholder={t('files.filter')}
          aria-label={t('files.filter')}
          aria-invalid={!!filterError || undefined}
          value={s.filter}
          spellCheck={false}
          onChange={(e) => setFilter(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setFilter('');
            else if (e.key === 'ArrowDown' || e.key === 'Enter') {
              e.preventDefault();
              treeRef.current?.focus();
              const st = useTree.getState();
              if (!st.cursor || !rows.some((r) => r.path === st.cursor)) {
                const p = stepId(rowIds(rows), undefined, 1);
                if (p) select(p);
              }
            }
          }}
        />
        <button
          type="button"
          className={`icon files-filter-regex ${s.filterRegex ? 'on' : ''}`}
          title={t('files.regex')}
          aria-label={t('files.regex')}
          aria-pressed={s.filterRegex}
          onClick={() => setFilterRegex(!s.filterRegex)}
        >
          <Regex />
        </button>
      </div>
      <div
        ref={setTreeEl}
        className={`tree files-tree ${drop === root ? 'drop' : ''}`}
        role="tree"
        tabIndex={0}
        aria-label={t('files.title')}
        aria-multiselectable
        onKeyDown={onKey}
        onCopy={(ev) => onCopyCut(ev, false)}
        onCut={(ev) => onCopyCut(ev, true)}
        onPaste={onPaste}
        onPointerDown={marquee.onPointerDown}
        // A plain click on the tree's empty space selects nothing.
        onClick={(ev) => {
          if (clickSelection(ev) === 'only' && !(ev.target as HTMLElement).closest('.tree-row, button, input, a')) clearSelection();
        }}
        onScroll={(e) => {
          const top = e.currentTarget.scrollTop;
          if (top !== lastScroll.current) {
            lastScroll.current = top;
            pendingScroll.current = undefined;
            setScrollMemory(m, root, top);
          }
          view.onScroll(e);
        }}
        onContextMenu={(ev) => {
          if (ev.defaultPrevented) return;
          openMenu(ev, menuFor(m, [], isDir, treeRef.current));
        }}
        onDragOver={(ev) => onDragOver(ev)}
        onDragLeave={(ev) => {
          if (!ev.currentTarget.contains(ev.relatedTarget as Node | null)) setDrop(undefined);
        }}
        onDrop={(ev) => onDrop(ev)}
      >
        <div className="files-rows" style={{ height: rows.length * ROW_HEIGHT }}>
          {rows.slice(first, last).map((r, i) => drawRow(r, first + i))}
          <Marquee rect={marquee.rect} />
        </div>
        {rootError && <ErrorState onRetry={refresh}>{rootError}</ErrorState>}
        {filterError && <ErrorState>{filterError}</ErrorState>}
        {!filterError && filterLoading && !rows.length && <LoadingState>{t('files.searching')}</LoadingState>}
        {!filterError && !filterLoading && !rows.length && (compiledFilter.active || rootDir?.entries) && (
          <EmptyState>{t(compiledFilter.active ? 'files.noMatch' : 'files.emptyDir')}</EmptyState>
        )}
        {filterTruncated && (
          <div className="files-note muted small">{t('files.filterTruncated', { n: activeSearch!.matches!.length })}</div>
        )}
        {Object.entries(treeNotes).map(([id, note]) => (
          <div key={id} className="files-note muted small">
            {note}
          </div>
        ))}
      </div>
      {shownSelection.length > 1 && (
        <div className="files-status small muted" role="status">
          <span className="files-status-text ellipsis">{selectionText(selectionCounts(shownSelection, kinds))}</span>
          <button
            className="icon"
            title={t('files.properties')}
            aria-label={t('files.properties')}
            onClick={() => void showProperties(m, shownSelection, isDir)}
          >
            <Info />
          </button>
        </div>
      )}
    </div>
  );

  /** Where the toolbar's new file or folder goes: the selected directory,
   * the selected file's, else the root. */
  function newDir(): string {
    const cur = useTree.getState().cursor;
    return cur && kinds.has(cur) ? dirOf(cur, isDir(cur)) : root;
  }
}
