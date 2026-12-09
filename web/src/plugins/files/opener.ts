// Lightweight eager FileOpenerService implementation: mutates layout
// synchronously on frame 0 without pulling Monaco, FilesPanel, EditorPane,
// tree, ops, upload, gone, or CSS into the startup entry chunk.
import { create as createStore } from 'zustand';
import { actions } from '../../actions';
import { originOf, whenLoaded } from '../../actions/context';
import type { MenuEntry } from '../../contextMenu';
import { t } from '../../i18n';
import { showPanel } from '../../panelPanes';
import { unsavedPanes } from '../../state/panes';
import { useStore } from '../../state/store';
import { terms } from '../../state/terms';
import * as L from '../../term/layout';
import type { FileOpenerApi, OpenEditorOptions } from '../platform';
import { isPluginOn } from '../registry';
import { errorText, filesApi } from './api';
import { EDITOR_VIEW, FILES_PLUGIN } from './view';

export interface ExplorerOpHooks {
  revealInExplorer(m: string, path: string): void;
  openFolderInExplorer(m: string, dir: string): void;
  revealAndExpand(m: string, path: string): void;
  openFileMenu(m: string, path: string): MenuEntry[];
}

let explorerOps: ExplorerOpHooks | undefined;
let explorerLoader: (() => Promise<void>) | undefined;

/** Wires heavy tree-reveal and menu operations from ops.ts once the explorer chunk loads. */
export function attachExplorerOps(hooks: ExplorerOpHooks): void {
  explorerOps = hooks;
}

/** Returns the wired explorer hooks if ops.ts has loaded, else undefined. */
export function getExplorerOps(): ExplorerOpHooks | undefined {
  return explorerOps;
}

/** Lightweight editor-tab menu used only during the brief window before ops.ts loads. */
export function fallbackOpenFileMenu(m: string, path: string): MenuEntry[] {
  const out: MenuEntry[] = [{ label: t('files.revealInExplorer'), run: () => revealInExplorer(m, path) }];
  loadRevealable(m);
  if (!useStore.getState().viewOnly && useRevealable.getState()[m]) {
    const finder = useStore.getState().machines[m]?.info?.os === 'darwin';
    out.push({
      label: t(finder ? 'files.revealInFinder' : 'files.revealInFileManager'),
      run: () => void revealInSystem(m, path),
    });
  }
  out.push({
    label: t('files.copyPath'),
    run: () => {
      void navigator.clipboard?.writeText(path).catch(() => {});
    },
  });
  return out;
}

/** Sets the lazy explorer loader invoked when reveal/folder operations run before ops.ts loads. */
export function setExplorerLoader(loader: (() => Promise<void>) | undefined): void {
  explorerLoader = loader;
}

function runWithExplorer(fn: (ops: ExplorerOpHooks) => void): void {
  if (explorerOps) {
    fn(explorerOps);
    return;
  }
  void explorerLoader?.().then(() => {
    if (explorerOps) fn(explorerOps);
  });
}

let lastReveal = 0;
/** A strictly increasing reveal token so repeated jumps to the same line trigger again. */
const nextReveal = () => (lastReveal = Math.max(Date.now(), lastReveal + 1));

/** Opens a file in the File Explorer plugin's editor/preview pane: mutates
 * layout synchronously on frame 0 when the machine's layout is already loaded
 * so clicking a file never blocks on loading FilesPanel or Monaco. */
export async function openEditor(m: string, path: string, o: OpenEditorOptions = {}): Promise<string> {
  if (!terms.layout(m)) await whenLoaded(m);
  const preview = !!o.preview;
  const hasLine = typeof o.line === 'number' && o.line > 0;
  const endLine = hasLine && typeof o.endLine === 'number' && o.endLine >= o.line! ? o.endLine : undefined;
  const endCol = endLine !== undefined && typeof o.endCol === 'number' && o.endCol > 0 ? o.endCol : undefined;
  const at = hasLine
    ? {
        line: o.line,
        col: o.col && o.col > 0 ? o.col : 1,
        endLine,
        endCol,
        reveal: nextReveal(),
      }
    : { line: undefined, col: undefined, endLine: undefined, endCol: undefined, reveal: undefined };
  const view = { plugin: FILES_PLUGIN, kind: EDITOR_VIEW, path, ...at };
  const tab = !o.side;
  const layout = terms.layout(m);
  const target = o.workspace ? layout?.workspaces.find((w) => w.id === o.workspace) : undefined;
  const ws = target ?? (layout ? originOf(m, layout, o.from).ws : undefined);
  const openEditors = ws ? L.pluginViews(ws, FILES_PLUGIN, EDITOR_VIEW).map((v) => v.view) : [];
  const place = { tab, from: o.from, focus: o.focus, workspace: target?.id, select: o.select };
  if (openEditors.some((v) => v.path === path)) {
    return actions.openView(m, preview ? view : { ...view, preview: false }, { reuse: (v) => v.path === path, ...place });
  }
  const replaceable = (v: L.PluginView) => preview && v.preview === true && !unsavedPanes(m, [L.viewKey(v.id)]).length;
  return actions.openView(m, { ...view, preview }, { reuse: replaceable, ...place });
}

/** Opens files in editors to keep, one after the other. */
export async function openFiles(m: string, paths: readonly string[]): Promise<void> {
  for (const p of paths) await openEditor(m, p);
}

/** Reveal in Explorer: shows the Files panel immediately and lazily expands
 * and selects path once the explorer tree chunk is loaded. */
export function revealInExplorer(m: string, path: string): void {
  if (!isPluginOn(FILES_PLUGIN)) return;
  showPanel('files');
  runWithExplorer((ops) => ops.revealInExplorer(m, path));
}

/** Opens a folder directly as the File Explorer's root. */
export function openFolderInExplorer(m: string, dir: string): void {
  if (!isPluginOn(FILES_PLUGIN)) return;
  showPanel('files');
  runWithExplorer((ops) => ops.openFolderInExplorer(m, dir));
}

/** Checks via lightweight stat whether path is a directory; if so, opens the
 * Files panel and lazily reveals+expands it, returning true. Returns false
 * immediately for files or errors without loading the explorer UI. */
export async function openFolder(m: string, path: string): Promise<boolean> {
  if (!isPluginOn(FILES_PLUGIN)) return false;
  let entry;
  try {
    [entry] = await filesApi.stat(m, [path]);
  } catch {
    return false;
  }
  if (!entry?.exists || !entry.is_dir || entry.error) return false;
  showPanel('files');
  if (!explorerOps) await explorerLoader?.();
  (explorerOps as ExplorerOpHooks | undefined)?.revealAndExpand(m, entry.path);
  return true;
}

/** Whether Reveal in Finder / File Manager is offered for each machine. */
export const useRevealable = createStore<Record<string, boolean>>(() => ({}));
const askingRevealable = new Set<string>();

/** Asks the hub, once per page, whether machine m's paths can be shown in
 * the system's file manager; another machine than the hub's own cannot. */
export function loadRevealable(m: string | undefined): void {
  if (!m || m in useRevealable.getState() || askingRevealable.has(m)) return;
  if (useStore.getState().machines[m]?.kind !== 'local') {
    useRevealable.setState({ [m]: false });
    return;
  }
  askingRevealable.add(m);
  filesApi
    .revealAvailable(m)
    .then((ok) => useRevealable.setState({ [m]: ok }))
    .catch(() => {})
    .finally(() => askingRevealable.delete(m));
}

/** Opens path in Finder / system file manager on the hub host. */
export async function revealInSystem(m: string, path: string): Promise<void> {
  try {
    await filesApi.reveal(m, path);
  } catch (e) {
    useStore.getState().toast(errorText(e), undefined, undefined, 'error');
  }
}

export const fileOpenerApi: FileOpenerApi = {
  openEditor,
  openFiles,
  openFolder,
  revealInExplorer,
  openFolderInExplorer,
  loadRevealable,
  useRevealable,
  revealInSystem,
};
