// The file explorer's panel: a tree of a machine's files rooted at the
// focused terminal's directory (or a directory chosen in the crumbs of its
// header's scope row), as VS Code's explorer is: expand and collapse, a
// filter, hidden files on or off, the keyboard (arrows, Enter, Space, F2,
// Delete), a context menu (a row's, and the empty space's with the panel's
// view), drags that move files (another machine's are copied over) and
// drops from the computer that upload them, with the kit's line of what a
// drop does, a selection mode, and under it how many rows are selected. A click
// shows a file in Quick Look, a double click (or Enter) opens it in the
// editor pane. Its tree is its own, not the kit's Tree: rows are dragged
// and dropped on, Space is Quick Look and the selection lives in the tree's
// store (docs/features/28-file-explorer.md). Each explorer (the sidebar's,
// each pane's: its PanelInstance) has a tree of its own (tree.ts treeOf),
// and runs what it does in it (inTree): two explorers show two machines.

import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronsDownUp, Download, Eye, EyeOff, FileText, FolderPlus, Info, LocateFixed, RefreshCw, Regex, Trash2 } from 'lucide-react';
import { current, paneDirectory } from '../../actions';
import { recentSpots } from '../../paneHistory';
import { useStore } from '../../state/store';
import { useTerms } from '../../state/terms';
import { PanelInstance, usePanelScope } from '../../state/panelScope';
import * as L from '../../term/layout';
import { openMenu } from '../../contextMenu';
import { InlineRename } from '../../ui/InlineRename';
import { pathRef } from '../../objects';
import { hideDropHint, offerFits, resolveVerdict, showDropHint } from '../../ui/DropTarget';
import { clipboardObjects, dragOffer, droppedObjects, endObjectDrag, pathRefs, startObjectDrag } from '../../ui/objectTransfer';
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
import { MachineScope } from '../../components/MachineScope';
import {
  EmptyState,
  ErrorState,
  IconButton,
  LoadingState,
  PlaceholderRows,
  SelectionBar,
  Tooltip,
  usePanelHeader,
  useSelectionMode,
  type ActionBarItem,
  type DisabledReason,
} from '../../ui';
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
  followDirs,
  inTree,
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
  lastRoot,
  shownDirs,
  shownError,
  treeOf,
  treeRows,
  useUsedExplorer,
  within,
  type Row,
  type TreeState,
} from './tree';
import {
  attachFollowedDir,
  clip,
  CLIP_TYPE,
  copyAcross,
  copyInto,
  create,
  dirOf,
  dropFiles,
  explorerDropVerdict,
  loadRevealable,
  menuFor,
  moveInto,
  openFiles,
  openPath,
  panelMenu,
  paste,
  pasteFiles,
  pasteObjects,
  quickLook,
  remove,
  rename,
  trash,
} from './ops';
import { hasClipboardFiles } from './upload';
import { canDownload, startDownload } from '../../download';
import { downloadUrl } from '../../lib/files';
import { selectionCounts, selectionText, showProperties } from './properties';
import { EDITOR_VIEW, FILES_PLUGIN } from './view';
import './files.css';

/** How often the shown directories are checked for changes. */
export const POLL_MS = 2000;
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
 * where the user put it on its machine, also after another machine and a
 * reload (lastRoot), and a machine never shown starts at its workspace's
 * directory (recentDirectory). */
export function rootFor(
  st: Pick<TreeState, 'm' | 'ws' | 'root' | 'follow'>,
  m: string,
  ws: string | undefined,
  followed: string | undefined,
  home: string | undefined,
): string {
  const sameMachine = st.m === m;
  const samePlace = sameMachine && st.ws === ws;
  const here = st.follow ? (followed ?? (samePlace ? st.root : undefined)) : sameMachine ? st.root : lastRoot(m);
  return here ?? recentDirectory() ?? home ?? '/';
}

export function FilesPanel() {
  // The machine shown: the pane's (the one the sidebar shows), or the one
  // pinned in the header's scope row. Only the machine shown has the panes
  // the tree follows.
  const scope = usePanelScope('files');
  const m = scope.m ?? null;
  const shownMachine = useStore((s) => s.machineId);
  const here = !!m && m === shownMachine;
  const home = useStore((s) => (m ? s.machines[m]?.info?.home : undefined));
  const machineStatus = useStore((s) => (m ? s.machines[m]?.status : undefined));
  const viewOnly = useStore((s) => s.viewOnly);
  const layout = useTerms((s) => (m ? s.machines[m]?.layout : undefined));
  // Both stores: the focused pane is in the layout, the shown machine in the UI's.
  const paneDir = useTerms(followedDir);
  const paneDir2 = useStore(followedDir);
  const followed = here ? (paneDir ?? paneDir2) : undefined;
  const ws1 = useTerms(shownWorkspace);
  const ws2 = useStore(shownWorkspace);
  const ws = here ? (ws1 ?? ws2) : undefined;
  // This explorer's tree, and what it does run in it.
  const instance = useContext(PanelInstance);
  const tree = useMemo(() => treeOf(instance), [instance]);
  const T = useCallback(<R,>(fn: () => R): R => inTree(tree, fn), [tree]);
  const s = tree.store();
  const revealTick = tree.reveal((r) => r.seq);
  const revealTarget = tree.reveal((r) => r.path);
  // The explorer used last is the one the decorations' providers follow
  // (useShownDirs): one machine's folders at a time.
  const used = useUsedExplorer((u) => u.id === instance);
  useEffect(() => {
    const u = useUsedExplorer.getState();
    if (!u.id || !u.mounted.includes(u.id)) useUsedExplorer.setState({ id: instance });
    useUsedExplorer.setState((x) => ({ mounted: [...x.mounted, instance] }));
    return () =>
      useUsedExplorer.setState((x) => {
        const i = x.mounted.indexOf(instance);
        const mounted = i < 0 ? x.mounted : [...x.mounted.slice(0, i), ...x.mounted.slice(i + 1)];
        return { mounted, id: x.id === instance && !mounted.includes(instance) ? mounted[mounted.length - 1] : x.id };
      });
  }, [instance]);
  const use = () => {
    if (useUsedExplorer.getState().id !== instance) useUsedExplorer.setState({ id: instance });
  };
  useDecorationVersion((d) => d.v);
  const treeNotes = useTreeNotes((n) => n.notes);
  const treeRef = useRef<HTMLDivElement>(null);
  const [drop, setDrop] = useState<string>();
  // Rows are --h-row high, which scales with the UI font size.
  const ROW_HEIGHT = useSize('row');
  const view = useScrollView(0, ROW_HEIGHT);
  const typeahead = useMemo(() => new TypeAhead(), []);
  // The selection mode (the header's Select): a click checks a row and
  // opens nothing.
  const mode = useSelectionMode();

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

  // The directories shown, for decoration providers: the explorer used last's.
  const shownKey = s.m === m && s.root ? shownDirs(s).sort().join('\n') : '';
  useEffect(() => {
    if (used) useShownDirs.setState({ m: shownKey && m ? m : undefined, dirs: shownKey ? shownKey.split('\n') : [] });
  }, [m, shownKey, used]);
  useEffect(
    () => () => {
      if (!useUsedExplorer.getState().id) useShownDirs.setState({ m: undefined, dirs: [] });
    },
    [],
  );

  // The root (rootFor), taken before the panel is painted: another
  // machine's tree is never drawn, nor asked about, under this one's. A
  // machine pinned that is not shown has no panes to follow: its root is
  // where it was left, else its home.
  useLayoutEffect(() => {
    if (!m) return;
    const st = tree.store.getState();
    T(() => showRoot(m, here ? rootFor(st, m, ws, followed, home) : ((st.m === m ? st.root : lastRoot(m)) ?? home ?? '/'), ws));
  }, [m, here, ws, followed, s.follow, home, tree]);

  // Auto-reveal and highlight the active editor file when it changes (while
  // staying within the current root, without changing the user's root).
  useEffect(
    () =>
      T(() => {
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
      }),
    [m, s.m, s.root, activeEditor, T],
  );

  // The hub's watches of the shown directories tell their changes sooner,
  // and gone.ts's unified batched fallback poller covers any unpushed
  // directories (older nodes, network file systems, or past MAX_PUSHED)
  // without running a second overlapping stat timer here.
  useEffect(() => T(followDirs), [T]);
  const prevMachine = useRef({ m, status: machineStatus });
  useEffect(() => {
    const prev = prevMachine.current;
    prevMachine.current = { m, status: machineStatus };
    if (m && prev.m === m && prev.status !== 'ready' && machineStatus === 'ready') T(refresh);
  }, [m, machineStatus, T]);
  // Whether its menus offer Reveal in Finder.
  useEffect(() => loadRevealable(m ?? undefined), [m]);
  // Leaving the selection mode leaves nothing checked.
  const wasMode = useRef(mode.on);
  useEffect(() => {
    if (wasMode.current && !mode.on) T(clearSelection);
    wasMode.current = mode.on;
  }, [mode.on, T]);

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
    prevCursor.current = tree.store.getState().cursor;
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
    const st = tree.store.getState();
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
      const st = tree.store.getState();
      bandBase.current = { selection: st.selection, cursor: st.cursor, anchor: st.anchor };
      treeRef.current?.focus();
    },
    onBand: (ids, additive) => T(() => setSelection(selectBand(bandBase.current, ids, additive))),
    onCancel: () => T(() => setSelection(bandBase.current)),
  });

  // ---- the header (docs/features/28-file-explorer.md): New File and
  // Select stay; the view's buttons fold into the "⋯" (its menu, which
  // offers them too) as the panel narrows; the third row is what is shown,
  // the machine and the folder. ----
  const ready = !!m && !!s.root && s.m === m;
  const root = s.root ?? '';
  /** Where the header's new file or folder goes: the selected directory,
   * the selected file's, else the root. */
  const newDir = (): string => {
    const cur = tree.store.getState().cursor;
    return cur && kinds.has(cur) ? dirOf(cur, isDir(cur)) : root;
  };
  const ro: DisabledReason | undefined = viewOnly ? 'viewOnly' : undefined;
  const notFollowable: DisabledReason | undefined = here ? undefined : { text: t('files.followElsewhere') };
  const goTo = (p: string) =>
    T(() => {
      if (!m) return;
      setFollow(false);
      showRoot(m, p);
    });
  usePanelHeader({
    onNew: ready ? () => T(() => setEdit({ kind: 'file', path: newDir() })) : undefined,
    newLabel: t('files.newFile'),
    newDisabledReason: ro,
    selection: ready ? mode : undefined,
    actions: ready
      ? [
          {
            id: 'files.newFolder',
            label: t('files.newFolder'),
            icon: FolderPlus,
            priority: 40,
            disabledReason: ro,
            inMenu: true,
            onPress: () => T(() => setEdit({ kind: 'folder', path: newDir() })),
          },
          {
            id: 'files.collapseAll',
            label: t('files.collapseAll'),
            icon: ChevronsDownUp,
            priority: 30,
            inMenu: true,
            onPress: () => T(collapseAll),
          },
          {
            id: 'files.hidden',
            label: t('files.showHidden'),
            icon: s.hidden ? Eye : EyeOff,
            pressed: s.hidden,
            priority: 20,
            inMenu: true,
            onPress: () => T(() => setHidden(!s.hidden)),
          },
          {
            id: 'files.follow',
            label: t('files.follow'),
            icon: LocateFixed,
            pressed: s.follow,
            priority: 10,
            disabledReason: notFollowable,
            inMenu: true,
            onPress: () => T(() => setFollow(!s.follow)),
          },
          { id: 'files.refresh', label: t('files.refresh'), icon: RefreshCw, priority: 0, inMenu: true, onPress: () => T(refresh) },
        ]
      : undefined,
    menu: ready && m ? () => T(() => panelMenu(m, isDir)) : undefined,
    scope: (
      <>
        <MachineScope scope={scope} />
        {ready && (
          <PathBar
            className="files-crumbs"
            path={root}
            home={home}
            label={t('files.breadcrumb')}
            onGo={goTo}
            crumb={(p) => ({
              onDragOver: (ev) => onDragOver(ev, { path: p, name: baseName(p), depth: 0, dir: true, expanded: false }),
              onDrop: (ev) => onDrop(ev, { path: p, name: baseName(p), depth: 0, dir: true, expanded: false }),
            })}
          />
        )}
      </>
    ),
  });

  // ---- drags: what a drop on a folder (a row's, the root's, a crumb's)
  // does is said by the kit's line by the pointer (explorerDropVerdict) ----
  const dropDir = (row?: Row) => (row ? dirOf(row.path, row.dir) : root);
  const judge = (ev: React.DragEvent, row?: Row) => {
    const offer = dragOffer(ev.dataTransfer, ev.altKey);
    if (!m || !offerFits({ kinds: ['file', 'dir'], files: true }, offer)) return undefined;
    const hint = resolveVerdict(T(() => explorerDropVerdict(m, dropDir(row), offer)));
    return hint && { offer, hint };
  };
  function onDragOver(ev: React.DragEvent<HTMLElement>, row?: Row) {
    const j = judge(ev, row);
    if (!j) return;
    ev.preventDefault();
    ev.stopPropagation();
    ev.dataTransfer.dropEffect = j.hint.effect;
    setDrop(j.hint.refused ? undefined : dropDir(row));
    showDropHint(j.hint.text, ev.clientX, ev.clientY, { refused: j.hint.refused, owner: ev.currentTarget });
  }
  function onDrop(ev: React.DragEvent, row?: Row) {
    const j = judge(ev, row);
    setDrop(undefined);
    hideDropHint();
    if (!m || !j) return;
    use();
    ev.preventDefault();
    ev.stopPropagation();
    if (j.hint.refused) return;
    const dir = dropDir(row);
    const objects = !!j.offer.refs || j.offer.kinds.size > 0;
    if (!objects) return T(() => void dropFiles(m, dir, ev.dataTransfer.items));
    const p = pathRefs(droppedObjects(ev.dataTransfer));
    if (!p) return;
    if (p.m !== m) return T(() => void copyAcross(p.m, p.paths, m, dir));
    T(() => void (ev.altKey ? copyInto(m, p.paths, dir) : moveInto(m, p.paths, dir)));
  }

  if (!m || !ready) return <EmptyState>{t('files.noMachine')}</EmptyState>;
  const rootDir = s.dirs[root];
  const rootError = shownError(rootDir);

  const targets = (path?: string): string[] => {
    if (!path) return [];
    const sel = tree.store.getState().selection;
    return sel.includes(path) ? [path, ...sel.filter((p) => p !== path)] : [path];
  };

  const onKey = (ev: React.KeyboardEvent) =>
    T(() => {
      if (ev.target !== ev.currentTarget) return;
      const st = tree.store.getState();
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
        // In the selection mode the keyboard moves without changing what is checked.
        if (nav.kind === 'move') {
          if (mode.on && !nav.extend) setSelection({ ...st, cursor: nav.to, anchor: nav.to });
          else select(nav.to, nav.extend ? 'range' : 'only', rows);
        } else if (nav.kind === 'expand' || nav.kind === 'collapse') setExpanded(nav.id, nav.kind === 'expand');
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
        // Ctrl+Space adds the keyboard's row to the selection or takes it out
        // (Space too, in the selection mode).
        case isToggleKey(ev) || (mode.on && plain && ev.key === ' '):
          handled();
          if (row) select(row.path, 'toggle', rows);
          return;
        case ev.key === ' ':
          handled();
          if (row && !row.dir) void quickLook(m, row.path, treeRef.current);
          return;
        // Escape undoes one thing at a time: the selection mode, what was
        // copied or cut, then the filter, then the selection.
        case ev.key === 'Escape':
          if (mode.on) mode.set(false);
          else if (st.clipboard) setClipboard(undefined);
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
      } else if (mod && !ev.shiftKey && !ev.altKey && ev.key === 'x' && sel.length) {
        // The page cancels a cut of what is not a field (selectionScope.ts):
        // the system clipboard is written here.
        handled();
        clip(m, sel, true, isDir);
      } else if (mod && !ev.shiftKey && !ev.altKey && ev.key === 'c' && sel.length) {
        // Not cancelled: the copy that follows (onCopy) writes the system
        // clipboard.
        setClipboard({ m, paths: sel, cut: false });
      }
    });

  const onCopyCut = (ev: React.ClipboardEvent<HTMLDivElement>, cut: boolean) =>
    T(() => {
      if (useStore.getState().viewOnly) return;
      if (ev.target instanceof HTMLElement && ev.target.closest('input, textarea, [contenteditable]')) return;
      const st = tree.store.getState();
      const cur = st.cursor;
      const sel = (st.selection.length ? st.selection : cur ? [cur] : []).filter((p) => kinds.has(p));
      if (!sel.length) return;
      ev.preventDefault();
      ev.stopPropagation();
      clip(m, sel, cut, isDir, ev.clipboardData);
    });

  const onPaste = (ev: React.ClipboardEvent<HTMLDivElement>) =>
    T(() => {
      if (useStore.getState().viewOnly) return;
      if (ev.target instanceof HTMLElement && ev.target.closest('input, textarea, [contenteditable]')) return;
      const st = tree.store.getState();
      const cur = st.cursor;
      const row = cur ? rows.find((r) => r.path === cur) : undefined;
      const dir = row ? dirOf(row.path, row.dir) : root;
      const dt = ev.clipboardData;
      const hasInAppMarker = !!dt?.types && Array.from(dt.types).includes(CLIP_TYPE);
      // The explorers' own cut or copy (another machine's copied over).
      if (hasInAppMarker && st.clipboard) {
        ev.preventDefault();
        ev.stopPropagation();
        void paste(m, dir);
        return;
      }
      // Files and folders cut elsewhere (a folder's preview, another window).
      const cutRows = !hasInAppMarker ? pathRefs(clipboardObjects(dt)) : undefined;
      if (cutRows) {
        ev.preventDefault();
        ev.stopPropagation();
        void pasteObjects(cutRows, m, dir);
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
    });

  const onRowClick = (ev: React.MouseEvent, row: Row) =>
    T(() => {
      treeRef.current?.focus();
      const how = clickSelection(ev);
      // In the selection mode a click checks the row, and opens nothing.
      if (mode.on && how === 'only') return select(row.path, 'toggle', rows);
      if (how !== 'only') return select(row.path, how === 'range' && clickAdds(ev) ? 'addRange' : how, rows);
      select(row.path);
      if (row.dir) setExpanded(row.path, !row.expanded);
      // A click shows the file in the preview editor; a double click keeps it
      // open (onDoubleClick), in the same pane.
      else void quickLook(m, row.path, treeRef.current);
    });

  const onDragStart = (ev: React.DragEvent, row: Row) =>
    T(() => {
      const paths = targets(row.path);
      const out = canDownload(m) ? dragOutUrl(m, paths, isDir) : undefined;
      if (viewOnly && !out) return ev.preventDefault();
      // Rows move or copy inside the tree, are copied over to another
      // machine's, and go into a terminal or a chat as their paths
      // (objectDrops.ts);
      // dropped on the computer (where the browser takes DownloadURL:
      // Chromium's), they download.
      if (!viewOnly)
        startObjectDrag(
          ev.dataTransfer,
          paths.map((p) => pathRef(m, p, isDir(p))),
        );
      if (out) ev.dataTransfer.setData('DownloadURL', out);
      ev.dataTransfer.effectAllowed = viewOnly ? 'copy' : 'copyMove';
    });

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
  // A first listing of the root: placeholder rows of the rows' height, not
  // an empty tree.
  const firstLoad = !rootError && !rootDir?.entries && !rows.length && !compiledFilter.active;
  const checkable = rows.filter((r) => !r.creating);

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
              onDone={(name) =>
                T(() => {
                  setEdit(undefined);
                  treeRef.current?.focus();
                  if (name) void create(m, row.path, name, row.creating!);
                })
              }
            />
          }
        />
      );
    }
    const deco = decorationOf(row);
    const renaming = s.edit?.kind === 'rename' && s.edit.path === row.path;
    const isActive = activeEditor?.path === row.path;
    const icon = <FileIcon name={row.name} kind={row.dir ? 'dir' : 'file'} open={row.dir && row.expanded} link={row.link} />;
    return (
      <Tooltip
        key={row.path}
        placement="bottom"
        // What a row takes, as tabs say it; a viewer's moves nothing.
        content={[viewOnly ? row.path : t(row.dir ? 'files.folderHint' : 'files.fileHint', { path: row.path }), deco?.tooltip]
          .filter(Boolean)
          .join('\n')}
      >
        <TreeRow
          className={isActive ? 'files-row active' : 'files-row'}
          style={style}
          depth={row.depth}
          expanded={row.dir ? row.expanded : undefined}
          icon={icon}
          checked={mode.on ? selected.has(row.path) : undefined}
          label={row.name}
          highlight={matched(row.name)}
          decoration={deco}
          selected={selected.has(row.path)}
          cursor={s.cursor === row.path}
          dropTarget={drop === row.path && row.dir}
          dimmed={cut.has(row.path)}
          data-path={row.path}
          data-active={isActive ? 'true' : undefined}
          draggable={!renaming && (!viewOnly || canDownload(m))}
          onClick={(ev) => onRowClick(ev, row)}
          onDoubleClick={() => {
            if (!row.dir && !mode.on) void openPath(m, row.path, false);
          }}
          onContextMenu={(ev) =>
            T(() => {
              if (!tree.store.getState().selection.includes(row.path)) select(row.path);
              openMenu(ev, menuFor(m, targets(row.path), isDir, treeRef.current));
            })
          }
          onDragStart={(ev) => onDragStart(ev, row)}
          onDragEnd={endObjectDrag}
          onDragOver={(ev) => onDragOver(ev, row)}
          onDrop={(ev) => onDrop(ev, row)}
          editor={
            renaming ? (
              <InlineRename
                value={row.name}
                className="files-edit"
                // A file's name without its extension, as Finder and VS Code.
                select={row.dir ? 'all' : 'stem'}
                onDone={(name) =>
                  T(() => {
                    setEdit(undefined);
                    treeRef.current?.focus();
                    if (name) void rename(m, row.path, name);
                  })
                }
              />
            ) : undefined
          }
        />
      </Tooltip>
    );
  };

  /** The rows the selection's actions act on: those checked the tree shows. */
  const checked = () => tree.store.getState().selection.filter((p) => kinds.has(p));
  const batchFiles = shownSelection.filter((p) => kinds.get(p) === false);
  const batch: ActionBarItem[] = [
    {
      id: 'files.open',
      label: t('files.openSelected', { n: batchFiles.length }),
      icon: FileText,
      priority: 40,
      disabledReason: batchFiles.length ? undefined : { text: t('files.reason.noFiles') },
      onPress: () =>
        void openFiles(
          m,
          checked().filter((p) => kinds.get(p) === false),
        ),
    },
    ...(canDownload(m)
      ? [
          {
            id: 'files.download',
            label: t('files.download'),
            icon: Download,
            priority: 30,
            onPress: () => void startDownload(m, checked()),
          },
        ]
      : []),
    {
      id: 'files.trash',
      label: t('files.trash'),
      icon: Trash2,
      priority: 20,
      danger: true,
      disabledReason: ro,
      onPress: () => T(() => void trash(m, checked())),
    },
    {
      id: 'files.properties',
      label: t('files.properties'),
      icon: Info,
      priority: 10,
      onPress: () => {
        const paths = checked();
        void showProperties(
          m,
          paths,
          isDir,
          treeRef.current?.querySelector(`[data-path="${CSS.escape(paths[0] ?? '')}"]`) ?? treeRef.current ?? undefined,
        );
      },
    },
  ];

  return (
    <div className="files-panel" onPointerDownCapture={use} onFocusCapture={use}>
      {mode.on && (
        <SelectionBar
          count={shownSelection.length}
          total={checkable.length}
          onSelectAll={(all) => T(() => (all ? selectAllRows(rows) : clearSelection()))}
          onDone={() => mode.set(false)}
          actions={batch}
        />
      )}
      <div className={`files-filter-field${filterError ? ' error' : ''}`}>
        <input
          className="files-filter"
          type="search"
          placeholder={t('files.filter')}
          aria-label={t('files.filter')}
          aria-invalid={!!filterError || undefined}
          value={s.filter}
          spellCheck={false}
          onChange={(e) => T(() => setFilter(e.target.value))}
          onKeyDown={(e) =>
            T(() => {
              if (e.key === 'Escape') setFilter('');
              else if (e.key === 'ArrowDown' || e.key === 'Enter') {
                e.preventDefault();
                treeRef.current?.focus();
                const st = tree.store.getState();
                if (!st.cursor || !rows.some((r) => r.path === st.cursor)) {
                  const p = stepId(rowIds(rows), undefined, 1);
                  if (p) select(p);
                }
              }
            })
          }
        />
        <IconButton icon={Regex} label={t('files.regex')} pressed={s.filterRegex} onPress={() => T(() => setFilterRegex(!s.filterRegex))} />
      </div>
      <div
        ref={setTreeEl}
        className={`tree files-tree ${drop === root ? 'drop' : ''}`}
        role="tree"
        tabIndex={0}
        aria-label={t('files.title')}
        aria-multiselectable
        aria-busy={firstLoad || undefined}
        data-selecting={mode.on ? '' : undefined}
        onKeyDown={onKey}
        onCopy={(ev) => onCopyCut(ev, false)}
        onCut={(ev) => onCopyCut(ev, true)}
        onPaste={onPaste}
        onPointerDown={marquee.onPointerDown}
        // A plain click on the tree's empty space selects nothing (it keeps
        // what is checked in the selection mode).
        onClick={(ev) => {
          if (!mode.on && clickSelection(ev) === 'only' && !(ev.target as HTMLElement).closest('.tree-row, button, input, a'))
            T(clearSelection);
        }}
        onScroll={(e) => {
          const top = e.currentTarget.scrollTop;
          if (top !== lastScroll.current) {
            lastScroll.current = top;
            pendingScroll.current = undefined;
            T(() => setScrollMemory(m, root, top));
          }
          view.onScroll(e);
        }}
        // The empty space's menu: the root's, with the panel's view.
        onContextMenu={(ev) => {
          if (ev.defaultPrevented) return;
          T(() => openMenu(ev, menuFor(m, [], isDir, treeRef.current)));
        }}
        onDragOver={(ev) => onDragOver(ev)}
        onDragLeave={(ev) => {
          if (ev.currentTarget.contains(ev.relatedTarget as Node | null)) return;
          setDrop(undefined);
          hideDropHint(ev.currentTarget);
        }}
        onDrop={(ev) => onDrop(ev)}
      >
        {firstLoad && <PlaceholderRows rowHeight={ROW_HEIGHT} />}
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
      {!mode.on && shownSelection.length > 1 && (
        <div className="files-status small muted" role="status">
          <span className="files-status-text ellipsis">{selectionText(selectionCounts(shownSelection, kinds))}</span>
          <IconButton
            icon={Info}
            label={t('files.properties')}
            onPress={(e) => void showProperties(m, shownSelection, isDir, e.currentTarget)}
          />
        </div>
      )}
    </div>
  );
}
