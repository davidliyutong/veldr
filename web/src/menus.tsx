// Context menus of pane headers (also their "more" button), tabs,
// workspaces, machines and the terminals' text, and of several tabs,
// workspaces or machines selected together (state/multiSelect.ts). They call the same commands as the buttons and bindings;
// a view-only page has no items that change anything (the terminals' text
// keeps copying, opening links and the actions on its selection), so
// elsewhere the browser's menu shows.

import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowRightLeft,
  ArrowUp,
  CircleStop,
  ClipboardPaste,
  Columns2,
  Copy,
  CornerDownLeft,
  Download,
  Eraser,
  ExternalLink,
  Eye,
  EyeOff,
  FileDiff,
  FolderDown,
  FolderOpen,
  FolderPlus,
  FolderSearch,
  GitGraph,
  KeyRound,
  Link,
  Maximize2,
  Minimize2,
  PanelRight,
  Pencil,
  Pin,
  PinOff,
  Bell,
  BellOff,
  Play,
  Plus,
  Power,
  PowerOff,
  RotateCcw,
  RotateCw,
  Rows2,
  Search,
  ServerPlus,
  Skull,
  Settings,
  Square,
  SquareTerminal,
  TextSelect,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';
import { actions, closeCount, current, holdFor, holdForAll, lostText, tabName, tabsAt, workspaceTitle } from './actions';
import { dockCurrentTab, isDetachedWindow, openDetachedTab } from './detachedWindow';
import { CodeIcon } from './components/icons';
import { describeView, isPluginOn, newTabGroups, paneView } from './plugins/registry';
import { openMenu, type MenuEntry, type MenuItem } from './contextMenu';
import { selectionMenuItems, type SelectionAnchor } from './selectionActions';
import { downloadDialog } from './dialog';
import { canDownload, downloadPath } from './download';
import { t, type MessageKey } from './i18n';
import { keyHint } from './keymap';
import { mediaExt, resolvePath, safeUrl, type LinkContext } from './terminal/links';
import { openLink } from './terminal/openLink';
import { lastMachinePage, useStore } from './state/store';
import { isMachineAttempting, isMachineStoppedOrFailed, terminalTitle } from './lib/machine';
import { isLive } from './term/protocol';
import { copyWithFeedback } from './ui/toast';
import { FileExplorerService, resolveService, serviceRegistry } from './plugins/platform';
import { conn } from './lib/conn';
import { terms, useTerms } from './state/terms';
import * as L from './term/layout';
import { tabId, wsByMachine } from './state/multiSelect';
import { moveToSidebar, panelOfView } from './panelPanes';

/** A command's key, as menu items show it; none when it is unbound. */
const hint = (action: string) => keyHint(action) || undefined;

/** Bindings act on the current tab or workspace, so other targets show none. */
const hintIf = (current: boolean, action: string) => (current ? hint(action) : undefined);

const workspaceOf = (m: string, ws: string) => terms.layout(m)?.workspaces.find((w) => w.id === ws);

/** The new-tab button's menu: the kinds of tab, Terminal first, then what
 * each plugin that is on offers (plugin order, a separator between
 * plugins, or groups of several plugins' items: newTabGroups). The tab
 * opens in workspace ws of machine m. */
export function newTabMenu(m: string, ws: string): MenuEntry[] {
  if (useStore.getState().viewOnly) return [];
  const out: MenuEntry[] = [
    { label: t('tab.newKind.terminal'), icon: <SquareTerminal />, hint: hint('tab.new'), run: () => void actions.newTab(m, ws) },
  ];
  for (const group of newTabGroups(m)) {
    out.push('sep');
    for (const item of group) out.push({ label: item.label ?? t(item.title), icon: <item.icon />, run: () => void item.run(m, ws) });
  }
  return out;
}

/** The entries a plugin's pane adds to its header's and tab's menus
 * (PaneViewDef.menu), with a separator after them; none while its plugin
 * is off. */
function viewEntries(m: string, leaf: L.Leaf | null | undefined): MenuEntry[] {
  if (!leaf || !L.isPluginLeaf(leaf)) return [];
  const { def, on } = paneView(leaf.view.plugin, leaf.view.kind);
  const own = on ? (def?.menu?.(m, leaf.view) ?? []) : [];
  return own.length ? [...own, 'sep'] : [];
}

/** Where a pane is: a file's or a folder's path, a view's directory, a
 * terminal's directory. */
function panePlace(m: string, leaf: L.Leaf | null | undefined, pane: string): { path?: string; directory?: string } {
  if (!leaf) return {};
  if (L.isCodeLeaf(leaf)) return { directory: leaf.code.folder || undefined };
  if (L.isPreviewLeaf(leaf)) return { path: leaf.preview.path || undefined };
  if (L.isPluginLeaf(leaf)) {
    const about = describeView(m, leaf.view);
    return { path: about.path || undefined, directory: about.directory || undefined };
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
  const arrange: MenuEntry[] = [
    {
      label: t('command.pane.splitRight'),
      hint: hint('pane.splitRight'),
      icon: <Columns2 />,
      run: () => void actions.split(m, pane, 'right'),
    },
    {
      label: t('command.pane.splitDown'),
      hint: hint('pane.splitDown'),
      icon: <Rows2 />,
      run: () => void actions.split(m, pane, 'down'),
    },
    {
      label: t(zoomed ? 'menu.restorePane' : 'command.pane.zoom'),
      hint: hint('pane.zoom'),
      icon: zoomed ? <Minimize2 /> : <Maximize2 />,
      run: () => actions.zoom(m, pane),
    },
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
  const close: MenuEntry = {
    label: t('command.pane.close'),
    hint: hint('pane.close'),
    icon: <X />,
    danger: true,
    run: () => void actions.closePane(m, pane),
  };
  const code = isPluginOn('vscode');
  if (leaf && L.isCodeLeaf(leaf)) {
    const machine = s.machines[m]?.label ?? m;
    const copyFolder: MenuEntry[] = leaf.code.folder
      ? [{ label: t('menu.copyDirectory'), icon: <Copy />, run: () => copyPath(leaf.code.folder) }]
      : [];
    copyFolder.push(...revealItems(m, leaf.code.folder));
    if (!code) return [...copyFolder, ...(copyFolder.length ? ['sep' as const] : []), ...arrange, 'sep', close];
    return [
      { label: t('code.reload'), icon: <RotateCw />, run: () => actions.reloadCode(m, leaf.code.id) },
      ...copyFolder,
      'sep',
      ...arrange,
      'sep',
      { label: t('code.stopAsk', { machine }), icon: <Power />, run: () => void actions.stopCode(m) },
      'sep',
      close,
    ];
  }
  if (leaf && L.isPluginLeaf(leaf)) {
    const view = leaf.view;
    const own = viewEntries(m, leaf);
    const toSidebar: MenuEntry[] = panelOfView(view)
      ? [{ label: t('plugins.moveToSidebar'), icon: <PanelRight />, run: () => void moveToSidebar(m, pane, view) }, 'sep']
      : [];
    const viewPath = describeView(m, view).path;
    const copyLabel = t('menu.copyPath');
    const hasCopy = own.some((entry) => entry !== 'sep' && entry.label === copyLabel);
    // A view of a folder without a file of its own (a chat, a graph): its
    // directory, and a terminal there.
    const dir = viewPath ? undefined : describeView(m, view).directory;
    const copyItem: MenuEntry[] =
      viewPath && !hasCopy
        ? [{ label: copyLabel, icon: <Copy />, run: () => copyPath(viewPath) }, 'sep']
        : dir
          ? [
              { label: t('menu.copyDirectory'), icon: <Copy />, run: () => copyPath(dir) },
              { label: t('menu.terminalHere'), icon: <SquareTerminal />, run: () => void actions.split(m, pane, 'right') },
              ...revealItems(m, dir),
              'sep',
            ]
          : [];
    return [...own, ...toSidebar, ...copyItem, ...arrange, 'sep', close];
  }
  if (leaf && L.isPreviewLeaf(leaf)) {
    const path = leaf.preview.path;
    return [
      ...(code
        ? [{ label: t('preview.openInCode'), icon: <CodeIcon />, run: () => void actions.openInCode(m, path, 1, undefined, pane) }]
        : []),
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
  return [
    renameItem(m, pane),
    ...(cwd ? [{ label: t('menu.copyDirectory'), icon: <Copy />, run: () => copyPath(cwd) }] : []),
    ...revealItems(m, cwd),
    'sep',
    ...arrange,
    'sep',
    ...programEntries(m, pane),
    'sep',
    ...(code
      ? ([
          { label: t('command.code.open'), hint: hint('code.open'), icon: <CodeIcon />, run: () => void actions.openCode(m, cwd) },
          { label: t('command.code.diff'), hint: hint('code.diff'), icon: <FileDiff />, run: () => void actions.openDiff(m, cwd, pane) },
          {
            label: t('command.code.gitGraph'),
            hint: hint('code.gitGraph'),
            icon: <GitGraph />,
            run: () => void actions.openGitGraph(m, cwd, pane),
          },
          'sep',
        ] satisfies MenuEntry[])
      : []),
    close,
  ];
}

/** Renaming a terminal's pane in place (its header's InlineRename). */
function renameItem(m: string, pane: string): MenuItem {
  return {
    label: t('command.pane.rename'),
    hint: hintIf(current()?.focused === pane && current()?.m === m, 'pane.rename'),
    icon: <Pencil />,
    run: () => actions.startRename('pane', m, pane),
  };
}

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
  return {
    arrange: [
      {
        label: t('command.pane.splitRight'),
        hint: hint('pane.splitRight'),
        icon: <Columns2 />,
        run: () => void actions.split(m, pane, 'right'),
      },
      { label: t('command.pane.splitDown'), hint: hint('pane.splitDown'), icon: <Rows2 />, run: () => void actions.split(m, pane, 'down') },
    ],
    program: programEntries(m, pane),
    close: [
      { label: t('command.pane.close'), hint: hint('pane.close'), icon: <X />, danger: true, run: () => void actions.closePane(m, pane) },
    ],
  };
}

/** Copies, and says that it did or could not (ui/toast.ts). */
const copyText = (text: string) => void copyWithFeedback(text);

const copyPath = (path: string) => void copyWithFeedback(path, { done: t('pane.pathCopied', { path }) });

/** Showing a path of a machine where its files are: in the explorer's
 * tree (while the file explorer is on), and in the system's file manager
 * where the hub offers that (its own machine, asked from its screen). */
function revealItems(m: string, path: string | undefined): MenuEntry[] {
  if (!path || !isPluginOn('files')) return [];
  const explorer = serviceRegistry.peek(FileExplorerService);
  explorer?.loadRevealable(m);
  const system = !useStore.getState().viewOnly && explorer?.useRevealable.getState()[m];
  const finder = useStore.getState().machines[m]?.info?.os === 'darwin';
  return [
    {
      label: t('menu.revealInExplorer'),
      icon: <FolderSearch />,
      run: () => void resolveService(FileExplorerService).then((x) => x?.revealInExplorer(m, path)),
    },
    ...(system
      ? [
          {
            label: t(finder ? 'menu.revealInFinder' : 'menu.revealInFileManager'),
            icon: <FolderOpen />,
            run: () => void explorer.revealInSystem(m, path),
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
  const out: MenuEntry[] = [{ label: t('surface.copy'), icon: <Copy />, disabled: !o.copy, run: () => o.copy?.() }];
  /** A group after the others, with a separator before it; none when empty. */
  const group = (entries: MenuEntry[]) => {
    if (entries.length) out.push('sep', ...entries);
  };
  const pane = terminalPaneEntries(o.ctx.m, o.ctx.pane);
  if (o.paste) out.push({ label: t('surface.paste'), icon: <ClipboardPaste />, run: o.paste });
  if (o.selectAll) out.push({ label: t('surface.selectAll'), icon: <TextSelect />, run: o.selectAll });
  if (o.find) out.push({ label: t('command.find.open'), hint: hint('find.open'), icon: <Search />, run: o.find });
  if (o.selection) group(selectionMenuItems(o.selection.text, { surface: 'terminal', anchor: o.selection.anchor }));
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
    out.push('sep', {
      label: t('link.menuPreview', { name }),
      icon: <Eye />,
      run: () =>
        void (isPluginOn('files')
          ? actions.openEditor(o.ctx.m, r.path, {
              preview: true,
              line: r.line,
              col: r.col,
              endLine: r.endLine,
              endCol: r.endCol,
              from: o.ctx.pane,
            })
          : actions.openPreview(o.ctx.m, r.path, o.ctx.pane)),
    });
    if (!mediaExt.test(r.path) && isPluginOn('vscode'))
      out.push({
        label: t('link.menuCode', { name }),
        icon: <CodeIcon />,
        run: () => void actions.openInCode(o.ctx.m, r.path, r.line, r.col, o.ctx.pane),
      });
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

/** Adds an SSH machine (AddMachineDialog). */
const addMachineItem = (): MenuEntry => ({
  label: t('menu.addMachine'),
  icon: <ServerPlus />,
  run: () => useStore.getState().openAddMachine(true),
});

/** The menu of the sidebar's free space: add a machine, new workspace. */
export function sidebarMenu(): MenuEntry[] {
  if (useStore.getState().viewOnly) return [];
  return [
    { label: t('command.workspace.new'), hint: hint('workspace.new'), icon: <FolderPlus />, run: () => void actions.newWorkspace() },
    addMachineItem(),
  ];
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
  const off = !ready || s.hcBusy[m] === true;
  return [
    { label: t('command.workspace.new'), icon: <FolderPlus />, disabled: !ready, run: () => void actions.newWorkspace(m) },
    'sep',
    // The machine's settings, on the page they showed last.
    { label: t('menu.machineSettings'), icon: <Settings />, run: () => s.openSettings({ machine: m, page: lastMachinePage(m) }) },
    { label: t('menu.renameMachine'), icon: <Pencil />, run: () => actions.startRename('machine', m, m) },
    ...(ssh
      ? [
          {
            label: t('menu.copyTarget'),
            icon: <Copy />,
            disabled: !st.target,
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
            disabled: s.order.indexOf(m) <= 0,
            run: () => void actions.moveMachine(m, s.order.indexOf(m) - 1),
          },
          {
            label: t('menu.moveDown'),
            icon: <ArrowDown />,
            disabled: s.order.indexOf(m) >= s.order.length - 1,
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
              { label: t('menu.restartCore'), icon: <RotateCw />, disabled: off, run: () => void actions.terminalCore(m, 'restart') },
              { label: t('menu.startCore'), icon: <Play />, disabled: off, run: () => void actions.terminalCore(m, 'start') },
              'sep',
              { label: t('menu.stopCore'), icon: <Square />, danger: true, disabled: off, run: () => void actions.terminalCore(m, 'stop') },
            ] as MenuEntry[],
          },
          { label: t('menu.disableMachine'), icon: <PowerOff />, run: () => void actions.setMachineEnabled(m, false) },
        ]
      : []),
    'sep',
    ...otherTerminalsItem(m),
    ...(ready && isPluginOn('vscode')
      ? [{ label: t('code.stopAsk', { machine: st.label ?? m }), icon: <Power />, run: () => void actions.stopCode(m) }]
      : []),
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
 * machine, or into a new one. */
function moveTabsSubmenu(m: string, ws: string, keys: string[]): MenuEntry[] {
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
  const c = current();
  const isCurrentWs = c?.m === m && c.ws?.id === ws;
  return [
    { label: t('menu.moveToWorkspace'), icon: <ArrowRightLeft />, submenu: moveTabsSubmenu(m, ws, keys) },
    'sep',
    closeItem(
      m,
      tabsPanes(m, keys),
      { label: t('menu.closeTabs', { n: keys.length }), hint: hintIf(isCurrentWs, 'tab.close'), icon: <X /> },
      (o) => void actions.closeTabs(m, keys, o),
    ),
  ];
}

/** Every pane of the tabs holding these panes. */
function tabsPanes(m: string, keys: readonly string[]): string[] {
  const layout = terms.layout(m);
  const at = layout && tabsAt(layout, keys);
  return at ? at.indexes.flatMap((i) => L.tabPanes(at.ws.tabs[i])) : [];
}

/** Every pane of these workspaces. */
function workspacesPanes(m: string, ids: readonly string[]): string[] {
  return (terms.layout(m)?.workspaces ?? []).filter((w) => ids.includes(w.id)).flatMap((w) => w.tabs.flatMap(L.tabPanes));
}

/** The menu of several workspaces selected together, of one machine or
 * several (wsKey keys): mute or unmute them, close them (one undo; held
 * when terminals end, a confirmation naming them when agents at work
 * would end or from the keyboard). */
export function workspacesMenu(keys: string[]): MenuEntry[] {
  const by = [...wsByMachine(keys)].filter(([m]) => terms.layout(m));
  if (useStore.getState().viewOnly || !by.length) return [];
  const n = by.reduce((c, [, ids]) => c + ids.length, 0);
  const muted = by.every(([m, ids]) => ids.every((id) => terms.layout(m)!.workspaces.find((w) => w.id === id)?.muted));
  const hold = holdForAll(by.map(([m, ids]) => [m, workspacesPanes(m, ids)]));
  return [
    {
      label: t(muted ? 'menu.unmuteWorkspaces' : 'menu.muteWorkspaces', { n }),
      icon: muted ? <Bell /> : <BellOff />,
      run: () => actions.muteWorkspaces(keys, !muted),
    },
    'sep',
    {
      label: t('menu.closeWorkspaces', { n }),
      icon: <X />,
      danger: true,
      ...(hold !== undefined ? { hold } : {}),
      run: () => void actions.closeWorkspacesOf(keys, { held: hold !== undefined }),
    },
  ];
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
  const shownLeaf = shownTab ? L.leafOf(shownTab.root, shownTab.focused) : null;
  if (s.viewOnly) return shownTab ? readOnlyEntries(m, shownLeaf, shownTab.focused) : [];
  const c = current();
  const isCurrent = c?.m === m && c.ws?.id === ws && c.tabIndex === index;
  const n = w.tabs.length;
  const pinned = !!w.tabs[index]?.pinned;
  const muted = !!w.tabs[index]?.muted;
  // Close Others and Close to the Right leave pinned tabs.
  const others = actions.tabsBeside(m, ws, index, 'others');
  const right = actions.tabsBeside(m, ws, index, 'right');
  const left = actions.tabsBeside(m, ws, index, 'left');
  // A move uses the position when it runs: another client may have moved tabs.
  const move = (by: -1 | 1) => () => {
    const tab = w.tabs[index];
    const now = workspaceOf(m, ws)?.tabs.indexOf(tab) ?? -1;
    if (now >= 0) terms.mutate(m, (l) => L.moveTab(l, ws, now, now + by));
  };
  const shown = w.tabs[index];
  return [
    // What the pane the tab shows adds (an editor's file); for the panes
    // whose kind adds nothing, where they are comes below (tabPlaceEntries).
    ...viewEntries(m, shown ? L.leafOf(shown.root, shown.focused) : null),
    {
      label: t('command.tab.rename'),
      hint: hintIf(isCurrent, 'tab.rename'),
      icon: <Pencil />,
      run: () => actions.startRename('tab', m, `${ws}:${index}`),
    },
    {
      label: t(pinned ? 'command.tab.unpin' : 'command.tab.pin'),
      hint: hintIf(isCurrent, pinned ? 'tab.unpin' : 'tab.pin'),
      icon: pinned ? <PinOff /> : <Pin />,
      run: () => actions.pinTab(m, ws, index, !pinned),
    },
    {
      label: t(muted ? 'command.tab.unmute' : 'command.tab.mute'),
      hint: hintIf(isCurrent, muted ? 'tab.unmute' : 'tab.mute'),
      icon: muted ? <Bell /> : <BellOff />,
      run: () => actions.muteTab(m, ws, index, !muted),
    },
    'sep',
    ...tabPlaceEntries(m, shownLeaf, shown?.focused ?? ''),
    { label: t('command.tab.new'), hint: hint('tab.new'), icon: <Plus />, run: () => void actions.newTab(m, ws) },
    'sep',
    { label: t('menu.moveLeft'), icon: <ArrowLeft />, disabled: index <= 0, run: move(-1) },
    { label: t('menu.moveRight'), icon: <ArrowRight />, disabled: index >= n - 1, run: move(1) },
    { label: t('menu.moveToWorkspace'), icon: <ArrowRightLeft />, submenu: moveTabsSubmenu(m, ws, [tabId(w.tabs[index])]) },
    {
      label: t('menu.openInNewWindow'),
      icon: <ExternalLink />,
      run: () => void openDetachedTab(m, ws, index, { title: shown ? tabName(m, shown) : undefined }),
    },
    'sep',
    {
      label: t('command.tab.close'),
      hint: hintIf(isCurrent, 'tab.close'),
      icon: <X />,
      danger: true,
      run: () => void actions.closeTab(m, ws, index),
    },
    // Closing several tabs is held while that ends terminals.
    closeItem(
      m,
      tabsPanes(m, others),
      { label: t('command.tab.closeOthers'), hint: hintIf(isCurrent, 'tab.closeOthers'), icon: <X />, disabled: !others.length },
      (o) => void actions.closeTabsBeside(m, ws, index, 'others', o),
    ),
    closeItem(
      m,
      tabsPanes(m, right),
      { label: t('command.tab.closeRight'), hint: hintIf(isCurrent, 'tab.closeRight'), icon: <X />, disabled: !right.length },
      (o) => void actions.closeTabsBeside(m, ws, index, 'right', o),
    ),
    closeItem(
      m,
      tabsPanes(m, left),
      { label: t('menu.closeLeft'), icon: <X />, disabled: !left.length },
      (o) => void actions.closeTabsBeside(m, ws, index, 'left', o),
    ),
  ];
}

/** What a tab's menu says about where its shown pane is, for the kinds
 * whose own menu (PaneViewDef.menu) does not: copy the directory, show it
 * in the explorer, and for a terminal its program (Interrupt). */
function tabPlaceEntries(m: string, leaf: L.Leaf | null, pane: string): MenuEntry[] {
  if (!leaf) return [];
  const { path, directory } = panePlace(m, leaf, pane);
  if (L.isPluginLeaf(leaf) && (path || paneView(leaf.view.plugin, leaf.view.kind).def?.menu)) return [];
  const dir = path ?? directory;
  const out: MenuEntry[] = [
    ...(dir ? [{ label: t(path ? 'menu.copyPath' : 'menu.copyDirectory'), icon: <Copy />, run: () => copyPath(dir) }] : []),
    ...revealItems(m, dir),
    ...(L.isCodeLeaf(leaf) && isPluginOn('vscode')
      ? [{ label: t('code.reload'), icon: <RotateCw />, run: () => actions.reloadCode(m, leaf.code.id) }]
      : []),
    ...(L.isTerminalLeaf(leaf) && isPluginOn('vscode') && directory
      ? [{ label: t('command.code.open'), icon: <CodeIcon />, run: () => void actions.openCode(m, directory) }]
      : []),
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
  const c = current();
  const isCurrent = c?.m === m && c.ws?.id === ws;
  const muted = !!layout.workspaces[i]?.muted;
  const move = (by: -1 | 1) => () =>
    terms.mutate(m, (l) => {
      const now = l.workspaces.findIndex((w) => w.id === ws);
      return now < 0 ? l : L.moveWorkspace(l, ws, now + by);
    });
  return [
    {
      label: t('command.workspace.edit'),
      hint: hintIf(isCurrent, 'workspace.edit'),
      icon: <Pencil />,
      run: () => void actions.editWorkspace(m, ws),
    },
    {
      label: t(muted ? 'command.workspace.unmute' : 'command.workspace.mute'),
      hint: hintIf(isCurrent, muted ? 'workspace.unmute' : 'workspace.mute'),
      icon: muted ? <Bell /> : <BellOff />,
      run: () => actions.muteWorkspace(m, ws, !muted),
    },
    'sep',
    { label: t('command.tab.new'), hint: hintIf(isCurrent, 'tab.new'), icon: <Plus />, run: () => void actions.newTab(m, ws) },
    ...workspacePlaceEntries(m, layout.workspaces[i]),
    'sep',
    { label: t('menu.moveUp'), icon: <ArrowUp />, disabled: i <= 0, run: move(-1) },
    { label: t('menu.moveDown'), icon: <ArrowDown />, disabled: i < 0 || i >= n - 1, run: move(1) },
    'sep',
    {
      label: t('command.workspace.close'),
      hint: hintIf(isCurrent, 'workspace.close'),
      icon: <X />,
      danger: true,
      run: () => void actions.closeWorkspace(m, ws),
    },
    closeItem(
      m,
      workspacesPanes(
        m,
        layout.workspaces.filter((w) => w.id !== ws).map((w) => w.id),
      ),
      { label: t('command.workspace.closeOthers'), hint: hintIf(isCurrent, 'workspace.closeOthers'), icon: <X />, disabled: n < 2 },
      (o) => void actions.closeOtherWorkspaces(m, ws, o),
    ),
  ];
}

/** Where a workspace is: copy its directory, show it in the explorer,
 * open it in VS Code (none for a workspace without a directory). */
function workspacePlaceEntries(m: string, w: L.Workspace | undefined): MenuEntry[] {
  const dir = w?.cwd.trim();
  if (!dir) return [];
  return [
    'sep',
    { label: t('menu.copyDirectory'), icon: <Copy />, run: () => copyPath(dir) },
    ...revealItems(m, dir),
    ...(isPluginOn('vscode') ? [{ label: t('command.code.open'), icon: <CodeIcon />, run: () => void actions.openCode(m, dir) }] : []),
  ];
}

/** Opens a pane's menu at its header (pane.actions), or in the middle of
 * the window when the header is not drawn. */
export function openPaneMenu(m: string, pane: string) {
  const header = document.querySelector(`.pane-header[data-m="${CSS.escape(m)}"][data-pane="${CSS.escape(pane)}"]`);
  const r = header?.getBoundingClientRect();
  openMenu(
    {
      clientX: r ? r.left + 8 : window.innerWidth / 2,
      clientY: r ? r.bottom : window.innerHeight / 3,
      preventDefault() {},
      stopPropagation() {},
    },
    paneMenu(m, pane),
  );
}
