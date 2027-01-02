import { commandWindow, useWindow } from '@workspace/ui/window';
// The right sidebar: a rail with a button per panel of the plugins that are
// on (renderer/src/plugin-host), and the panel shown. On a wide window the panel
// takes a column of its own and covers no pane; on a narrow one it lies
// over the panes, as the left sidebar does, and a press beside it or
// Escape hides it. Large content (diffs, editors, graphs) opens as panes,
// and a panel itself can be a pane (panelPanes.ts): its rail button or its
// title dragged onto the panes, or Open in Pane. Every panel has the one
// width of the right sidebar, so switching panels never moves the panes.
//
// A panel is placed at the right (the default), at the bottom, in the
// dock under the panes (Dock.tsx), or in the left sidebar under the
// machines, a section of its own (SidebarPanels.tsx); a plugin names a
// default only. The rail is one column: the buttons of the panels at the
// right from its top edge, then, while any is at the bottom, a divider and
// theirs at its bottom edge, as JetBrains' tool window bars have two
// groups; those at the left have none, their sections being always there.
// A button shows its panel where it is placed; its menu (a section's
// header's too), a drag across the divider or onto the left sidebar, or
// the dock's Move to Right moves a panel. The rail is one Tab stop (the
// arrows move between its buttons), and the wheel steps through the group
// under the pointer.
import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { ArrowDown, ArrowUp, Check, PanelBottom, PanelLeft, PanelRight } from 'lucide-react';
import {
  moveRailId,
  orderRailItems,
  PANEL_WIDTH,
  panelPlace,
  panelPlacement,
  panelShown,
  useStore,
  type PanelPlace,
  type UIState,
} from '../state/store';
import { panelPlugin, usePanels } from '../plugin-host/registry';
import { keyContext } from '../commands/keymap';
import { t } from '../i18n';
import type { PanelDef } from '../plugin-host/api';
import { openMenu, type MenuEntry } from '@workspace/ui/contextMenu';
import { PluginBoundary } from '../plugin-host/PluginBoundary';
import { openPanelInPane, startPanelDrag } from '../workbench/panelPanes';
import { panelActionItems } from '../plugin-host/panelHeader';
import { getPrefs } from '../core/prefs';
import { swipeSign, useSwipe } from '../commands/swipe';
import { DragClass } from '../workbench/drag';
import { PanelActionsSlot } from '@workspace/ui/PanelActions';
import {
  createPanelHeaderStore,
  PanelHeader,
  PanelHeaderSlot,
  PanelShownContext,
  usePanelHeaderConfig,
  type PanelHeaderStore,
  type PanelPlaceButton,
} from '@workspace/ui/PanelHeader';
import { clearHiddenSubtreeState } from '@workspace/session-views/selectionScope';
import { Tooltip } from '@workspace/ui/Tooltip';
import { useFloatSurface } from '@workspace/ui/overlay';
import { useWheelStep } from '@workspace/ui/useWheelStep';
import { useRegion } from '@workspace/ui/useRegion';

/** A press that may become a drag of a panel onto the panes, and with
 * placing (a rail button's, a left section's header's) also among the
 * places: along the rail, or onto the left sidebar. */
export function dragPanel(ev: React.PointerEvent, panel: PanelDef, placing = false) {
  if (ev.button !== 0) return;
  startPanelDrag(ev, panel, { placing });
}

/** Shows a panel where it is placed, or hides it there when it is shown:
 * the right sidebar or the dock hides, a left section folds. */
export function togglePanel(id: string) {
  const s = useStore.getState();
  const place = panelPlace(id, s.panelPlaces);
  if (place === 'left') {
    if (panelShown(id, s)) s.setPanelFolded(id, true);
    else s.setPanel(id);
  } else if (place === 'bottom') s.setDock(s.dock === id ? undefined : id);
  else s.setPanel(s.panel === id ? undefined : id);
}

/** Move to Left Sidebar, Right and Bottom: where a panel can go from where it is. */
const MOVES: ReadonlyArray<{
  place: PanelPlace;
  label: 'plugins.railMoveToLeft' | 'plugins.railMoveToRight' | 'plugins.railMoveToBottom';
  icon: ReactNode;
}> = [
  { place: 'left', label: 'plugins.railMoveToLeft', icon: <PanelLeft /> },
  { place: 'right', label: 'plugins.railMoveToRight', icon: <PanelRight /> },
  { place: 'bottom', label: 'plugins.railMoveToBottom', icon: <PanelBottom /> },
];

/** Whether the window is narrow: panels then lie over the panes. */
export const narrowQuery = () =>
  typeof commandWindow().matchMedia === 'function' ? commandWindow().matchMedia('(max-width: 760px)') : undefined;
export const narrowWindow = () => !!narrowQuery()?.matches;

/** The panels of each place, in the rail's order: those at the left (the
 * left sidebar's sections), at the right and at the bottom (the rail's two
 * groups), the ones hidden left out. */
export function railGroups(
  panels: readonly PanelDef[],
  s: Pick<UIState, 'railOrder' | 'hiddenRailPanels' | 'panelPlaces'>,
): Record<PanelPlace, PanelDef[]> {
  const hidden = new Set(s.hiddenRailPanels);
  const visible = orderRailItems(panels, s.railOrder).filter((p) => !hidden.has(p.id));
  return {
    left: visible.filter((p) => panelPlace(p.id, s.panelPlaces) === 'left'),
    right: visible.filter((p) => panelPlace(p.id, s.panelPlaces) === 'right'),
    bottom: visible.filter((p) => panelPlace(p.id, s.panelPlaces) === 'bottom'),
  };
}

/** Whether a panel may be on the rail (at the right or the bottom): the
 * rail's menu lists only those. */
const railable = (id: string) => panelPlacement(id).allowed.some((place) => place !== 'left');

/** A panel's entries of its place: Hide (while the rail's menu can show it
 * again), Move Up and Down within its place's group, and Move to each other
 * place it may go. */
export function placeEntries(panels: readonly PanelDef[], id: string): MenuEntry[] {
  const s = useStore.getState();
  const ordered = orderRailItems(panels, s.railOrder);
  const target = ordered.find((p) => p.id === id);
  const place = panelPlace(id, s.panelPlaces);
  const groupIds = ordered.filter((p) => !s.hiddenRailPanels.includes(p.id) && panelPlace(p.id, s.panelPlaces) === place).map((p) => p.id);
  const at = groupIds.indexOf(id);
  if (!target || at < 0) return [];
  const fullIds = ordered.map((p) => p.id);
  const entries: MenuEntry[] = [];
  if (railable(id)) entries.push({ label: t('plugins.railHide', { name: t(target.title) }), run: () => s.setRailPanelVisible(id, false) });
  if (at > 0)
    entries.push({
      label: t('plugins.railMoveUp'),
      icon: <ArrowUp />,
      run: () => s.setRailOrder(moveRailId(fullIds, groupIds, id, at - 1)),
    });
  if (at < groupIds.length - 1)
    entries.push({
      label: t('plugins.railMoveDown'),
      icon: <ArrowDown />,
      run: () => s.setRailOrder(moveRailId(fullIds, groupIds, id, at + 2)),
    });
  const { allowed } = panelPlacement(id);
  for (const move of MOVES)
    if (move.place !== place && allowed.includes(move.place))
      entries.push({ label: t(move.label), icon: move.icon, run: () => s.setPanelPlace(id, move.place) });
  return entries;
}

/** The menu of the rail (a button's, with targetPanelId, and the empty
 * rail's): the target's place entries (placeEntries), then every panel that
 * may be on the rail with a check while it is shown, Show All and Reset
 * Order. The dock's tabs have their buttons' menu. */
export function railMenu(panels: readonly PanelDef[], targetPanelId?: string): MenuEntry[] {
  const s = useStore.getState();
  const listed = orderRailItems(panels, s.railOrder).filter((p) => railable(p.id));
  const hidden = new Set(s.hiddenRailPanels);
  const own = targetPanelId ? placeEntries(panels, targetPanelId) : [];
  const entries: MenuEntry[] = own.length ? [...own, 'sep'] : [];
  for (const p of listed) {
    entries.push({
      label: t(p.title),
      icon: hidden.has(p.id) ? <span className="status-menu-blank" aria-hidden /> : <Check />,
      run: () => s.toggleRailPanel(p.id),
    });
  }
  const anyHidden = listed.some((p) => hidden.has(p.id));
  const declared = panels.filter((p) => railable(p.id));
  const customOrder = listed.some((p, i) => p.id !== declared[i]?.id);
  if (anyHidden || customOrder) {
    entries.push('sep');
    if (anyHidden) entries.push({ label: t('plugins.railShowAll'), run: () => s.showAllRailPanels() });
    if (customOrder) entries.push({ label: t('plugins.railResetOrder'), run: () => s.resetRailOrder() });
  }
  return entries;
}

/** Opens the rail's menu (railMenu) at the pointer. */
export function openRailMenu(
  ev: { clientX: number; clientY: number; preventDefault(): void; stopPropagation(): void },
  panels: readonly PanelDef[],
  targetPanelId?: string,
) {
  openMenu(ev, railMenu(panels, targetPanelId));
}

/** What a panel's header and body share wherever the panel is drawn (the
 * right sidebar, the dock): where its body says what it owns of the header
 * (usePanelHeader) and where its PanelActions draw. */
export interface PanelFrame {
  store: PanelHeaderStore;
  slot: HTMLElement | null;
  setSlot(el: HTMLElement | null): void;
}

export function usePanelFrame(): PanelFrame {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const [store] = useState(createPanelHeaderStore);
  return { store, slot, setSlot };
}

/** Maximum number of visited `keepMounted` panels retained per place (LRU). */
export const MAX_KEPT_PANELS = 6;

const EMPTY_KEPT_IDS: readonly string[] = [];

/** Computes the bounded LRU list of `keepMounted` panel ids retained for `place`,
 * evicting disabled panels, panels that moved to another place, and the oldest
 * entries past `MAX_KEPT_PANELS`. Returns `prev` unchanged when identical. */
export function nextKeptPanelIds(
  prev: readonly string[],
  place: 'right' | 'bottom',
  panels: readonly PanelDef[],
  panelPlaces: Readonly<Record<string, PanelPlace>>,
  shown: PanelDef | undefined,
): readonly string[] {
  const allowed = new Set<string>();
  for (const p of panels) {
    if (p.keepMounted && panelPlace(p.id, panelPlaces) === place) allowed.add(p.id);
  }
  const next = prev.filter((id) => allowed.has(id));
  if (shown?.keepMounted && allowed.has(shown.id)) {
    const idx = next.indexOf(shown.id);
    if (idx >= 0) next.splice(idx, 1);
    next.push(shown.id);
  }
  if (next.length > MAX_KEPT_PANELS) next.splice(0, next.length - MAX_KEPT_PANELS);
  if (next.length === prev.length && next.every((id, i) => id === prev[i])) return prev;
  return next;
}

/** Retains visited `keepMounted` panels for `place` in stable `panels` declaration
 * order so switching panels never reorders or unmounts kept DOM nodes. */
export function useKeptPanels(
  place: 'right' | 'bottom',
  panels: readonly PanelDef[],
  panelPlaces: Readonly<Record<string, PanelPlace>>,
  shown: PanelDef | undefined,
): PanelDef[] {
  const [keptIds, setKeptIds] = useState<readonly string[]>(() => nextKeptPanelIds(EMPTY_KEPT_IDS, place, panels, panelPlaces, shown));
  const nextIds = nextKeptPanelIds(keptIds, place, panels, panelPlaces, shown);
  if (nextIds !== keptIds) setKeptIds(nextIds);
  return useMemo(() => {
    if (!nextIds.length) return [];
    const set = new Set(nextIds);
    return panels.filter((p) => set.has(p.id));
  }, [panels, nextIds]);
}

/** A panel's body, in its plugin's error boundary, under its header; with
 * tab, the tab panel of the header's tab that shows it (the dock's);
 * hidden, still mounted, so that its header keeps what the body says
 * (a folded left section's). */
export function PanelBody({
  panel,
  frame,
  className,
  tab,
  hidden,
  shown,
}: {
  panel: PanelDef;
  frame: PanelFrame;
  className: string;
  tab?: { id: string; labelledBy: string };
  hidden?: boolean;
  /** Whether the panel is currently shown; defaults to `!hidden`. */
  shown?: boolean;
}) {
  const Body = panel.component;
  const visible = shown ?? !hidden;
  return (
    <div className={className} id={tab?.id} role={tab ? 'tabpanel' : undefined} aria-labelledby={tab?.labelledBy} hidden={hidden}>
      <PanelShownContext.Provider value={visible}>
        <PanelHeaderSlot.Provider value={frame.store}>
          <PanelActionsSlot.Provider value={frame.slot}>
            <PluginBoundary plugin={t(panel.title)} pluginId={panelPlugin(panel)?.id} resetKey={panel.id}>
              <Body />
            </PluginBoundary>
          </PanelActionsSlot.Provider>
        </PanelHeaderSlot.Provider>
      </PanelShownContext.Provider>
    </div>
  );
}

/** A panel's header (the kit's PanelHeader): its title, dragged onto the
 * panes to open it as one; the actions it declares (PanelDef.actions), what
 * its body draws with PanelActions and says with usePanelHeader; the
 * buttons of where it is drawn, Open in Pane and Hide (none in a left
 * section, which folds instead). A heading (the dock's tabs of the panels
 * at the bottom, a left section's toggle) takes the title's place in the
 * first row, and the title is then no handle: the heading drags its panel. */
export function PanelHead({
  panel,
  frame,
  className,
  onHide,
  hideCommand,
  place,
  heading,
  section,
}: {
  panel: PanelDef;
  frame: PanelFrame;
  className: string;
  onHide?(): void;
  hideCommand?: string;
  place?: readonly PanelPlaceButton[];
  heading?: ReactNode;
  /** A left section's: no Open in Pane (its sidebar is narrow; its title drags it). */
  section?: boolean;
}) {
  const own = usePanelHeaderConfig(frame.store);
  const title = t(panel.title);
  const pluginId = panelPlugin(panel)?.id;
  return (
    <PanelHeader
      {...own}
      className={className}
      title={title}
      heading={heading}
      titleDrag={heading ? undefined : { hint: t('plugins.dragPanel'), onPointerDown: (e) => dragPanel(e, panel) }}
      actions={panelActionItems({ title, actions: panel.actions, pluginId, resetKey: panel.id, slot: frame.setSlot, own: own.actions })}
      place={place}
      onOpenInPane={section ? undefined : () => void openPanelInPane(panel)}
      onHide={onHide}
      hideCommand={hideCommand}
    />
  );
}

export const RightBar = memo(function RightBar({ covered = false }: { covered?: boolean }) {
  const document = useWindow()?.document;

  const panels = usePanels();
  const id = useStore((s) => s.panel);
  const dock = useStore((s) => s.dock);
  const railOrder = useStore((s) => s.railOrder);
  const hiddenRailPanels = useStore((s) => s.hiddenRailPanels);
  const panelPlaces = useStore((s) => s.panelPlaces);
  // The tool a swipe under way picked (swipe.ts).
  const picked = useSwipe((s) => (s.target === 'panel' && s.open ? s.ids[s.index] : undefined));
  const { right, bottom } = railGroups(panels, { railOrder, hiddenRailPanels, panelPlaces });
  const visible = [...right, ...bottom];
  const shown = panels.find((p) => p.id === id);
  const kept = useKeptPanels('right', panels, panelPlaces, shown);
  const nav = useRef<HTMLElement>(null);
  const region = useRegion(nav, { label: t('plugins.rail'), role: 'navigation', enabled: panels.length > 0 });
  // The wheel over a group steps through its panels, as a click on each would.
  const show = (v: string) => useStore.getState().setPanel(v);
  const rightWheel = useWheelStep<string, HTMLDivElement>({
    direction: () => swipeSign(getPrefs().swipeTools),
    options: right.map((p) => ({ value: p.id })),
    value: id,
    onChange: show,
  });
  const bottomWheel = useWheelStep<string, HTMLDivElement>({
    direction: () => swipeSign(getPrefs().swipeTools),
    options: bottom.map((p) => ({ value: p.id })),
    value: dock,
    onChange: show,
  });
  // The button the rail's one Tab stop is on: the one the keyboard was on
  // last, else the panel shown's, else the first.
  const [focused, setFocused] = useState<string>();
  const backdropRef = useFloatSurface<HTMLDivElement>(!!shown && !covered);
  const stop = [focused, id, dock].find((x) => x && visible.some((p) => p.id === x)) ?? visible[0]?.id;
  if (!panels.length) return null;

  /** The arrows, Home and End move between the rail's buttons. */
  const onKeyDown = (e: ReactKeyboardEvent<HTMLElement>) => {
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const buttons = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('.rail-button')];
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (at < 0) return;
    const n = buttons.length;
    const next =
      e.key === 'ArrowDown' ? (at + 1) % n : e.key === 'ArrowUp' ? (at - 1 + n) % n : e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : -1;
    if (next < 0) return;
    e.preventDefault();
    buttons[next].focus();
  };

  const button = (p: PanelDef, place: PanelPlace) => {
    const Icon = p.icon;
    const label = t(p.title);
    const on = place === 'bottom' ? p.id === dock : p.id === id;
    return (
      <Tooltip key={p.id} content={label} command={p.command} placement="left">
        <button
          type="button"
          className={`rail-button ${on ? 'active' : ''} ${p.id === picked ? 'swipe-pick' : ''}`}
          aria-label={label}
          aria-pressed={on}
          data-panel={p.id}
          tabIndex={p.id === stop ? 0 : -1}
          onFocus={() => setFocused(p.id)}
          onPointerDown={(e) => dragPanel(e, p, true)}
          onClick={() => togglePanel(p.id)}
        >
          <Icon />
        </button>
      </Tooltip>
    );
  };

  return (
    <>
      {kept.map((p) => (
        <Panel key={p.id} panel={p} active={p.id === shown?.id} covered={covered} />
      ))}
      {shown && !kept.some((p) => p.id === shown.id) && <Panel key={shown.id} panel={shown} active covered={covered} />}
      {shown && !covered && (
        <div ref={backdropRef} className="panel-backdrop" data-float="" onClick={() => useStore.getState().setPanel(undefined)} />
      )}
      <nav
        ref={nav}
        className="panel-rail"
        aria-label={t('plugins.rail')}
        {...region}
        onKeyDown={onKeyDown}
        onContextMenu={(e) => {
          const hit = (e.target as HTMLElement).closest<HTMLElement>('[data-panel]')?.dataset.panel;
          openRailMenu(e, panels, hit);
        }}
      >
        <div className="rail-group" data-place="right" ref={rightWheel}>
          {right.map((p) => button(p, 'right'))}
        </div>
        {bottom.length > 0 && (
          <>
            <div className="rail-divider" role="separator" aria-orientation="horizontal" />
            <div className="rail-group" data-place="bottom" role="group" aria-label={t('plugins.railBottom')} ref={bottomWheel}>
              {bottom.map((p) => button(p, 'bottom'))}
            </div>
          </>
        )}
      </nav>
    </>
  );
});

const Panel = memo(function Panel({ panel, active, covered }: { panel: PanelDef; active: boolean; covered: boolean }) {
  const window = useWindow();
  const document = window?.document;

  const frame = usePanelFrame();
  const ref = useRef<HTMLElement>(null);
  const region = useRegion(ref, { label: t(panel.title), role: 'complementary', enabled: active && !covered });
  useLayoutEffect(() => {
    if (!active) clearHiddenSubtreeState(ref.current);
  }, [active]);
  useEffect(() => {
    if (!active || covered) return;
    // Escape hides the panel while it lies over the panes, unless an overlay or dialog is open.
    const onKey = (ev: KeyboardEvent) => {
      if (ev.defaultPrevented || ev.key !== 'Escape' || keyContext() === 'dialog') return;
      if (document.querySelector('.context-menu, .picker')) return;
      if (narrowWindow()) useStore.getState().setPanel(undefined);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active, covered]);
  return (
    <aside
      ref={ref}
      hidden={!active || undefined}
      inert={!active || covered || undefined}
      aria-hidden={!active || undefined}
      className={active ? 'panel' : 'panel-kept'}
      data-panel={active ? panel.id : undefined}
      data-panel-kept={active ? undefined : panel.id}
      aria-label={active ? t(panel.title) : undefined}
      {...(active ? region : undefined)}
    >
      {active && <PanelResizer />}
      {active && <PanelHead panel={panel} frame={frame} className="panel-head" onHide={() => useStore.getState().setPanel(undefined)} />}
      <PanelBody panel={panel} frame={frame} className="panel-body" shown={active} />
    </aside>
  );
});

/** The panel's left edge: dragging updates --panel-w / --panel-px directly
 * with zero React renders, committing the width every panel shares (or
 * hiding when dragged far right) on pointerup; a double click gives the
 * default width back. */
const PanelResizer = memo(function PanelResizer() {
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
    const startW = s.panelWidth;
    const panel = s.panel;
    const handle = ev.currentTarget;
    const appEl = handle.closest<HTMLElement>('.app');
    let moved = false;
    let ended = false;
    let lastApplied = startW;
    let pendingW: number | undefined;
    let raf: number | undefined;
    document.body.classList.add(DragClass.Resizing);
    handle.setAttribute('data-dragging', '');
    const rawWidth = (e: PointerEvent) => startW - (e.clientX - start);
    const clamp = (w: number) => Math.round(Math.min(PANEL_WIDTH.max, Math.max(PANEL_WIDTH.min, w)));
    const applyVar = (w: number) => {
      if (w === lastApplied) return;
      lastApplied = w;
      if (!appEl) return;
      appEl.style.setProperty('--panel-w', `${w}px`);
      appEl.style.setProperty('--panel-px', `${w}px`);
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
      if (rawWidth(e) < PANEL_WIDTH.min - 60) {
        applyVar(startW);
        useStore.getState().setPanelWidth(startW);
        if (useStore.getState().panel === panel) useStore.getState().setPanel(undefined);
        return;
      }
      const nextW = clamp(rawWidth(e));
      applyVar(nextW);
      if (nextW !== startW) useStore.getState().setPanelWidth(nextW);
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
    <Tooltip content={t('sidebar.resize')} placement="left">
      <div
        className="panel-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label={t('sidebar.resize')}
        onPointerDown={onPointerDown}
        onDoubleClick={() => useStore.getState().setPanelWidth(PANEL_WIDTH.def)}
      />
    </Tooltip>
  );
});
