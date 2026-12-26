import { FoldClicks } from '@workspace/ui/selection';
import { useWindow } from '@workspace/ui/window';
import {
  machineMenu,
  machinesMenu,
  MachineStatus,
  captureMachineMove,
  startMachineRename,
  removeMachines,
} from '../plugin-host/machineSidebar';
import { memo, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Bell, BellOff, ChevronDown, ChevronRight, Ellipsis, FolderPlus, ServerPlus, Settings, X } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { RenameField } from './RenameField';
import { SIDEBAR_WIDTH, useStore } from '../state/store';
import { terms, useTerms } from '../state/terms';
import * as L from '../core/layout';
import { actions, attentionList, workspaceStatus, workspaceTitle } from '../actions';
import { coreVersion, machineCodeText, failureText, machineStatusLabel, shortPath, type MachineState } from '../lib/machine';
import { leafView, useViewsOf, useViewStatusOf, useWorkspaceIndicators } from '../plugin-host/registry';
import { StatusDot } from '@workspace/session-views/components/StatusDot';
import { t } from '../i18n';
import { commandLabel, runCommand } from '../commands/keymap';
import { APP_NAME } from '@workspace/client-core/brand';
import { readPersistent, writePersistent } from '@workspace/ui/persistentState';
import type { ActionBarItem } from '@workspace/ui/ActionBar';
import { useFloatSurface } from '@workspace/ui/overlay';
import { SelectionBar } from '@workspace/ui/SelectionBar';
import { EmptyState } from '@workspace/ui/States';
import { Tooltip } from '@workspace/ui/Tooltip';
import { useContextMenuTrigger } from '@workspace/ui/useContextMenuTrigger';
import { useRegion } from '@workspace/ui/useRegion';
import { IconButton, IconButtonSize } from '@workspace/ui/IconButton';
import { HubSwitcher } from './hubs/HubSwitcher';
import { startMachineDrag, startWorkspaceDrag } from '../workbench/reorderDrag';
import { openMenu, type MenuEntry } from '@workspace/ui/contextMenu';
import { sidebarHeadMenu, sidebarMenu, workspaceMenu, workspacesMenu } from '../commands/menus';
import { carriesFiles, dropFolders, folderDropTarget } from '../workbench/drop';
import {
  clearMulti,
  clickRow,
  extendTo,
  selectedGroup,
  rowIds,
  selectAllRows,
  selectedIds,
  targetIds,
  useMulti,
  useMachineUnfolded,
  ofWsKey,
  WORKSPACES,
  wsKey,
  type MultiScope,
} from '../workbench/multiSelect';
import { navigationKey, TypeAhead, type NavRow } from './tree';
import { ensureTabStop, isDeleteKey, isMenuKey, isToggleKey, keepFocus, openRowMenu, rove, ROW, selectPress } from '../platform/rowKeys';
import { agentOfKey, useSidebarPick, useSwipe, workspaceKey } from '../commands/swipe';
import { isMac } from '@workspace/input/keys';
import { DragClass } from '../workbench/drag';
import { Inbox } from '../attention/inbox';
import { SidebarPanels } from './SidebarPanels';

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
  const group = selectedGroup(WORKSPACES, wsKey(m, ws));
  if (group) return workspacesMenu(group);
  clearMulti();
  return workspaceMenu(m, ws);
}

/** The menu of a machine, or of the machines selected with it. */
function machineMenuFor(m: string) {
  const group = selectedGroup(MACHINES, m);
  if (group) return machinesMenu(group);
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
  } else if (kind && e.key === 'F2' && m) {
    done();
    if (kind === 'workspace') actions.startWorkspaceRename(m, ws!);
    else startMachineRename(m);
  } else if (kind && isDeleteKey(e) && m) {
    done();
    if (kind === 'workspace') void actions.closeWorkspacesOf(targetIds(scope, key));
    else void removeMachines(targetIds(scope, key));
  } else if (isMenuKey(e)) {
    done();
    openRowMenu(row);
  }
}

export const Sidebar = memo(function Sidebar() {
  const order = useStore((s) => s.order);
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
  useEffect(() => syncSidebarTabStop(scroll.current), [order]);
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
        <IconButton
          icon={FolderPlus}
          label={commandLabel('workspace.new')}
          command="workspace.new"
          data-head-action="workspace.new"
          onPress={() => void actions.newWorkspace()}
        />
        <IconButton
          icon={ServerPlus}
          label={commandLabel('app.addMachine')}
          command="app.addMachine"
          data-head-action="app.addMachine"
          onPress={() => runCommand('app.addMachine')}
        />
        <IconButton
          icon={Settings}
          label={commandLabel('app.settings')}
          command="app.settings"
          data-head-action="app.settings"
          onPress={() => useStore.getState().openSettings('global')}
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
        {order.map((id) => (
          <MachineItem key={id} id={id} scroll={scroll} />
        ))}
        {noMachines && (
          <div className="sidebar-empty" role="none">
            <EmptyState
              title={t('sidebar.noMachines')}
              action={{ label: commandLabel('app.addMachine'), onPress: () => runCommand('app.addMachine') }}
            >
              {t('sidebar.noMachinesHint')}
            </EmptyState>
          </div>
        )}
      </div>
      <SidebarPanels />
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

function treeSelectionData(
  kind: 'machine' | 'workspace',
  sel: ReturnType<typeof useMulti.getState>['sel'],
  _machines: ReturnType<typeof useStore.getState>['machines'],
  _termMachines: ReturnType<typeof useTerms.getState>['machines'],
) {
  const scope = kind === 'machine' ? MACHINES : WORKSPACES;
  const ids = selectedIds(scope, sel);
  if (ids.length < 2) return undefined;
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
  return { scope, ids, total: rowIds(scope).length, actionsOf };
}

/** The bar of a selection of machines or workspaces, read again as they
 * change under it (only while there is one). */
function TreeSelection({ kind }: { kind: 'machine' | 'workspace' }) {
  const sel = useMulti((s) => s.sel);
  const machines = useStore((s) => s.machines);
  const termMachines = useTerms((s) => s.machines);
  const data = treeSelectionData(kind, sel, machines, termMachines);
  if (!data) return null;
  return (
    <SelectionBar
      className="sidebar-selection"
      count={data.ids.length}
      total={data.total}
      onSelectAll={(all) => (all ? selectAllRows(data.scope) : clearMulti())}
      onClear={clearMulti}
      actions={data.actionsOf}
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

/** The note a swipe through the left sidebar shows under the list
 * (swipe.ts), while the agent or workspace row picked is marked and
 * scrolled into view: which agent or workspace of how many, and how the
 * pick is taken (an agent's finished turn is marked read then). */
const SidebarSwitcher = memo(function SidebarSwitcher({ root }: { root: React.RefObject<HTMLElement | null> }) {
  const active = useSwipe((s) => s.target === 'workspace');
  return active ? <SidebarSwitcherActive root={root} /> : null;
});

function SidebarSwitcherActive({ root }: { root: React.RefObject<HTMLElement | null> }) {
  const ids = useSwipe((s) => s.ids);
  const index = useSwipe((s) => s.index);
  const picked = useSidebarPick();
  const floatRef = useFloatSurface<HTMLDivElement>(true);
  useEffect(() => {
    if (!picked) return;
    const agent = agentOfKey(picked);
    const [m, ws] = picked.split('\n');
    const row = agent
      ? `.inbox-item[data-m="${CSS.escape(agent.m)}"][data-pane="${CSS.escape(agent.pane)}"]`
      : `.ws-item[data-m="${CSS.escape(m)}"][data-ws-id="${CSS.escape(ws)}"]`;
    root.current?.querySelector<HTMLElement>(row)?.scrollIntoView?.({ block: 'nearest' });
  }, [picked, root]);
  const agents = ids.filter((id) => agentOfKey(id)).length;
  const agent = agentOfKey(ids[index]);
  const key = isMac ? '⌘' : 'Alt';
  const done = agent && attentionList().find((i) => i.m === agent.m && i.terminal === agent.pane)?.status === 'done';
  return (
    <div ref={floatRef} className="sidebar-switcher" data-float="" role="status">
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
  const top = readPersistent(SCROLL_KEY, 0);
  return typeof top === 'number' && Number.isFinite(top) && top > 0 ? top : 0;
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
  const window = useWindow();
  const document = window?.document;
  const cancelActiveRef = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => cancelActiveRef.current?.(), []);

  const onPointerDown = (ev: React.PointerEvent<HTMLDivElement>) => {
    if (ev.button !== 0) return;
    ev.preventDefault();
    cancelActiveRef.current?.();
    const s = useStore.getState();
    const pointerId = ev.pointerId;
    const start = ev.clientX;
    const startW = s.sidebarWidth;
    const handle = ev.currentTarget;
    const appEl = handle.closest<HTMLElement>('.app');
    let moved = false;
    let ended = false;
    let lastApplied = startW;
    let pendingW: number | undefined;
    let raf: number | undefined;
    document.body.classList.add(DragClass.Resizing);
    handle.setAttribute('data-dragging', '');
    const rawWidth = (e: PointerEvent) => startW + e.clientX - start;
    const clamp = (w: number) => Math.round(Math.min(SIDEBAR_WIDTH.max, Math.max(SIDEBAR_WIDTH.min, w)));
    const applyVar = (w: number) => {
      if (w === lastApplied) return;
      lastApplied = w;
      appEl?.style.setProperty('--sidebar-w', `${w}px`);
    };
    const flush = () => {
      raf = undefined;
      if (pendingW !== undefined) {
        const w = pendingW;
        pendingW = undefined;
        applyVar(w);
      }
    };
    const move = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      moved = true;
      const w = clamp(rawWidth(e));
      if (w === lastApplied && pendingW === undefined) return;
      pendingW = w;
      if (raf === undefined) raf = window.requestAnimationFrame(flush);
    };
    const finish = (e: PointerEvent | undefined, commit: boolean) => {
      if (ended) return;
      ended = true;
      if (cancelActiveRef.current === abortDrag) cancelActiveRef.current = undefined;
      if (raf !== undefined) {
        window.cancelAnimationFrame(raf);
        raf = undefined;
      }
      pendingW = undefined;
      document.body.classList.remove(DragClass.Resizing);
      handle.removeAttribute('data-dragging');
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      window.removeEventListener('blur', abortDrag);
      window.removeEventListener('pagehide', abortDrag);
      if (!moved) return;
      if (!commit || !e) {
        applyVar(startW);
        return;
      }
      // Dropped well below the narrowest width: hidden, at the width it had.
      if (rawWidth(e) < SIDEBAR_WIDTH.min - 60) {
        applyVar(startW);
        useStore.getState().setSidebarWidth(startW);
        useStore.getState().toggleSidebar();
        return;
      }
      const nextW = clamp(rawWidth(e));
      applyVar(nextW);
      if (nextW !== startW) useStore.getState().setSidebarWidth(nextW);
    };
    const up = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      finish(e, true);
    };
    const cancel = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      finish(e, false);
    };
    const abortDrag = () => finish(undefined, false);
    cancelActiveRef.current = abortDrag;
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
    window.addEventListener('blur', abortDrag);
    window.addEventListener('pagehide', abortDrag);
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
}: {
  m: MachineState;
  w: L.Workspace;
  index: number;
  selected: boolean;
  editing: ReturnType<typeof useStore.getState>['renaming'];
  picked: boolean;
  swipePicked: boolean;
}) {
  const hasPlugin = w.tabs.some((tb) => L.leavesOf(tb.root).some(L.isPluginLeaf));
  const titleLeaf = w.cwd.trim() ? undefined : (L.soleLeaf(w) ?? L.focusedLeaf(w));
  const titleView = titleLeaf ? leafView(titleLeaf) : undefined;
  const titleTerm = !titleView && titleLeaf && L.isTerminalLeaf(titleLeaf) ? titleLeaf.terminal : undefined;
  const { termAgg, termName } = useTerms(
    useShallow((s) => {
      const mt = s.machines[m.id];
      return {
        termAgg: workspaceStatus(m.id, w, mt?.terminals),
        termName: titleTerm ? workspaceTitle(m.id, w) : '',
      };
    }),
  );
  const viewAgg = useViewStatusOf(() => (hasPlugin ? (workspaceStatus(m.id, w) ?? '') : ''));
  const agg = hasPlugin ? ((viewAgg || undefined) as typeof termAgg) : termAgg;
  // Named after a plugin's pane's directory, which follows its plugin's state.
  const viewName = useViewsOf(() => (titleView ? workspaceTitle(m.id, w) : ''));
  const name = titleView ? viewName : titleTerm ? termName : workspaceTitle(m.id, w);
  const indicators = useWorkspaceIndicators(m.id, w.id);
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
        !e.shiftKey && !e.metaKey && !e.ctrlKey && !(e.target as HTMLElement).closest('button') && actions.startWorkspaceRename(m.id, w.id)
      }
      onPointerDown={(e) => {
        if (e.button !== 0 || editing || (e.target as HTMLElement).closest('button, input')) return;
        if (e.shiftKey || e.metaKey || e.ctrlKey) return;
        // A block of the selection moves when it is all of this machine's;
        // one of several machines' moves nothing (each orders its own).
        const block = selectedGroup(WORKSPACES, wsKey(m.id, w.id));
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
        <RenameField edit={editing} value={name} />
      ) : (
        // The row stays quiet: its folder, the tab count and plugin
        // indicators are in its name's tooltip (under the pointer only:
        // the arrows going through the rows show none).
        <Tooltip content={about} placement="right">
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
      {!editing && (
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

function syncSidebarTabStop(el: HTMLElement | null) {
  const selM = useStore.getState().machineId;
  ensureTabStop(el, selM ? `.ws-item.selected[data-m="${CSS.escape(selM)}"]` : '.ws-item.selected');
}

const MachineItem = memo(function MachineItem({ id, scroll }: { id: string; scroll: RefObject<HTMLDivElement | null> }) {
  const m = useStore((s) => s.machines[id]);
  const present = !!m;
  useEffect(() => {
    if (!present) syncSidebarTabStop(scroll.current);
  }, [present, scroll]);
  return m ? <MachineItemBody m={m} scroll={scroll} /> : null;
});

const MachineItemBody = memo(function MachineItemBody({ m, scroll }: { m: MachineState; scroll: RefObject<HTMLDivElement | null> }) {
  // Disabled machines start folded: their body only holds the Enable button
  // (also in the machine's menu). Disabling folds a machine and enabling
  // unfolds it; clicking the header toggles it in between.
  // A fold the user chose is kept per machine (this browser), so it is as
  // it was after a reload or a hub switch.
  const disabled = m.status === 'disabled';
  const [clicks] = useState(() => new FoldClicks());
  const [open, setOpen] = useMachineUnfolded(m.id);
  const [wasDisabled, setWasDisabled] = useState(disabled);
  if (disabled !== wasDisabled) {
    setWasDisabled(disabled);
    setOpen(!disabled);
  }
  const isSelected = useStore((s) => s.machineId === m.id);
  const renaming = useStore((s) => (s.renaming?.kind === 'workspace' && s.renaming.m === m.id ? s.renaming : undefined));
  const renamingMachine = useStore((s) => (s.renaming?.kind === 'machine' && s.renaming.m === m.id ? s.renaming : undefined));
  const { layout, backend, followed } = useTerms(
    useShallow((s) => ({
      layout: s.layouts[m.id],
      backend: s.machines[m.id]?.backend,
      followed: terms.isSubscribed(m.id),
    })),
  );
  const machinePicked = useMulti((s) => !!s.sel && s.sel.kind === 'machine' && selectedIds(MACHINES, s.sel).includes(m.id));
  const pickedKey = useMulti((s) => {
    if (!s.sel || s.sel.kind !== 'workspace') return '';
    return selectedIds(WORKSPACES, s.sel)
      .map(ofWsKey)
      .filter(([pm]) => pm === m.id)
      .map(([, id]) => id)
      .join('\0');
  });
  const picked = useMemo(() => new Set(pickedKey ? pickedKey.split('\0') : []), [pickedKey]);
  const swipePick = useSwipe((s) => {
    const p = s.target === 'workspace' && s.open ? s.ids[s.index] : undefined;
    return p && p.startsWith(`${m.id}\n`) ? p : undefined;
  });
  const wsTabStopKey = layout ? `${layout.selected}:${layout.workspaces.map((w) => w.id).join('\0')}` : '';
  // One row of the list is its tab stop: the one the keyboard was on last,
  // else the workspace shown (of the machine shown).
  useEffect(() => syncSidebarTabStop(scroll.current), [scroll, m.id, m.status, isSelected, open, followed, wsTabStopKey]);
  const core = m.hc?.kind
    ? t('sidebar.coreLine', {
        core: t(m.hc.kind === 'internal' ? 'core.kind.internal' : 'core.kind.herdrCore'),
        version: coreVersion(m.hc.version),
      }).trim()
    : '';
  return (
    <div className="machine" data-machine={m.id}>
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
          if (e.button !== 0 || renamingMachine || (e.target as HTMLElement).closest('button, input')) return;
          if (e.shiftKey || e.metaKey || e.ctrlKey) return;
          startMachineDrag(e, {
            move: captureMachineMove(),
            m: m.id,
            label: m.label,
            block: selectedGroup(MACHINES, m.id),
          });
        }}
        // With ⌘/Ctrl or Shift it selects instead.
        onClick={(e) => {
          if (renamingMachine || (e.target as HTMLElement).closest('button')) return;
          if (clickRow(e, MACHINES, m.id)) return;
          setOpen(!open);
          if (clicks.double(m.id, e)) startMachineRename(m.id);
        }}
        onContextMenu={(e) => {
          e.stopPropagation();
          if (!renamingMachine) openMenu(e, machineMenuFor(m.id));
        }}
      >
        <span className="caret">{open ? <ChevronDown /> : <ChevronRight />}</span>
        <span className={`mstatus ms-${m.status}`} aria-hidden />
        {renamingMachine ? (
          <RenameField edit={renamingMachine} value={m.label} />
        ) : (
          <Tooltip content={tip([`${m.label} · ${machineStatusLabel(m)}`, machineProblem(m) || m.platform, core])} placement="right">
            <span className="machine-label ellipsis">{m.label}</span>
          </Tooltip>
        )}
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
      </div>
      {open && (
        <div className="machine-body" data-m={m.id}>
          <MachineStatus m={m} backendError={backend?.phase === 'error' ? backend.code : undefined} />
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
              selected={isSelected && layout.selected === i}
              editing={renaming?.id === w.id ? renaming : undefined}
              picked={picked.has(w.id)}
              swipePicked={swipePick === workspaceKey(m.id, w.id)}
            />
          ))}
        </div>
      )}
    </div>
  );
});
