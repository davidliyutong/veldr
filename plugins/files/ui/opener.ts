import { commandWindow } from '@workspace/ui/window';
// @state editor-placement | Foreground file, machine and editor pane | another opening, focus change or retired provider | resolve active companions again | dismiss the old choice and retain the editor | Current layout and explicit client preference
// @state-input plugin-activation | An open picker belongs to the panel registration that supplied the choice
// @state-input terminal-layout | A moved focus or replaced editor cannot receive the previous choice
// @state-input window-access | An interrupted probe cannot redirect a path into another editor
// @state-input machine-list | A new target under the same machine id invalidates the old placement
// Lightweight eager FileOpenerService implementation: mutates layout
// synchronously on frame 0 without pulling Monaco, FilesPanel, EditorPane,
// tree, ops, upload, gone, or CSS into the startup entry chunk.
import { createElement } from 'react';
import { storage } from '@workspace/client-core/brand';
import { pick } from '@workspace/ui/Dropdown';
import { Check, Download, FolderOpen } from 'lucide-react';
import { create as createStore } from 'zustand';
import { actions, current } from '@host/workspace';
import { captureServiceAction, capturePlacement, originOf, whenLoaded } from '@host/actionContext';
import type { MenuEntry } from '@workspace/ui/contextMenu';
import { canDownload, startDownload } from '@host/transfers';
import { t } from '@host/i18n';
import { isMac, keyLabel } from '@workspace/input/keys';
import { parentOf, relativePath } from '@host/paths';
import { hasSqliteExtension } from '@host/sqliteSniff';
import { showPanel } from '@host/panelPanes';
import { hasUnsaved } from '@host/unsaved';
import { withView } from '@workspace/terminal/panes';
import { loadPref, savePref, useStore } from '@host/windowState';
import type { PanelDef } from '@host/contributions';
import { terms, useTerms } from '@host/terminals';
import { useSettings } from '@host/settings';
import { useAccess } from '@host/access';
import * as L from '@host/layout';
import { copyWithFeedback } from '@workspace/ui/toast';
import { DatabasesService, type FileMenuOptions, type FileOpenerApi, type OpenEditorOptions } from '@host/services';
import { activePanels, capturePanel, isPluginOn, pluginMenuEntries, usePluginList } from '@host/registry';
import { commandItem, commandsFor } from '@host/commands';
import { pathRef } from '@workspace/ui/objects';
import { errorText, filesApi } from './api';
import { editorExtension, EDITOR_VIEW, FILES_PLUGIN } from './view';

export interface ExplorerOpHooks {
  revealInExplorer(m: string, path: string): void;
  openFolderInExplorer(m: string, dir: string): void;
  revealAndExpand(m: string, path: string): void;
  openFileMenu(m: string, path: string): MenuEntry[];
}

let explorerOps: ExplorerOpHooks | undefined;
let explorerLoader: (() => Promise<void>) | undefined;

let explorerSignal: AbortSignal | undefined;
export function bindExplorer(loader: () => Promise<void>, signal?: AbortSignal) {
  explorerSignal = signal;
  explorerLoader = loader;
  explorerOps = undefined;
  return () => {
    if (explorerLoader !== loader) return;
    explorerSignal = undefined;
    explorerLoader = undefined;
    explorerOps = undefined;
    latestOpen?.abort();
    latestOpen = undefined;
  };
}

export function attachExplorerOps(hooks: ExplorerOpHooks) {
  explorerOps = hooks;
}

export function getExplorerOps() {
  return explorerOps;
}

export function databaseEntries(m: string, path: string): MenuEntry[] {
  if (!hasSqliteExtension(path)) return [];
  const open = captureServiceAction(m, FILES_PLUGIN, DatabasesService, (db) => void db.openDatabaseTab(m, { path }));
  return open ? [{ label: t('files.openInDatabaseViewer'), run: () => void open() }] : [];
}

/** Lightweight editor-tab menu used only during the brief window before ops.ts loads. */
export function fallbackOpenFileMenu(m: string, path: string): MenuEntry[] {
  const out: MenuEntry[] = [
    ...editorPanelEntries(m, path),
    {
      label: t('files.revealInExplorer'),
      run: () => revealInExplorer(m, path),
    },
  ];
  out.push(...revealEntries(m, path), {
    label: t('files.copyPath'),
    run: () => void copyWithFeedback(path),
  });
  return out;
}

function runWithExplorer(m: string, fn: (ops: ExplorerOpHooks) => void): void {
  if (explorerOps) return fn(explorerOps);
  const load = explorerLoader;
  const placed = capturePlacement(m);
  if (load)
    void load().then(() => {
      if (placed() && load === explorerLoader && explorerOps) fn(explorerOps);
    });
}

let lastReveal = 0;
/** A strictly increasing reveal token so repeated jumps to the same line trigger again. */
const nextReveal = () => (lastReveal = Math.max(Date.now(), lastReveal + 1));

/** Opens a file in the File Explorer plugin's editor/preview pane: mutates
 * layout synchronously on frame 0 when the machine's layout is already loaded
 * so clicking a file never blocks on loading FilesPanel or Monaco. */
export function openEditor(m: string, path: string, o: OpenEditorOptions = {}): Promise<string> {
  return openWithPanel(m, path, o);
}

// Resolve a companion after opening the editor. A picker must never delay
// returning the pane key to callers that are about to reveal a location.
let latestOpen: AbortController | undefined;
async function openWithPanel(m: string, path: string, o: OpenEditorOptions, choice?: PanelDef | null): Promise<string> {
  const foreground = o.focus !== false && o.select !== false;
  const token = new AbortController();
  if (foreground) {
    latestOpen?.abort();
    latestOpen = token;
  }
  const explicit = choice && capturePanel(m, choice);
  const key = await openEditorPane(m, path, o);
  if (choice === null || !foreground) return key;
  const ext = editorExtension(path);
  if (!ext) return key;
  const placed = capturePlacement(m);
  const stillHere = () => {
    const here = current();
    if (!placed() || token.signal.aborted || latestOpen !== token || !isPluginOn(FILES_PLUGIN) || here?.m !== m || here.focused !== key)
      return false;
    const leaf = L.findLeaf(here.layout, key);
    return !!leaf && L.isPluginLeaf(leaf) && leaf.view.plugin === FILES_PLUGIN && leaf.view.kind === EDITOR_VIEW && leaf.view.path === path;
  };
  if (!stillHere()) return key;
  const preferred = preferredPanel(ext);
  const panels = companionPanels(m, ext);
  if (choice) {
    if (explicit?.() && panels.includes(choice)) showPanel(choice.id);
  } else if (preferred !== undefined) {
    // A disabled preference must not silently switch to another provider.
    if (preferred && panels.some((p) => p.id === preferred)) showPanel(preferred);
  } else if (panels.length === 1) {
    showPanel(panels[0]!.id);
  } else if (panels.length > 1) {
    const label = t('files.choosePanel', { ext });
    const owners = panels.map((panel) => capturePanel(m, panel));
    const valid = () =>
      stillHere() &&
      preferredPanel(ext) === undefined &&
      owners.every((current) => current()) &&
      companionPanels(m, ext).length === panels.length;
    const check = () => {
      if (!valid()) token.abort();
    };
    const stop = [
      useTerms.subscribe(check),
      useStore.subscribe(check),
      useAccess.subscribe(check),
      useSettings.subscribe(check),
      usePluginList.subscribe(check),
    ];
    void pick(
      { x: commandWindow().innerWidth / 2, y: commandWindow().innerHeight / 3 },
      {
        label,
        signal: token.signal,
        placeholder: label,
        items: [{ value: '', label: t('files.editorOnly') }, ...panels.map((p) => ({ value: p.id, label: t(p.title) }))],
      },
    )
      .then((id) => {
        const panel = panels.find((p) => p.id === id);
        if (panel && valid()) showPanel(panel.id);
      })
      .finally(() => {
        for (const off of stop) off();
      });
  }
  return key;
}

async function openEditorPane(m: string, path: string, o: OpenEditorOptions): Promise<string> {
  if (!terms.layoutSynced(m)) {
    const owner = explorerLoader;
    const placed = capturePlacement(m);
    const read = await whenLoaded(m, explorerSignal);
    if (!placed() || !read() || owner !== explorerLoader) return '';
  }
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
    : {
        line: undefined,
        col: undefined,
        endLine: undefined,
        endCol: undefined,
        reveal: undefined,
      };
  const view = { plugin: FILES_PLUGIN, kind: EDITOR_VIEW, path, ...at };
  const tab = !o.side;
  const layout = terms.presented(m);
  const target = o.workspace ? layout?.workspaces.find((w) => w.id === o.workspace) : undefined;
  const ws = target ?? (layout ? originOf(m, layout, o.from).ws : undefined);
  const openEditors = ws ? L.pluginViews(ws, FILES_PLUGIN, EDITOR_VIEW).map((v) => v.view) : [];
  const place = {
    tab,
    from: o.from,
    focus: o.focus,
    workspace: target?.id,
    select: o.select,
  };
  if (openEditors.some((v) => v.path === path)) {
    return actions.openView(m, preview ? view : { ...view, preview: false }, {
      reuse: (v) => v.path === path,
      ...place,
    });
  }
  const replaceable = (v: L.PluginView) => preview && v.preview === true && !hasUnsaved(m, L.viewKey(v.id));
  return actions.openView(m, { ...view, preview }, { reuse: replaceable, ...place });
}

/** Opens files in editors to keep, one after the other. */
export async function openFiles(m: string, paths: readonly string[]): Promise<void> {
  const owner = explorerLoader;
  for (const [i, p] of paths.entries()) {
    if (explorerLoader !== owner) return;
    await openWithPanel(m, p, {}, i === paths.length - 1 ? undefined : null);
  }
}

/** Reveal in Explorer: shows the Files panel immediately and lazily expands
 * and selects path once the explorer tree chunk is loaded. */
export function revealInExplorer(m: string, path: string): void {
  if (!isPluginOn(FILES_PLUGIN)) return;
  showPanel('files');
  runWithExplorer(m, (ops) => ops.revealInExplorer(m, path));
}

/** Opens a folder directly as the File Explorer's root. */
export function openFolderInExplorer(m: string, dir: string): void {
  if (!isPluginOn(FILES_PLUGIN)) return;
  showPanel('files');
  runWithExplorer(m, (ops) => ops.openFolderInExplorer(m, dir));
}

/** Checks via lightweight stat whether path is a directory; if so, opens the
 * Files panel and lazily reveals+expands it, returning true. Returns false
 * immediately for files or errors without loading the explorer UI. */
export async function openFolder(m: string, path: string, current = capturePlacement(m)): Promise<boolean> {
  if (!current() || !isPluginOn(FILES_PLUGIN)) return false;
  const load = explorerLoader;
  let entry;
  try {
    [entry] = await filesApi.stat(m, [path], explorerSignal);
  } catch {
    return false;
  }
  if (!current() || load !== explorerLoader || !isPluginOn(FILES_PLUGIN) || !entry?.exists || !entry.is_dir || entry.error) return false;
  showPanel('files');
  if (!explorerOps && load) await load();
  if (current() && load === explorerLoader && isPluginOn(FILES_PLUGIN)) getExplorerOps()?.revealAndExpand(m, entry.path);
  return true;
}

/** Whether Reveal in Finder / File Manager is offered for each machine. */
export const useRevealable = createStore<Record<string, boolean>>(() => ({}));
const askingRevealable = new Set<string>();

/** Asks the hub, once per page, whether machine m's paths can be shown in
 * the system's file manager; another machine than the hub's own cannot. */
export function loadRevealable(m: string | undefined): void {
  if (!m || m in useRevealable.getState() || askingRevealable.has(m)) return;
  const machine = useStore.getState().machines[m];
  if (!machine) return;
  if (machine.kind !== 'local') {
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
  const active = current();
  const from = active?.m === m ? active.focused : undefined;
  const leaf = active && from && L.findLeaf(active.layout, from);
  if (L.isHeld(from)) return;
  try {
    const address = await terms.run(m, { split: true, cwd: dir }, (l, a) => {
      const next = from && leaf && L.samePane(leaf, L.findLeaf(l, from)) ? L.splitPane(l, from, 'horizontal', { terminal: a }) : l;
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
  if (!useRevealable.getState()[m]) return [];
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
export const dirOf = (path: string, dir: boolean) => (dir ? path : parentOf(path));

function companionPanels(m: string, ext: string): PanelDef[] {
  const panels = activePanels(m);
  const counts = new Map<string, number>();
  for (const { id } of panels) counts.set(id, (counts.get(id) ?? 0) + 1);
  return panels.filter((p) => p.editorExtensions?.includes(ext) && counts.get(p.id) === 1);
}

const preferenceKey = (ext: string) => 'files.companion.' + ext;
function preferredPanel(ext: string) {
  // An explicit editor-only choice has always been persisted as null.
  const id = loadPref<unknown>(preferenceKey(ext), undefined);
  if (id === null) return null;
  return typeof id === 'string' && id ? id : undefined;
}

export function editorPanelEntries(m: string, path: string): MenuEntry[] {
  const ext = editorExtension(path);
  if (!ext) return [];
  const panels = companionPanels(m, ext);
  const id = preferredPanel(ext);
  if (!panels.length && id === undefined) return [];
  const placed = capturePlacement(m);
  const owner = explorerLoader;
  const valid = () => placed() && explorerLoader === owner && isPluginOn(FILES_PLUGIN);
  const choices = panels.map((panel) => ({
    panel,
    current: capturePanel(m, panel),
  }));
  const unchanged = () => valid() && preferredPanel(ext) === id;
  const selected = panels.find((p) => p.id === id);
  const entries: MenuEntry[] = choices.map(({ panel, current }) => ({
    label: t('files.openWithPanel', { panel: t(panel.title) }),
    run: () => {
      if (valid() && current()) void openWithPanel(m, path, {}, panel);
    },
  }));
  if (selected || (id === undefined && panels.length > 0))
    entries.push({
      label: t('files.editorOnly'),
      run: () => {
        if (valid()) void openWithPanel(m, path, {}, null);
      },
    });
  entries.push({
    label: t('files.defaultForExtension', { ext }),
    submenu: [
      {
        label: t('files.editorOnly'),
        icon: id === null ? createElement(Check) : undefined,
        run: () => {
          if (unchanged()) savePref(preferenceKey(ext), null);
        },
      },
      {
        label: t('files.automaticPanel'),
        icon: id === undefined ? createElement(Check) : undefined,
        run: () => {
          if (unchanged()) storage.remove(preferenceKey(ext));
        },
      },
      ...(id && !selected
        ? [
            {
              label: t('files.missingPanel'),
              icon: createElement(Check),
              disabled: true,
              disabledReason: { text: t('files.fixPanel') },
            },
          ]
        : []),
      ...choices.map(({ panel, current }) => ({
        label: t(panel.title),
        icon: selected === panel ? createElement(Check) : undefined,
        run: () => {
          if (unchanged() && current()) savePref(preferenceKey(ext), panel.id);
        },
      })),
    ],
  });
  return entries;
}

// The same path actions are available before and after the explorer loads.
export function openEntries(m: string, paths: readonly string[], o: FileMenuOptions): MenuEntry[] {
  const isDir = o.isDir ?? (() => false);
  const files = paths.filter((p) => !isDir(p));
  const one = paths.length === 1 ? paths[0] : undefined;
  const openItems: MenuEntry[] = [];
  if (files.length) {
    if (!o.omitOpen)
      openItems.push({
        label: t('files.open'),
        hint: openKeyHint(),
        run: () => void openFiles(m, files),
      });
    openItems.push({
      label: t('files.openToSide'),
      run: () => void files.reduce((p, f) => p.then(() => openToSide(m, f)), Promise.resolve<unknown>(undefined)),
    });
  }
  if (one && files.length)
    openItems.push({
      label: t('files.quickLook'),
      hint: keyLabel('space'),
      run: () => void quickLook(m, one, o.el),
    });
  if (one && files.length) openItems.push(...editorPanelEntries(m, one));
  if (one && !isDir(one)) openItems.push(...databaseEntries(m, one));
  if (one) openItems.push(...pluginMenuEntries(pathRef(m, one, isDir(one)), { includeMedia: true }));
  else if (paths.length > 1) {
    const refs = paths.map((p) => pathRef(m, p, isDir(p)));
    openItems.push(...commandsFor(refs).map((id) => commandItem(id, refs)));
  }
  if (one)
    openItems.push({
      label: t('files.openInTerminal'),
      run: () => void openTerminal(m, dirOf(one, isDir(one))),
    });

  return openItems;
}

export function pathEntries(m: string, paths: readonly string[], o: FileMenuOptions): MenuEntry[] {
  const pathItems: MenuEntry[] = [
    {
      label: t('files.copyPath'),
      run: () => void copyWithFeedback(paths.join('\n')),
    },
    {
      label: t('files.copyRelativePath'),
      run: () => void copyWithFeedback(paths.map((p) => relativePath(o.root, p)).join('\n')),
    },
  ];
  if (canDownload(m)) {
    pathItems.push('sep', {
      label: t('files.download'),
      icon: createElement(Download),
      run: () => void startDownload(m, [...paths]),
    });
  }

  return pathItems;
}

export function openerFileMenuEntries(
  m: string,
  paths: readonly string[],
  o: FileMenuOptions = {},
  explorer: Pick<ExplorerOpHooks, 'openFolderInExplorer' | 'revealInExplorer'> = fileOpenerApi,
): MenuEntry[] {
  if (!paths.length) return [];
  const out: MenuEntry[] = [...openEntries(m, paths, o), 'sep', ...pathEntries(m, paths, o)];
  if (paths.length === 1) {
    const path = paths[0];
    if (o.reveal !== false && isPluginOn(FILES_PLUGIN)) {
      const directory = o.isDir?.(path);
      out.push('sep', {
        label: t(directory ? 'menu.openInExplorer' : 'files.revealInExplorer'),
        run: () => (directory ? explorer.openFolderInExplorer(m, path) : explorer.revealInExplorer(m, path)),
      });
    }
    out.push(...revealEntries(m, path));
  }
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
