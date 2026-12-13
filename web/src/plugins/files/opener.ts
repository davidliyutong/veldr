// Lightweight eager FileOpenerService implementation: mutates layout
// synchronously on frame 0 without pulling Monaco, FilesPanel, EditorPane,
// tree, ops, upload, gone, or CSS into the startup entry chunk.
import { createElement } from 'react';
import { Download, FolderOpen } from 'lucide-react';
import { create as createStore } from 'zustand';
import { actions, current } from '../../actions';
import { originOf, whenLoaded } from '../../actions/context';
import type { MenuEntry } from '../../contextMenu';
import { canDownload, startDownload } from '../../transfers/download';
import { t } from '../../i18n';
import { isMac, keyLabel } from '../../commands/keys';
import { parentOf, relativePath } from '../../lib/paths';
import { hasSqliteExtension } from '../../lib/sqliteSniff';
import { showPanel } from '../../workbench/panelPanes';
import { unsavedPanes, withView } from '../../state/panes';
import { useStore } from '../../state/store';
import { terms } from '../../state/terms';
import * as L from '../../workbench/layout';
import { copyWithFeedback } from '../../ui/toast';
import {
  DatabasesService,
  resolveService,
  serviceRegistry,
  type FileMenuOptions,
  type FileOpenerApi,
  type OpenEditorOptions,
} from '../platform';
import { isPluginOn, pluginMenuEntries } from '../registry';
import { pathRef } from '../../objects';
import { errorText, filesApi } from './api';
import { EDITOR_VIEW, FILES_PLUGIN } from './view';

export interface ExplorerOpHooks {
  revealInExplorer(m: string, path: string): void;
  openFolderInExplorer(m: string, dir: string): void;
  revealAndExpand(m: string, path: string): void;
  openFileMenu(m: string, path: string): MenuEntry[];
}

let explorerOps: ExplorerOpHooks | undefined;
let explorerReady = false;
let explorerLoader: (() => Promise<void>) | undefined;

/** Wires heavy tree-reveal and menu operations from ops.ts once the explorer chunk loads. */
export function attachExplorerOps(hooks: ExplorerOpHooks): void {
  explorerOps = hooks;
}

/** Tracks whether explorer services are currently active for this activation cycle. */
export function setExplorerReady(ready: boolean): void {
  explorerReady = ready;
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
  if (explorerReady && explorerOps) {
    fn(explorerOps);
    return;
  }
  if (!explorerLoader) {
    if (explorerOps) fn(explorerOps);
    return;
  }
  void explorerLoader().then(() => {
    if (explorerReady && explorerOps) fn(explorerOps);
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
  if ((!explorerReady || !explorerOps) && explorerLoader) await explorerLoader();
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

/** Open to the Side: the file in an editor to keep, split beside the focused pane. */
export function openToSide(m: string, path: string): Promise<string> {
  return openEditor(m, path, { side: true });
}

/** Shows a file in the preview editor and gives the keyboard back to el. */
export async function quickLook(m: string, path: string, el?: HTMLElement | null): Promise<void> {
  await openEditor(m, path, { preview: true, focus: false });
  el?.focus();
}

/** A new terminal in dir, beside the focused pane (else in a new tab). */
export async function openTerminal(m: string, dir: string): Promise<void> {
  const layout = terms.layout(m);
  const from = layout && current()?.m === m ? L.focusedPane(layout) : undefined;
  try {
    const address = await terms.run(m, { split: true, cwd: dir }, (l, a) => {
      const next = from ? L.splitPane(l, from, 'horizontal', { terminal: a }) : l;
      return next === l ? L.openTerminal(l, a) : next;
    });
    if (address) {
      terms.mutate(m, (l) => L.focusPane(l, address));
      withView(m, address, (h) => h.focus());
    }
  } catch (e) {
    useStore.getState().toast(errorText(e), undefined, undefined, 'error');
  }
}

/** Reveal in Finder (Reveal in File Manager elsewhere) for path, when the
 * hub offers it for m. */
export function revealEntries(m: string, path: string): MenuEntry[] {
  loadRevealable(m);
  if (useStore.getState().viewOnly || !useRevealable.getState()[m]) return [];
  const finder = useStore.getState().machines[m]?.info?.os === 'darwin';
  return [
    {
      label: t(finder ? 'files.revealInFinder' : 'files.revealInFileManager'),
      icon: createElement(FolderOpen),
      run: () => void revealInSystem(m, path),
    },
  ];
}

const openKeyHint = () => (isMac ? keyLabel('cmd+o') : '↵');
const dirOfPath = (path: string, dir: boolean) => (dir ? path : parentOf(path));

/** Lightweight eager file context-menu entries (matching ops.ts's
 * fileMenuEntries) so cold right-clicks in Chat transcripts, Markdown previews,
 * and pane headers offer Reveal, Open to the Side, Quick Look, Open in Terminal,
 * Open in VS Code, Copy Path, and Download before FileExplorerService loads. */
export function openerFileMenuEntries(m: string, paths: readonly string[], o: FileMenuOptions = {}): MenuEntry[] {
  if (!paths.length) return [];
  const isDir = o.isDir ?? (() => false);
  const files = paths.filter((p) => !isDir(p));
  const one = paths.length === 1 ? paths[0] : undefined;
  const openItems: MenuEntry[] = [];
  if (files.length) {
    if (!o.omitOpen) openItems.push({ label: t('files.open'), hint: openKeyHint(), run: () => void openFiles(m, files) });
    openItems.push({
      label: t('files.openToSide'),
      run: () => void files.reduce((p, f) => p.then(() => openToSide(m, f)), Promise.resolve<unknown>(undefined)),
    });
  }
  if (one && files.length)
    openItems.push({ label: t('files.quickLook'), hint: keyLabel('space'), run: () => void quickLook(m, one, o.el) });
  if (one && !isDir(one) && isPluginOn(DatabasesService.id) && hasSqliteExtension(one)) {
    openItems.push({
      label: t('files.openInDatabaseViewer'),
      run: () => {
        const db = serviceRegistry.get(DatabasesService);
        if (db) void db.openDatabaseTab(m, { path: one });
        else void resolveService(DatabasesService).then((loaded) => loaded?.openDatabaseTab(m, { path: one }));
      },
    });
  }
  if (one) openItems.push(...pluginMenuEntries(pathRef(m, one, isDir(one)), { includeMedia: true }));
  if (one) openItems.push({ label: t('files.openInTerminal'), run: () => void openTerminal(m, dirOfPath(one, isDir(one))) });

  const pathItems: MenuEntry[] = [
    { label: t('files.copyPath'), run: () => void copyWithFeedback(paths.join('\n')) },
    { label: t('files.copyRelativePath'), run: () => void copyWithFeedback(paths.map((p) => relativePath(o.root, p)).join('\n')) },
  ];
  if (canDownload(m)) {
    pathItems.push('sep', { label: t('files.download'), icon: createElement(Download), run: () => void startDownload(m, [...paths]) });
  }

  const out: MenuEntry[] = [...openItems, 'sep', ...pathItems];
  if (o.reveal !== false && paths.length === 1 && isPluginOn(FILES_PLUGIN)) {
    out.push('sep', { label: t('files.revealInExplorer'), run: () => revealInExplorer(m, paths[0]) });
  }
  if (paths.length === 1) out.push(...revealEntries(m, paths[0]));
  return out;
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
  fileMenuEntries: openerFileMenuEntries,
};
