import { memo, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { BellOff, Check, ChevronDown, ChevronRight, Ellipsis, ExternalLink, FolderPlus, ServerPlus, Settings, X } from 'lucide-react';
import { SIDEBAR_WIDTH, useStore } from '../state/store';
import { terms, useTerms } from '../state/terms';
import * as L from '../term/layout';
import { conn } from '../lib/conn';
import { copyWithFeedback } from '../ui/toast';
import {
  actions,
  attentionList,
  attentionName,
  attentionTitle,
  dismissAllAttentionItems,
  dismissAttention,
  focusAttention,
  paneDirectory,
  terminalPlace,
  workspaceStatus,
  workspaceTitle,
  type AttentionItem,
} from '../actions';
import { useDismissedVersion } from '../dismissedAttention';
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
import { StatusDot, statusLabel } from './StatusDot';
import { t } from '../i18n';
import { withKey } from '../keymap';
import { APP_NAME } from '../brand';
import { readPersistent, usePersistentState, writePersistent } from '../lib/persistentState';
import { InlineRename } from '../ui/InlineRename';
import { useSelection } from '../ui/useSelection';
import { DeployProgress } from './DeployProgress';
import { HubSwitcher } from './hubs/HubSwitcher';
import { startMachineDrag, startWorkspaceDrag } from '../reorderDrag';
import { openMenu, type MenuEntry } from '../contextMenu';
import { machineMenu, machinesMenu, sidebarMenu, workspaceMenu, workspacesMenu } from '../menus';
import { carriesFiles, dropFolders, folderDropTarget } from '../drop';
import {
  clearMulti,
  clickRow,
  extendTo,
  inMulti,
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
import { agentKey, agentOfKey, useSwipe, workspaceKey } from '../swipe';
import { isMac } from '../keys';
import { DragClass } from '../drag';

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

const typeahead = new TypeAhead();

/** The sidebar's keys on its rows (machines, workspaces and the rows that
 * add): arrows, pages, Home and End move (Shift extends a selection of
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
  return (
    <aside
      ref={root}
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
      <div className="sidebar-head">
        <span className="brand">{APP_NAME}</span>
        {!viewOnly && (
          <button
            className="icon"
            title={withKey(t('command.workspace.new'), 'workspace.new')}
            aria-label={t('command.workspace.new')}
            onClick={() => void actions.newWorkspace()}
          >
            <FolderPlus />
          </button>
        )}
        {!viewOnly && (
          <button
            className="icon"
            title={t('menu.addMachine')}
            aria-label={t('menu.addMachine')}
            onClick={() => useStore.getState().openAddMachine(true)}
          >
            <ServerPlus />
          </button>
        )}
        <button
          className="icon"
          title={withKey(t('command.app.settings'), 'app.settings')}
          aria-label={t('command.app.settings')}
          onClick={() => useStore.getState().openSettings({})}
        >
          <Settings />
        </button>
      </div>
      <HubSwitcher />
      <Inbox />
      {/* Right-clicking free space (or a part of a machine without its own
          menu) offers to add a machine. */}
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
        onContextMenu={(e) => !(e.target as HTMLElement).closest('input, textarea') && openMenu(e, sidebarMenu())}
      >
        {order.map((id) => machines[id] && <MachineItem key={id} m={machines[id]} />)}
      </div>
      <SidebarPluginSections />
      <SidebarSwitcher root={root} />
      {dropOn && <div className="sidebar-drop">{t('sidebar.dropFolders', { machine: dropOn })}</div>}
      <SidebarResizer />
    </aside>
  );
});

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

/** The row a swipe through the left sidebar picked (swipe.ts), marked until
 * it is shown. */
const useSidebarPick = () => useSwipe((s) => (s.target === 'workspace' && s.open ? s.ids[s.index] : undefined));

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
    <div
      className="sidebar-resizer"
      role="separator"
      aria-orientation="vertical"
      title={t('sidebar.resize')}
      onPointerDown={onPointerDown}
      onDoubleClick={() => useStore.getState().setSidebarWidth(SIDEBAR_WIDTH.def)}
    />
  );
});

/** The Agents section's keys: ↑ ↓ Home End move between the agents (one
 * stop of the Tab key), Enter or Space shows the agent's pane. */
function onInboxKey(e: React.KeyboardEvent<HTMLElement>) {
  const rows = [...e.currentTarget.querySelectorAll<HTMLElement>(`.inbox-item${ROW}`)];
  const at = rows.indexOf(e.target as HTMLElement);
  if (at < 0 || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
  const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: rows.length - 1 }[e.key];
  if (to === undefined) return;
  e.preventDefault();
  e.stopPropagation();
  rows[Math.max(0, Math.min(rows.length - 1, to))].focus();
}

/** Context menu for an Inbox agent notification row: Open/Focus, Dismiss/Mark Read,
 * and Mute Pane (for placed panes when editable). */
function inboxItemMenu(item: AttentionItem): MenuEntry[] {
  const entries: MenuEntry[] = [
    {
      label: item.unopened ? t('sidebar.inbox.open') : t('sidebar.inbox.focus'),
      icon: <ExternalLink />,
      run: () => focusAttention(item),
    },
    {
      label: item.status === 'done' ? t('sidebar.inbox.markRead') : t('sidebar.inbox.dismiss'),
      icon: item.status === 'done' ? <Check /> : <X />,
      run: () => dismissAttention(item),
    },
  ];
  if (!item.unopened && !useStore.getState().viewOnly) {
    const layout = terms.layout(item.m);
    const loc = layout ? L.locate(layout, item.terminal) : null;
    if (layout && loc) {
      const ws = layout.workspaces[loc.workspace];
      entries.push('sep', {
        label: t('sidebar.inbox.mutePane'),
        icon: <BellOff />,
        run: () => actions.muteTab(item.m, ws.id, loc.tab, true),
      });
    }
  }
  return entries;
}

/** The menu of several agents selected together: each item says how many
 * it acts on (only the agents it applies to count). */
function inboxItemsMenu(items: AttentionItem[]): MenuEntry[] {
  const n = items.length;
  const allDone = items.every((i) => i.status === 'done');
  const entries: MenuEntry[] = [
    { label: t('sidebar.inbox.openN', { n }), icon: <ExternalLink />, run: () => items.forEach(focusAttention) },
    {
      label: t(allDone ? 'sidebar.inbox.markReadN' : 'sidebar.inbox.dismissN', { n }),
      icon: allDone ? <Check /> : <X />,
      run: () => dismissAllAttentionItems(items),
    },
  ];
  if (!useStore.getState().viewOnly) {
    // The panes shown in a tab; a tab holding several of them is muted once.
    const tabs = new Map<string, { m: string; ws: string; tab: number }>();
    let panes = 0;
    for (const item of items) {
      if (item.unopened) continue;
      const layout = terms.layout(item.m);
      const loc = layout ? L.locate(layout, item.terminal) : null;
      if (!layout || !loc) continue;
      panes++;
      tabs.set(`${item.m} ${loc.workspace} ${loc.tab}`, { m: item.m, ws: layout.workspaces[loc.workspace].id, tab: loc.tab });
    }
    if (panes)
      entries.push('sep', {
        label: t('sidebar.inbox.mutePanesN', { n: panes }),
        icon: <BellOff />,
        run: () => [...tabs.values()].forEach((x) => actions.muteTab(x.m, x.ws, x.tab, true)),
      });
  }
  return entries;
}

const Inbox = memo(function Inbox() {
  const order = useStore((s) => s.order);
  const machines = useStore((s) => s.machines);
  useDismissedVersion();
  // Narrow signature selector so unrelated terminal updates skip re-rendering Inbox.
  useTerms((s) =>
    attentionList(s.machines, order, machines)
      .map((i) => {
        if (i.status === 'working') return `w:${i.m}:${i.terminal}`;
        if (i.status !== 'blocked' && i.status !== 'done') return '';
        const place = i.unopened ? '' : terminalPlace(i.m, i.terminal);
        const dir = i.unopened
          ? (i.unopened.directory ?? '')
          : (paneDirectory(i.m, i.view ? { view: i.view } : { terminal: i.terminal }) ?? '');
        return `${i.status}:${i.m}:${i.terminal}:${attentionName(i)}:${place}:${i.view ? '' : attentionTitle(i)}:${dir}`;
      })
      .join('\n'),
  );
  const attentionSig = () =>
    attentionList()
      .map((i) => `${i.m} ${i.terminal} ${i.status} ${attentionName(i)}`)
      .join('\n');
  useViewStatusOf(attentionSig);
  // A plugin's pane's title follows its plugin's state too (a chat renamed).
  useViewsOf(attentionSig);
  const all = attentionList();
  const items = all.filter((i) => i.status === 'blocked' || i.status === 'done');
  const working = all.filter((i) => i.status === 'working').length;
  const swipePick = useSidebarPick();
  // Agents selected together (⌘/Ctrl- and Shift-click, Shift+arrows,
  // ⌘/Ctrl+A): their menu and Delete act on all of them.
  const idOf = (i: AttentionItem) => `${i.m} ${i.terminal}`;
  const ids = useMemo(() => items.map(idOf), [items.map(idOf).join('\n')]); // eslint-disable-line react-hooks/exhaustive-deps
  const itemsOf = (picked: string[]) => items.filter((i) => picked.includes(idOf(i)));
  const sel = useSelection({ ids, onDelete: (picked) => dismissAllAttentionItems(itemsOf(picked)) });
  const box = sel.listProps.ref;
  useEffect(() => ensureTabStop(box.current, `.inbox-item${ROW}`));
  return (
    <div
      ref={box}
      className="inbox"
      role="group"
      aria-label={t('sidebar.agents')}
      tabIndex={-1}
      onMouseDown={sel.listProps.onMouseDown}
      onKeyDown={(e) => {
        sel.listProps.onKeyDown(e);
        if (!e.defaultPrevented) onInboxKey(e);
      }}
      onFocus={(e) => {
        const row = (e.target as HTMLElement).closest<HTMLElement>(ROW);
        if (row && box.current) rove(box.current, row);
      }}
    >
      <div className="section-title inbox-head">
        <span className="inbox-head-label">
          {t('sidebar.agents')}
          <span className="muted">
            {working > 0 && t('sidebar.working', { n: working })}
            {items.length > 0 && t('sidebar.pending', { n: items.length })}
          </span>
        </span>
        {items.length > 0 && (
          <button
            type="button"
            className="ghost sm inbox-clear"
            title={t('sidebar.inbox.clearAllTitle')}
            aria-label={t('sidebar.inbox.clearAll')}
            onMouseDown={keepFocus}
            onClick={() => dismissAllAttentionItems(items)}
          >
            {t('sidebar.inbox.clearAll')}
          </button>
        )}
      </div>
      {items.length === 0 && <div className="muted small pad">{t('sidebar.noPending')}</div>}
      {items.map((item) => {
        const { m, terminal, status } = item;
        // Where the agent is (workspace and tab, which a long machine name
        // must not cut off), its terminal's title, its machine; the
        // directory is in the tooltip. A plugin's pane (a chat) goes by its
        // title, said once (attentionName).
        const where = item.unopened
          ? [machines[m]?.label].filter(Boolean).join(' · ')
          : [terminalPlace(m, terminal), !item.view && attentionTitle(item), machines[m]?.label].filter(Boolean).join(' · ');
        const dir = item.unopened ? item.unopened.directory : paneDirectory(m, item.view ? { view: item.view } : { terminal });
        const dismissLabel = status === 'done' ? t('sidebar.inbox.markRead') : t('sidebar.inbox.dismiss');
        return (
          <div
            key={`${m} ${terminal}`}
            className={`inbox-item st-${status} ${sel.isSelected(idOf(item)) ? 'multi' : ''} ${swipePick === agentKey(m, terminal) ? 'swipe-pick' : ''}`}
            role="button"
            aria-pressed={sel.isSelected(idOf(item)) || undefined}
            tabIndex={-1}
            data-nav={`${m} ${terminal}`}
            data-sel-id={idOf(item)}
            // A swipe over the sidebar goes through these rows too (swipe.ts).
            data-m={m}
            data-pane={terminal}
            onMouseDown={selectPress}
            onKeyDown={(e) => {
              if ((e.target as HTMLElement).closest('button')) return;
              if (isMenuKey(e)) {
                e.preventDefault();
                e.stopPropagation();
                openRowMenu(e.currentTarget);
                return;
              }
              if (e.key !== 'Enter' && e.key !== ' ') return;
              e.preventDefault();
              focusAttention(item);
            }}
            // On one of several selected: the menu of them all.
            onContextMenu={(e) => {
              const picked = sel.menu(idOf(item));
              openMenu(e, picked.length > 1 ? inboxItemsMenu(itemsOf(picked)) : inboxItemMenu(item));
            }}
            title={[where, shortPath(dir, machines[m]?.info?.home)].filter(Boolean).join('\n')}
            // A click shows the agent; with ⌘/Ctrl or Shift it selects instead.
            onClick={(e) => {
              if (!sel.click(e, idOf(item))) focusAttention(item);
            }}
          >
            <StatusDot status={status} />
            <div className="inbox-text">
              <div className="inbox-title">
                {attentionName(item)} · {statusLabel(status)}
              </div>
              <div className="muted small ellipsis">{where}</div>
            </div>
            <button
              type="button"
              className="icon sm inbox-dismiss"
              tabIndex={-1}
              title={dismissLabel}
              aria-label={dismissLabel}
              onMouseDown={(e) => {
                e.stopPropagation();
                keepFocus(e);
              }}
              onKeyDown={(e) => e.stopPropagation()}
              // The × of one of several selected dismisses them all.
              onClick={(e) => {
                e.stopPropagation();
                const picked = sel.targets(idOf(item));
                if (picked.length > 1) dismissAllAttentionItems(itemsOf(picked));
                else dismissAttention(item);
              }}
            >
              <X aria-hidden />
            </button>
          </div>
        );
      })}
    </div>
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
  // The row stays quiet: the tab count and plugin indicators are in the tooltip.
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
        if (editing || clickRow(e, WORKSPACES, wsKey(m.id, w.id), shownWorkspace(m.id))) return;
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
      onContextMenu={(e) => !editing && openMenu(e, workspaceMenuFor(m.id, w.id))}
      title={viewOnly ? about : t('sidebar.workspaceHint', { label: about })}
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
        <span className="ellipsis ws-name">{name}</span>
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
        <button
          className="icon row-action"
          title={t('sidebar.workspaceActions')}
          aria-label={t('sidebar.workspaceActions')}
          tabIndex={-1}
          onClick={(e) => {
            e.stopPropagation();
            const r = e.currentTarget.getBoundingClientRect();
            openMenu({ clientX: r.left, clientY: r.bottom, preventDefault() {}, stopPropagation() {} }, workspaceMenuFor(m.id, w.id));
          }}
        >
          <Ellipsis />
        </button>
      )}
    </div>
  );
});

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
  const sshLogin = useStore((s) => s.sshLogin);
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
        onContextMenu={(e) => !renamingMachine && openMenu(e, machineMenuFor(m.id))}
        title={[
          viewOnly ? m.label : t('sidebar.machineHint', { label: m.label }),
          machineProblem(m) || m.platform,
          m.hc?.kind
            ? t('sidebar.coreLine', {
                core: t(m.hc.kind === 'internal' ? 'core.kind.internal' : 'core.kind.herdrCore'),
                version: coreVersion(m.hc.version),
              }).trim()
            : '',
        ]
          .filter(Boolean)
          .join('\n')}
      >
        <span className="caret">{open ? <ChevronDown /> : <ChevronRight />}</span>
        <span className={`mstatus ms-${m.status}`} title={machineStatusLabel(m)} />
        {renamingMachine ? (
          <InlineRename
            value={m.label}
            onDone={(v) => {
              setRenaming(undefined);
              if (v && v !== m.label) void actions.renameMachine(m.id, v);
            }}
          />
        ) : (
          <span className="machine-label ellipsis">{m.label}</span>
        )}
        {!viewOnly && (
          <button
            className="icon row-action"
            title={t('sidebar.machineActions')}
            aria-label={t('sidebar.machineActions')}
            tabIndex={-1}
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              openMenu(
                { clientX: r.left, clientY: r.bottom, preventDefault() {}, stopPropagation: () => e.stopPropagation() },
                machineMenuFor(m.id),
              );
            }}
          >
            <Ellipsis />
          </button>
        )}
      </div>
      {open && (
        <div className="machine-body" data-m={m.id}>
          {m.status !== 'ready' && (
            <div className={`machine-status ms-${m.status}`}>
              {machineStatusLabel(m)}
              {m.status === 'connecting' && m.deploy && <DeployProgress deploy={m.deploy} />}
              {m.status === 'error' && m.retrying && <div className="small">{t('machine.retrying')}</div>}
              {m.code && <div className="small">{machineCodeText(m.code)}</div>}
              {m.failure && <div className="small">{failureText(m.failure)}</div>}
              {m.error && (
                <div className="small ellipsis2" title={m.error}>
                  {m.error}
                </div>
              )}
              {m.status === 'disabled' && !viewOnly && (
                <div className="row">
                  <button onClick={() => void actions.setMachineEnabled(m.id, true)}>{t('menu.enableMachine')}</button>
                </div>
              )}
              {m.status === 'auth_required' && m.kind === 'ssh' && !sshLogin && <div className="small">{t('sidebar.signInElsewhere')}</div>}
              {((isMachineAttempting(m) && !viewOnly) ||
                (isMachineStoppedOrFailed(m) &&
                  (!viewOnly || Boolean(m.error) || (m.status === 'auth_required' && m.kind === 'ssh' && sshLogin)))) && (
                <div className="row">
                  {m.status === 'auth_required' && m.kind === 'ssh' && sshLogin && (
                    <button onClick={() => useStore.getState().openAuth?.(m.id)}>{t('sidebar.authenticate')}</button>
                  )}
                  {!viewOnly && isMachineStoppedOrFailed(m) && <button onClick={() => conn.retry(m.id)}>{t('sidebar.retry')}</button>}
                  {!viewOnly && isMachineAttempting(m) && <button onClick={() => conn.stop(m.id)}>{t('sidebar.stop')}</button>}
                  {!viewOnly && isMachineStoppedOrFailed(m) && (
                    <button onClick={() => void actions.setMachineEnabled(m.id, false)}>{t('sidebar.disable')}</button>
                  )}
                  {isMachineStoppedOrFailed(m) && m.error && (
                    <button onClick={() => void copyWithFeedback(m.error!)}>{t('sidebar.copyError')}</button>
                  )}
                </div>
              )}
            </div>
          )}
          {m.status === 'ready' && backend?.phase === 'error' && (
            <div className="machine-status ms-notice" title={backend.code}>
              {backendText(backend.code)}
              {!viewOnly && (
                <div className="row">
                  <button disabled={busy} onClick={() => void actions.terminalCore(m.id, 'start')}>
                    {t('menu.startCore')}
                  </button>
                </div>
              )}
            </div>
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
          {layout && !viewOnly && (
            <div
              className="ws-item add"
              role="treeitem"
              aria-level={2}
              tabIndex={-1}
              data-nav={`new:${m.id}`}
              data-nav-parent={`m:${m.id}`}
              onMouseDown={keepFocus}
              title={t('sidebar.newWorkspaceOn', { machine: m.label })}
              onClick={() => void actions.newWorkspace(m.id)}
            >
              <FolderPlus />
              {t('command.workspace.new')}
            </div>
          )}
        </div>
      )}
    </div>
  );
});
