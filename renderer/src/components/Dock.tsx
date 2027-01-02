import { useWindow } from '@workspace/ui/window';
// The dock: a panel under the panes (docs/features/04). A panel placed at the
// bottom (RightBar.tsx) shows here, one at a time, beside the one the right
// sidebar shows; it takes the panes' column only, so the right sidebar keeps
// its height. Its header is a panel's (the kit's PanelHeader) with Maximize
// (it takes the whole of the panes' area, over them, so they keep their size)
// and Move to Right; its top edge drags its height, which is kept, and a
// double click gives the default back. On a narrow window it lies over the
// panes across their width, as the sidebars do, and a press beside it or
// Escape hides it.
//
// While two or more panels are at the bottom, the header's first row names
// them in tabs in the title's place, in the order of the rail's bottom group:
// a tab shows its panel here, and its menu is its rail button's.
//
// With no panel at the bottom there is no dock: the app's grid, its class
// and its variables are the ones they were before the dock (appGrid).
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { Maximize2, Minimize2, PanelRight } from 'lucide-react';
import { DOCK_HEIGHT, useStore } from '../state/store';
import { PanelHeaderSlot, PanelShownContext, PanelTabsRow, type PanelPlaceButton } from '@workspace/ui/PanelHeader';
import { PanelActionsSlot } from '@workspace/ui/PanelActions';
import { PluginBoundary } from '../plugin-host/PluginBoundary';
import { panelPlugin, usePanels } from '../plugin-host/registry';
import { keyContext } from '../commands/keymap';
import { t } from '../i18n';
import type { PanelDef } from '../plugin-host/api';
import { DragClass } from '../workbench/drag';
import { Tooltip } from '@workspace/ui/Tooltip';
import { useFloatSurface } from '@workspace/ui/overlay';
import { useRegion } from '@workspace/ui/useRegion';
import { clearHiddenSubtreeState } from '@workspace/session-views/selectionScope';
import {
  dragPanel,
  narrowQuery,
  narrowWindow,
  RightBar,
  openRailMenu,
  PanelHead,
  railGroups,
  useKeptPanels,
  usePanelFrame,
  type PanelFrame,
} from './RightBar';

/** The least height the panes keep above the dock while it is dragged
 * (dock.css keeps the same room). */
const PANES_MIN = 120;

/** What ties the dock's tabs to the panel they show. */
const TAB_IDS = 'dock';

export interface AppGridInput {
  sidebarOpen: boolean;
  sidebarWidth: number;
  panelShown: boolean;
  panelWidth: number;
  /** Whether the rail shows (any panel). */
  rail: boolean;
  /** The dock while it shows. */
  dock?: { height: number; maximized: boolean };
}

/** The app grid's class and variables. The dock's are there only while it
 * shows (`with-dock`, `dock-max`, --dock-h): without it they are the ones
 * the grid always had. */
export function appGrid(o: AppGridInput): { className: string; style: CSSProperties } {
  const style: Record<string, string> = {
    '--sidebar-w': `${o.sidebarWidth}px`,
    '--panel-w': o.panelShown ? `${o.panelWidth}px` : '0px',
    '--panel-px': `${o.panelWidth}px`,
    '--rail-w': o.rail ? 'var(--ds-size-rail)' : '0px',
  };
  let className = `app ${o.sidebarOpen ? '' : 'no-sidebar'}`;
  if (o.dock) {
    style['--dock-h'] = `${o.dock.height}px`;
    className += o.dock.maximized ? ' with-dock dock-max' : ' with-dock';
  }
  return { className, style: style as CSSProperties };
}

// Closing an editor companion discards its live state. While the panel
// covers the editor, let the user see the source without closing either.
export function WorkbenchPanels({ focusSource }: { focusSource(): void }) {
  const panels = usePanels();
  const right = useStore((s) => s.panel);
  const bottom = useStore((s) => s.dock);
  const last = useStore((s) => s.lastPlace);
  const [narrow, setNarrow] = useState(narrowWindow);
  const [source, setSource] = useState<PanelDef>();
  const side = panels.find((p) => p.id === right);
  const dock = panels.find((p) => p.id === bottom);
  const front = last === 'bottom' ? (dock ?? side) : (side ?? dock);
  // An open drawer at the other edge must not cover the chosen one or
  // consume its Escape. An inactive plugin can leave a saved panel id.
  const switching = narrow && !!(side?.editorExtensions?.length || dock?.editorExtensions?.length);
  const companion = switching && front?.editorExtensions?.length ? front : undefined;
  const editing = !!companion && source === companion;
  useLayoutEffect(() => {
    const query = narrowQuery();
    if (!query) return;
    const update = () => setNarrow(query.matches);
    update();
    query.addEventListener?.('change', update);
    return () => query.removeEventListener?.('change', update);
  }, []);
  useLayoutEffect(() => {
    if (source && !editing) setSource(undefined);
  }, [source, editing]);
  return (
    <>
      <RightBar covered={switching && (editing || side !== front)} />
      <Dock covered={switching && (editing || dock !== front)} />
      {companion && (
        <button
          type="button"
          className="btn companion-switch"
          onClick={() => {
            setSource(editing ? undefined : companion);
            if (!editing) {
              const s = useStore.getState();
              if (s.sidebarOpen) s.toggleSidebar();
              focusSource();
            }
          }}
        >
          <span className="ellipsis">{editing ? t('plugins.showCompanion', { name: t(companion.title) }) : t('preview.source')}</span>
        </button>
      )}
    </>
  );
}

const EMPTY_PANELS: readonly PanelDef[] = [];

/** The dock, while it shows a panel of the plugins that are on (retaining
 * visited `keepMounted` panels hidden/inert when closed or switched). One
 * stable `<section>` hosts the dock header (keeping `<DockTabs>` focus across
 * panel switches) and every kept/active body slot. */
export const Dock = memo(function Dock({ covered = false }: { covered?: boolean }) {
  const panels = usePanels();
  const id = useStore((s) => s.dock);
  const railOrder = useStore((s) => s.railOrder);
  const hiddenRailPanels = useStore((s) => s.hiddenRailPanels);
  const panelPlaces = useStore((s) => s.panelPlaces);
  const shown = panels.find((p) => p.id === id);
  const kept = useKeptPanels('bottom', panels, panelPlaces, shown);
  if (!shown && !kept.length) return null;
  // Its tabs: the rail's bottom group, and the panel shown if it is hidden
  // from the rail, in the rail's order.
  const hidden = shown ? hiddenRailPanels.filter((x) => x !== shown.id) : hiddenRailPanels;
  const tabs = shown ? railGroups(panels, { railOrder, hiddenRailPanels: hidden, panelPlaces }).bottom : EMPTY_PANELS;
  return (
    <>
      <DockShell shown={shown} kept={kept} tabs={tabs} covered={covered} />
      {shown && !covered && <DockBackdrop />}
    </>
  );
});

const DockBackdrop = memo(function DockBackdrop() {
  const backdropRef = useFloatSurface<HTMLDivElement>(true);
  return <div ref={backdropRef} className="dock-backdrop" data-float="" onClick={() => useStore.getState().setDock(undefined)} />;
});

const DockBody = memo(function DockBody({
  panel,
  frame,
  active,
  tab,
}: {
  panel: PanelDef;
  frame: PanelFrame;
  active: boolean;
  tab?: { id: string; labelledBy: string };
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!active) clearHiddenSubtreeState(ref.current);
  }, [active]);
  const Body = panel.component;
  return (
    <div
      ref={ref}
      className={active ? 'dock-body' : 'panel-kept'}
      id={active ? tab?.id : undefined}
      role={active && tab ? 'tabpanel' : undefined}
      aria-labelledby={active ? tab?.labelledBy : undefined}
      data-panel-kept={active ? undefined : panel.id}
      hidden={!active || undefined}
      inert={!active || undefined}
      aria-hidden={!active || undefined}
    >
      <PanelShownContext.Provider value={active}>
        <PanelHeaderSlot.Provider value={active ? frame.store : null}>
          <PanelActionsSlot.Provider value={active ? frame.slot : null}>
            <PluginBoundary plugin={t(panel.title)} pluginId={panelPlugin(panel)?.id} resetKey={panel.id}>
              <Body />
            </PluginBoundary>
          </PanelActionsSlot.Provider>
        </PanelHeaderSlot.Provider>
      </PanelShownContext.Provider>
    </div>
  );
});

const DockShell = memo(function DockShell({
  shown,
  kept,
  tabs,
  covered,
}: {
  shown: PanelDef | undefined;
  kept: readonly PanelDef[];
  tabs: readonly PanelDef[];
  covered: boolean;
}) {
  const window = useWindow();
  const document = window?.document;

  const frame = usePanelFrame();
  const active = !!shown;
  const maximized = useStore((s) => (active ? s.dockMaximized : false));
  const ref = useRef<HTMLElement>(null);
  const floatRef = useFloatSurface<HTMLElement>(active && maximized);
  const setSection = useCallback(
    (el: HTMLElement | null) => {
      ref.current = el;
      floatRef(el);
    },
    [floatRef],
  );
  const title = shown ? t(shown.title) : '';
  const region = useRegion(ref, { label: title, enabled: active && !covered });
  useLayoutEffect(() => {
    if (!active) clearHiddenSubtreeState(ref.current);
  }, [active]);
  useEffect(() => {
    if (!active || covered) return;
    // Escape hides the dock while it lies over the panes, unless an overlay or dialog is open.
    const onKey = (ev: KeyboardEvent) => {
      if (ev.defaultPrevented || ev.key !== 'Escape' || keyContext() === 'dialog') return;
      if (document.querySelector('.context-menu, .picker')) return;
      if (narrowWindow()) useStore.getState().setDock(undefined);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active, covered]);
  const place: PanelPlaceButton[] = shown
    ? [
        {
          id: 'maximize',
          icon: maximized ? Minimize2 : Maximize2,
          label: t('ui.panel.maximize'),
          pressed: maximized,
          onPress: () => useStore.getState().setDockMaximized(!maximized),
        },
        {
          id: 'moveToRight',
          icon: PanelRight,
          label: t('ui.panel.moveToRight'),
          onPress: () => useStore.getState().setPanelPlace(shown.id, 'right'),
        },
      ]
    : [];
  const tabbed = active && tabs.length > 1;
  const tabAttrs = (panelId: string) =>
    tabbed ? { id: `${TAB_IDS}-panel-${panelId}`, labelledBy: `${TAB_IDS}-tab-${panelId}` } : undefined;
  return (
    /* Maximized it lies over the panes: native views give way (data-float). */
    <section
      ref={setSection}
      hidden={!active || undefined}
      inert={!active || covered || undefined}
      aria-hidden={!active || undefined}
      className={active ? 'dock' : 'panel-kept'}
      data-panel={shown ? shown.id : undefined}
      data-float={active && maximized ? '' : undefined}
      aria-label={active ? title : undefined}
      {...(active ? region : undefined)}
    >
      {active && !maximized ? <DockResizer /> : null}
      {shown ? (
        <PanelHead
          panel={shown}
          frame={frame}
          className="dock-head"
          place={place}
          onHide={() => useStore.getState().setDock(undefined)}
          hideCommand="view.toggleDock"
          heading={tabbed ? <DockTabs panels={tabs} shown={shown.id} /> : undefined}
        />
      ) : null}
      {kept.map((p) => {
        const isActive = p.id === shown?.id;
        return <DockBody key={p.id} panel={p} frame={frame} active={isActive} tab={isActive ? tabAttrs(p.id) : undefined} />;
      })}
      {shown && !kept.some((p) => p.id === shown.id) ? (
        <DockBody key={shown.id} panel={shown} frame={frame} active tab={tabAttrs(shown.id)} />
      ) : null}
    </section>
  );
});

/** The tabs of the panels at the bottom, in the dock header's first row: the
 * kit's tab row (the one shown underlined, those that do not fit in a "⋯",
 * the wheel and the arrows stepping through them). A tab is dragged onto the
 * panes as the title would be; its menu is its rail button's. */
function DockTabs({ panels, shown }: { panels: readonly PanelDef[]; shown: string }) {
  const all = usePanels();
  const of = (e: { target: EventTarget }) => {
    const v = (e.target as HTMLElement).closest<HTMLElement>('[role="tab"][data-value]')?.dataset.value;
    return panels.find((p) => p.id === v);
  };
  return (
    <div
      className="dock-tabs"
      onPointerDown={(e) => {
        const p = of(e);
        if (p) dragPanel(e, p);
      }}
      onContextMenu={(e) => openRailMenu(e, all, of(e)?.id)}
    >
      <PanelTabsRow
        items={panels.map((p) => ({ value: p.id, label: t(p.title) }))}
        value={shown}
        onChange={(v) => useStore.getState().setDock(v)}
        label={t('plugins.railBottom')}
        idBase={TAB_IDS}
      />
    </div>
  );
}

/** The dock's top edge: dragging updates --dock-h directly, with no React
 * render, committing the height (or hiding the dock when dragged far down)
 * on pointerup; a double click gives the default height back. */
const DockResizer = memo(function DockResizer() {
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
    const start = ev.clientY;
    const startH = s.dockHeight;
    const dock = s.dock;
    const handle = ev.currentTarget;
    const appEl = handle.closest<HTMLElement>('.app');
    const status = appEl?.querySelector('.statusbar')?.getBoundingClientRect().height ?? 0;
    // A page not laid out (no height) leaves the store's range alone.
    const room = appEl && appEl.clientHeight > 0 ? appEl.clientHeight - status - PANES_MIN : DOCK_HEIGHT.max;
    const most = Math.max(DOCK_HEIGHT.min, Math.min(DOCK_HEIGHT.max, room));
    let moved = false;
    let ended = false;
    let lastApplied = startH;
    let pendingH: number | undefined;
    let raf: number | undefined;
    document.body.classList.add(DragClass.ResizingRow);
    handle.setAttribute('data-dragging', '');
    const rawHeight = (e: PointerEvent) => startH - (e.clientY - start);
    const clamp = (h: number) => Math.round(Math.min(most, Math.max(DOCK_HEIGHT.min, h)));
    const applyVar = (h: number) => {
      if (h === lastApplied) return;
      lastApplied = h;
      appEl?.style.setProperty('--dock-h', `${h}px`);
    };
    const flush = () => {
      raf = undefined;
      if (pendingH !== undefined) {
        const h = pendingH;
        pendingH = undefined;
        applyVar(h);
      }
    };
    const move = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      moved = true;
      const h = clamp(rawHeight(e));
      if (h === lastApplied && pendingH === undefined) return;
      pendingH = h;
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
      pendingH = undefined;
      document.body.classList.remove(DragClass.ResizingRow);
      handle.removeAttribute('data-dragging');
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      window.removeEventListener('blur', abortDrag);
      window.removeEventListener('pagehide', abortDrag);
      if (!moved) return;
      if (!commit || !e) {
        applyVar(startH);
        return;
      }
      if (rawHeight(e) < DOCK_HEIGHT.min - 60) {
        applyVar(startH);
        if (useStore.getState().dock === dock) useStore.getState().setDock(undefined);
        return;
      }
      const nextH = clamp(rawHeight(e));
      applyVar(nextH);
      if (nextH !== startH) useStore.getState().setDockHeight(nextH);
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
    <Tooltip content={t('plugins.dockResize')}>
      <div
        className="dock-resizer"
        role="separator"
        aria-orientation="horizontal"
        aria-label={t('plugins.dockResize')}
        onPointerDown={onPointerDown}
        onDoubleClick={() => useStore.getState().setDockHeight(DOCK_HEIGHT.def)}
      />
    </Tooltip>
  );
});
