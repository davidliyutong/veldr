// @state file-placement | Selection and destination | clipboard replacement, connection change or completion | retry only unfinished sources | release the cut when placement settles | Explorer and machine filesystem
// @state-input file-clipboard | A new selection retires old menu actions and clipboard acknowledgements
// @state-input write-context | Changing connections retires replacement confirmations
// What the file explorer does with files: changes through the hub
// (api.ts) with the tree listed again after them, opening files (Quick
// Look, the editor pane, VS Code, a terminal), the clipboard, downloads and
// uploads, and the context menu that offers them.
//
// Rows dropped or pasted on a folder of their own machine move (or copy,
// with Alt or after a copy); another machine's are copied over through
// the page (copyAcross), an upload of the status bar's transfers each, never
// moved: the source stays where it was (docs/features/28-file-explorer.md).

import { saveCopy } from './writeReceipt';
import { dismissToast } from '@workspace/ui/toast';
import { setClipboard, useFileClipboard } from './clipboard';
import {
  Check,
  ChevronsDownUp,
  Copy,
  CopyPlus,
  Download,
  EyeOff,
  FileDiff,
  FilePlus,
  FolderPlus,
  FolderSync,
  FolderTree,
  FolderUp,
  Info,
  Pencil,
  RefreshCw,
  Search,
  SquareTerminal,
  Trash2,
  Upload,
} from 'lucide-react';
import { createElement } from 'react';
import { actions, current } from '@host/workspace';
import { panelScopeKey } from '@host/panelScope';
import { confirmDialog } from '@workspace/ui/dialogState';
import { confirmOrStopAsking } from '@host/askAgain';
import { canDownload, startDownload, showTransferPanel } from '@host/transfers';
import { droppedItems, filesAreOn } from '@host/drop';
import { t } from '@host/i18n';
import { isMac, keyLabel } from '@workspace/input/keys';
import { renameKeyHint } from '@host/rowKeys';
import * as L from '@host/layout';
import { terms } from '@host/terminals';
import { captureWrite, writeClaims } from '@host/writeContext';
import { useStore, type ToastKind } from '@host/windowState';
import type { MenuEntry } from '@workspace/ui/contextMenu';
import { copyWithFeedback, undoToast } from '@workspace/ui';
import { COMPARE_VIEW, EDITOR_VIEW, FILES_PANEL, FILES_PLUGIN } from './view';
import { compareEntries } from './compare';
import { ConflictError, errorText, filesApi, FilesError, type Result } from './api';
import { decorationsOf } from './decorations';
import { recheckGone } from './gone';
import { moveFileCopies } from './moved';
import { showProperties } from './properties';
import { quickDiff } from './quickDiff';
import { captureServiceAction } from '@host/actionContext';
import { isPluginOn, PANEL_VIEW, pluginMenuEntries } from '@host/registry';
import { pathRef } from '@workspace/ui/objects';
import { APP_SLUG } from '@workspace/client-core/brand';
import { machineName, placeName, remoteEntries } from '@host/objectDrops';

import type { DropVerdict } from '@workspace/ui/DropTarget';
import { clearCut, objectClipboardData, pathRefs, writeClipboard, type DragOffer, type PathRefs } from '@workspace/ui/objectTransfer';
import { SearchService, type FileExplorerApi, type FileMenuOptions } from '@host/services';
import { settingValue } from '@host/settings';
import {
  dirOf,
  openEntries,
  pathEntries,
  openerFileMenuEntries,
  openTerminal,
  revealEntries,
  loadRevealable,
  openEditor,
  openFiles,
  openFolder,
  revealInSystem,
  useRevealable,
  editorPanelEntries,
  type ExplorerOpHooks,
} from './opener';
import {
  captureUpload,
  chooseFiles,
  clipboardLocalPaths,
  clipboardRoots,
  droppedEntries,
  localPaths,
  pickedFiles,
  readEntries,
  uploadInto,
  askConflicts,
  chooseSources,
  MAX_PICKED,
  type Conflict,
} from './upload';
import { shortPath } from '@host/machine';
import {
  activeTree,
  allTrees,
  baseName,
  inTree,
  join,
  parentOf,
  relativePath,
  reloadDirs,
  revealVisiblePath,
  select,
  setEdit,
  setExpanded,
  setFollow,
  setHidden,
  showRoot,
  SIDEBAR_TREE,
  topmost,
  treeOf,
  treeState,
  within,
  collapseAll,
  refresh,
  type Tree,
} from './tree';

const toast = (msg: string, kind: ToastKind = 'error') => useStore.getState().toast(msg, undefined, undefined, kind);
const mod = isMac ? 'cmd' : 'ctrl';

/** Captures write authority for destination machine m (and optional paste
 * source machine) across confirmation dialogs and context menus. */
function captureTargetWrite(m: string, from?: string): () => boolean {
  const dest = captureWrite(m);
  const src = from && from !== m ? captureWrite(from) : undefined;
  return () => dest() && (!src || src());
}
/** The keys the tree takes, as menus show them. */
export const treeKeys = {
  cut: () => keyLabel(`${mod}+x`),
  copy: () => keyLabel(`${mod}+c`),
  paste: () => keyLabel(`${mod}+v`),
  rename: () => renameKeyHint(),
  trash: () => keyLabel(isMac ? 'cmd+backspace' : 'delete'),
  remove: () => keyLabel(isMac ? 'cmd+shift+backspace' : 'shift+delete'),
};

/** The explorers' own marker of what they copied or cut, on the system
 * clipboard beside the rows' references, so a file of the computer copied
 * before does not shadow it on paste. */
export const CLIP_TYPE = `application/x-${APP_SLUG}-clipboard`;

/** Cuts or copies rows of machine m: into the explorers' clipboard (cut rows
 * dimmed until pasted), and the system's: their references and paths, so a
 * terminal or a chat pastes them as their drop does, and any other field
 * their paths. Written into data (a copy event's), else from a key or a
 * menu item. */
export function clip(m: string, paths: string[], cut: boolean, isDir: (p: string) => boolean, data?: DataTransfer | null) {
  const marker = crypto.randomUUID();
  setClipboard({ m, paths, cut, marker });
  clearCut();
  const content = objectClipboardData(
    paths.map((p) => pathRef(m, p, isDir(p))),
    { [CLIP_TYPE]: marker },
  );
  if (!data) return void writeClipboard(content);
  for (const [type, value] of Object.entries(content)) data.setData(type, value);
}

/** What releasing a drag on folder dir of machine m does (its line), or why
 * it does nothing: the rows of its machine move (copy with Alt), another
 * machine's are copied over, the computer's files uploaded. */
export function explorerDropVerdict(m: string, dir: string, offer: DragOffer): DropVerdict {
  const where = shortPath(dir, useStore.getState().machines[m]?.info?.home) || dir;
  if (!offer.refs && !offer.kinds.size)
    return t(filesAreOn(m) ? 'files.drop.copyInto' : 'files.drop.uploadInto', {
      dir: where,
    });
  // From another window: its machine is known at the drop.
  if (!offer.refs) return t('files.drop.into', { dir: where });
  const p = pathRefs(offer.refs);
  if (!p) return { refuse: t('drop.severalMachines') };
  if (p.m !== m)
    return {
      text: t('files.drop.copyTo', { place: placeName(m, dir) }),
      effect: 'copy',
    };
  if (offer.alt) return { text: t('files.drop.copyInto', { dir: where }), effect: 'copy' };
  if (!p.paths.some((x) => parentOf(x) !== dir && !within(dir, x))) return { refuse: t('files.drop.already') };
  return { text: t('files.drop.moveInto', { dir: where }), effect: 'move' };
}

/** Copies paths of machine from into dir of machine m, folders with
 * everything in them (links to folders inside are not followed), through
 * the page: each top path is one upload of the status bar's transfers, read from
 * its machine while it is sent; names taken in dir are asked about as an
 * upload's are. The source stays: a copy between machines is never a move,
 * which would delete what a failure halfway leaves only there. */
export async function copyAcross(from: string, paths: string[], m: string, dir: string): Promise<Set<string> | undefined> {
  const tree = activeTree();
  const placement = captureUpload(m, from);
  paths = topmost(paths);
  if (!paths.length) return;
  const dirs = new Set<string>();
  try {
    for (let i = 0; i < paths.length; i += 200) {
      if (!placement.current()) return;
      const chunk = paths.slice(i, i + 200);
      (await filesApi.stat(from, chunk)).forEach((e, k) => e.is_dir && dirs.add(chunk[k]));
    }
  } catch (e) {
    return void toast(errorText(e));
  }
  if (!placement.current()) return;
  let listed: Awaited<ReturnType<typeof remoteEntries>>;
  try {
    listed = await busy(
      () =>
        t('files.copyAcross.listing', {
          n: paths.length,
          machine: machineName(from),
        }),
      () => remoteEntries(from, paths, dirs, MAX_PICKED),
    );
  } catch (e) {
    return void toast(errorText(e));
  }
  if (!placement.current()) return;
  const { picked, unreadable } = listed;
  if (unreadable) toast(t('drop.unreadable', { n: unreadable, machine: machineName(from) }), picked.length ? 'info' : 'error');
  if (!picked.length) return;
  inTree(tree, () => {
    if (dir !== treeState().root) setExpanded(dir, true);
  });
  return await inTree(tree, () => uploadInto(placement, dir, picked));
}

/** Files and folders cut elsewhere (a folder's preview, another window)
 * pasted on dir of machine m: moved there when of its machine, as a cut
 * of the explorer's own is; copied over from another machine. */
export async function pasteObjects(p: PathRefs, m: string, dir: string) {
  if (p.m === m) await moveInto(m, p.paths, dir);
  else await copyAcross(p.m, p.paths, m, dir);
}

/** What the paths of a change that failed say: how many, the first one
 * and why it failed, in the explorer's words. */
function failedText(failed: ReadonlyArray<readonly [string, string]>): string {
  const [path, code] = failed[0];
  return t('files.someFailedWhy', {
    n: failed.length,
    first: baseName(path),
    why: errorText(new FilesError(code, code)),
  });
}

/** Says that paths of a change failed, and why, with Reveal in Explorer of
 * the first one (still where it was). */
function toastFailed(m: string, failed: ReadonlyArray<readonly [string, string]>) {
  if (!failed.length) return;
  const first = failed[0][0];
  useStore.getState().toast(
    failedText(failed),
    isPluginOn('files')
      ? {
          label: t('files.revealInExplorer'),
          run: () => revealInExplorer(m, first),
        }
      : undefined,
    undefined,
    'error',
  );
}

/** A change that may take a while (a large tree copied, moved, trashed or
 * deleted) says so once it ran a second, until it ends. */
export const BUSY_AFTER_MS = 1000;
export async function busy<T>(msg: () => string, f: (signal: AbortSignal) => Promise<T>, o: { cancellable?: boolean } = {}): Promise<T> {
  const ac = new AbortController();
  let id: number | undefined;
  const action = o.cancellable ? { label: t('files.busy.cancel'), run: () => ac.abort() } : undefined;
  const timer = setTimeout(() => (id = useStore.getState().toast(msg(), action, 30 * 60_000)), BUSY_AFTER_MS);
  try {
    return await f(ac.signal);
  } catch (e) {
    if (ac.signal.aborted && (e as { name?: string } | null)?.name !== 'AbortError') {
      const err = new Error('Aborted');
      err.name = 'AbortError';
      throw err;
    }
    throw e;
  } finally {
    clearTimeout(timer);
    if (id !== undefined) dismissToast(id);
  }
}

/** One path's name, else how many. */
const whatOf = (paths: readonly string[]) => (paths.length === 1 ? baseName(paths[0]) : t('files.items', { n: paths.length }));

/** Runs a change of machine m and shows its failure. */
async function attempt(m: string, f: () => Promise<Result>): Promise<Result | undefined> {
  try {
    const r = await f();
    toastFailed(m, Object.entries(r.failed ?? {}));
    return r;
  } catch (e) {
    if ((e as { name?: string } | null)?.name === 'AbortError') return undefined;
    toast(errorText(e));
    return undefined;
  }
}

/** Why a name typed for a file cannot be one, if it cannot. */
export function badName(name: string): string | undefined {
  if (!name) return t('files.name.empty');
  if (name.includes('/') || name.includes('\0')) return t('files.name.slash');
  if (name === '.' || name === '..') return t('files.name.dots');
  return undefined;
}

// ---- opening ----

export { dirOf, loadRevealable, openEditor, openFiles, openFolder, openTerminal, revealEntries, revealInSystem, useRevealable };
export { openToSide, quickLook } from './opener';

/** Keeps a preview editor open: the next preview opens beside it. */
export function keepEditor(m: string, pane: string) {
  if (L.isHeld(pane)) return;
  const layout = terms.presented(m);
  const leaf = layout && L.findLeaf(layout, pane);
  if (leaf) terms.mutate(m, (l) => (L.samePane(leaf, L.findLeaf(l, pane)) ? L.setViewFields(l, pane, { preview: false }) : l));
}

/** Opens a file in the editor (preview, else to keep); a directory is
 * expanded or collapsed. */
export function openPath(m: string, path: string, dir: boolean, preview = false) {
  if (dir) return setExpanded(path, !treeState().expanded[path]);
  return openEditor(m, path, { preview });
}

/** The explorer that shows machine m's paths when asked from elsewhere
 * (Reveal in Explorer, an editor's Rename), shown: one in a pane of the
 * tab shown that shows m, else one there that is not pinned to another
 * machine, else the sidebar's (or the dock's, where it is placed). */
export function showExplorer(m: string): Tree {
  const c = current();
  const panes = c?.tab
    ? L.leavesOf(c.tab.root)
        .filter(
          (l): l is L.PluginLeaf =>
            L.isPluginLeaf(l) && l.view.plugin === FILES_PLUGIN && l.view.kind === PANEL_VIEW && l.view.panel === FILES_PANEL,
        )
        .map((l) => L.paneKey(l)!)
    : [];
  const scopes = useStore.getState().panelScopes;
  // An explorer of the tab shown acts on its pin, else on that tab's machine.
  const pane =
    panes.find((p) => allTrees().some((tr) => tr.id === p && tr.store.getState().m === m)) ??
    panes.find((p) => (scopes[panelScopeKey(FILES_PANEL, p)]?.m ?? c?.m) === m);
  if (c && pane) {
    actions.focusPane(c.m, pane);
    return treeOf(pane);
  }
  useStore.getState().setPanel(FILES_PANEL);
  return treeOf(SIDEBAR_TREE);
}

/** Reveal in Explorer: shows the explorer (showExplorer) with path in the
 * tree, its folders expanded, it selected and scrolled to; outside the
 * root, the tree stops following panes and shows its folder. Nothing while
 * the explorer is off. Returns the explorer's tree. */
export function revealInExplorer(m: string, path: string): Tree | undefined {
  if (!isPluginOn('files')) return undefined;
  const tree = showExplorer(m);
  inTree(tree, () => {
    const s = treeState();
    if (s.m !== m || !s.root || !within(path, s.root) || path === s.root) {
      setFollow(false);
      showRoot(m, parentOf(path));
    }
    revealVisiblePath(path);
  });
  return tree;
}

/** Show in Explorer of the editor pane. */
export const reveal = revealInExplorer;

/** Opens a folder directly as the File Explorer's root (stopping pane follow
 * and reloading it if already shown as the root). */
export function openFolderInExplorer(m: string, dir: string) {
  if (!isPluginOn('files')) return;
  inTree(showExplorer(m), () => {
    const s = treeState();
    setFollow(false);
    if (s.m === m && s.root === dir) void reloadDirs([dir]);
    else showRoot(m, dir);
  });
}

export const explorerOpHooks: ExplorerOpHooks = {
  revealInExplorer: (m, path) => void revealInExplorer(m, path),
  openFolderInExplorer,
  revealAndExpand: (m, path) => {
    const tree = revealInExplorer(m, path);
    if (tree) inTree(tree, () => setExpanded(path, true));
  },
  openFileMenu,
};

// ---- changes ----

/** Creates a file or folder named name in dir; a file opens in the editor. */
export async function create(m: string, dir: string, name: string, kind: 'file' | 'folder') {
  const bad = badName(name);
  if (bad) return toast(bad);
  const path = join(dir, name);
  const tree = activeTree();
  const r = await attempt(m, () => (kind === 'folder' ? filesApi.mkdir(m, path) : filesApi.create(m, path)));
  if (!r) return;
  await reloadDirs([dir], m);
  inTree(tree, () => select(path));
  if (kind === 'file') void openEditor(m, path);
}

/** Where a path is after moves (from → to, folders with what they hold). */
function afterMoves(pairs: ReadonlyArray<readonly [string, string]>, path: string): string {
  let p = path;
  for (const [from, to] of pairs) if (within(p, from)) p = to + p.slice(from.length);
  return p;
}

/** What showed paths of m that the explorer moved (from → to) shows them
 * where they are now: its editors, with their unsaved text (moved.ts), and
 * the previews of those paths or of files below a moved folder. Without it
 * an editor would show the file as gone and a save would write it again at
 * the old path. */
export function followMove(m: string, pairs: ReadonlyArray<readonly [string, string]>) {
  if (!pairs.length) return;
  for (const [from, to] of pairs) moveFileCopies(m, from, to);
  terms.mutate(m, (l) => {
    let next = l;
    for (const ws of l.workspaces)
      for (const tab of ws.tabs)
        for (const leaf of L.leavesOf(tab.root)) {
          if (L.isPluginLeaf(leaf) && leaf.view.plugin === FILES_PLUGIN && leaf.view.kind === EDITOR_VIEW) {
            const path = typeof leaf.view.path === 'string' ? leaf.view.path : '';
            const to = path && afterMoves(pairs, path);
            if (to && to !== path)
              next = L.setViewFields(next, L.viewKey(leaf.view.id), {
                path: to,
              });
          } else if (L.isPluginLeaf(leaf) && leaf.view.plugin === FILES_PLUGIN && leaf.view.kind === COMPARE_VIEW) {
            // Two files compared: each side goes with its file.
            const sides: Record<string, string> = {};
            for (const k of ['left', 'right'] as const) {
              const path = leaf.view[k];
              const to = typeof path === 'string' && path ? afterMoves(pairs, path) : undefined;
              if (to && to !== path) sides[k] = to;
            }
            if (Object.keys(sides).length) next = L.setViewFields(next, L.viewKey(leaf.view.id), sides);
          } else if (
            // A SQLite file's pane of the database viewer: {source: 'sqlite',
            // path} (plugins/databases/view.ts, which no plugin imports).
            L.isPluginLeaf(leaf) &&
            leaf.view.plugin === 'databases' &&
            leaf.view.source === 'sqlite' &&
            typeof leaf.view.path === 'string' &&
            leaf.view.path
          ) {
            const path = leaf.view.path;
            const to = afterMoves(pairs, path);
            if (to !== path)
              next = L.setViewFields(next, L.viewKey(leaf.view.id), {
                path: to,
              });
          } else if (L.isPreviewLeaf(leaf)) {
            const to = afterMoves(pairs, leaf.preview.path);
            if (to !== leaf.preview.path) next = L.setPreviewPath(next, L.previewKey(leaf.preview.id), to);
          }
        }
    return next;
  });
}

/** An undo's failure as the kit says it: with the explorer's reason. */
async function undoing(f: () => Promise<unknown>) {
  try {
    await f();
  } catch (e) {
    throw new Error(errorText(e));
  }
}

/** Renames path to name in its folder, then offers to rename it back. */
export async function rename(m: string, path: string, name: string) {
  if (name === baseName(path)) return;
  const bad = badName(name);
  if (bad) return toast(bad);
  const to = join(parentOf(path), name);
  const tree = activeTree();
  if (!(await attempt(m, () => filesApi.rename(m, path, to)))) return;
  followMove(m, [[path, to]]);
  void recheckGone().catch(() => {});
  await reloadDirs([parentOf(path)], m);
  inTree(tree, () => select(to));
  undoToast(t('files.renamed', { from: baseName(path), to: name }), () =>
    undoing(async () => {
      await filesApi.rename(m, to, path);
      followMove(m, [[to, path]]);
      void recheckGone().catch(() => {});
      await reloadDirs([parentOf(path)], m);
      inTree(tree, () => select(path));
    }),
  );
}

/** Moves paths into the trash, after asking when the setting
 * files.confirmTrash says so, then offers to put them back (Undo); what no
 * trash takes may be deleted for good after asking. */
export async function trash(m: string, paths: string[]) {
  paths = topmost(paths);
  if (!paths.length) return;
  const tree = activeTree();
  const permitted = captureTargetWrite(m);
  if (settingValue('files.confirmTrash') === true) {
    const what = paths.length === 1 ? baseName(paths[0]) : t('files.items', { n: paths.length });
    const ok = await confirmOrStopAsking({
      setting: 'files.confirmTrash',
      page: 'files',
      title: t('files.confirm.trashTitle'),
      message: t('files.confirm.trash', { what }),
      confirm: t('files.trash'),
    });
    if (!ok) return;
    if (!permitted()) return void toast(t('files.error.targetChanged'));
  }
  let r: Result;
  try {
    r = await busy(
      () => t('files.busy.trash', { what: whatOf(paths) }),
      () => filesApi.trash(m, paths),
    );
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === 'trash_unavailable') return removeAsked(m, paths, t('files.confirm.noTrash'), permitted);
    return toast(errorText(e));
  }
  const failed = Object.entries(r.failed ?? {});
  void reloadDirs(paths.map(parentOf), m);
  void recheckGone().catch(() => {});
  // Where each path went: the machine answers the trash's paths in order.
  const gone = paths.filter((p) => !r.failed?.[p]);
  const trashed = (r.paths ?? []).length === gone.length ? gone.map((p, i) => [p, r.paths![i]] as const) : [];
  if (trashed.length) {
    const what = trashed.length === 1 ? baseName(trashed[0][0]) : t('files.items', { n: trashed.length });
    undoToast(t('files.trashed', { what }), () => untrash(m, trashed, tree));
  }
  const noTrash = failed.filter(([, c]) => c === 'trash_unavailable').map(([p]) => p);
  if (noTrash.length) return removeAsked(m, noTrash, t('files.confirm.noTrash'), permitted);
  toastFailed(m, failed);
}

/** Undo of Move to Trash: each path back from the trash where it was
 * (from → in the trash). A node of an earlier release has no untrash: the
 * path is moved back as a rename, its trash's record staying. */
async function untrash(m: string, trashed: ReadonlyArray<readonly [string, string]>, tree = activeTree()) {
  let r: Result;
  try {
    r = await filesApi.untrash(
      m,
      trashed.map(([, inTrash]) => inTrash),
      trashed.map(([from]) => from),
    );
  } catch (e) {
    if ((e as { code?: string }).code !== 'outdated') throw new Error(errorText(e));
    r = { failed: {} };
    for (const [from, inTrash] of trashed) {
      try {
        await filesApi.rename(m, inTrash, from);
      } catch (err) {
        r.failed![inTrash] = (err as { code?: string }).code ?? 'failed';
      }
    }
  }
  void reloadDirs(
    trashed.map(([from]) => parentOf(from)),
    m,
  );
  void recheckGone().catch(() => {});
  const back = trashed.filter(([, inTrash]) => !r.failed?.[inTrash]);
  if (back.length === 1) inTree(tree, () => select(back[0][0]));
  const failed = Object.entries(r.failed ?? {});
  if (failed.length) throw new Error(failedText(failed));
}

/** Deletes paths for good, after asking. */
export async function remove(m: string, paths: string[], why?: string) {
  paths = topmost(paths);
  if (!paths.length) return;
  return removeAsked(m, paths, why, captureTargetWrite(m));
}

async function removeAsked(m: string, paths: string[], why: string | undefined, permitted: () => boolean) {
  if (!permitted()) return void toast(t('files.error.targetChanged'));
  const what = paths.length === 1 ? baseName(paths[0]) : t('files.items', { n: paths.length });
  const ok = await confirmDialog({
    title: t('files.confirm.deleteTitle'),
    message: (why ? why + ' ' : '') + t('files.confirm.delete', { what }),
    confirm: t('files.delete'),
    danger: true,
  });
  if (!ok) return;
  if (!permitted()) return void toast(t('files.error.targetChanged'));
  await attempt(m, () =>
    busy(
      () => t('files.busy.remove', { what: whatOf(paths) }),
      (signal) => filesApi.remove(m, paths, signal),
      { cancellable: true },
    ),
  );
  void reloadDirs(paths.map(parentOf), m);
  void recheckGone().catch(() => {});
}

/** The i-th name beside path's: name-1.ext, name-2.ext… (as the machine
 * names an upload kept beside one of its name). */
export function numbered(path: string, i: number): string {
  const base = baseName(path);
  const dot = base.lastIndexOf('.');
  const ext = dot > 0 ? base.slice(dot) : '';
  return join(parentOf(path), `${base.slice(0, base.length - ext.length)}-${i}${ext}`);
}

/** The first name beside path's (numbered) that nothing on machine m has
 * and no earlier one of claimed took. */
async function freeName(m: string, path: string, claimed: Set<string>): Promise<string> {
  for (let i = 1; i < 1000; i += 20) {
    const names = Array.from({ length: 20 }, (_, k) => numbered(path, i + k)).filter((p) => !claimed.has(p));
    const es = await filesApi.stat(m, names);
    const k = es.findIndex((e) => !e.exists);
    if (k >= 0) {
      claimed.add(names[k]);
      return names[k];
    }
  }
  throw new FilesError('exists', `no free name for ${path}`);
}

/** Merges the failures of the changes one placing made. */
function failedOf(...rs: ReadonlyArray<Result | undefined>): Record<string, string> {
  return Object.assign({}, ...rs.map((r) => r?.failed ?? {}));
}

/** What placing (placeInto) found and was told: which paths go as they
 * are, which kept beside under a free name (a move's), which replace what
 * is there (its paths), and those that cannot. */
interface Placing {
  plain: string[];
  beside: string[];
  replaced: string[];
  failed: Record<string, string>;
}

/** Asks about the names paths would take in dir that are taken there
 * (askConflicts): undefined when cancelled. A copy into the folder it is
 * in is a duplicate ("name copy"), never asked about; nothing replaces a
 * folder it is in. */
async function askPlacing(m: string, paths: readonly string[], dir: string, copy: boolean): Promise<Placing | undefined> {
  const asked = paths.filter((p) => parentOf(p) !== dir);
  const there = new Map<string, boolean>();
  try {
    for (let i = 0; i < asked.length; i += 200) {
      const chunk = asked.slice(i, i + 200);
      const es = await filesApi.stat(
        m,
        chunk.map((p) => join(dir, baseName(p))),
      );
      es.forEach((e, k) => e.exists && there.set(baseName(chunk[k]), !!e.is_dir));
    }
  } catch (e) {
    toast(errorText(e));
    return undefined;
  }
  const candidates: { name: string; how?: Conflict }[] = paths.map((path) => ({
    name: baseName(path),
  }));
  const primary = await chooseSources(candidates);
  if (!primary) return;
  const taken = primary
    .filter((i) => parentOf(paths[i]) !== dir)
    .map((i) => candidates[i].name)
    .filter((n) => there.has(n));
  const home = useStore.getState().machines[m]?.info?.home;
  const decision = taken.length
    ? await askConflicts(taken, (n) => there.get(n)!, shortPath(dir, home), paths.length > 1, true)
    : new Map<string, Conflict>();
  if (!decision) return undefined;
  const out: Placing = { plain: [], beside: [], replaced: [], failed: {} };
  // Claim original names before copies that will take a free sibling name.
  for (const index of [...primary, ...candidates.flatMap((item, i) => (item.how === 'keep' ? [i] : []))]) {
    const p = paths[index];
    const how = candidates[index].how ?? (parentOf(p) === dir ? undefined : decision.get(baseName(p)));
    const target = join(dir, baseName(p));
    if (how === 'skip') continue;
    if (how === 'keep' && !copy) out.beside.push(p);
    else if (how === 'replace' && paths.some((source) => within(source, target))) out.failed[p] = 'exists';
    else {
      if (how === 'replace') out.replaced.push(target);
      out.plain.push(p);
    }
  }
  out.replaced = [...new Set(out.replaced)];
  return out;
}

/** Puts what replacing takes the place of into the trash: the trash's
 * pairs (from → in the trash), the paths still there (failed), and
 * whether placing stops (what no trash takes was not to be deleted for
 * good). */
async function clearPlaces(
  m: string,
  targets: string[],
  permitted: () => boolean,
): Promise<{
  trashed: Array<readonly [string, string]>;
  failed: Record<string, string>;
  cancelled?: boolean;
}> {
  if (!targets.length) return { trashed: [], failed: {} };
  let r: Result;
  try {
    r = await filesApi.trash(m, targets);
  } catch (e) {
    // One path's failure is the answer's.
    r = {
      failed: Object.fromEntries(targets.map((p) => [p, (e as { code?: string }).code ?? 'failed'])),
    };
  }
  const gone = targets.filter((p) => !r.failed?.[p]);
  const trashed = (r.paths ?? []).length === gone.length ? gone.map((p, i) => [p, r.paths![i]] as const) : [];
  const failed = { ...r.failed };
  const noTrash = targets.filter((p) => failed[p] === 'trash_unavailable');
  if (noTrash.length) {
    if (!permitted()) {
      toast(t('files.error.targetChanged'));
      return { trashed, failed, cancelled: true };
    }
    const ok = await confirmDialog({
      title: t('files.confirm.deleteTitle'),
      message: t('files.confirm.noTrash') + ' ' + t('files.confirm.replaceDelete', { what: whatOf(noTrash) }),
      confirm: t('files.delete'),
      danger: true,
    });
    if (!ok) return { trashed, failed, cancelled: true };
    if (!permitted()) {
      toast(t('files.error.targetChanged'));
      return { trashed, failed, cancelled: true };
    }
    let d: Result;
    try {
      d = await filesApi.remove(m, noTrash);
    } catch (e) {
      // One path's failure is the answer's.
      d = {
        failed: Object.fromEntries(noTrash.map((p) => [p, (e as { code?: string }).code ?? 'failed'])),
      };
    }
    for (const p of noTrash) {
      if (d.failed?.[p]) failed[p] = d.failed[p];
      else delete failed[p];
    }
  }
  return { trashed, failed };
}

/** Moves (copy: copies) paths into dir, asking about the names taken
 * there (askPlacing): replaced (what is there goes into the trash first,
 * and Undo puts it back), kept beside (a move under name-1…, a copy as
 * "name copy") or skipped; cancelled, nothing goes. What it did, undefined
 * when it failed or was cancelled. */
async function placeInto(m: string, paths: string[], dir: string, copy: boolean): Promise<Set<string> | undefined> {
  const tree = activeTree();
  const permitted = captureTargetWrite(m);
  if (!permitted()) return void toast(t('files.error.targetChanged'));
  const placing = await askPlacing(m, paths, dir, copy);
  if (!placing) return undefined;
  if (!permitted()) return void toast(t('files.error.targetChanged'));
  const { plain, beside, replaced } = placing;
  const sources = [...plain, ...beside];
  let trashed: Array<readonly [string, string]> = [];
  let moved: Array<readonly [string, string]> = [];
  const r = await attempt(m, () =>
    busy(
      () =>
        t(copy ? 'files.busy.copy' : 'files.busy.move', {
          what: whatOf(sources),
        }),
      async (signal): Promise<Result> => {
        const cleared = await clearPlaces(m, replaced, permitted);
        trashed = cleared.trashed;
        if (cleared.cancelled || !permitted()) {
          if (!cleared.cancelled) toast(t('files.error.targetChanged'));
          const err = new Error('cancelled');
          err.name = 'AbortError';
          throw err;
        }
        // A source whose place is still taken does not go.
        const still = (p: string) => cleared.failed[join(dir, baseName(p))];
        const failed: Record<string, string> = { ...placing.failed };
        for (const p of plain) if (still(p)) failed[p] = still(p);
        const go = plain.filter((p) => !still(p));
        if (copy) {
          const c = go.length ? await filesApi.copy(m, go, dir, signal) : {};
          return { paths: c.paths, failed: failedOf(c, { failed }) };
        }
        const mv = go.length ? await filesApi.move(m, go, dir, signal) : {};
        moved = go.filter((p) => !mv.failed?.[p]).map((p) => [p, join(dir, baseName(p))] as const);
        const claimed = new Set<string>();
        for (const p of beside) {
          if (signal.aborted) break;
          try {
            const to = await freeName(m, join(dir, baseName(p)), claimed);
            await filesApi.rename(m, p, to);
            moved.push([p, to]);
          } catch (e) {
            failed[p] = (e as { code?: string }).code ?? 'failed';
          }
        }
        return {
          paths: moved.map(([, to]) => to),
          failed: failedOf(mv, { failed }),
        };
      },
      { cancellable: true },
    ),
  );
  void reloadDirs([dir, ...(copy ? [] : sources.map(parentOf))], m);
  void recheckGone().catch(() => {});
  if (!copy) followMove(m, moved);
  if (r?.paths?.length) inTree(tree, () => select(r.paths![r.paths!.length - 1]));
  const where = baseName(dir) || dir;
  // A copy that replaced something is undone whole: its copies go into
  // the trash, what they replaced comes back.
  const copies = copy ? (r?.paths ?? []) : [];
  const placed = copy ? copies.length : moved.length;
  if (!placed) {
    // Nothing took the places cleared: Undo puts back what is in the trash.
    if (trashed.length) undoToast(t('files.trashed', { what: whatOf(trashed.map(([p]) => p)) }), () => untrash(m, trashed, tree));
  } else if (copy) {
    if (!trashed.length) return;
    undoToast(t('files.copiedReplacing', { what: whatOf(sources), dir: where }), async () => {
      await undoing(() => filesApi.trash(m, copies));
      await untrash(m, trashed, tree);
    });
  } else {
    const what = whatOf(moved.map(([p]) => p));
    undoToast(
      t(trashed.length ? 'files.movedReplacing' : 'files.moved', {
        what,
        dir: where,
      }),
      async () => {
        await moveBack(m, moved);
        if (trashed.length) await untrash(m, trashed, tree);
      },
    );
  }
  return new Set(moved.map(([source]) => source));
}

/** Moves paths into dir (a drop in the tree, a paste after a cut), asking
 * about names taken there (placeInto): what it did, undefined when it
 * failed or was cancelled. The machine refuses a folder moved into
 * itself, also through a link; the names here only spare it the obvious. */
export async function moveInto(m: string, paths: string[], dir: string): Promise<Set<string> | undefined> {
  paths = topmost(paths).filter((p) => parentOf(p) !== dir && !within(dir, p));
  if (!paths.length) return;
  return placeInto(m, paths, dir, false);
}

/** Undo of a move: each path back where it was, under its old name. */
async function moveBack(m: string, moved: ReadonlyArray<readonly [string, string]>) {
  const back: Array<readonly [string, string]> = [];
  let failure: unknown;
  for (const [from, to] of moved) {
    try {
      await filesApi.rename(m, to, from);
      back.push([to, from]);
    } catch (e) {
      failure ??= e;
    }
  }
  followMove(m, back);
  void reloadDirs([...new Set(moved.flatMap(([from, to]) => [parentOf(from), parentOf(to)]))], m);
  void recheckGone().catch(() => {});
  if (failure) throw new Error(errorText(failure));
}

/** Copies paths into dir, asking about names taken there (placeInto); a
 * copy into the folder it is in is a duplicate, "name copy". */
export async function copyInto(m: string, paths: string[], dir: string) {
  paths = topmost(paths);
  if (!paths.length) return;
  await placeInto(m, paths, dir, true);
}

// All explorers share the same cut until it completes or is replaced.
const claimCut = writeClaims<object>();

/** Pastes the clipboard's paths into dir: moved after a cut, copied
 * otherwise; another machine's are copied over (copyAcross). A cut leaves
 * the clipboard once moved: what failed to move stays in it, and all of it
 * when the move failed. */
export async function paste(m: string, dir: string) {
  const c = useFileClipboard.getState();
  if (!c) return;
  if (c.m === m && !c.cut) return copyInto(m, c.paths, dir);
  const claim = c.cut ? claimCut(c) : undefined;
  if (c.cut && !claim) return;
  let completed;
  try {
    completed = c.m === m ? await moveInto(m, c.paths, dir) : await copyAcross(c.m, c.paths, m, dir);
  } finally {
    claim?.release();
  }
  if (!c.cut || !completed?.size || useFileClipboard.getState() !== c) return;
  // A completed folder includes selected descendants. Skipped, partially
  // read and interrupted sources remain available for retry.
  const remaining = c.paths.filter((path) => {
    for (let p = path; ; p = parentOf(p)) {
      if (completed.has(p)) return false;
      if (p === '/') return true;
    }
  });
  setClipboard(remaining.length ? { ...c, paths: remaining } : undefined);
}

/** Uploads files and folders dropped from outside the page into dir, the
 * folders with everything in them (upload.ts); in the desktop app files
 * of its own machine are copied where they are. It must start during the
 * drop event, which takes the entries. */
export async function dropFiles(m: string, dir: string, items: DataTransferItemList | ArrayLike<DataTransferItem>) {
  if (filesAreOn(m)) {
    const here = droppedItems(items)
      .filter((d) => d.path)
      .map((d) => d.path);
    if (here.length) await copyInto(m, here, dir);
    return;
  }
  const placement = captureUpload(m);
  const { picked, unreadable } = await droppedEntries(items);
  if (!placement.current()) return;
  if (unreadable) toast(t('files.upload.unreadable', { n: unreadable }), 'info');
  await uploadInto(placement, dir, picked);
}

async function uploadRoots(placement: ReturnType<typeof captureUpload>, dir: string, roots: Array<FileSystemEntry | File>) {
  const tree = activeTree();
  try {
    const { picked, unreadable } = await readEntries(roots);
    if (!placement.current()) return;
    if (unreadable) toast(t('files.paste.unreadable', { n: unreadable }), picked.length ? 'info' : 'error');
    if (!picked.length) return;
    inTree(tree, () => {
      if (dir !== treeState().root) setExpanded(dir, true);
    });
    await inTree(tree, () => uploadInto(placement, dir, picked));
  } catch (e) {
    toast(errorText(e));
  }
}

/** Pastes locally copied files or clipboard items onto dir of machine m:
 * copies in place on the desktop app's own machine when local paths exist,
 * and uploads onto remote machines (or for non-file clipboard blobs). Must
 * be called synchronously during the paste event so clipboardData entries are
 * captured before the browser clears them. */
export async function pasteFiles(m: string, dir: string, data: Pick<DataTransfer, 'items' | 'files'>) {
  const placement = captureUpload(m);
  if (filesAreOn(m)) {
    const { paths, fallback } = clipboardLocalPaths(data);
    if (paths.length) {
      if (dir !== treeState().root) setExpanded(dir, true);
      await copyInto(m, paths, dir);
    }
    if (fallback.length) await uploadRoots(placement, dir, fallback);
    return;
  }
  const roots = clipboardRoots(data);
  if (roots.length) await uploadRoots(placement, dir, roots);
}

/** Upload Files… and Upload Folder…: the browser's dialog, then the
 * upload into dir (in the desktop app, copies of its own machine's files
 * where they are). */
export async function uploadChosen(m: string, dir: string, folder: boolean) {
  const placement = captureUpload(m);
  const files = await chooseFiles(folder);
  if (!files.length || !placement.writable()) return;
  const here = filesAreOn(m) ? localPaths(files) : [];
  if (here.length) return copyInto(m, here, dir);
  await uploadInto(placement, dir, pickedFiles(files));
}

/** Opens the status bar's transfers (the uploads' request to show, which
 * the transfers plugin takes). */
export function showTransfers() {
  showTransferPanel();
}

/** Copies text, and says that it did or why it could not. */
export async function copyText(text: string) {
  await copyWithFeedback(text);
}

// ---- the context menu ----

export type { FileMenuOptions };

export function fileMenuEntries(m: string, paths: readonly string[], o: FileMenuOptions = {}): MenuEntry[] {
  return openerFileMenuEntries(m, paths, { ...o, root: o.root ?? treeState().root }, explorerOpHooks);
}

/** What Copy Relative Path counts from for a file open in a pane: the
 * deepest of the explorer's root and m's workspace folders that holds it;
 * none when no such folder does. */
export function relativeRoot(m: string, path: string): string | undefined {
  const explorers = allTrees().flatMap((tr) => {
    const s = tr.store.getState();
    return s.m === m && s.root ? [s.root] : [];
  });
  const roots = [...explorers, ...(terms.layout(m)?.workspaces ?? []).map((w) => w.cwd)];
  return roots.filter((r) => r && r !== path && within(path, r)).sort((a, b) => b.length - a.length)[0];
}

/** Rename File… of a pane that shows path: the explorer shows the file and
 * its name in the tree's rename field (the tree's rename then moves the
 * pane along, followMove). */
export function renameFromPane(m: string, path: string) {
  if (!isPluginOn('files')) return;
  const tree = revealInExplorer(m, path);
  if (tree) inTree(tree, () => setEdit({ kind: 'rename', path }));
}

/** The menu of a pane, and of its tab, that shows the file at path (the
 * editor of a text file, an image, a video, an audio file or a PDF:
 * PaneViewDef.menu, and the media's own right-click), as an editor tab's
 * is in Orca and VS Code: Open in VS Code, Open in Terminal and Open
 * Changes; Reveal in Explorer and in the system's file manager (on the
 * hub's own machine); Copy Path and Copy Relative Path (from the folder of
 * a workspace or the explorer's root that holds it); Download (not from
 * the desktop app's own machine, where the file is already); Rename File…
 * and Properties. */
export function openFileMenu(m: string, path: string): MenuEntry[] {
  if (!path) return [];

  const out: MenuEntry[] = editorPanelEntries(m, path);
  out.push(...pluginMenuEntries({ kind: 'file', m, path }, { includeMedia: true }));
  out.push({
    label: t('files.openInTerminal'),
    icon: createElement(SquareTerminal),
    run: () => void openTerminal(m, parentOf(path)),
  });
  if (changed(m, path))
    out.push({
      label: t('files.openChangesItem'),
      icon: createElement(FileDiff),
      run: () => quickDiff()?.openChanges?.(m, path),
    });
  out.push('sep');
  if (isPluginOn('files'))
    out.push({
      label: t('files.revealInExplorer'),
      icon: createElement(FolderTree),
      run: () => revealInExplorer(m, path),
    });
  out.push(...revealEntries(m, path), 'sep');
  out.push({
    label: t('files.copyPath'),
    icon: createElement(Copy),
    run: () => void copyText(path),
  });
  const root = relativeRoot(m, path);
  if (root)
    out.push({
      label: t('files.copyRelativePath'),
      run: () => void copyText(relativePath(root, path)),
    });
  if (canDownload(m))
    out.push('sep', {
      label: t('files.download'),
      icon: createElement(Download),
      run: () => void startDownload(m, [path]),
    });
  out.push('sep');
  if (isPluginOn('files'))
    out.push({
      label: t('files.renameFile'),
      icon: createElement(Pencil),
      run: () => renameFromPane(m, path),
    });
  out.push({
    label: t('files.properties'),
    icon: createElement(Info),
    run: () => void showProperties(m, [path], () => false),
  });
  return out;
}

/** Whether a version control provider marks the file at path as changed
 * (a decoration with a letter on its row), so its changes can be opened. */
function changed(m: string, path: string): boolean {
  const d = decorationsOf(m, parentOf(path))[baseName(path)];
  return !!d?.badge && !!quickDiff()?.openChanges;
}

/** The context menu for paths (the selection, with the row pointed at
 * first) or, with none, for the tree's root. Folders, files and several of
 * both take what applies to them: several files open at once, are cut,
 * copied, downloaded, trashed or deleted together; a paste or a new
 * entry goes into the folder of the row pointed at. Properties, last, says
 * what they hold (properties.ts). */
export function menuFor(m: string, paths: string[], isDir: (p: string) => boolean, el?: HTMLElement | null): MenuEntry[] {
  return inTreeMenu(activeTree(), () => treeMenu(m, paths, isDir, el));
}

/** Entries whose actions run in tree: a menu runs them after its builder
 * returned, outside the explorer that opened it. */
function inTreeMenu(tree: Tree, build: () => MenuEntry[]): MenuEntry[] {
  const bind = (entries: MenuEntry[]): MenuEntry[] =>
    entries.map((e) =>
      e === 'sep'
        ? e
        : {
            ...e,
            ...(e.run ? { run: () => inTree(tree, e.run!) } : {}),
            ...(e.submenu ? { submenu: bind(e.submenu) } : {}),
          },
    );
  return bind(inTree(tree, build));
}

function treeMenu(m: string, paths: string[], isDir: (p: string) => boolean, el?: HTMLElement | null): MenuEntry[] {
  const s = treeState();
  const root = s.root!;

  const target = paths[0];
  const dir = target ? dirOf(target, isDir(target)) : root;
  const out: MenuEntry[] = [];
  if (target) {
    out.push(...openEntries(m, paths, { isDir, el }));
    if (paths.length === 1) out.push(...revealEntries(m, target));
    if (paths.length === 1 && !isDir(target) && changed(m, target))
      out.push({
        label: t('files.openChangesItem'),
        run: () => quickDiff()?.openChanges?.(m, target),
      });
    out.push(...compareEntries(m, paths, isDir));
  } else {
    // The tree's background: its root.
    out.push({
      label: t('files.openInTerminal'),
      run: () => void openTerminal(m, root),
    });
    out.push(...pluginMenuEntries({ kind: 'dir', m, path: root }, { includeMedia: true }));
    out.push(...revealEntries(m, root));
  }
  // Find in Folder: Project Search over the folder (the row's, else the root).
  const findIn = target ? (isDir(target) && paths.length === 1 ? target : undefined) : root;
  if (findIn) {
    const search = captureServiceAction(m, FILES_PLUGIN, SearchService, (api) => api.findInFolder(m, findIn));
    if (search)
      out.push({
        label: t('files.findInFolder'),
        icon: createElement(Search),
        run: () => void search(),
      });
  }
  out.push('sep');
  out.push(...newEntries(dir));
  if (!target || isDir(target)) out.push(...uploadEntries(m, dir));
  out.push('sep');
  if (target) {
    out.push({
      label: t('files.cut'),
      hint: treeKeys.cut(),
      run: () => clip(m, paths, true, isDir),
    });
    out.push({
      label: t('files.copy'),
      hint: treeKeys.copy(),
      run: () => clip(m, paths, false, isDir),
    });
  }
  const clipboard = useFileClipboard.getState();
  if (clipboard) {
    // Another machine's are copied over.
    const label = clipboard.m === m ? t('files.paste') : t('files.pasteFrom', { machine: machineName(clipboard.m) });
    const permitted = captureTargetWrite(m, clipboard.m);
    out.push({
      label,
      hint: treeKeys.paste(),
      run: () => {
        if (useFileClipboard.getState() !== clipboard) return;
        if (!permitted()) return void toast(t('files.error.targetChanged'));
        void paste(m, dir);
      },
    });
    // A cut not wanted any more: nothing moves (Escape does it too).
    if (clipboard.cut)
      out.push({
        label: t('files.cancelCut'),
        run: () => {
          if (useFileClipboard.getState() === clipboard) setClipboard(undefined);
        },
      });
  }
  if (target && paths.length === 1)
    out.push({
      label: t('files.duplicate'),
      icon: createElement(CopyPlus),
      run: () => void copyInto(m, [target], parentOf(target)),
    });
  out.push('sep');
  if (target) {
    out.push(...pathEntries(m, paths, { root }));
    if (paths.length === 1)
      out.push({
        label: t('files.copyName'),
        run: () => void copyText(baseName(target)),
      });
  } else {
    out.push({ label: t('files.copyPath'), run: () => void copyText(root) });
    if (canDownload(m))
      out.push({
        label: t('files.downloadFolder'),
        icon: createElement(Download),
        run: () => void startDownload(m, [root]),
      });
  }
  if (target) {
    out.push('sep');
    if (paths.length === 1)
      out.push({
        label: t('files.rename'),
        hint: treeKeys.rename(),
        icon: createElement(Pencil),
        run: () => setEdit({ kind: 'rename', path: target }),
      });
    out.push({
      label: t('files.trash'),
      hint: treeKeys.trash(),
      icon: createElement(Trash2),
      run: () => void trash(m, paths),
    });
    out.push({
      label: t('files.deletePermanently'),
      hint: treeKeys.remove(),
      danger: true,
      run: () => void remove(m, paths),
    });
  }
  if (!target) {
    out.push(...viewEntries());
    out.push('sep', ...transferEntries());
  }
  // What the paths (or the root) hold: anchored on the row the menu is about (else the tree).
  out.push('sep', {
    label: t('files.properties'),
    icon: createElement(Info),
    run: () =>
      void (target ? showProperties(m, paths, isDir, rowAnchor(el, target)) : showProperties(m, [root], () => true, el ?? undefined)),
  });
  return out;
}

/** The row of path in the tree el (drawn while in view), else the tree:
 * where Properties of the row opens. */
function rowAnchor(el: HTMLElement | null | undefined, path: string): Element | undefined {
  return el?.querySelector(`[data-path="${CSS.escape(path)}"]`) ?? el ?? undefined;
}

/** What the tree shows and how (the panel's view, in its "⋯" and its
 * empty space's menu, which its header's buttons fold into as it
 * narrows): Refresh, Collapse Folders, hidden files, following the
 * focused terminal (checked while on). */
function viewEntries(): MenuEntry[] {
  const s = treeState();
  return [
    { label: t('files.refresh'), icon: createElement(RefreshCw), run: refresh },
    {
      label: t('files.collapseAll'),
      icon: createElement(ChevronsDownUp),
      run: collapseAll,
    },
    'sep',
    {
      label: t('files.showHidden'),
      icon: createElement(s.hidden ? Check : EyeOff),
      run: () => setHidden(!s.hidden),
    },
    {
      label: t('files.follow'),
      icon: createElement(s.follow ? Check : FolderSync),
      run: () => setFollow(!s.follow),
    },
  ];
}

function newEntries(dir: string): MenuEntry[] {
  return [
    {
      label: t('files.newFile'),
      icon: createElement(FilePlus),
      run: () => setEdit({ kind: 'file', path: dir }),
    },
    {
      label: t('files.newFolder'),
      icon: createElement(FolderPlus),
      run: () => setEdit({ kind: 'folder', path: dir }),
    },
  ];
}

/** Upload Files… and Upload Folder… into dir. */
function uploadEntries(m: string, dir: string): MenuEntry[] {
  return [
    {
      label: t('files.uploadFiles'),
      icon: createElement(Upload),
      run: () => void uploadChosen(m, dir, false),
    },
    {
      label: t('files.uploadFolder'),
      icon: createElement(FolderUp),
      run: () => void uploadChosen(m, dir, true),
    },
  ];
}

const transferEntries = (): MenuEntry[] => [{ label: t('files.showTransfers'), run: showTransfers }];

/** The panel's menu (its header's "⋯"): new entries and uploads into the
 * selected folder (the selected file's, else the root), the selection's
 * download, the view (Refresh, Collapse Folders, hidden files, following)
 * and the transfers. */
export function panelMenu(m: string, isDir: (p: string) => boolean): MenuEntry[] {
  return inTreeMenu(activeTree(), () => panelMenuOf(m, isDir));
}

function panelMenuOf(m: string, isDir: (p: string) => boolean): MenuEntry[] {
  const s = treeState();
  const root = s.root!;
  const cur = s.cursor;
  const dir = cur ? dirOf(cur, isDir(cur)) : root;
  const out: MenuEntry[] = [];
  out.push(...newEntries(dir));
  out.push(...uploadEntries(m, dir), 'sep');
  if (s.selection.length && canDownload(m)) {
    const paths = [...s.selection];
    out.push(
      {
        label: t('files.download'),
        icon: createElement(Download),
        run: () => void startDownload(m, paths),
      },
      'sep',
    );
  }
  out.push(...viewEntries());
  out.push('sep', ...transferEntries());
  return out;
}

export const fileExplorerApi: FileExplorerApi = {
  fileMenuEntries,
  copyText,
  stat: (m, paths) => filesApi.stat(m, paths),
  saveCopy,
  errorText,
  isConflictError: (err): err is ConflictError => err instanceof ConflictError,
  isPartialWriteError: (err) => err instanceof FilesError && err.code === 'partial_write',
};
