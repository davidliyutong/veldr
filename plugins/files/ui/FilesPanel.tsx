import { isHtmlElement, useWindow } from '@workspace/ui/window';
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

import { setClipboard, useFileClipboard } from './clipboard';
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronsDownUp,
  Download,
  Eye,
  EyeOff,
  FilterX,
  FileText,
  FolderPlus,
  FolderSync,
  Info,
  RefreshCw,
  Regex,
  Trash2,
} from 'lucide-react';

import { useTerms } from '@host/terminals';
import { PanelInstance, recentDirectory, useWorkbenchTarget } from '@host/panelScope';
import * as L from '@host/layout';
import { openMenu } from '@workspace/ui/contextMenu';
import { InlineRename } from '@workspace/ui/InlineRename';
import { OBJECTS_MIME, pathRef } from '@workspace/ui/objects';
import { hideDropHint, offerFits, resolveVerdict, showDropHint } from '@workspace/ui/DropTarget';
import { clipboardObjects, dragOffer, droppedObjects, endObjectDrag, pathRefs, startObjectDrag } from '@workspace/ui/objectTransfer';
import { t } from '@host/i18n';
import { isMac } from '@workspace/input/keys';
import { isDeleteKey, isRenameKey, isToggleKey } from '@host/rowKeys';
import { useSize } from '@host/sizes';
import { revealTop, useScrollView, visibleRange } from '@workspace/ui/windowed';
import { TreeRow, TreeRowHints } from '@host/treeRow';
import {
  FoldClicks,
  TypeAhead,
  clickAdds,
  clickSelection,
  navigationKey,
  selectBand,
  stepId,
  type Selection,
} from '@workspace/ui/selection';
import { Marquee, useMarquee } from '@workspace/ui/useMarquee';
import { FileIcon } from '@workspace/session-views/fileIcons';
import { PathBar, pathEditKey } from '@host/pathBar';
import { folderProblemText, listTypedFolder } from '@host/pathInput';
import { folderProblem, join } from '@host/paths';
import { fileRead } from './reads';
import { MachineScope } from '@host/machineScope';
import {
  EmptyState,
  ErrorState,
  IconButton,
  LoadingState,
  PlaceholderRows,
  SelectionBar,
  usePanelHeader,
  usePanelShown,
  useSelectionMode,
  useWhenShown,
  type ActionBarItem,
} from '@workspace/ui';
import { decorationsOf, useDecorationVersion, useShownDirs } from './decorations';
import {
  baseName,
  clearSelection,
  collapseAll,
  compileFilter,
  filterHighlight,
  filterSearchKey,
  flushKeptTrees,
  getLastAutoRevealed,
  getScrollMemory,
  navRows,
  navigate,
  parentOf,
  followDirs,
  inTree,
  refresh,
  revealVisiblePath,
  rowIds,
  select,
  selectAllRows,
  setEdit,
  setExpanded,
  setFilter,
  setFilterRegex,
  setNoIgnore,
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
  type Edit,
  type Row,
  type TreeState,
} from './tree';
import {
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
import { canDownload, startDownload } from '@host/transfers';
import { downloadUrl } from '@host/files';
import { selectionCounts, selectionText, showProperties } from './properties';
import { EDITOR_VIEW, FILES_PLUGIN } from './view';
import './files.css';

/** How often the shown directories are checked for changes. */
export const POLL_MS = 2000;
/** Trailing throttle interval for persisting scroll position while scrolling. */
export const SCROLL_SAVE_MS = 150;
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

/** Where the tree is rooted for machine m and workspace ws, from where it
 * is (st) and the directory followed. In the workspace the root was taken
 * for, it follows the focused terminal or VS Code pane and stays where it
 * is while another pane has the focus; another workspace or machine takes
 * the directory of its terminal or VS Code pane focused last (`recent`),
 * else its own, so the tree never shows another workspace's or machine's
 * directory. Without following, the root stays where the user put it on its
 * machine, also after another machine and a reload (lastRoot), and a machine
 * never shown starts at its workspace's directory (`recent`). */
export function rootFor(
  st: Pick<TreeState, 'm' | 'ws' | 'root' | 'follow'>,
  m: string,
  ws: string | undefined,
  followed: string | undefined,
  home: string | undefined,
  recent?: string,
): string {
  const sameMachine = st.m === m;
  const samePlace = sameMachine && st.ws === ws;
  const here = st.follow ? (followed ?? (samePlace ? st.root : undefined)) : sameMachine ? st.root : lastRoot(m);
  return here ?? recent ?? recentDirectory(m, ws) ?? home ?? '/';
}

/** Whether the name of edit is typed in row. */
const isEditRow = (row: Row, edit: Edit): boolean => row.path === edit.path && (row.creating ?? 'rename') === edit.kind;

function decorationsForDir(m: string, dir: string, _version: number) {
  return decorationsOf(m, dir);
}

const termsStore = useTerms;
const clipboardStore = useFileClipboard;
const usedExplorerStore = useUsedExplorer;
const decorationVersionStore = useDecorationVersion;

export function FilesPanel() {
  const shown = usePanelShown();
  // Target machine, workspace and active directory from the unified platform
  // scope: tracks the focused/recent pane directory on the target machine
  // even when locked to a background machine.
  const scope = useWorkbenchTarget('files', { enabled: shown });
  const m = scope.m ?? null;
  const home = scope.home;

  const ownerWindow = useWindow();
  // Narrow subscription to just the active editor pane & path string so
  // unrelated terminal title/status/layout updates never re-render FilesPanel.
  const activeEditorKey = useWhenShown(
    termsStore,
    (s) => {
      const layout = m ? s.machines[m]?.layout : undefined;
      if (!layout) return undefined;
      const selectedWs = L.selectedWorkspace(layout);
      const tab = selectedWs?.tabs[selectedWs.selected];
      if (!tab?.focused) return undefined;
      const leaf = L.leafOf(tab.root, tab.focused);
      if (!leaf || !L.isPluginLeaf(leaf) || leaf.view.plugin !== FILES_PLUGIN || leaf.view.kind !== EDITOR_VIEW) return undefined;
      const path = typeof leaf.view.path === 'string' ? leaf.view.path : '';
      return path ? `${tab.focused}\u0000${path}` : undefined;
    },
    shown,
  );
  const activeEditorPath = activeEditorKey ? activeEditorKey.slice(activeEditorKey.indexOf('\u0000') + 1) : undefined;
  const followed = scope.focusedDir;
  const recent = scope.recentDir;
  const ws = scope.wsId;
  // This explorer's tree, and what it does run in it.
  const instance = useContext(PanelInstance);
  const tree = useMemo(() => treeOf(instance), [instance]);
  const T = useCallback(<R,>(fn: () => R): R => inTree(tree, fn), [tree]);
  const s = useWhenShown(tree.store, (st) => st, shown);
  const clipboard = useWhenShown(clipboardStore, (c) => c, shown);
  const revealTick = useWhenShown(tree.reveal, (r) => r.seq, shown);
  const revealTarget = useWhenShown(tree.reveal, (r) => r.path, shown);
  // The explorer used last is the one the decorations' providers follow
  // (useShownDirs): one machine's folders at a time. Paused while hidden.
  const used = useWhenShown(usedExplorerStore, (u) => u.id === instance, shown);
  useEffect(() => {
    if (!shown) return;
    const u = useUsedExplorer.getState();
    if (!u.id || !u.mounted.includes(u.id)) useUsedExplorer.setState({ id: instance });
    useUsedExplorer.setState((x) => ({ mounted: [...x.mounted, instance] }));
    return () => {
      useUsedExplorer.setState((x) => {
        const i = x.mounted.indexOf(instance);
        const mounted = i < 0 ? x.mounted : [...x.mounted.slice(0, i), ...x.mounted.slice(i + 1)];
        return { mounted, id: x.id === instance && !mounted.includes(instance) ? mounted[mounted.length - 1] : x.id };
      });
      if (!useUsedExplorer.getState().id) useShownDirs.setState({ m: undefined, dirs: [] });
    };
  }, [instance, shown]);
  const use = () => {
    if (useUsedExplorer.getState().id !== instance) useUsedExplorer.setState({ id: instance });
  };
  const decorationVersion = useWhenShown(decorationVersionStore, (d) => d.v, shown);
  const [folderClicks] = useState(() => new FoldClicks());
  const treeRef = useRef<HTMLDivElement>(null);
  const [drop, setDrop] = useState<string>();
  // Rows are --h-row high, which scales with the UI font size.
  const ROW_HEIGHT = useSize('row');
  const view = useScrollView(0, ROW_HEIGHT);
  const typeahead = useMemo(() => new TypeAhead(), []);
  // The selection mode (the header's Select): a click checks a row and
  // opens nothing.
  const mode = useSelectionMode();

  const scrollSaveRef = useRef<{ m: string; root: string; top: number; timer?: ReturnType<typeof setTimeout> } | undefined>(undefined);
  const flushScrollSave = useCallback(() => {
    const pending = scrollSaveRef.current;
    if (!pending) return;
    scrollSaveRef.current = undefined;
    if (pending.timer !== undefined) clearTimeout(pending.timer);
    T(() => setScrollMemory(pending.m, pending.root, pending.top));
  }, [T]);
  useLayoutEffect(() => flushScrollSave, [m, s.m, s.root, flushScrollSave]);
  useEffect(() => {
    const onPageHide = () => {
      flushScrollSave();
      flushKeptTrees();
    };
    ownerWindow?.addEventListener('pagehide', onPageHide);
    return () => ownerWindow?.removeEventListener('pagehide', onPageHide);
  }, [ownerWindow, flushScrollSave]);

  useLayoutEffect(() => {
    if (!shown) flushScrollSave();
  }, [shown, flushScrollSave]);

  // The directories shown, for decoration providers: the explorer used last's.
  const shownKey = s.m === m && s.root ? shownDirs(s).sort().join('\n') : '';
  useEffect(() => {
    if (shown && used) useShownDirs.setState({ m: shownKey && m ? m : undefined, dirs: shownKey ? shownKey.split('\n') : [] });
  }, [m, shownKey, used, shown]);
  useEffect(
    () => () => {
      if (!useUsedExplorer.getState().id) useShownDirs.setState({ m: undefined, dirs: [] });
    },
    [],
  );

  // The root (rootFor), taken before the panel is painted: another
  // machine's tree is never drawn, nor asked about, under this one's.
  useLayoutEffect(() => {
    if (!m || !shown) return;
    flushScrollSave();
    const st = tree.store.getState();
    T(() => showRoot(m, rootFor(st, m, ws, followed, home, recent), ws));
  }, [m, ws, followed, recent, s.follow, home, tree, flushScrollSave, T, shown]);

  // Auto-reveal and highlight the active editor file when it changes (while
  // staying within the current root, without changing the user's root).
  useEffect(() => {
    if (!shown) return;
    return T(() => {
      if (!activeEditorKey || !activeEditorPath) {
        setLastAutoRevealed(undefined);
        return;
      }
      if (!m || s.m !== m || !s.root) return;
      if (!within(activeEditorPath, s.root) || activeEditorPath === s.root) {
        setLastAutoRevealed(undefined);
        return;
      }
      const key = `${m}\u0000${s.root}\u0000${activeEditorKey}`;
      if (key === getLastAutoRevealed()) return;
      setLastAutoRevealed(key);
      revealVisiblePath(activeEditorPath);
    });
  }, [m, s.m, s.root, activeEditorKey, activeEditorPath, T, shown]);

  // The hub's watches of the shown directories tell their changes sooner,
  // and gone.ts's unified batched fallback poller covers any unpushed
  // directories (older nodes, network file systems, or past MAX_PUSHED)
  // without running a second overlapping stat timer here.
  const available = !!m && shown;
  useEffect(() => (available ? T(followDirs) : undefined), [T, available]);
  // Whether its menus offer Reveal in Finder.
  useEffect(() => {
    if (shown) loadRevealable(m ?? undefined);
  }, [m, shown]);
  // Leaving the selection mode leaves nothing checked.
  const wasMode = useRef(mode.on);
  useEffect(() => {
    if (wasMode.current && !mode.on) T(clearSelection);
    wasMode.current = mode.on;
  }, [mode.on, T]);

  const rows = useMemo(
    () => treeRows(s),
    [s.m, s.root, s.dirs, s.expanded, s.hidden, s.filter, s.filterRegex, s.noIgnore, s.filterSearch, s.edit, s.exclude, s.sort],
  );
  const compiledFilter = useMemo(() => compileFilter(s.filter, s.filterRegex), [s.filter, s.filterRegex]);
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
  /** The row to scroll to once the tree has it: a path's, or that of the
   * name being typed (a new entry's row has its folder's path). */
  const pendingReveal = useRef<string | Edit | undefined>(undefined);
  const prevEdit = useRef<Edit | undefined>(undefined);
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

  // Keep the cursor's row (or an explicitly/auto-revealed row, or the one a
  // name is typed in) in view.
  const editRow = s.edit ? rows.findIndex((r) => isEditRow(r, s.edit!)) : -1;
  useEffect(() => {
    if (revealTick !== prevRevealSeq.current) {
      prevRevealSeq.current = revealTick;
      pendingReveal.current = revealTarget;
      prevCursor.current = s.cursor;
    } else if (s.cursor !== prevCursor.current) {
      prevCursor.current = s.cursor;
      pendingReveal.current = s.cursor;
    }
    if (s.edit !== prevEdit.current) {
      if (s.edit || pendingReveal.current === prevEdit.current) pendingReveal.current = s.edit;
      prevEdit.current = s.edit;
    }
    const el = treeRef.current;
    const target = pendingReveal.current;
    if (!el || !target || !el.clientHeight) return;
    const i = typeof target === 'string' ? rows.findIndex((r) => r.path === target && !r.creating) : editRow;
    if (i >= 0) {
      el.scrollTop = revealTop(el.scrollTop, el.clientHeight, i * ROW_HEIGHT, (i + 1) * ROW_HEIGHT);
      pendingReveal.current = undefined;
    }
  }, [s.cursor, s.edit, editRow, revealTick, revealTarget, rows, ROW_HEIGHT]);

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

  const editPath = useRef<(() => void) | null>(null);
  const goTo = (path: string) => {
    flushScrollSave();
    T(() => navigate({ kind: 'visit', root: path }));
  };
  const submit = async (value: string, signal: AbortSignal) => {
    const typed = value.trim();
    if (!m || !typed) return folderProblemText('missing');
    const generation = tree.generation;
    const path = typed.startsWith('/') || typed === '~' || typed.startsWith('~/') ? typed : join(root, typed);
    try {
      const listing = await fileRead('directory', signal, () => listTypedFolder(m, path, signal));
      if (tree.generation === generation && tree.store.getState().ws === s.ws && !signal.aborted) {
        flushScrollSave();
        T(() => navigate({ kind: 'listed', listing }));
      }
    } catch (error) {
      const problem = folderProblem(error);
      if (problem) return folderProblemText(problem);
      throw error;
    }
  };
  usePanelHeader({
    onNew: ready ? () => T(() => setEdit({ kind: 'file', path: newDir() })) : undefined,
    newLabel: t('files.newFile'),
    selection: ready ? mode : undefined,
    actions: ready
      ? [
          {
            id: 'files.newFolder',
            label: t('files.newFolder'),
            icon: FolderPlus,
            priority: 40,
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
            icon: FolderSync,
            pressed: s.follow,
            priority: 10,
            inMenu: true,
            onPress: () => T(() => setFollow(!s.follow)),
          },
          { id: 'files.refresh', label: t('files.refresh'), icon: RefreshCw, priority: 0, inMenu: true, onPress: () => T(refresh) },
        ]
      : undefined,
    menu: ready && m ? () => T(() => panelMenu(m, isDir)) : undefined,
    scope: (
      <div className="files-location">
        <MachineScope scope={scope} />
        {ready && (
          <PathBar
            key={JSON.stringify([m, ws, root])}
            className="files-crumbs"
            navigation={{
              editPath,
              submit,
              back: s.history?.back.length
                ? () => {
                    flushScrollSave();
                    T(() => navigate({ kind: 'back' }));
                  }
                : undefined,
              forward: s.history?.forward.length
                ? () => {
                    flushScrollSave();
                    T(() => navigate({ kind: 'forward' }));
                  }
                : undefined,
            }}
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
      </div>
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
          if (row) setEdit({ kind: 'rename', path: row.path });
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
          else if (useFileClipboard.getState()) setClipboard(undefined);
          else if (st.filter) setFilter('');
          else if (st.selection.length) clearSelection();
          else return;
          return handled();
      }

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
      if (isHtmlElement(ev.target) && ev.target.closest('input, textarea, [contenteditable]')) return;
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
      if (isHtmlElement(ev.target) && ev.target.closest('input, textarea, [contenteditable]')) return;
      const st = tree.store.getState();
      const cur = st.cursor;
      const row = cur ? rows.find((r) => r.path === cur) : undefined;
      const dir = row ? dirOf(row.path, row.dir) : root;
      const dt = ev.clipboardData;
      const hasInAppMarker = !!dt?.types && Array.from(dt.types).includes(CLIP_TYPE);
      // The explorers' own cut or copy (another machine's copied over).
      if (hasInAppMarker) {
        ev.preventDefault();
        ev.stopPropagation();
        // The format alone does not identify the selection. An earlier
        // clipboard or another window must never move the current cut.
        const current = useFileClipboard.getState();
        if (current?.marker && dt.getData(CLIP_TYPE) === current.marker) void paste(m, dir);
        return;
      }
      // Files and folders cut elsewhere (a folder's preview, another window).
      // A path pasted as plain text can match an earlier copy. It does
      // not identify a cut and must never turn that copy into a move.
      const cutRows = dt?.types && Array.from(dt.types).includes(OBJECTS_MIME) ? pathRefs(clipboardObjects(dt)) : undefined;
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
    });

  const onRowClick = (ev: React.MouseEvent, row: Row) =>
    T(() => {
      treeRef.current?.focus();
      const how = clickSelection(ev);
      // In the selection mode a click checks the row, and opens nothing.
      if (mode.on && how === 'only') return select(row.path, 'toggle', rows);
      if (how !== 'only') return select(row.path, how === 'range' && clickAdds(ev) ? 'addRange' : how, rows);
      select(row.path);
      if (row.dir) {
        if (folderClicks.double(row.path, ev)) goTo(row.path);
        else setExpanded(row.path, !row.expanded);
      }
      // A click shows the file in the preview editor; a double click keeps it
      // open (onDoubleClick), in the same pane.
      else void quickLook(m, row.path, treeRef.current);
    });

  const onDragStart = (ev: React.DragEvent, row: Row) =>
    T(() => {
      const paths = targets(row.path);
      const out = canDownload(m) ? dragOutUrl(m, paths, isDir) : undefined;

      // Rows move or copy inside the tree, are copied over to another
      // machine's, and go into a terminal or a chat as their paths
      // (objectDrops.ts);
      // dropped on the computer (where the browser takes DownloadURL:
      // Chromium's), they download.
      startObjectDrag(
        ev.dataTransfer,
        paths.map((p) => pathRef(m, p, isDir(p))),
      );
      if (out) ev.dataTransfer.setData('DownloadURL', out);
      ev.dataTransfer.effectAllowed = 'copyMove';
    });

  // ---- rows, windowed: only those in view are drawn (all of them
  // until the tree is measured) ----
  const [first, last] = visibleRange(rows.length, ROW_HEIGHT, view.top, view.height || rows.length * ROW_HEIGHT);
  const drawn = Array.from({ length: last - first }, (_, i) => first + i);
  // The row a name is typed in stays drawn out of view: it holds the text.
  if (editRow >= 0 && (editRow < first || editRow >= last)) drawn.push(editRow);
  const decorations = new Map<string, ReturnType<typeof decorationsOf>>();
  const decorationOf = (row: Row) => {
    const dir = parentOf(row.path);
    if (!decorations.has(dir)) decorations.set(dir, decorationsForDir(m, dir, decorationVersion));
    return decorations.get(dir)![row.name];
  };
  const selected = new Set(s.selection);
  const activeSearchKey = compiledFilter.active ? filterSearchKey(s) : '';
  const activeSearch = compiledFilter.active && s.filterSearch?.key === activeSearchKey ? s.filterSearch : undefined;
  const filterError = compiledFilter.error
    ? t('files.error.bad_regex')
    : activeSearch?.errorCode === 'bad_regex'
      ? t('files.error.bad_regex')
      : activeSearch?.error;
  const filterLoading = !!activeSearch?.loading;
  const found = activeSearch?.matches?.length ?? 0;
  const filterNote = filterError
    ? undefined
    : filterLoading
      ? found > 0 && t('files.searchingMore', { n: found })
      : activeSearch?.cut && t(`files.filterCut.${activeSearch.cut}`, { n: found });
  // The filter's text or regular expression in each name, marked (reusing pre-compiled filter).
  const matched = (name: string): Array<[number, number]> | undefined => filterHighlight(name, compiledFilter);
  const cut = new Set(clipboard?.cut && clipboard.m === m ? clipboard.paths : []);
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
    const isActive = activeEditorPath === row.path;
    const icon = <FileIcon name={row.name} kind={row.dir ? 'dir' : 'file'} open={row.dir && row.expanded} link={row.link} />;
    return (
      <TreeRow
        key={row.path}
        fullPath={row.path}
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
        draggable={!renaming}
        onClick={(ev) => onRowClick(ev, row)}
        onDoubleClick={(ev) => {
          if (mode.on || clickSelection(ev) !== 'only') return;
          if (!row.dir) void openPath(m, row.path, false);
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
    <div
      className="files-panel"
      onPointerDownCapture={use}
      onFocusCapture={use}
      onKeyDownCapture={(ev) => {
        if (!editPath.current || !pathEditKey(ev)) return;
        ev.preventDefault();
        ev.stopPropagation();
        editPath.current();
      }}
    >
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
        <IconButton icon={FilterX} label={t('files.noIgnore')} pressed={s.noIgnore} onPress={() => T(() => setNoIgnore(!s.noIgnore))} />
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
            const prev = scrollSaveRef.current;
            if (prev && (prev.m !== m || prev.root !== root)) flushScrollSave();
            const cur = scrollSaveRef.current;
            if (cur) {
              cur.top = top;
            } else {
              const entry: { m: string; root: string; top: number; timer?: ReturnType<typeof setTimeout> } = { m, root, top };
              entry.timer = setTimeout(() => {
                if (scrollSaveRef.current === entry) {
                  scrollSaveRef.current = undefined;
                  T(() => setScrollMemory(entry.m, entry.root, entry.top));
                }
              }, SCROLL_SAVE_MS);
              scrollSaveRef.current = entry;
            }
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
        <TreeRowHints container={treeRef} />
        {firstLoad && <PlaceholderRows rowHeight={ROW_HEIGHT} />}
        <div className="files-rows" style={{ height: rows.length * ROW_HEIGHT }}>
          {drawn.map((i) => drawRow(rows[i], i))}
          <Marquee rect={marquee.rect} />
        </div>
        {rootError && <ErrorState onRetry={() => T(refresh)}>{rootError}</ErrorState>}
        {filterError && <ErrorState>{filterError}</ErrorState>}
        {!filterError && filterLoading && !rows.length && <LoadingState>{t('files.searching')}</LoadingState>}
        {!filterError && !filterLoading && !rows.length && (compiledFilter.active || rootDir?.entries) && (
          <EmptyState>{t(compiledFilter.active ? 'files.noMatch' : 'files.emptyDir')}</EmptyState>
        )}
      </div>
      {filterNote && (
        <div className="files-status small muted" role="status">
          <span className="files-status-text ellipsis">{filterNote}</span>
        </div>
      )}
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
