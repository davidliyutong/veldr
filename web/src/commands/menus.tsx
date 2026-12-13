// Context menus of pane headers (also their "more" button), tabs,
// workspaces, machines and the terminals' text, and of several tabs,
// workspaces or machines selected together (state/multiSelect.ts). An item
// of a command is the command's (commandItem.ts: its name, icon, key,
// whether it can run and why not, its guard), given the pane, tab,
// workspace or machine the menu is of as its targets (objects.ts); the
// others (copying a path, moving, what a terminal's program does) are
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
  CircleStop,
  ClipboardPaste,
  Copy,
  CornerDownLeft,
  Download,
  Eraser,
  ExternalLink,
  Eye,
  EyeOff,
  FolderDown,
  FolderOpen,
  FolderPlus,
  FolderSearch,
  KeyRound,
  Link,
  Minimize2,
  PanelRight,
  Pencil,
  Play,
  Power,
  PowerOff,
  RotateCcw,
  RotateCw,
  Search,
  Skull,
  Settings,
  Square,
  SquareTerminal,
  TextSelect,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';
import { actions, closeCount, holdFor, lostText, tabCaption, tabName, tabsPanes, workspaceTitle } from '../actions';
import { commandItem } from './commandItem';
import { detachedRecordForTab, dockCurrentTab, isDetachedWindow, openDetachedTab, useDetachedTabs } from '../workbench/detachedWindow';
import type { ObjectRef } from '../objects';
import { describeView, leafView, newTabGroups, paneView, pluginMenuEntries } from '../plugins/registry';
import { openMenu, openMenuAt, type MenuEntry, type MenuItem } from '../contextMenu';
import { selectionMenuItems, type SelectionAnchor } from '../selectionActions';
import { downloadDialog } from '../dialog';
import { canDownload, downloadPath } from '../transfers/download';
import { t, type MessageKey } from '../i18n';
import { keyHint } from './keymap';
import { resolvePath, safeUrl, type LinkContext } from '../terminal/links';
import { openLink } from '../terminal/openLink';
import { lastMachinePage, useStore } from '../state/store';
import { isMachineAttempting, isMachineStoppedOrFailed, terminalTitle } from '../lib/machine';
import { isLive } from '../term/protocol';
import type { DisabledReason } from '../ui/disabled';
import { copyWithFeedback } from '../ui/toast';
import { FileOpenerService, serviceRegistry } from '../plugins/platform';
import { conn } from '../lib/conn';
import { terms, useTerms } from '../state/terms';
import * as L from '../workbench/layout';
import { tabId, wsByMachine } from '../state/multiSelect';
import { moveToSidebar, panelOfView } from '../workbench/panelPanes';

/** A command's key, as menu items show it; none when it is unbound. */
const hint = (action: string) => keyHint(action) || undefined;

/** A reason in words of its own (ui/disabled.ts). */
const because = (key: MessageKey): DisabledReason => ({ text: t(key) });

/** An item disabled while `off`, saying why (every disabled item of these
 * menus does: docs/features/52-ui-components.md). */
const unless = (off: boolean, why: DisabledReason): Pick<MenuItem, 'disabled' | 'disabledReason'> =>
  off ? { disabled: true, disabledReason: why } : { disabled: false };

const workspaceOf = (m: string, ws: string) => terms.layout(m)?.workspaces.find((w) => w.id === ws);

/** The targets of a pane's, a tab's or a workspace's items. */
const paneRef = (m: string, pane: string): ObjectRef[] => [{ kind: 'pane', m, pane }];
const tabRefs = (m: string, ws: string, keys: readonly string[]): ObjectRef[] => keys.map((tab) => ({ kind: 'tab', m, ws, tab }));
const wsRef = (m: string, ws: string): ObjectRef[] => [{ kind: 'workspace', m, ws }];

/** The new-tab button's menu: the kinds of tab, Terminal first, then what
 * each plugin that is on offers (plugin order, a separator between
 * plugins, or groups of several plugins' items: newTabGroups). The tab
 * opens in workspace ws of machine m. */
export function newTabMenu(m: string, ws: string): MenuEntry[] {
  if (useStore.getState().viewOnly) return [];
  const out: MenuEntry[] = [commandItem('tab.new', wsRef(m, ws), { label: t('tab.newKind.terminal'), icon: <SquareTerminal /> })];
  for (const group of newTabGroups(m)) {
    out.push('sep');
    for (const item of group) out.push({ label: item.label ?? t(item.title), icon: <item.icon />, run: () => void item.run(m, ws) });
  }
  return out;
}

/** The entries a plugin or legacy-adapted pane adds to its header's and tab's
 * menus (PaneViewDef.menu), with a separator after them; none while its plugin
 * is off. */
function viewEntries(m: string, leaf: L.Leaf | null | undefined): MenuEntry[] {
  const view = leaf ? leafView(leaf) : undefined;
  if (!view) return [];
  const { def, on } = paneView(view.plugin, view.kind);
  const own = on ? (def?.menu?.(m, view) ?? []) : [];
  return own.length ? [...own, 'sep'] : [];
}

/** Where a pane is: a file's or a folder's path, a view's directory, a
 * terminal's directory. */
function panePlace(m: string, leaf: L.Leaf | null | undefined, pane: string): { path?: string; directory?: string } {
  if (!leaf) return {};
  if (L.isPreviewLeaf(leaf)) return { path: leaf.preview.path || undefined };
  const view = leafView(leaf);
  if (view) {
    const about = describeView(m, view);
    const isDirView = !!about.directory && about.path === about.directory;
    return { path: isDirView ? undefined : about.path || undefined, directory: about.directory || undefined };
  }
  return { directory: terms.directory(m, pane) };
}

/** The items of a pane's or tab's menu that change nothing, which a
 * view-only page keeps: copy its path or directory, download its file,
 * show it in the explorer. */
function readOnlyEntries(m: string, leaf: L.Leaf | null | undefined, pane: string): MenuEntry[] {
  const { path, directory } = panePlace(m, leaf, pane);
  return [
    ...(path ? [{ label: t('menu.copyPath'), icon: <Copy />, run: () => copyPath(path) }] : []),
    ...(!path && directory ? [{ label: t('menu.copyDirectory'), icon: <Copy />, run: () => copyPath(directory) }] : []),
    ...(path && canDownload(m) ? [{ label: t('preview.download'), icon: <Download />, run: () => void downloadPath(m, path) }] : []),
    ...revealItems(m, path ?? directory),
  ];
}

/** A pane's menu: what it is (a terminal's name, VS Code's window, a
 * preview's file), splitting it (a new terminal in its directory), showing
 * it alone, moving it to another workspace, a terminal's folder in VS Code, closing it. */
export function paneMenu(m: string, pane: string): MenuEntry[] {
  const s = useStore.getState();
  const layout = terms.layout(m);
  const leaf = layout ? L.findLeaf(layout, pane) : null;
  // View only: what reads, nothing that changes.
  if (s.viewOnly) return readOnlyEntries(m, leaf, pane);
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
  const close = commandItem('pane.close', target);
  const adapted = leaf ? leafView(leaf) : undefined;
  if (adapted) {
    const own = viewEntries(m, leaf);
    const toSidebar: MenuEntry[] = panelOfView(adapted)
      ? [{ label: t('plugins.moveToSidebar'), icon: <PanelRight />, run: () => void moveToSidebar(m, pane, adapted) }, 'sep']
      : [];
    const about = describeView(m, adapted);
    const isDirView = !!about.directory && about.path === about.directory;
    const viewPath = isDirView ? undefined : about.path;
    const copyLabel = t('menu.copyPath');
    const hasCopy = own.some((entry) => entry !== 'sep' && entry.label === copyLabel);
    // A view of a folder without a file of its own (a chat, a graph, VS Code):
    // its directory, and for non-dir-path views a terminal there.
    const dir = viewPath ? undefined : about.directory;
    const copyItem: MenuEntry[] =
      viewPath && !hasCopy
        ? [{ label: copyLabel, icon: <Copy />, run: () => copyPath(viewPath) }, 'sep']
        : dir
          ? [
              { label: t('menu.copyDirectory'), icon: <Copy />, run: () => copyPath(dir) },
              ...(!isDirView
                ? [{ label: t('menu.terminalHere'), icon: <SquareTerminal />, run: () => void actions.split(m, pane, 'right') }]
                : []),
              ...revealItems(m, dir),
              'sep',
            ]
          : [];
    return [...own, ...toSidebar, ...copyItem, ...arrange, 'sep', close];
  }
  if (leaf && L.isPreviewLeaf(leaf)) {
    const path = leaf.preview.path;
    return [
      ...pluginMenuEntries({ kind: 'file', m, path }, { line: 1, from: pane, includeMedia: true }),
      ...(canDownload(m) ? [{ label: t('preview.download'), icon: <Download />, run: () => void downloadPath(m, path) }] : []),
      ...(path ? [{ label: t('menu.copyPath'), icon: <Copy />, run: () => copyPath(path) }] : []),
      ...revealItems(m, path),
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
    ...(cwd ? [{ label: t('menu.copyDirectory'), icon: <Copy />, run: () => copyPath(cwd) }] : []),
    ...revealItems(m, cwd),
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

/** A terminal's program, without closing its pane first: Interrupt is what
 * Ctrl+C does; End Program ends it, and the pane with it; Restart ends it
 * and starts the same command in the same place. The two that end it are
 * held (docs/features/52-ui-components.md, guards); Restart of an agent at
 * work asks instead. None for a terminal whose program has ended. */
function programEntries(m: string, pane: string): MenuEntry[] {
  const record = terms.terminal(m, pane);
  if (!record || !isLive(record)) return [];
  const what = lostText(closeCount(m, [pane]));
  const hold = holdFor(m, [pane]);
  return [
    { label: t('menu.interrupt'), icon: <CircleStop />, run: () => void actions.interruptTerminal(m, pane) },
    {
      label: t('menu.endProgram'),
      icon: <Skull />,
      danger: true,
      hold: t('guard.ends', { what }),
      run: () => void actions.endTerminals(m, [pane]),
    },
    {
      label: t('menu.restartProgram'),
      icon: <RotateCcw />,
      danger: true,
      ...(hold !== undefined ? { hold: t('guard.restarts', { what }) } : {}),
      run: () => void actions.restartTerminal(m, pane, { held: hold !== undefined }),
    },
  ];
}

/** What a terminal's text menu offers for its pane beyond the text:
 * splitting it, renaming it, its program, closing it. None where the
 * terminal is in no pane of the layout (the ssh login's) or the page is
 * view-only. */
function terminalPaneEntries(m: string, pane: string | undefined): { arrange: MenuEntry[]; program: MenuEntry[]; close: MenuEntry[] } {
  const none = { arrange: [], program: [], close: [] };
  const layout = terms.layout(m);
  const leaf = pane && layout ? L.findLeaf(layout, pane) : null;
  if (!pane || !leaf || !L.isTerminalLeaf(leaf) || useStore.getState().viewOnly) return none;
  const target = paneRef(m, pane);
  return {
    arrange: [commandItem('pane.splitRight', target), commandItem('pane.splitDown', target)],
    program: programEntries(m, pane),
    close: [commandItem('pane.close', target)],
  };
}

/** Copies, and says that it did or could not (ui/toast.ts). */
const copyText = (text: string) => void copyWithFeedback(text);

const copyPath = (path: string) => void copyWithFeedback(path, { done: t('pane.pathCopied', { path }) });

/** Showing a path of a machine where its files are: in the explorer's
 * tree (while the file explorer is on), and in the system's file manager
 * where the hub offers that (its own machine, asked from its screen). */
function revealItems(m: string, path: string | undefined): MenuEntry[] {
  if (!path) return [];
  const opener = serviceRegistry.peek(FileOpenerService);
  if (!opener) return [];
  opener.loadRevealable(m);
  const system = !useStore.getState().viewOnly && opener.useRevealable.getState()[m];
  const finder = useStore.getState().machines[m]?.info?.os === 'darwin';
  return [
    {
      label: t('menu.revealInExplorer'),
      icon: <FolderSearch />,
      run: () => opener.revealInExplorer(m, path),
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
  ];
}

/** The terminals of a machine that are in no pane (started outside this
 * UI, or left by a window that could not end them) and are not about to
 * end with a closed pane: nothing else lists them. */
export function otherTerminals(m: string): string[] {
  const layout = terms.layout(m);
  if (!layout) return [];
  return (
    Object.values(useTerms.getState().machines[m]?.terminals ?? {})
      // The product's own hidden terminals never reach this page: the hub's
      // terminal protocol leaves them out.
      .filter((r) => isLive(r) && L.unplaced(layout, r.address) && terms.closingAt(m, r.address) === undefined)
      .map((r) => r.address)
  );
}

/** A machine's terminals in no pane: each opens in a tab (where it can be
 * closed as any other), and all of them end together when held. */
function otherTerminalsItem(m: string): MenuEntry[] {
  const list = otherTerminals(m);
  if (!list.length) return [];
  return [
    {
      label: t('menu.otherTerminals', { n: list.length }),
      icon: <SquareTerminal />,
      submenu: [
        ...list.map((a) => ({
          label: terminalTitle(terms.terminal(m, a), a),
          keywords: terms.directory(m, a),
          icon: <SquareTerminal />,
          run: () => {
            useStore.getState().selectMachine(m);
            terms.mutate(m, (l) => L.openTerminal(l, a));
          },
        })),
        'sep',
        {
          label: t('menu.endOtherTerminals', { n: list.length }),
          icon: <X />,
          danger: true,
          hold: t('guard.ends', { what: lostText(closeCount(m, list)) }),
          run: () => void actions.endTerminals(m, list),
        },
      ] as MenuEntry[],
    },
  ];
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
  const l = o.link;
  if (l?.kind === 'url' && safeUrl(l.text)) {
    out.push(
      'sep',
      { label: t('link.menuOpenUrl', { url: l.text }), icon: <ExternalLink />, run: () => openLink(l, o.ctx) },
      { label: t('link.menuCopyUrl'), icon: <Link />, run: () => copyText(l.text) },
    );
  } else if (l?.kind === 'path') {
    const r = resolvePath(l.text, o.ctx);
    const name = r.path.split('/').pop() || r.path;
    const opener = serviceRegistry.peek(FileOpenerService);
    out.push('sep', {
      label: t('link.menuPreview', { name }),
      icon: <Eye />,
      run: () =>
        void (opener
          ? opener.openEditor(o.ctx.m, r.path, {
              preview: true,
              line: r.line,
              col: r.col,
              endLine: r.endLine,
              endCol: r.endCol,
              from: o.ctx.pane,
            })
          : actions.openPreview(o.ctx.m, r.path, o.ctx.pane)),
    });
    out.push(
      ...pluginMenuEntries({ kind: 'file', m: o.ctx.m, path: r.path }, { line: r.line, col: r.col, from: o.ctx.pane, labelStyle: 'named' }),
    );
    if (canDownload(o.ctx.m))
      out.push({ label: t('link.menuDownload', { name }), icon: <Download />, run: () => void downloadPath(o.ctx.m, r.path) });
    out.push({ label: t('link.menuCopyPath'), icon: <Copy />, run: () => copyText(r.path) });
    // Where no download is offered (the files are on this computer) the
    // path is shown instead.
    out.push(...revealItems(o.ctx.m, r.path));
  }
  group(pane.arrange);
  const cwd = o.ctx.cwd;
  group([
    ...(pane.arrange.length && o.ctx.pane ? [renameItem(o.ctx.m, o.ctx.pane)] : []),
    ...(cwd ? [{ label: t('menu.copyDirectory'), icon: <Copy />, run: () => copyPath(cwd) }, ...revealItems(o.ctx.m, cwd)] : []),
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
  if (useStore.getState().viewOnly) return [];
  return [commandItem('workspace.new'), commandItem('app.addMachine')];
}

/** The menu of the sidebar's head: what its buttons do (New Workspace and
 * Add Machine, but for a viewer), Settings. */
export function sidebarHeadMenu(): MenuEntry[] {
  return [...sidebarMenu(), 'sep', commandItem('app.settings')];
}

/** A machine's menu in the sidebar, in the order of the other menus: what
 * it makes, its settings and name, its connection, troubleshooting (its
 * terminal service: herdr-core), removal. */
export function machineMenu(m: string): MenuEntry[] {
  const s = useStore.getState();
  const st = s.machines[m];
  if (s.viewOnly || !st) return [];
  // A machine with a code (a target the hub refuses, the local machine
  // where no agent runs) is never connected: it can be renamed or removed
  // only.
  const usable = !st.code;
  const ready = usable && st.status === 'ready';
  const ssh = st.kind === 'ssh';
  // The terminal service's actions: on a connected machine, one at a time.
  const core = unless(!ready || s.hcBusy[m] === true, ready ? because('menu.disabled.coreBusy') : 'offline');
  return [
    commandItem('workspace.new', [{ kind: 'machine', m }]),
    'sep',
    // The machine's settings, on the page they showed last.
    { label: t('menu.machineSettings'), icon: <Settings />, run: () => s.openSettings({ machine: m, page: lastMachinePage(m) }) },
    { label: t('menu.renameMachine'), icon: <Pencil />, run: () => actions.startRename('machine', m, m) },
    ...(ssh
      ? [
          {
            label: t('menu.copyTarget'),
            icon: <Copy />,
            ...unless(!st.target, because('menu.disabled.noTarget')),
            run: () => copyText(st.target ?? ''),
          },
        ]
      : []),
    'sep',
    // Moving: among two machines or more.
    ...(s.order.length > 1
      ? [
          {
            label: t('menu.moveUp'),
            icon: <ArrowUp />,
            ...unless(s.order.indexOf(m) <= 0, because('menu.disabled.first')),
            run: () => void actions.moveMachine(m, s.order.indexOf(m) - 1),
          },
          {
            label: t('menu.moveDown'),
            icon: <ArrowDown />,
            ...unless(s.order.indexOf(m) >= s.order.length - 1, because('menu.disabled.last')),
            run: () => void actions.moveMachine(m, s.order.indexOf(m) + 2),
          },
          'sep' as const,
        ]
      : []),
    ...(usable && st.status === 'auth_required' && ssh && s.sshLogin
      ? [{ label: t('sidebar.authenticate'), icon: <KeyRound />, run: () => s.openAuth(m) }]
      : []),
    ...(usable && isMachineAttempting(st) ? [{ label: t('sidebar.stop'), icon: <Square />, run: () => conn.stop(m) }] : []),
    ...(usable && isMachineStoppedOrFailed(st) ? [{ label: t('sidebar.retry'), icon: <RotateCw />, run: () => conn.retry(m) }] : []),
    ...(usable && st.status === 'disabled'
      ? [{ label: t('menu.enableMachine'), icon: <Power />, run: () => void actions.setMachineEnabled(m, true) }]
      : []),
    ...(usable && st.status !== 'disabled'
      ? [
          {
            label: t('menu.troubleshooting'),
            icon: <Wrench />,
            submenu: [
              { label: t('menu.restartCore'), icon: <RotateCw />, ...core, run: () => void actions.terminalCore(m, 'restart') },
              { label: t('menu.startCore'), icon: <Play />, ...core, run: () => void actions.terminalCore(m, 'start') },
              'sep',
              { label: t('menu.stopCore'), icon: <Square />, danger: true, ...core, run: () => void actions.terminalCore(m, 'stop') },
            ] as MenuEntry[],
          },
          { label: t('menu.disableMachine'), icon: <PowerOff />, run: () => void actions.setMachineEnabled(m, false) },
        ]
      : []),
    'sep',
    ...otherTerminalsItem(m),
    ...pluginMenuEntries({ kind: 'machine', m }, { label: st.label ?? m, ready }),
    // A machine followed ("Show Terminals") and not the one shown can be
    // left again: its workspaces leave the sidebar, its terminals run on.
    ...(terms.isSubscribed(m) && s.machineId !== m
      ? [{ label: t('menu.hideTerminals'), icon: <EyeOff />, run: () => actions.hideTerminals(m) }]
      : []),
    'sep',
    ...(ssh ? [{ label: t('menu.removeMachine'), icon: <Trash2 />, danger: true, run: () => void actions.removeMachine(m) }] : []),
  ];
}

/** Moving tabs (by their first panes) to another workspace of their
 * machine, or into a new one (also the tab bar's selection bar's). */
export function moveTabsSubmenu(m: string, ws: string, keys: string[]): MenuEntry[] {
  const others = (terms.layout(m)?.workspaces ?? []).filter((w) => w.id !== ws);
  return [
    ...others.map((w) => ({ label: workspaceTitle(m, w), keywords: w.cwd, run: () => actions.moveTabsToWorkspace(m, keys, w.id) })),
    ...(others.length ? ['sep' as const] : []),
    { label: t('command.workspace.new'), icon: <FolderPlus />, run: () => void actions.moveTabsToNewWorkspace(m, keys) },
  ];
}

/** A menu item that closes panes: it acts when held while that ends
 * terminals (MenuItem.hold names them), at once when nothing ends, and
 * asks in a confirmation when agents at work are among them. */
function closeItem(m: string, panes: readonly string[], item: MenuItem, close: (opts: { held: boolean }) => void): MenuItem {
  const hold = item.disabled ? undefined : holdFor(m, panes);
  return { ...item, danger: true, ...(hold !== undefined ? { hold } : {}), run: () => close({ held: hold !== undefined }) };
}

/** The menu of several tabs of a workspace selected together: move them
 * to another workspace, close them (one undo; held when terminals end). */
export function tabsMenu(m: string, ws: string, keys: string[]): MenuEntry[] {
  if (useStore.getState().viewOnly || !workspaceOf(m, ws)) return [];
  return [
    { label: t('menu.moveToWorkspace'), icon: <ArrowRightLeft />, submenu: moveTabsSubmenu(m, ws, keys) },
    'sep',
    commandItem('tab.close', tabRefs(m, ws, keys)),
  ];
}

/** The tabs of a workspace that Close All Tabs closes, each by its first
 * pane: all but the pinned ones and those in windows of their own (as
 * Close Other Tabs leaves them). */
function closableTabs(m: string, ws: string): string[] {
  const records = useDetachedTabs.getState().records;
  return (workspaceOf(m, ws)?.tabs ?? []).filter((tb) => !tb.pinned && !detachedRecordForTab(m, tb, records)).map((tb) => tabId(tb));
}

/** The menu of the tab bar's empty area: New Tab, Undo Close (which
 * reopens what Close Tab closed last) and Close All Tabs (one Undo; held
 * while that ends terminals). */
export function tabBarMenu(m: string, ws: string): MenuEntry[] {
  if (useStore.getState().viewOnly || !workspaceOf(m, ws)) return [];
  const keys = closableTabs(m, ws);
  return [
    commandItem('tab.new', wsRef(m, ws)),
    commandItem('pane.undoClose'),
    'sep',
    closeItem(
      m,
      tabsPanes(m, keys),
      { label: t('menu.closeAllTabs'), icon: <X />, ...unless(!keys.length, because('menu.disabled.nothingToClose')) },
      (o) => void actions.closeTabs(m, keys, o),
    ),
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
  const out: MenuEntry[] = w.tabs.flatMap((tb, i) =>
    detachedRecordForTab(m, tb, records)
      ? []
      : [
          {
            label: tabCaption(m, tb, i),
            icon: i === shown && !settings?.active ? <Check /> : undefined,
            keywords: tabName(m, tb),
            run: () => actions.selectTab(m, ws, i),
          },
        ],
  );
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
  const by = [...wsByMachine(keys)].filter(([m]) => terms.layout(m));
  if (useStore.getState().viewOnly || !by.length) return [];
  const muted = by.every(([m, ids]) => ids.every((id) => terms.layout(m)!.workspaces.find((w) => w.id === id)?.muted));
  // Those of machines with a layout, which the items count.
  const targets = by.flatMap(([m, ids]) => ids.map((ws): ObjectRef => ({ kind: 'workspace', m, ws })));
  return [commandItem(muted ? 'workspace.unmute' : 'workspace.mute', targets), 'sep', commandItem('workspace.close', targets)];
}

/** The menu of several machines selected together: their connections
 * (enable, retry, disable; each item counting the machines it acts on)
 * and removing the SSH ones, asking once. */
export function machinesMenu(ids: string[]): MenuEntry[] {
  const s = useStore.getState();
  if (s.viewOnly) return [];
  const list = ids.map((id) => s.machines[id]).filter((st) => st && !st.code);
  const off = list.filter((st) => st.status === 'disabled').map((st) => st.id);
  const on = list.filter((st) => st.status !== 'disabled').map((st) => st.id);
  const active = list.filter(isMachineAttempting).map((st) => st.id);
  const failed = list.filter(isMachineStoppedOrFailed).map((st) => st.id);
  const ssh = ids.filter((id) => s.machines[id]?.kind === 'ssh');
  const count = (n: number, one: MessageKey, many: MessageKey) => (n === 1 ? t(one) : t(many, { n }));
  return [
    ...(active.length
      ? [
          {
            label: count(active.length, 'sidebar.stop', 'menu.stopMachines'),
            icon: <Square />,
            run: () => active.forEach((id) => conn.stop(id)),
          },
        ]
      : []),
    ...(failed.length
      ? [{ label: count(failed.length, 'sidebar.retry', 'menu.retryMachines'), icon: <RotateCw />, run: () => failed.forEach(conn.retry) }]
      : []),
    ...(off.length
      ? [
          {
            label: count(off.length, 'menu.enableMachine', 'menu.enableMachines'),
            icon: <Power />,
            run: () => void actions.setMachinesEnabled(off, true),
          },
        ]
      : []),
    ...(on.length
      ? [
          {
            label: count(on.length, 'menu.disableMachine', 'menu.disableMachines'),
            icon: <PowerOff />,
            run: () => void actions.setMachinesEnabled(on, false),
          },
        ]
      : []),
    'sep',
    ...(ssh.length
      ? [
          {
            label: count(ssh.length, 'menu.removeMachine', 'menu.removeMachines'),
            icon: <Trash2 />,
            danger: true,
            run: () => void actions.removeMachines(ssh),
          },
        ]
      : []),
  ];
}

/** A tab's menu: rename, new tab, move left or right or to another workspace, close. */
export function tabMenu(m: string, ws: string, index: number): MenuEntry[] {
  const s = useStore.getState();
  const w = workspaceOf(m, ws);
  if (!w) return [];
  const shownTab = w.tabs[index];
  if (!shownTab) return [];
  const shownLeaf = L.leafOf(shownTab.root, shownTab.focused);
  if (s.viewOnly) return readOnlyEntries(m, shownLeaf, shownTab.focused);
  const n = w.tabs.length;
  const target = tabRefs(m, ws, [tabId(shownTab)]);
  // Close Tabs to the Left (no command's) leaves pinned tabs, as Close
  // Other Tabs and Close Tabs to the Right do.
  const left = actions.tabsBeside(m, ws, index, 'left');
  // A move uses the position when it runs: another client may have moved tabs.
  const move = (by: -1 | 1) => () => {
    const tab = w.tabs[index];
    const now = workspaceOf(m, ws)?.tabs.indexOf(tab) ?? -1;
    if (now >= 0) terms.mutate(m, (l) => L.moveTab(l, ws, now, now + by));
  };
  return [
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
    { label: t('menu.moveToWorkspace'), icon: <ArrowRightLeft />, submenu: moveTabsSubmenu(m, ws, [tabId(shownTab)]) },
    {
      label: t('menu.openInNewWindow'),
      icon: <ExternalLink />,
      run: () => void openDetachedTab(m, ws, index, { title: tabName(m, shownTab) }),
    },
    'sep',
    commandItem('tab.close', target),
    // Closing several tabs is held while that ends terminals.
    commandItem('tab.closeOthers', target),
    commandItem('tab.closeRight', target),
    closeItem(
      m,
      tabsPanes(m, left),
      { label: t('menu.closeLeft'), icon: <X />, ...unless(!left.length, because('menu.disabled.noTabsLeft')) },
      (o) => void actions.closeTabsBeside(m, ws, index, 'left', o),
    ),
  ];
}

/** What a tab's menu says about where its shown pane is, when the pane has no
 * file path of its own (adapted plugin views with a path supply their own
 * path actions): copy the directory, show it in the explorer, and what the
 * plugins add to a tab's menu (with the directory of a terminal it shows). */
function tabPlaceEntries(m: string, leaf: L.Leaf | null, pane: string, tab: ObjectRef[]): MenuEntry[] {
  if (!leaf) return [];
  const { path, directory } = panePlace(m, leaf, pane);
  const adapted = leafView(leaf);
  if (adapted && path) return [];
  const dir = path ?? directory;
  const out: MenuEntry[] = [
    ...(dir ? [{ label: t(path ? 'menu.copyPath' : 'menu.copyDirectory'), icon: <Copy />, run: () => copyPath(dir) }] : []),
    ...revealItems(m, dir),
    ...pluginMenuEntries(tab[0], { cwd: L.isTerminalLeaf(leaf) ? directory : undefined, from: pane }),
  ];
  return out.length ? [...out, 'sep'] : [];
}

/** A workspace's menu: edit its name and directory, new tab in it, move up or down, close. */
export function workspaceMenu(m: string, ws: string): MenuEntry[] {
  const s = useStore.getState();
  const layout = terms.layout(m);
  if (s.viewOnly || !layout) return [];
  const i = layout.workspaces.findIndex((w) => w.id === ws);
  const n = layout.workspaces.length;
  const target = wsRef(m, ws);
  const move = (by: -1 | 1) => () =>
    terms.mutate(m, (l) => {
      const now = l.workspaces.findIndex((w) => w.id === ws);
      return now < 0 ? l : L.moveWorkspace(l, ws, now + by);
    });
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
    commandItem('workspace.close', target),
    // Held while closing the others ends terminals.
    commandItem('workspace.closeOthers', target),
  ];
}

/** Where a workspace is: copy its directory, show it in the explorer,
 * open it in VS Code (none for a workspace without a directory). */
function workspacePlaceEntries(m: string, w: L.Workspace | undefined): MenuEntry[] {
  const dir = w?.cwd.trim();
  if (!w || !dir) return [];
  return [
    'sep',
    { label: t('menu.copyDirectory'), icon: <Copy />, run: () => copyPath(dir) },
    ...revealItems(m, dir),
    ...pluginMenuEntries({ kind: 'workspace', m, ws: w.id }, { cwd: dir }),
  ];
}

/** Opens a pane's menu (pane.actions, the menu key on its header) as its
 * "⋯" opens it: under that button (the kit's openMenuAt, which says it is
 * open and closes it from there again), else under the header when the
 * button is not drawn, else in the middle of the window when the header is
 * not either. */
export function openPaneMenu(m: string, pane: string) {
  const header = document.querySelector(`.pane-header[data-m="${CSS.escape(m)}"][data-pane="${CSS.escape(pane)}"]`);
  const drawn = (el: Element | null | undefined): el is Element => !!el && el.getBoundingClientRect().width > 0;
  const more = header?.querySelector('[data-action-more]');
  const at = drawn(more) ? more : drawn(header) ? header : undefined;
  if (at) return openMenuAt(at, paneMenu(m, pane));
  openMenu(
    { clientX: window.innerWidth / 2, clientY: window.innerHeight / 3, preventDefault() {}, stopPropagation() {} },
    paneMenu(m, pane),
  );
}
