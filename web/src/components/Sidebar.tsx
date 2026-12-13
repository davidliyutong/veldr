import { memo, Suspense, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  Bell,
  BellOff,
  ChevronDown,
  ChevronRight,
  Copy,
  Ellipsis,
  FolderPlus,
  Play,
  Power,
  PowerOff,
  RotateCw,
  ServerPlus,
  Settings,
  Square,
  X,
  KeyRound,
} from 'lucide-react';
import { SIDEBAR_WIDTH, useStore } from '../state/store';
import { terms, useTerms } from '../state/terms';
import * as L from '../workbench/layout';
import { conn } from '../lib/conn';
import { actions, attentionList, workspaceStatus, workspaceTitle } from '../actions';
import {
  backendText,
  coreVersion,
  machineCodeText,
  failureText,
  isMachineAttempting,
  isMachineStoppedOrFailed,
  machineStatusLabel,
  shortPath,
  type MachineState,
} from '../lib/machine';
import { useSidebarSections, useViewsOf, useViewStatusOf, useWorkspaceIndicators } from '../plugins/registry';
import { PluginBoundary } from './PluginBoundary';
import { StatusDot } from './StatusDot';
import { t } from '../i18n';
import { commandLabel, runCommand } from '../commands/keymap';
import { APP_NAME } from '../brand';
import { readPersistent, usePersistentState, writePersistent } from '../lib/persistentState';
import {
  ActionBar,
  copyWithFeedback,
  EmptyState,
  HoverCard,
  IconButton,
  InlineRename,
  SelectionBar,
  Tooltip,
  useContextMenuTrigger,
  useRegion,
  useTask,
  type ActionBarItem,
} from '../ui';
import { IconButtonSize } from '../ui/IconButton';
import { DeployProgress, deployTaskId } from './DeployProgress';
import { HubSwitcher } from './hubs/HubSwitcher';
import { startMachineDrag, startWorkspaceDrag } from '../workbench/reorderDrag';
import { openMenu, type MenuEntry } from '../contextMenu';
import { machineMenu, machinesMenu, sidebarHeadMenu, sidebarMenu, workspaceMenu, workspacesMenu } from '../commands/menus';
import { carriesFiles, dropFolders, folderDropTarget } from '../workbench/drop';
import {
  clearMulti,
  clickRow,
  extendTo,
  inMulti,
  rowIds,
  selectAllRows,
  selectedIds,
  targetIds,
  useMulti,
  ofWsKey,
  WORKSPACES,
  wsKey,
  type MultiScope,
} from '../state/multiSelect';
import { navigationKey, TypeAhead, type NavRow } from './tree';
import { ensureTabStop, isDeleteKey, isMenuKey, isToggleKey, keepFocus, openRowMenu, rove, ROW, selectPress } from '../rowKeys';
import { agentOfKey, useSwipe, workspaceKey } from '../commands/swipe';
import { isMac } from '../commands/keys';
import { DragClass } from '../workbench/drag';
import { Inbox, useSidebarPick } from './SidebarInbox';

const MACHINES: MultiScope = { kind: 'machine' };
/** The workspace a machine's layout selects (its wsKey), which starts a
 * selection of workspaces. */
const shownWorkspace = (m: string) => {
  const l = terms.layout(m);
  const ws = l?.workspaces[l.selected]?.id;
  return ws ? wsKey(m, ws) : undefined;
};

/** The menu of a workspace, or of the workspaces selected with it, of
 * any machines. */
function workspaceMenuFor(m: string, ws: string) {
  if (inMulti(WORKSPACES, wsKey(m, ws))) return workspacesMenu(selectedIds(WORKSPACES));
  clearMulti();
  return workspaceMenu(m, ws);
}

/** The menu of a machine, or of the machines selected with it. */
function machineMenuFor(m: string) {
  if (inMulti(MACHINES, m)) return machinesMenu(selectedIds(MACHINES));
  clearMulti();
  return machineMenu(m);
}

/** Opens a menu under a row's "⋯" button. */
function menuUnder(button: HTMLElement, entries: MenuEntry[], stop?: () => void) {
  const r = button.getBoundingClientRect();
  openMenu({ clientX: r.left, clientY: r.bottom, preventDefault() {}, stopPropagation: () => stop?.() }, entries);
}

/** A hint of several lines (a row's tooltip). */
const tip = (lines: readonly (string | false | undefined | null)[]): ReactNode => {
  const shown = lines.filter(Boolean) as string[];
  return shown.length ? <span className="sidebar-tip">{shown.join('\n')}</span> : undefined;
};

const typeahead = new TypeAhead();

/** The sidebar's keys on its rows (machines, workspaces and Show its
 * terminals): arrows, pages, Home and End move (Shift extends a selection of
 * workspaces of one machine, or of machines), ← → fold and unfold a
 * machine and go to it, letters go to a row by its name, Enter or Space
 * does what a click does, Ctrl+Space toggles a row in the selection,
 * ⌘/Ctrl+A selects every row of its kind, F2 renames, Delete closes
 * workspaces or removes SSH machines (asking), the menu key or Shift+F10
 * opens the row's menu, Escape clears the selection. */
function onRowsKey(e: React.KeyboardEvent<HTMLElement>) {
  const list = e.currentTarget;
  const row = (e.target as HTMLElement).closest<HTMLElement>(ROW);
  if (!row || (e.target as HTMLElement).closest('input, textarea')) return;
  const els = [...list.querySelectorAll<HTMLElement>(ROW)];
  const rows: NavRow[] = els.map((el) => ({
    id: el.dataset.nav!,
    parent: el.dataset.navParent,
    expanded: el.dataset.expanded === undefined ? undefined : el.dataset.expanded === 'true',
    label: el.dataset.navLabel,
  }));
  const id = row.dataset.nav!;
  const elOf = (x: string) => els.find((el) => el.dataset.nav === x);
  const ws = row.dataset.wsId;
  const m = row.dataset.m ?? row.closest<HTMLElement>('[data-machine]')?.dataset.machine;
  const kind = ws ? 'workspace' : row.dataset.machineHead !== undefined ? 'machine' : undefined;
  const scope = ws && m ? WORKSPACES : MACHINES;
  const viewOnly = useStore.getState().viewOnly;
  const done = () => {
    e.preventDefault();
    e.stopPropagation();
  };
  const action = navigationKey(e, rows, id, {
    multi: true,
    typeahead,
    page: Math.max(1, Math.floor(list.clientHeight / row.offsetHeight) - 1),
  });
  if (action) {
    done();
    if (action.kind === 'move') {
      const to = elOf(action.to);
      if (!to) return;
      to.focus();
      to.scrollIntoView?.({ block: 'nearest' });
      // A selection holds rows of one list: workspaces (of any machines), or machines.
      const toWs = to.dataset.wsId;
      const sameList = kind && (kind === 'workspace' ? toWs && to.dataset.m : to.dataset.machineHead !== undefined);
      if (action.extend && sameList)
        extendTo(
          scope,
          kind === 'workspace' ? wsKey(m!, ws!) : m!,
          kind === 'workspace' ? wsKey(to.dataset.m!, toWs!) : to.closest<HTMLElement>('[data-machine]')!.dataset.machine!,
        );
    } else if (action.kind === 'expand' || action.kind === 'collapse') elOf(action.id)?.click();
    else if (action.kind === 'selectAll' && kind) selectAllRows(scope, kind === 'workspace' && m ? shownWorkspace(m) : undefined);
    return;
  }
  const key = kind === 'workspace' ? wsKey(m!, ws!) : m!;
  if (e.key === 'Escape') {
    if (!useMulti.getState().sel) return;
    done();
    clearMulti();
  } else if (e.key === 'Enter' || (e.key === ' ' && !e.metaKey && !e.ctrlKey)) {
    done();
    row.click();
  } else if (kind && isToggleKey(e)) {
    done();
    clickRow({ shiftKey: false, metaKey: true, ctrlKey: true }, scope, key, kind === 'workspace' && m ? shownWorkspace(m) : undefined);
  } else if (kind && e.key === 'F2' && !viewOnly && m) {
    done();
    actions.startRename(kind, m, kind === 'workspace' ? ws! : m);
  } else if (kind && isDeleteKey(e) && !viewOnly && m) {
    done();
    if (kind === 'workspace') void actions.closeWorkspacesOf(targetIds(scope, key));
    else void actions.removeMachines(targetIds(scope, key));
  } else if (isMenuKey(e)) {
    done();
    openRowMenu(row);
  }
}

export const Sidebar = memo(function Sidebar() {
  const order = useStore((s) => s.order);
  const machines = useStore((s) => s.machines);
  const viewOnly = useStore((s) => s.viewOnly);
  const connected = useStore((s) => s.connected);
  // The local machine while folders from Finder are dragged over the sidebar
  // (desktop app only): dropping them creates workspaces there.
  const [dropOn, setDropOn] = useState<string>();
  const scroll = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLElement>(null);
  // Where the list was scrolled stays across reloads of the page, once its
  // machines are back.
  const restored = useRef(false);
  useEffect(() => {
    const el = scroll.current;
    if (restored.current || !el || !order.length) return;
    restored.current = true;
    el.scrollTop = keptScroll();
  }, [order.length]);
  // A region of F6's (ui/useRegion.ts), entered at the tree's row Tab stops at.
  const region = useRegion(root, {
    label: t('region.sidebar'),
    role: 'navigation',
    initialFocus: () =>
      scroll.current?.querySelector<HTMLElement>(`${ROW}[tabindex="0"]`) ?? scroll.current?.querySelector<HTMLElement>(ROW),
  });
  // The head's empty space: New Workspace, Add Machine, Settings.
  const headMenu = useContextMenuTrigger<HTMLDivElement>((at) => openMenu(at, sidebarHeadMenu()));
  const noMachines = connected && !order.length;
  return (
    <aside
      ref={root}
      {...region}
      className="sidebar"
      onDragOver={(e) => {
        const local = carriesFiles(e.dataTransfer) ? folderDropTarget() : undefined;
        if (!local) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        if (dropOn !== local.label) setDropOn(local.label);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropOn(undefined);
      }}
      onDrop={(e) => {
        setDropOn(undefined);
        if (!carriesFiles(e.dataTransfer) || !folderDropTarget()) return;
        e.preventDefault();
        void dropFolders(e.dataTransfer);
      }}
    >
      <div className="sidebar-head" {...headMenu}>
        <span className="brand">{APP_NAME}</span>
        {!viewOnly && (
          <IconButton
            icon={FolderPlus}
            label={commandLabel('workspace.new')}
            command="workspace.new"
            data-head-action="workspace.new"
            onPress={() => void actions.newWorkspace()}
          />
        )}
        {!viewOnly && (
          <IconButton
            icon={ServerPlus}
            label={commandLabel('app.addMachine')}
            command="app.addMachine"
            data-head-action="app.addMachine"
            onPress={() => useStore.getState().openAddMachine(true)}
          />
        )}
        <IconButton
          icon={Settings}
          label={commandLabel('app.settings')}
          command="app.settings"
          data-head-action="app.settings"
          onPress={() => useStore.getState().openSettings({})}
        />
      </div>
      <HubSwitcher />
      <Inbox />
      <TreeSelectionBar />
      <div
        ref={scroll}
        className="sidebar-scroll"
        role="tree"
        aria-label={t('sidebar.machines')}
        aria-multiselectable
        onKeyDown={onRowsKey}
        onFocus={(e) => {
          const row = (e.target as HTMLElement).closest<HTMLElement>(ROW);
          if (row && scroll.current) rove(scroll.current, row);
        }}
        onScroll={(e) => keepScroll(e.currentTarget.scrollTop)}
        // Right-clicking free space (or a part of a machine without its own
        // menu): New Workspace and Add Machine.
        onContextMenu={(e) => !(e.target as HTMLElement).closest('input, textarea') && openMenu(e, sidebarMenu())}
      >
        {order.map((id) => machines[id] && <MachineItem key={id} m={machines[id]} />)}
        {noMachines && (
          <div className="sidebar-empty" role="none">
            <EmptyState
              title={t('sidebar.noMachines')}
              action={
                viewOnly ? undefined : { label: commandLabel('app.addMachine'), onPress: () => useStore.getState().openAddMachine(true) }
              }
            >
              {t('sidebar.noMachinesHint')}
            </EmptyState>
          </div>
        )}
      </div>
      <SidebarPluginSections />
      <SidebarSwitcher root={root} />
      {dropOn && <div className="sidebar-drop">{t('sidebar.dropFolders', { machine: dropOn })}</div>}
      <SidebarResizer />
    </aside>
  );
});

/** The bar of the machines or the workspaces selected together (several):
 * the count, their actions, Select All and Clear (52's selection). The tab
 * bar's selection of tabs has its own. */
function TreeSelectionBar() {
  const kind = useMulti((s) => s.sel?.kind);
  return kind === 'machine' || kind === 'workspace' ? <TreeSelection kind={kind} /> : null;
}

/** The bar of a selection of machines or workspaces, read again as they
 * change under it (only while there is one). */
function TreeSelection({ kind }: { kind: 'machine' | 'workspace' }) {
  const sel = useMulti((s) => s.sel);
  useStore((s) => s.machines);
  useTerms((s) => s.machines);
  const scope = kind === 'machine' ? MACHINES : WORKSPACES;
  const ids = selectedIds(scope, sel);
  if (ids.length < 2) return null;
  const actionsOf: ActionBarItem[] =
    kind === 'workspace'
      ? workspaceBatch(ids)
      : machinesMenu(ids).flatMap((e, i) =>
          e === 'sep' || !e.run
            ? []
            : [
                {
                  id: `m${i}`,
                  label: e.label,
                  icon: (e.icon as ActionBarItem['icon']) ?? undefined,
                  kind: 'text' as const,
                  danger: e.danger,
                  onPress: e.run,
                },
              ],
        );
  return (
    <SelectionBar
      className="sidebar-selection"
      count={ids.length}
      total={rowIds(scope).length}
      onSelectAll={(all) => (all ? selectAllRows(scope) : clearMulti())}
      onClear={clearMulti}
      actions={actionsOf}
    />
  );
}

/** The actions on several workspaces: mute or unmute them, close them
 * (asking when terminals or agents at work would end: no hold in a bar,
 * whose buttons a keyboard presses as well). */
function workspaceBatch(keys: string[]): ActionBarItem[] {
  const targets = keys.map((k) => {
    const [m, ws] = ofWsKey(k);
    return { kind: 'workspace' as const, m, ws };
  });
  const muted = targets.every((r) => terms.layout(r.m)?.workspaces.find((w) => w.id === r.ws)?.muted);
  const mute = muted ? 'workspace.unmute' : 'workspace.mute';
  return [
    {
      id: 'mute',
      kind: 'text',
      label: commandLabel(mute, targets),
      icon: muted ? Bell : BellOff,
      onPress: () => runCommand(mute, targets),
    },
    {
      id: 'close',
      kind: 'text',
      label: commandLabel('workspace.close', targets),
      icon: X,
      danger: true,
      onPress: () => void actions.closeWorkspacesOf(keys),
    },
  ];
}

/** Collapsible plugin sections rendered at the bottom of the left sidebar
 * (`PluginDef.sidebar`). */
const SidebarPluginSections = memo(function SidebarPluginSections() {
  const sections = useSidebarSections();
  if (!sections.length) return null;
  return (
    <div className="sidebar-plugins">
      {sections.map(({ plugin, section }) => {
        const Section = section.component;
        return (
          <PluginBoundary key={`${plugin.id}:${section.id}`} plugin={t(plugin.title)} pluginId={plugin.id} compact>
            <Suspense fallback={null}>
              <Section />
            </Suspense>
          </PluginBoundary>
        );
      })}
    </div>
  );
});

/** The note a swipe through the left sidebar shows under the list
 * (swipe.ts), while the agent or workspace row picked is marked and
 * scrolled into view: which agent or workspace of how many, and how the
 * pick is taken (an agent's finished turn is marked read then). */
function SidebarSwitcher({ root }: { root: React.RefObject<HTMLElement | null> }) {
  const { target, ids, index } = useSwipe();
  const picked = useSidebarPick();
  useEffect(() => {
    if (!picked) return;
    const agent = agentOfKey(picked);
    const [m, ws] = picked.split('\n');
    const row = agent
      ? `.inbox-item[data-m="${CSS.escape(agent.m)}"][data-pane="${CSS.escape(agent.pane)}"]`
      : `.ws-item[data-m="${CSS.escape(m)}"][data-ws-id="${CSS.escape(ws)}"]`;
    root.current?.querySelector<HTMLElement>(row)?.scrollIntoView?.({ block: 'nearest' });
  }, [picked, root]);
  if (target !== 'workspace') return null;
  const agents = ids.filter((id) => agentOfKey(id)).length;
  const agent = agentOfKey(ids[index]);
  const key = isMac ? '⌘' : 'Alt';
  const done = agent && attentionList().find((i) => i.m === agent.m && i.terminal === agent.pane)?.status === 'done';
  return (
    <div className="sidebar-switcher" data-float="" role="status">
      <span className="sidebar-switcher-at">
        {agent
          ? t('sidebar.agentSwitcher', { n: index + 1, total: agents })
          : t('sidebar.workspaceSwitcher', { n: index - agents + 1, total: ids.length - agents })}
      </span>
      <span className="sidebar-switcher-hint">{done ? t('sidebar.agentSwipeHint', { key }) : t('app.swipeHint', { key })}</span>
    </div>
  );
}

const SCROLL_KEY = 'sidebarScroll';

/** Where the sidebar's list was scrolled, kept by this browser: it is
 * there again after a restart. */
function keptScroll(): number {
  return Number(readPersistent<number>(SCROLL_KEY, 0)) || 0;
}

let scrollTimer: ReturnType<typeof setTimeout> | undefined;
function keepScroll(top: number) {
  clearTimeout(scrollTimer);
  scrollTimer = setTimeout(() => writePersistent(SCROLL_KEY, Math.round(top)), 150);
}

/** The sidebar's right edge: dragging it updates --sidebar-w directly with
 * zero React renders, committing width (or hiding when dragged far left) on
 * pointerup; a double click gives the default width back. */
const SidebarResizer = memo(function SidebarResizer() {
  const onPointerDown = (ev: React.PointerEvent<HTMLDivElement>) => {
    if (ev.button !== 0) return;
    ev.preventDefault();
    const s = useStore.getState();
    const start = ev.clientX;
    const startW = s.sidebarWidth;
    const appEl = ev.currentTarget.closest<HTMLElement>('.app');
    let moved = false;
    document.body.classList.add(DragClass.Resizing);
    const rawWidth = (e: PointerEvent) => startW + e.clientX - start;
    const clamp = (w: number) => Math.round(Math.min(SIDEBAR_WIDTH.max, Math.max(SIDEBAR_WIDTH.min, w)));
    const move = (e: PointerEvent) => {
      moved = true;
      appEl?.style.setProperty('--sidebar-w', `${clamp(rawWidth(e))}px`);
    };
    const finish = (e: PointerEvent, commit: boolean) => {
      document.body.classList.remove(DragClass.Resizing);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      if (!moved) return;
      if (!commit) {
        appEl?.style.setProperty('--sidebar-w', `${startW}px`);
        return;
      }
      // Dropped well below the narrowest width: hidden, at the width it had.
      if (rawWidth(e) < SIDEBAR_WIDTH.min - 60) {
        appEl?.style.setProperty('--sidebar-w', `${startW}px`);
        useStore.getState().setSidebarWidth(startW);
        useStore.getState().toggleSidebar();
        return;
      }
      const nextW = clamp(rawWidth(e));
      appEl?.style.setProperty('--sidebar-w', `${nextW}px`);
      if (nextW !== startW) useStore.getState().setSidebarWidth(nextW);
    };
    const up = (e: PointerEvent) => finish(e, true);
    const cancel = (e: PointerEvent) => finish(e, false);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
  };
  return (
    <Tooltip content={t('sidebar.resize')} placement="right">
      <div
        className="sidebar-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label={t('sidebar.resizeLabel')}
        onPointerDown={onPointerDown}
        onDoubleClick={() => useStore.getState().setSidebarWidth(SIDEBAR_WIDTH.def)}
      />
    </Tooltip>
  );
});

/** Why a machine is not connected, as its tooltip says it. */
function machineProblem(m: MachineState): string {
  return [m.code && machineCodeText(m.code), m.failure && failureText(m.failure), m.error].filter(Boolean).join('\n');
}

const WorkspaceItem = memo(function WorkspaceItem({
  m,
  w,
  index,
  selected,
  editing,
  picked,
  swipePicked,
  viewOnly,
  setRenaming,
}: {
  m: MachineState;
  w: L.Workspace;
  index: number;
  selected: boolean;
  editing: boolean;
  picked: boolean;
  swipePicked: boolean;
  viewOnly: boolean;
  setRenaming: ReturnType<typeof useStore.getState>['setRenaming'];
}) {
  const agg = useTerms((s) => workspaceStatus(m.id, w, s.machines[m.id]?.terminals));
  useViewStatusOf(() => workspaceStatus(m.id, w) ?? '');
  const name = useTerms(() => workspaceTitle(m.id, w));
  // Named after a plugin's pane's directory, which follows its plugin's state.
  useViewsOf(() => workspaceTitle(m.id, w));
  const indicators = useWorkspaceIndicators(m.id, w.id);
  // What its name's tooltip says, with how to rename, move and select it.
  const about = [
    name,
    w.cwd && shortPath(w.cwd, m.info?.home),
    w.tabs.length === 1 ? t('sidebar.oneTab') : t('sidebar.tabs', { n: w.tabs.length }),
    ...indicators.map((ind) => ind.label),
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <div
      className={`ws-item ${selected ? 'selected' : ''} ${picked ? 'multi' : ''} ${swipePicked ? 'swipe-pick' : ''}`}
      role="treeitem"
      aria-level={2}
      aria-selected={picked || selected}
      aria-current={selected || undefined}
      tabIndex={-1}
      onMouseDown={selectPress}
      // A click shows it; with ⌘/Ctrl or Shift it selects instead.
      onClick={(e) => {
        if (editing || (e.target as HTMLElement).closest('button')) return;
        if (clickRow(e, WORKSPACES, wsKey(m.id, w.id), shownWorkspace(m.id))) return;
        actions.selectWorkspace(m.id, w.id);
      }}
      onDoubleClick={(e) =>
        !viewOnly &&
        !e.shiftKey &&
        !e.metaKey &&
        !e.ctrlKey &&
        !(e.target as HTMLElement).closest('button') &&
        actions.startRename('workspace', m.id, w.id)
      }
      onPointerDown={(e) => {
        if (e.button !== 0 || viewOnly || editing || (e.target as HTMLElement).closest('button, input')) return;
        if (e.shiftKey || e.metaKey || e.ctrlKey) return;
        // A block of the selection moves when it is all of this machine's;
        // one of several machines' moves nothing (each orders its own).
        const block = inMulti(WORKSPACES, wsKey(m.id, w.id)) ? selectedIds(WORKSPACES) : undefined;
        const mine = block?.map(ofWsKey).filter(([bm]) => bm === m.id);
        if (block && mine!.length !== block.length) return;
        startWorkspaceDrag(e, { m: m.id, ws: w.id, label: name, block: mine?.map(([, id]) => id) });
      }}
      onContextMenu={(e) => {
        e.stopPropagation();
        if (!editing) openMenu(e, workspaceMenuFor(m.id, w.id));
      }}
      data-ws-id={w.id}
      data-m={m.id}
      data-nav={`w:${m.id}:${w.id}`}
      data-nav-parent={`m:${m.id}`}
      data-nav-label={name}
    >
      <span className="ws-num">{index + 1}</span>
      {editing ? (
        <InlineRename
          value={name}
          onDone={(v) => {
            setRenaming(undefined);
            // Emptied, it is named after its folder again.
            if (v !== undefined && v !== name) actions.renameWorkspace(m.id, w.id, v);
          }}
        />
      ) : (
        // The row stays quiet: its folder, the tab count and plugin
        // indicators are in its name's tooltip (under the pointer only:
        // the arrows going through the rows show none).
        <Tooltip content={tip([about, !viewOnly && t('sidebar.workspaceGestures')])} placement="right">
          <span className="ellipsis ws-name">{name}</span>
        </Tooltip>
      )}
      {indicators.map((ind, i) => {
        const Icon = ind.icon;
        return <Icon key={i} className={`ws-indicator ${ind.tone ?? 'accent'}`} aria-label={ind.label} />;
      })}
      {w.muted && <BellOff className="ws-muted" aria-label={t('workspace.muted')} />}
      {agg && (
        <span className="ws-meta">
          <StatusDot status={agg} />
        </span>
      )}
      {!viewOnly && !editing && (
        <IconButtonSize.Provider value="sm">
          <IconButton
            icon={Ellipsis}
            label={t('sidebar.workspaceActions')}
            hasPopup="menu"
            tabIndex={-1}
            data-row-action=""
            onPress={(e) => {
              e.stopPropagation();
              menuUnder(e.currentTarget, workspaceMenuFor(m.id, w.id));
            }}
          />
        </IconButtonSize.Provider>
      )}
    </div>
  );
});

/** A machine's state while it is not connected (or its terminal service
 * failed): what it is doing or why it stopped, and what can be done, in a
 * bar that never wraps (its last actions fold into "⋯"). A deploy under way
 * says its step itself, in a block that spans the row with Stop at the end
 * of its first line, in place of the state's line. A long reason is cut to
 * two lines; its card holds it whole. */
function MachineStatus({ m, viewOnly }: { m: MachineState; viewOnly: boolean }) {
  const sshLogin = useStore((s) => s.sshLogin);
  const deploying = !!useTask(deployTaskId(m.id));
  const signIn = m.status === 'auth_required' && m.kind === 'ssh';
  const stopped = isMachineStoppedOrFailed(m);
  const attempting = isMachineAttempting(m);
  const items: ActionBarItem[] = [];
  const add = (id: string, label: string, icon: ActionBarItem['icon'], onPress: () => void, priority = 0) =>
    items.push({ id, label, icon, kind: 'text', priority, onPress });
  if (m.status === 'disabled' && !viewOnly)
    add('enable', t('menu.enableMachine'), Power, () => void actions.setMachineEnabled(m.id, true), 3);
  if (signIn && sshLogin && ((attempting && !viewOnly) || stopped))
    add('signin', t('sidebar.authenticate'), KeyRound, () => useStore.getState().openAuth?.(m.id), 3);
  if (!viewOnly && stopped) add('retry', t('sidebar.retry'), RotateCw, () => conn.retry(m.id), 2);
  if (!viewOnly && attempting && !deploying) add('stop', t('sidebar.stop'), Square, () => conn.stop(m.id), 2);
  if (!viewOnly && stopped) add('disable', t('sidebar.disable'), PowerOff, () => void actions.setMachineEnabled(m.id, false), 1);
  if (stopped && m.error) add('copy', t('sidebar.copyError'), Copy, () => void copyWithFeedback(m.error!), 0);
  return (
    <div className={`machine-status ms-${m.status}`}>
      {!deploying && <div className="ellipsis">{machineStatusLabel(m)}</div>}
      <DeployProgress
        m={m.id}
        action={
          !viewOnly &&
          attempting && (
            <IconButtonSize.Provider value="sm">
              <IconButton icon={Square} label={t('sidebar.stop')} data-deploy-stop="" onPress={() => conn.stop(m.id)} />
            </IconButtonSize.Provider>
          )
        }
      />
      {m.status === 'error' && m.retrying && <div className="small">{t('machine.retrying')}</div>}
      {m.code && <div className="small">{machineCodeText(m.code)}</div>}
      {m.failure && <div className="small">{failureText(m.failure)}</div>}
      {m.error && (
        <HoverCard
          label={t('sidebar.errorCard')}
          title={t('sidebar.errorCard')}
          placement="end top"
          content={<pre className="sidebar-error-full">{m.error}</pre>}
        >
          <button type="button" className="machine-error small ellipsis2" data-machine-error="">
            {m.error}
          </button>
        </HoverCard>
      )}
      {signIn && !sshLogin && <div className="small">{t('sidebar.signInElsewhere')}</div>}
      {items.length > 0 && <ActionBar className="machine-status-actions" label={t('sidebar.machineStatusActions')} items={items} />}
    </div>
  );
}

const MachineItem = memo(function MachineItem({ m }: { m: MachineState }) {
  // Disabled machines start folded: their body only holds the Enable button
  // (also in the machine's menu). Disabling folds a machine and enabling
  // unfolds it; clicking the header toggles it in between.
  // A fold the user chose is kept per machine (this browser), so it is as
  // it was after a reload or a hub switch.
  const disabled = m.status === 'disabled';
  const [fold, setFold] = usePersistentState<boolean | null>('sidebar.machineOpen', null, { scope: m.id });
  const [wasDisabled, setWasDisabled] = useState(disabled);
  if (disabled !== wasDisabled) {
    setWasDisabled(disabled);
    setFold(!disabled);
  }
  const open = fold ?? !disabled;
  const setOpen = (v: boolean | ((prev: boolean) => boolean)) => setFold(typeof v === 'function' ? v(open) : v);
  const selM = useStore((s) => s.machineId);
  const viewOnly = useStore((s) => s.viewOnly);
  const renaming = useStore((s) => (s.renaming?.kind === 'workspace' && s.renaming.m === m.id ? s.renaming.id : undefined));
  const renamingMachine = useStore((s) => s.renaming?.kind === 'machine' && s.renaming.m === m.id);
  const setRenaming = useStore((s) => s.setRenaming);
  const busy = useStore((s) => s.hcBusy[m.id] === true);
  const layout = useTerms((s) => s.machines[m.id]?.layout);
  const backend = useTerms((s) => s.machines[m.id]?.backend);
  const followed = useTerms(() => terms.isSubscribed(m.id));
  const sel = useMulti((s) => s.sel);
  const machinePicked = selectedIds(MACHINES, sel).includes(m.id);
  const picked = new Set(
    selectedIds(WORKSPACES, sel)
      .map(ofWsKey)
      .filter(([pm]) => pm === m.id)
      .map(([, id]) => id),
  );
  const swipePick = useSidebarPick();
  const box = useRef<HTMLDivElement>(null);
  // One row of the list is its tab stop: the one the keyboard was on last,
  // else the workspace shown (of the machine shown).
  useEffect(() =>
    ensureTabStop(
      box.current?.closest<HTMLElement>('.sidebar-scroll') ?? null,
      selM ? `.ws-item.selected[data-m="${CSS.escape(selM)}"]` : '.ws-item.selected',
    ),
  );
  const core = m.hc?.kind
    ? t('sidebar.coreLine', {
        core: t(m.hc.kind === 'internal' ? 'core.kind.internal' : 'core.kind.herdrCore'),
        version: coreVersion(m.hc.version),
      }).trim()
    : '';
  return (
    <div className="machine" data-machine={m.id} ref={box}>
      <div
        className={`machine-head ${machinePicked ? 'multi' : ''}`}
        data-nav={`m:${m.id}`}
        data-nav-label={m.label}
        data-machine-head
        data-expanded={open}
        role="treeitem"
        aria-level={1}
        aria-expanded={open}
        aria-selected={machinePicked}
        tabIndex={-1}
        onMouseDown={selectPress}
        onPointerDown={(e) => {
          if (e.button !== 0 || viewOnly || renamingMachine || (e.target as HTMLElement).closest('button, input')) return;
          if (e.shiftKey || e.metaKey || e.ctrlKey) return;
          startMachineDrag(e, { m: m.id, label: m.label, block: inMulti(MACHINES, m.id) ? selectedIds(MACHINES) : undefined });
        }}
        // A click folds or unfolds; the second click of a double click
        // leaves it as the first left it, and the double click renames.
        // With ⌘/Ctrl or Shift it selects instead.
        onClick={(e) => {
          if (renamingMachine || (e.target as HTMLElement).closest('button')) return;
          if (clickRow(e, MACHINES, m.id)) return;
          if (e.detail < 2) setOpen(!open);
        }}
        onDoubleClick={(e) => {
          if (renamingMachine || viewOnly || (e.target as HTMLElement).closest('button') || e.shiftKey || e.metaKey || e.ctrlKey) return;
          setOpen((o) => !o);
          actions.startRename('machine', m.id, m.id);
        }}
        onContextMenu={(e) => {
          e.stopPropagation();
          if (!renamingMachine) openMenu(e, machineMenuFor(m.id));
        }}
      >
        <span className="caret">{open ? <ChevronDown /> : <ChevronRight />}</span>
        <span className={`mstatus ms-${m.status}`} aria-hidden />
        {renamingMachine ? (
          <InlineRename
            value={m.label}
            onDone={(v) => {
              setRenaming(undefined);
              if (v && v !== m.label) void actions.renameMachine(m.id, v);
            }}
          />
        ) : (
          <Tooltip
            content={tip([
              `${m.label} · ${machineStatusLabel(m)}`,
              machineProblem(m) || m.platform,
              core,
              !viewOnly && t('sidebar.machineGestures'),
            ])}
            placement="right"
          >
            <span className="machine-label ellipsis">{m.label}</span>
          </Tooltip>
        )}
        {!viewOnly && (
          <IconButtonSize.Provider value="sm">
            <IconButton
              icon={Ellipsis}
              label={t('sidebar.machineActions')}
              hasPopup="menu"
              tabIndex={-1}
              data-row-action=""
              onPress={(e) => {
                const button = e.currentTarget;
                menuUnder(button, machineMenuFor(m.id), () => e.stopPropagation());
              }}
            />
          </IconButtonSize.Provider>
        )}
      </div>
      {open && (
        <div className="machine-body" data-m={m.id}>
          {m.status !== 'ready' && <MachineStatus m={m} viewOnly={viewOnly} />}
          {m.status === 'ready' && backend?.phase === 'error' && (
            <Tooltip content={backend.code}>
              <div className="machine-status ms-notice">
                {backendText(backend.code)}
                {!viewOnly && (
                  <ActionBar
                    className="machine-status-actions"
                    label={t('sidebar.machineStatusActions')}
                    items={[
                      {
                        id: 'start',
                        kind: 'text',
                        label: t('menu.startCore'),
                        icon: Play,
                        priority: 1,
                        disabledReason: busy ? { text: t('menu.disabled.coreBusy') } : undefined,
                        onPress: () => void actions.terminalCore(m.id, 'start'),
                      },
                    ]}
                  />
                )}
              </div>
            </Tooltip>
          )}
          {m.status === 'ready' && !followed && (
            <div
              className="ws-item add"
              role="treeitem"
              aria-level={2}
              tabIndex={-1}
              data-nav={`show:${m.id}`}
              data-nav-parent={`m:${m.id}`}
              onMouseDown={keepFocus}
              onClick={() => actions.showMachine(m.id)}
            >
              {t('sidebar.showTerminals')}
            </div>
          )}
          {m.status === 'ready' && followed && !layout && backend?.phase !== 'error' && (
            <div className="muted small pad">{t('workspace.hcStarting', { machine: m.label })}</div>
          )}
          {layout?.workspaces.map((w, i) => (
            <WorkspaceItem
              key={w.id}
              m={m}
              w={w}
              index={i}
              selected={selM === m.id && layout.selected === i}
              editing={renaming === w.id}
              picked={picked.has(w.id)}
              swipePicked={swipePick === workspaceKey(m.id, w.id)}
              viewOnly={viewOnly}
              setRenaming={setRenaming}
            />
          ))}
        </div>
      )}
    </div>
  );
});
