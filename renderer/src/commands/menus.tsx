import { commandWindow } from '@workspace/ui/window';
// Context menus of pane headers (also their "more" button), tabs,
// workspaces and the terminals' text, and of several tabs or workspaces
// selected together (workbench/multiSelect.ts). Machines supplies its own menus.
// An item
// of a command is the command's (commandItem.ts: its name, icon, key,
// whether it can run and why not, its guard), given the pane, tab,
// workspace or machine the menu is of as its targets (objects.ts); the
// others (copying a path, moving) are
// built here. A view-only page has no items that change anything (the
// terminals' text keeps copying, opening links and the actions on its
// selection), so elsewhere the browser's menu shows.

import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowRightLeft,
  ArrowUp,
  Check,
  ClipboardPaste,
  Copy,
  CornerDownLeft,
  Download,
  Eraser,
  ExternalLink,
  Eye,
  FolderDown,
  FolderOpen,
  FolderPlus,
  FolderSearch,
  Link,
  Minimize2,
  PanelRight,
  Search,
  Settings,
  SquareTerminal,
  TextSelect,
  X,
} from 'lucide-react';
import { actions, holdFor, tabCaption, tabName, tabsPanes, workspaceTitle } from '../actions';
import { capturePlacement, current as shownContext, guardClose } from '../actions/context';
import { pathMenu } from '../actions/pathMenu';
import { captureLayoutWrite, captureTab } from '../workbench/layoutTarget';
import { captureNavigation, captureWrite } from '../state/writeContext';
import { commandItem } from './commandItem';
import { detachedRecordForTab, dockCurrentTab, isDetachedWindow, openDetachedTab, useDetachedTabs } from '../workbench/detachedWindow';
import { pathRef, type FileRef, type DirRef, type ObjectRef } from '@workspace/ui/objects';
import { describeView, leafView, newTabGroups, paneView, pluginMenuEntries } from '../plugin-host/registry';
import type { NewTabItem } from '../plugin-host/api';
import { openMenu, openMenuAt, ownedMenu, type MenuEntry, type MenuItem } from '@workspace/ui/contextMenu';
import { selectionMenuItems, type SelectionAnchor } from '../actions/selectionActions';
import { downloadDialog } from '@workspace/ui/dialogState';
import { canDownload, downloadPath } from '../plugin-host/platform/transfers';
import { t } from '../i18n';
import { commandEnabled, keyHint } from './keymap';
import { resolvePath, safeUrl, type LinkContext } from '@workspace/terminal/links';
import { openLink } from '../terminal/openLink';
import { useWindowUI, useStore } from '../state/store';
import { because, unless } from './menuDisabled';
import { programEntries } from '../terminal/programs';
import { copyWithFeedback } from '@workspace/ui/toast';
import { captureFileOpener } from '../actions/views';
import { terms } from '../state/terms';
import * as L from '../core/layout';
import { wsByMachine } from '../workbench/multiSelect';
import { moveToSidebar, panelOfView } from '../workbench/panelPanes';

/** A command's key, as menu items show it; none when it is unbound. */
const hint = (action: string) => keyHint(action) || undefined;

const workspaceOf = (m: string, ws: string) => terms.presented(m)?.workspaces.find((w) => w.id === ws);

/** The targets of a pane's, a tab's or a workspace's items. */
const paneRef = (m: string, pane: string): ObjectRef[] => [{ kind: 'pane', m, pane }];
const tabRefs = (m: string, ws: string, keys: readonly string[]): ObjectRef[] => keys.map((tab) => ({ kind: 'tab', m, ws, tab }));
const wsRef = (m: string, ws: string): ObjectRef[] => [{ kind: 'workspace', m, ws }];

/** The new-tab button's menu: the kinds of tab, Terminal first, then what
 * each plugin that is on offers (plugin order, a separator between
 * plugins: newTabGroups). The tab opens in workspace ws of machine m. */
export function newTabMenu(m: string, ws: string): MenuEntry[] {
  const session = captureLayoutWrite(m);
  // Some tab kinds use the displayed workspace implicitly. A detached
  // window's workspace can differ from the shared layout's selection.
  const current = () => {
    const shown = shownContext();
    return session() && shown?.m === m && shown.ws?.id === ws;
  };
  const groups = newTabGroups(m, current);
  const entry = (item: NewTabItem): MenuItem => ({
    label: item.label ?? t(item.title),
    icon: <item.icon />,
    run: () => void item.run(m, ws),
  });
  // The kinds of tab in one row of tiles, the Terminal first; then each
  // plugin's own list (a chat's agents, the Web Apps).
  const out: MenuEntry[] = [
    { ...commandItem('tab.new', wsRef(m, ws), { label: t('tab.newKind.terminal'), icon: <SquareTerminal /> }), inline: true },
    ...groups.flatMap((group) => group.filter((item) => item.kind).map((item) => ({ ...entry(item), inline: true }))),
  ];
  for (const group of groups) {
    const listed = group.filter((item) => !item.kind);
    if (listed.length) out.push('sep', ...listed.map(entry));
  }
  return ownedMenu(out, current);
}

/** The entries a plugin or legacy-adapted pane adds to its header's and tab's
 * menus (PaneViewDef.menu), with a separator after them; none while its plugin
 * is off. */
function viewEntries(m: string, leaf: L.Leaf | null | undefined): MenuEntry[] {
  const view = leaf ? leafView(leaf) : undefined;
  if (!view) return [];
  const { def, on } = paneView(view.plugin, view.kind, m);
  const own = on ? (def?.menu?.(m, view) ?? []) : [];
  return own.length ? [...own, 'sep'] : [];
}

function viewPlace(m: string, { path, directory }: ReturnType<typeof describeView>) {
  if (path && path !== directory) return pathRef(m, path);
  if (directory) return pathRef(m, directory, true);
}

function panePlace(m: string, leaf: L.Leaf | null | undefined, pane: string) {
  if (!leaf) return;
  if (L.isPreviewLeaf(leaf)) return leaf.preview.path ? pathRef(m, leaf.preview.path) : undefined;
  const view = leafView(leaf);
  if (view) return viewPlace(m, describeView(m, view));
  const cwd = terms.directory(m, pane);
  return cwd ? pathRef(m, cwd, true) : undefined;
}

function copyPlace(place: FileRef | DirRef): MenuItem {
  return { label: t(place.kind === 'file' ? 'menu.copyPath' : 'menu.copyDirectory'), icon: <Copy />, run: () => copyPath(place.path) };
}

/** A pane's menu: what it is (a terminal's name, VS Code's window, a
 * preview's file), splitting it (a new terminal in its directory), showing
 * it alone, moving it to another workspace, a terminal's folder in VS Code, closing it. */
export function paneMenu(m: string, pane: string): MenuEntry[] {
  if (L.isHeld(pane)) return [{ label: t('command.pane.close'), run: () => void actions.closePane(m, pane) }];
  const s = useWindowUI.getState();
  const layout = terms.presented(m);
  const leaf = layout ? L.findLeaf(layout, pane) : null;
  const zoomed = s.zoomed?.m === m && s.zoomed.pane === pane;
  const target = paneRef(m, pane);
  const arrange: MenuEntry[] = [
    commandItem('pane.splitRight', target),
    commandItem('pane.splitDown', target),
    // Maximize Pane of a maximized pane restores it.
    commandItem('pane.zoom', target, zoomed ? { label: t('menu.restorePane'), icon: <Minimize2 /> } : {}),
  ];
  if (isDetachedWindow()) {
    arrange.push({
      label: t('window.returnToMain'),
      icon: <CornerDownLeft />,
      run: () => dockCurrentTab(),
    });
  }
  // Into a new tab of another workspace of the machine, or of a new one.
  const here = layout && L.locate(layout, pane);
  const others = (layout?.workspaces ?? []).filter((_, i) => i !== here?.workspace);
  arrange.push({
    label: t('menu.moveToWorkspace'),
    icon: <ArrowRightLeft />,
    submenu: [
      ...others.map((w) => ({ label: workspaceTitle(m, w), keywords: w.cwd, run: () => actions.movePaneToWorkspace(m, pane, w.id) })),
      ...(others.length ? ['sep' as const] : []),
      { label: t('command.workspace.new'), icon: <FolderPlus />, run: () => void actions.movePaneToNewWorkspace(m, pane) },
    ],
  });
  const close = paneCloseItem(m, pane);
  const adapted = leaf ? leafView(leaf) : undefined;
  if (leaf && adapted) {
    const own = viewEntries(m, leaf);
    const toSidebar: MenuEntry[] = panelOfView(adapted)
      ? [{ label: t('plugins.moveToSidebar'), icon: <PanelRight />, run: () => void moveToSidebar(m, pane, adapted) }, 'sep']
      : [];
    const about = describeView(m, adapted);
    const place = viewPlace(m, about);
    const copyItem: MenuEntry[] = [];
    if (place?.kind === 'dir') {
      copyItem.push(copyPlace(place));
      if (!about.path)
        copyItem.push({ label: t('menu.terminalHere'), icon: <SquareTerminal />, run: () => void actions.split(m, pane, 'right') });
      copyItem.push(...revealItems(place), 'sep');
    } else if (place && !own.some((entry) => entry !== 'sep' && entry.label === t('menu.copyPath'))) {
      copyItem.push(copyPlace(place), 'sep');
    }
    const valid = () => {
      const live = terms.presented(m);
      const now = live && L.findLeaf(live, pane);
      return L.samePane(leaf, now);
    };
    return ownedMenu([...own, ...toSidebar, ...copyItem, ...arrange, 'sep', close], valid);
  }
  if (leaf && L.isPreviewLeaf(leaf)) {
    const path = leaf.preview.path;
    return [
      ...pluginMenuEntries({ kind: 'file', m, path }, { line: 1, from: pane, includeMedia: true }),
      ...(canDownload(m) ? [{ label: t('preview.download'), icon: <Download />, run: () => void downloadPath(m, path) }] : []),
      ...(path ? [{ label: t('menu.copyPath'), icon: <Copy />, run: () => copyPath(path) }] : []),
      ...(path ? revealItems(pathRef(m, path)) : []),
      'sep',
      ...arrange,
      'sep',
      close,
    ];
  }
  const cwd = terms.directory(m, pane);
  const pluginEntries = pluginMenuEntries({ kind: 'terminal', m, terminal: pane }, { cwd, from: pane });
  return [
    renameItem(m, pane),
    ...terminalDirectoryEntries(m, pane, cwd),
    'sep',
    ...arrange,
    'sep',
    ...programEntries(m, pane),
    'sep',
    ...(pluginEntries.length ? [...pluginEntries, 'sep' as const] : []),
    close,
  ];
}

/** Renaming a terminal's pane in place (its header's InlineRename). */
const renameItem = (m: string, pane: string): MenuItem => commandItem('pane.rename', paneRef(m, pane));

/** What a terminal's text menu offers for its pane beyond the text:
 * splitting it, renaming it, its program, closing it. None where the
 * terminal is in no pane of the layout (the ssh login's) or the page is
 * view-only. */
function terminalPaneEntries(m: string, pane: string | undefined): { arrange: MenuEntry[]; program: MenuEntry[]; close: MenuEntry[] } {
  const none = { arrange: [], program: [], close: [] };
  const layout = terms.presented(m);
  const leaf = pane && layout ? L.findLeaf(layout, pane) : null;
  if (!pane || !leaf || !L.isTerminalLeaf(leaf)) return none;
  const target = paneRef(m, pane);
  return {
    arrange: [commandItem('pane.splitRight', target), commandItem('pane.splitDown', target)],
    program: programEntries(m, pane),
    close: [paneCloseItem(m, pane)],
  };
}

/** Copies, and says that it did or could not (ui/toast.ts). */
const copyText = (text: string) => void copyWithFeedback(text);

const copyPath = (path: string) => void copyWithFeedback(path, { done: t('pane.pathCopied', { path }) });

// The pane, terminal text and path subtitle all refer to the shell whose
// folder the menu showed, even when another pane has keyboard focus.
export function terminalDirectoryEntries(m: string, pane: string | undefined, cwd: string | undefined, fromPath = false): MenuEntry[] {
  if (!cwd) return [];
  const place = pathRef(m, cwd, true);
  const entries: MenuEntry[] = fromPath ? pathMenu(m, cwd, true) : [copyPlace(place), ...revealItems(place)];
  if (!pane) return entries;
  const canCreate = () => commandEnabled('workspace.new', [{ kind: 'machine', m }]);
  if (canCreate()) {
    const current = captureLayoutWrite(m);
    entries.push({
      label: t('menu.workspaceHere'),
      icon: <FolderPlus />,
      run: () => {
        if (current() && canCreate()) void actions.newWorkspace(m, cwd);
      },
    });
  }
  const valid = captureNavigation(m);
  return ownedMenu(entries, () => valid() && terms.directory(m, pane) === cwd);
}

/** Showing a path of a machine where its files are: in the explorer's
 * tree (while the file explorer is on), and in the system's file manager
 * where the hub offers that (its own machine, asked from its screen). */
function revealItems({ m, kind, path }: FileRef | DirRef): MenuEntry[] {
  const { opener, current } = captureFileOpener(captureNavigation(m));
  if (!opener) return [];
  opener.loadRevealable(m);
  const system = opener.useRevealable.getState()[m];
  const finder = useStore.getState().machines[m]?.info?.os === 'darwin';
  return ownedMenu(
    [
      {
        label: t(kind === 'file' ? 'menu.revealInExplorer' : 'menu.openInExplorer'),
        icon: <FolderSearch />,
        run: () => (kind === 'file' ? opener.revealInExplorer(m, path) : opener.openFolderInExplorer(m, path)),
      },
      ...(system
        ? [
            {
              label: t(finder ? 'menu.revealInFinder' : 'menu.revealInFileManager'),
              icon: <FolderOpen />,
              run: () => void opener.revealInSystem(m, path),
            },
          ]
        : []),
    ],
    current,
  );
}

function linkEntries(ctx: LinkContext, link: { kind: 'url' | 'path'; text: string }): MenuEntry[] {
  const { m, pane } = ctx;
  const placed = pane ? capturePlacement(m, pane) : captureNavigation(m);
  if (link.kind === 'url') {
    if (!safeUrl(link.text)) return [];
    return ownedMenu(
      [
        { label: t('link.menuOpenUrl', { url: link.text }), icon: <ExternalLink />, run: () => openLink(link, ctx) },
        { label: t('link.menuCopyUrl'), icon: <Link />, run: () => copyText(link.text) },
      ],
      placed,
    );
  }

  const { path, line, col, endLine, endCol } = resolvePath(link.text, ctx);
  const name = path.split('/').pop() || path;
  const { opener, current } = captureFileOpener(placed);
  const entries: MenuEntry[] = [
    {
      label: t('link.menuPreview', { name }),
      icon: <Eye />,
      run: () => {
        if (!current()) return;
        if (opener) void opener.openEditor(m, path, { preview: true, line, col, endLine, endCol, from: pane });
        else void actions.openPreview(m, path, pane);
      },
    },
    ...pluginMenuEntries({ kind: 'file', m, path }, { line, col, from: pane, labelStyle: 'named' }),
  ];
  if (canDownload(m)) entries.push({ label: t('link.menuDownload', { name }), icon: <Download />, run: () => void downloadPath(m, path) });
  entries.push({ label: t('link.menuCopyPath'), icon: <Copy />, run: () => copyText(path) }, ...revealItems(pathRef(m, path)));
  return ownedMenu(entries, placed);
}

/** The menu of a pane's text, in groups as terminals order them: copy
 * the selection, paste, select all, find; the actions on the selection
 * (selectionActions.ts: the AI assistant's Explain and Translate, their
 * result placed by `selection.anchor`); open, copy or download the URL or
 * path under the pointer or selected (paths open in a preview pane or in
 * VS Code; the item names the file, so a path detection cut short shows);
 * for a terminal's pane, split it; rename it, copy its directory or show
 * it; choose files of the directory to download (not on the desktop app's
 * own machine, where they already are); its program (Interrupt, End
 * Program, Restart); close it; last, clear this view of the terminal. A
 * view-only page has the reading items and Clear, which changes only what
 * it shows. */
export function surfaceMenu(o: {
  ctx: LinkContext;
  link?: { kind: 'url' | 'path'; text: string };
  copy?: () => void;
  paste?: () => void;
  find?: () => void;
  selectAll?: () => void;
  clear?: () => void;
  selection?: { text: string; anchor: SelectionAnchor };
}): MenuEntry[] {
  const out: MenuEntry[] = [
    { label: t('surface.copy'), icon: <Copy />, ...unless(!o.copy, because('menu.disabled.noSelection')), run: () => o.copy?.() },
  ];
  /** A group after the others, with a separator before it; none when empty. */
  const group = (entries: MenuEntry[]) => {
    if (entries.length) out.push('sep', ...entries);
  };
  const pane = terminalPaneEntries(o.ctx.m, o.ctx.pane);
  if (o.paste) out.push({ label: t('surface.paste'), icon: <ClipboardPaste />, run: o.paste });
  if (o.selectAll) out.push({ label: t('surface.selectAll'), icon: <TextSelect />, run: o.selectAll });
  if (o.find) out.push({ label: t('command.find.open'), hint: hint('find.open'), icon: <Search />, run: o.find });
  if (o.selection)
    group(selectionMenuItems(o.selection.text, { surface: 'terminal', anchor: o.selection.anchor, m: o.ctx.m, pane: o.ctx.pane }));
  if (o.link) group(linkEntries(o.ctx, o.link));
  group(pane.arrange);
  const cwd = o.ctx.cwd;
  group([
    ...(pane.arrange.length && o.ctx.pane ? [renameItem(o.ctx.m, o.ctx.pane)] : []),
    ...terminalDirectoryEntries(o.ctx.m, pane.arrange.length ? o.ctx.pane : undefined, cwd),
  ]);
  if (canDownload(o.ctx.m)) {
    const dir = o.ctx.cwd || o.ctx.home || '~';
    out.push('sep', { label: t('download.menu'), icon: <FolderDown />, run: () => void downloadDialog(o.ctx.m, dir) });
  }
  group(pane.program);
  group(pane.close);
  if (o.clear) group([{ label: t('surface.clear'), icon: <Eraser />, run: o.clear }]);
  return out;
}

/** The menu of the sidebar's free space: new workspace, add a machine.
 * New Workspace… here is no machine's: its dialog starts on a connected
 * machine and offers the others (actions/workspaces.ts). */
export function sidebarMenu(): MenuEntry[] {
  return [commandItem('workspace.new'), commandItem('app.addMachine')];
}

/** The menu of the sidebar's head: what its buttons do (New Workspace and
 * Add Machine, but for a viewer), Settings. */
export function sidebarHeadMenu(): MenuEntry[] {
  return [...sidebarMenu(), 'sep', commandItem('app.settings')];
}

// The main tab strip excludes tabs which have moved into another window.
function menuTab(m: string, ws: string, tab: L.Tab) {
  const resolve = captureTab(m, ws, tab);
  return () => (detachedRecordForTab(m, tab) ? undefined : resolve());
}

function selectedTabs(m: string, ws: string, keys: string[]) {
  const selected = new Set(keys);
  const tabs = workspaceOf(m, ws)?.tabs.filter((tb) => selected.has(tb.id)) ?? [];
  if (!tabs.length || tabs.length !== keys.length) return () => false;
  const resolve = tabs.map((tb) => menuTab(m, ws, tb));
  const writable = captureWrite();
  return () => writable() && resolve.every((at) => at() !== undefined);
}

/** Moving tabs to another workspace of their
 * machine, or into a new one (also the tab bar's selection bar's). */
function workspaceMoves(m: string, ws: string, keys: string[]): MenuEntry[] {
  const others = (terms.presented(m)?.workspaces ?? []).filter((w) => w.id !== ws);
  return [
    ...others.map((w) => ({ label: workspaceTitle(m, w), keywords: w.cwd, run: () => actions.moveTabsToWorkspace(m, keys, w.id) })),
    ...(others.length ? ['sep' as const] : []),
    { label: t('command.workspace.new'), icon: <FolderPlus />, run: () => void actions.moveTabsToNewWorkspace(m, keys) },
  ];
}

export function moveTabsSubmenu(m: string, ws: string, keys: string[]): MenuEntry[] {
  return ownedMenu(workspaceMoves(m, ws, [...keys]), selectedTabs(m, ws, keys));
}

// Guard a close menu item against session changes, restarted/reopened
// terminals, membership changes and newly busy panes while the menu is open.
function guardMenuClose(
  targets: ReadonlyArray<readonly [m: string, read: () => { panes: string[]; ok?: boolean } | undefined]>,
  item: MenuItem,
): MenuItem {
  if (item.disabled || !item.run) return item;
  const checks = targets.map(([m, read]) => {
    const initial = read();
    return {
      read,
      navigation: captureNavigation(m),
      valid: initial && initial.ok !== false ? guardClose(m, initial.panes) : () => false,
    };
  });
  const run = item.run;
  return {
    ...item,
    run() {
      for (const c of checks) {
        if (!c.navigation()) return;
        const now = c.read();
        if (!now || now.ok === false || !c.valid(now.panes)) return;
      }
      run();
    },
  };
}

function paneCloseItem(m: string, pane: string): MenuItem {
  return guardMenuClose(
    [
      [
        m,
        () => {
          const l = terms.presented(m);
          return l && L.findLeaf(l, pane) ? { panes: [pane] } : undefined;
        },
      ],
    ],
    commandItem('pane.close', paneRef(m, pane)),
  );
}

// A hold names the panes that would close when the menu opened. Recompute
// the side of the anchor, but never extend that hold to new occupants.
function closeItem(m: string, keys: string[], current: () => string[], item: MenuItem): MenuItem {
  if (item.disabled) return item;
  const panes = tabsPanes(m, keys);
  const valid = guardClose(m, panes);
  const navigation = captureNavigation(m);
  const hold = item.run ? item.hold : holdFor(m, panes);
  return {
    ...item,
    danger: true,
    hold,
    run() {
      if (!navigation()) return;
      const now = current();
      if (!now.length || !valid(tabsPanes(m, now))) return;
      if (item.run) item.run();
      else void actions.closeTabs(m, now, { held: hold !== undefined });
    },
  };
}

/** The menu of several tabs of a workspace selected together: move them
 * to another workspace, close them (one undo; held when terminals end). */
export function tabsMenu(m: string, ws: string, keys: string[]): MenuEntry[] {
  if (!workspaceOf(m, ws)) return [];
  return ownedMenu(
    [
      { label: t('menu.moveToWorkspace'), icon: <ArrowRightLeft />, submenu: workspaceMoves(m, ws, [...keys]) },
      'sep',
      guardMenuClose([[m, () => ({ panes: tabsPanes(m, keys) })]], commandItem('tab.close', tabRefs(m, ws, keys))),
    ],
    selectedTabs(m, ws, keys),
  );
}

/** The tabs of a workspace that Close All Tabs closes: all but the pinned ones and those in windows of their own (as
 * Close Other Tabs leaves them). */
function closableTabs(m: string, ws: string): string[] {
  const records = useDetachedTabs.getState().records;
  return (workspaceOf(m, ws)?.tabs ?? []).filter((tb) => !tb.pinned && !detachedRecordForTab(m, tb, records)).map((tb) => tb.id);
}

/** The menu of the tab bar's empty area: New Tab, Undo Close (which
 * reopens what Close Tab closed last) and Close All Tabs (one Undo; held
 * while that ends terminals). */
export function tabBarMenu(m: string, ws: string): MenuEntry[] {
  if (!workspaceOf(m, ws)) return [];
  const keys = closableTabs(m, ws);
  return [
    commandItem('tab.new', wsRef(m, ws)),
    commandItem('pane.undoClose'),
    'sep',
    closeItem(m, keys, () => closableTabs(m, ws), {
      label: t('menu.closeAllTabs'),
      icon: <X />,
      ...unless(!keys.length, because('menu.disabled.nothingToClose')),
    }),
  ];
}

/** The tab bar's All Tabs list: every tab of the workspace in this window
 * by the name its tab shows, the one shown checked, the settings tab while
 * open; then the empty area's items (tabBarMenu), so the keyboard reaches
 * them too. */
export function allTabsMenu(m: string, ws: string, shown: number): MenuEntry[] {
  const w = workspaceOf(m, ws);
  if (!w) return [];
  const records = useDetachedTabs.getState().records;
  const s = useStore.getState();
  const settings = s.settingsTab;
  const out: MenuEntry[] = [];
  w.tabs.forEach((tb, i) => {
    if (detachedRecordForTab(m, tb, records)) return;
    const resolve = menuTab(m, ws, tb);
    out.push({
      label: tabCaption(m, tb, i),
      icon: i === shown && !settings?.active ? <Check /> : undefined,
      keywords: tabName(m, tb),
      run() {
        const now = resolve();
        if (now !== undefined) actions.selectTab(m, ws, now);
      },
    });
  });
  if (settings) {
    out.push({
      label: t('settings.title'),
      icon: settings.active ? <Check /> : <Settings />,
      run: () => useStore.getState().showSettingsTab(true),
    });
  }
  const more = tabBarMenu(m, ws);
  return more.length ? [...out, 'sep', ...more] : out;
}

/** The menu of several workspaces selected together, of one machine or
 * several (wsKey keys): mute or unmute them, close them (one undo; held
 * when terminals end, a confirmation naming them when agents at work
 * would end or from the keyboard). */
export function workspacesMenu(keys: string[]): MenuEntry[] {
  const by = [...wsByMachine(keys)].filter(([m]) => terms.presented(m));
  if (!by.length) return [];
  const muted = by.every(([m, ids]) => ids.every((id) => terms.presented(m)!.workspaces.find((w) => w.id === id)?.muted));
  // Those of machines with a layout, which the items count.
  const targets = by.flatMap(([m, ids]) => ids.map((ws): ObjectRef => ({ kind: 'workspace', m, ws })));
  return [
    commandItem(muted ? 'workspace.unmute' : 'workspace.mute', targets),
    'sep',
    guardMenuClose(
      by.map(([m, ids]) => [
        m,
        () => {
          const l = terms.presented(m);
          if (!l) return undefined;
          const list = ids.map((id) => l.workspaces.find((w) => w.id === id));
          if (list.some((w) => !w)) return undefined;
          return { panes: list.flatMap((w) => w!.tabs.flatMap(L.tabPanes)) };
        },
      ]),
      commandItem('workspace.close', targets),
    ),
  ];
}

/** A tab's menu: rename, new tab, move left or right or to another workspace, close. */
export function tabMenu(m: string, ws: string, index: number): MenuEntry[] {
  const w = workspaceOf(m, ws);
  if (!w) return [];
  const shownTab = w.tabs[index];
  if (!shownTab) return [];
  if (L.hasHeld(shownTab)) {
    const matches = L.captureTabInstance(shownTab);
    return [
      {
        label: t('command.tab.close'),
        run: () => {
          const i = workspaceOf(m, ws)?.tabs.findIndex(matches);
          if (i !== undefined && i >= 0) void actions.closeTab(m, ws, i);
        },
      },
    ];
  }
  const shownLeaf = L.leafOf(shownTab.root, shownTab.focused);
  const resolve = menuTab(m, ws, shownTab);
  const n = w.tabs.length;
  const target = tabRefs(m, ws, [shownTab.id]);
  const writable = captureWrite();
  const move = (by: -1 | 1) => () => {
    const now = resolve();
    if (now !== undefined) terms.editTab(m, ws, now, (l, i) => L.moveTab(l, ws, i, i + by));
  };
  const beside = (which: 'left' | 'others' | 'right', item?: MenuItem) => {
    const keys = actions.tabsBeside(m, ws, index, which);
    return closeItem(
      m,
      keys,
      () => {
        const now = resolve();
        return now === undefined ? [] : actions.tabsBeside(m, ws, now, which);
      },
      item ?? { label: t('menu.closeLeft'), icon: <X />, ...unless(!keys.length, because('menu.disabled.noTabsLeft')) },
    );
  };
  return ownedMenu(
    [
      // What the pane the tab shows adds (an editor's file); for the panes
      // whose kind adds nothing, where they are comes below (tabPlaceEntries).
      ...viewEntries(m, shownLeaf),
      commandItem('tab.rename', target),
      commandItem(shownTab.pinned ? 'tab.unpin' : 'tab.pin', target),
      commandItem(shownTab.muted ? 'tab.unmute' : 'tab.mute', target),
      'sep',
      ...tabPlaceEntries(m, shownLeaf, shownTab.focused, target),
      commandItem('tab.new', wsRef(m, ws)),
      'sep',
      { label: t('menu.moveLeft'), icon: <ArrowLeft />, ...unless(index <= 0, because('menu.disabled.first')), run: move(-1) },
      { label: t('menu.moveRight'), icon: <ArrowRight />, ...unless(index >= n - 1, because('menu.disabled.last')), run: move(1) },
      { label: t('menu.moveToWorkspace'), icon: <ArrowRightLeft />, submenu: workspaceMoves(m, ws, [shownTab.id]) },
      {
        label: t('menu.openInNewWindow'),
        icon: <ExternalLink />,
        run() {
          const now = resolve();
          if (now !== undefined) void openDetachedTab(m, ws, now, { title: tabName(m, shownTab) });
        },
      },
      'sep',
      guardMenuClose(
        [
          [
            m,
            () => {
              const now = resolve();
              const tab = now === undefined ? undefined : workspaceOf(m, ws)?.tabs[now];
              return tab ? { panes: L.tabPanes(tab) } : undefined;
            },
          ],
        ],
        commandItem('tab.close', target),
      ),
      // Closing several tabs is held while that ends terminals.
      beside('others', commandItem('tab.closeOthers', target)),
      beside('right', commandItem('tab.closeRight', target)),
      beside('left'),
    ],
    () => writable() && resolve() !== undefined,
  );
}

/** What a tab's menu says about where its shown pane is, when the pane has no
 * file path of its own (adapted plugin views with a path supply their own
 * path actions): copy the directory, show it in the explorer, and what the
 * plugins add to a tab's menu (with the directory of a terminal it shows). */
function tabPlaceEntries(m: string, leaf: L.Leaf | null, pane: string, tab: ObjectRef[]): MenuEntry[] {
  if (!leaf) return [];
  const place = panePlace(m, leaf, pane);
  if (leafView(leaf) && place?.kind === 'file') return [];
  const out: MenuEntry[] = [
    ...(place ? [copyPlace(place), ...revealItems(place)] : []),
    ...pluginMenuEntries(tab[0], { cwd: L.isTerminalLeaf(leaf) ? place?.path : undefined, from: pane }),
  ];
  return out.length ? [...out, 'sep'] : [];
}

/** A workspace's menu: edit its name and directory, new tab in it, move up or down, close. */
export function workspaceMenu(m: string, ws: string): MenuEntry[] {
  const layout = terms.presented(m);
  if (!layout) return [];
  const i = layout.workspaces.findIndex((w) => w.id === ws);
  const n = layout.workspaces.length;
  const target = wsRef(m, ws);
  const move = (by: -1 | 1) => () =>
    terms.mutate(m, (l) => {
      const now = l.workspaces.findIndex((w) => w.id === ws);
      return now < 0 ? l : L.moveWorkspace(l, ws, now + by);
    });
  const otherIds = layout.workspaces.filter((w) => w.id !== ws).map((w) => w.id);
  const sameOthers = L.capturePanes(otherIds);
  return [
    commandItem('workspace.edit', target),
    commandItem(layout.workspaces[i]?.muted ? 'workspace.unmute' : 'workspace.mute', target),
    'sep',
    commandItem('tab.new', target),
    ...workspacePlaceEntries(m, layout.workspaces[i]),
    'sep',
    { label: t('menu.moveUp'), icon: <ArrowUp />, ...unless(i <= 0, because('menu.disabled.first')), run: move(-1) },
    { label: t('menu.moveDown'), icon: <ArrowDown />, ...unless(i < 0 || i >= n - 1, because('menu.disabled.last')), run: move(1) },
    'sep',
    guardMenuClose(
      [
        [
          m,
          () => {
            const w = workspaceOf(m, ws);
            return w ? { panes: w.tabs.flatMap(L.tabPanes) } : undefined;
          },
        ],
      ],
      commandItem('workspace.close', target),
    ),
    // Held while closing the others ends terminals.
    guardMenuClose(
      [
        [
          m,
          () => {
            const l = terms.presented(m);
            if (!l?.workspaces.some((w) => w.id === ws)) return undefined;
            const others = l.workspaces.filter((w) => w.id !== ws);
            return { panes: others.flatMap((w) => w.tabs.flatMap(L.tabPanes)), ok: sameOthers(others.map((w) => w.id)) };
          },
        ],
      ],
      commandItem('workspace.closeOthers', target),
    ),
  ];
}

/** Where a workspace is: copy its directory, show it in the explorer,
 * open it in VS Code (none for a workspace without a directory). */
function workspacePlaceEntries(m: string, w: L.Workspace | undefined): MenuEntry[] {
  const dir = w?.cwd.trim();
  if (!w || !dir) return [];
  const place = pathRef(m, dir, true);
  return ['sep', copyPlace(place), ...revealItems(place), ...pluginMenuEntries({ kind: 'workspace', m, ws: w.id }, { cwd: dir })];
}

/** Opens a pane's menu (pane.actions, the menu key on its header) as its
 * "⋯" opens it: under that button (the kit's openMenuAt, which says it is
 * open and closes it from there again), else under the header when the
 * button is not drawn, else in the middle of the window when the header is
 * not either. */
export function openPaneMenu(m: string, pane: string) {
  const header = commandWindow()?.document.querySelector(`.pane-header[data-m="${CSS.escape(m)}"][data-pane="${CSS.escape(pane)}"]`);
  const drawn = (el: Element | null | undefined): el is Element => !!el && el.getBoundingClientRect().width > 0;
  const more = header?.querySelector('[data-action-more]');
  const at = drawn(more) ? more : drawn(header) ? header : undefined;
  if (at) return openMenuAt(at, paneMenu(m, pane));
  openMenu(
    { clientX: commandWindow().innerWidth / 2, clientY: commandWindow().innerHeight / 3, preventDefault() {}, stopPropagation() {} },
    paneMenu(m, pane),
  );
}
