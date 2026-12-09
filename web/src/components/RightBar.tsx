// The right sidebar: a rail with a button per panel of the plugins that are
// on (web/src/plugins), and the panel shown. On a wide window the panel
// takes a column of its own and covers no pane; on a narrow one it lies
// over the panes, as the left sidebar does, and a press beside it or
// Escape hides it. Large content (diffs, editors, graphs) opens as panes,
// and a panel itself can be a pane (panelPanes.ts): its rail button or its
// title dragged onto the panes, or Open in Pane.
import { memo, useEffect, useState } from 'react';
import { ArrowDown, ArrowUp, Check, SquareArrowOutUpLeft, X } from 'lucide-react';
import { moveRailId, orderRailItems, PANEL_WIDTH, useStore } from '../state/store';
import { panelPlugin, usePanels } from '../plugins/registry';
import { keyContext, keyHint } from '../keymap';
import { t } from '../i18n';
import type { PanelDef } from '../plugins/api';
import { openMenu, type MenuEntry } from '../contextMenu';
import { PluginBoundary } from './PluginBoundary';
import { openPanelInPane, startPanelDrag } from '../panelPanes';
import { useSwipe } from '../swipe';
import { DragClass } from '../drag';
import { PanelActionsSlot } from '../ui/PanelActions';

/** A press that may become a drag of a panel along the rail or onto the panes. */
function dragPanel(ev: React.PointerEvent, panel: PanelDef, fromRail = false) {
  if (ev.button !== 0) return;
  if (!fromRail && useStore.getState().viewOnly) return;
  startPanelDrag(ev, panel, { fromRail });
}

/** Shows a panel, or hides the right sidebar when it is the one shown. */
export function togglePanel(id: string) {
  const s = useStore.getState();
  s.setPanel(s.panel === id ? undefined : id);
}

export const RightBar = memo(function RightBar() {
  const panels = usePanels();
  const id = useStore((s) => s.panel);
  const railOrder = useStore((s) => s.railOrder);
  const hiddenList = useStore((s) => s.hiddenRailPanels);
  // The tool a swipe under way picked (swipe.ts).
  const picked = useSwipe((s) => (s.target === 'panel' && s.open ? s.ids[s.index] : undefined));
  const ordered = orderRailItems(panels, railOrder);
  const hidden = new Set(hiddenList);
  const visible = ordered.filter((p) => !hidden.has(p.id));
  const shown = panels.find((p) => p.id === id);
  if (!panels.length) return null;

  const openRailMenu = (
    ev: { clientX: number; clientY: number; preventDefault(): void; stopPropagation(): void },
    targetPanelId?: string,
  ) => {
    const s = useStore.getState();
    const curOrdered = orderRailItems(panels, s.railOrder);
    const curHidden = new Set(s.hiddenRailPanels);
    const curVisible = curOrdered.filter((p) => !curHidden.has(p.id));
    const fullIds = curOrdered.map((p) => p.id);
    const visibleIds = curVisible.map((p) => p.id);
    const entries: MenuEntry[] = [];
    if (targetPanelId) {
      const target = curOrdered.find((p) => p.id === targetPanelId);
      const visIdx = visibleIds.indexOf(targetPanelId);
      if (target && visIdx >= 0) {
        entries.push({
          label: t('plugins.railHide', { name: t(target.title) }),
          run: () => s.setRailPanelVisible(target.id, false),
        });
        if (visIdx > 0) {
          entries.push({
            label: t('plugins.railMoveUp'),
            icon: <ArrowUp />,
            run: () => s.setRailOrder(moveRailId(fullIds, visibleIds, target.id, visIdx - 1)),
          });
        }
        if (visIdx < visibleIds.length - 1) {
          entries.push({
            label: t('plugins.railMoveDown'),
            icon: <ArrowDown />,
            run: () => s.setRailOrder(moveRailId(fullIds, visibleIds, target.id, visIdx + 2)),
          });
        }
        entries.push('sep');
      }
    }
    for (const p of curOrdered) {
      const isVisible = !curHidden.has(p.id);
      entries.push({
        label: t(p.title),
        icon: isVisible ? <Check /> : <span className="status-menu-blank" aria-hidden />,
        run: () => s.toggleRailPanel(p.id),
      });
    }
    const anyHidden = curOrdered.some((p) => curHidden.has(p.id));
    const customOrder = curOrdered.some((p, i) => p.id !== panels[i]?.id);
    if (anyHidden || customOrder) {
      entries.push('sep');
      if (anyHidden) {
        entries.push({
          label: t('plugins.railShowAll'),
          run: () => s.showAllRailPanels(),
        });
      }
      if (customOrder) {
        entries.push({
          label: t('plugins.railResetOrder'),
          run: () => s.resetRailOrder(),
        });
      }
    }
    openMenu(ev, entries);
  };

  return (
    <>
      {shown && <Panel panel={shown} />}
      {shown && <div className="panel-backdrop" data-float="" onClick={() => useStore.getState().setPanel(undefined)} />}
      <nav
        className="panel-rail"
        aria-label={t('plugins.rail')}
        onContextMenu={(e) => {
          const hit = (e.target as HTMLElement).closest<HTMLElement>('[data-panel]')?.dataset.panel;
          openRailMenu(e, hit);
        }}
      >
        {visible.map((p) => {
          const Icon = p.icon;
          const key = p.command ? keyHint(p.command) : '';
          const label = t(p.title);
          return (
            <button
              key={p.id}
              className={`rail-button ${p.id === id ? 'active' : ''} ${p.id === picked ? 'swipe-pick' : ''}`}
              title={key ? `${label} (${key})` : label}
              aria-label={label}
              aria-pressed={p.id === id}
              data-panel={p.id}
              onPointerDown={(e) => dragPanel(e, p, true)}
              onClick={() => togglePanel(p.id)}
            >
              <Icon />
            </button>
          );
        })}
      </nav>
    </>
  );
});

const Panel = memo(function Panel({ panel }: { panel: PanelDef }) {
  const Body = panel.component;
  const Actions = panel.actions;
  const pluginId = panelPlugin(panel)?.id;
  const viewOnly = useStore((s) => s.viewOnly);
  // Where the body's own actions go (PanelActions): the header's slot.
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  useEffect(() => {
    // Escape hides the panel while it lies over the panes, unless an overlay or dialog is open.
    const onKey = (ev: KeyboardEvent) => {
      if (ev.defaultPrevented || ev.key !== 'Escape' || keyContext() === 'dialog') return;
      if (document.querySelector('.context-menu, .picker')) return;
      if (window.matchMedia('(max-width: 760px)').matches) useStore.getState().setPanel(undefined);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return (
    <aside className="panel" data-panel={panel.id} aria-label={t(panel.title)}>
      <PanelResizer />
      <div className="panel-head">
        {/* The title and the panel's actions: one line while they fit, the
            actions below the title when they do not. */}
        <div className="panel-head-main">
          <span className="panel-title ellipsis" title={t('plugins.dragPanel')} onPointerDown={(e) => dragPanel(e, panel)}>
            {t(panel.title)}
          </span>
          <span className="panel-actions">
            {Actions && (
              <PluginBoundary plugin={t(panel.title)} pluginId={pluginId} compact resetKey={panel.id}>
                <Actions />
              </PluginBoundary>
            )}
            <span className="panel-actions-slot" ref={setSlot} />
          </span>
        </div>
        <span className="panel-head-end">
          {!viewOnly && (
            <button
              className="icon"
              title={t('plugins.openInPane')}
              aria-label={t('plugins.openInPane')}
              onClick={() => void openPanelInPane(panel)}
            >
              <SquareArrowOutUpLeft />
            </button>
          )}
          <button
            className="icon"
            title={t('plugins.hidePanel')}
            aria-label={t('plugins.hidePanel')}
            onClick={() => useStore.getState().setPanel(undefined)}
          >
            <X />
          </button>
        </span>
      </div>
      <div className="panel-body">
        <PanelActionsSlot.Provider value={slot}>
          <PluginBoundary plugin={t(panel.title)} pluginId={pluginId} resetKey={panel.id}>
            <Body />
          </PluginBoundary>
        </PanelActionsSlot.Provider>
      </div>
    </aside>
  );
});

/** The panel's left edge: dragging updates --panel-w / --panel-px directly
 * with zero React renders, committing width (or hiding when dragged far right)
 * on pointerup; a double click gives the default width back. */
const PanelResizer = memo(function PanelResizer() {
  const onPointerDown = (ev: React.PointerEvent<HTMLDivElement>) => {
    if (ev.button !== 0) return;
    ev.preventDefault();
    const s = useStore.getState();
    const start = ev.clientX;
    const startW = s.panelWidth;
    const panel = s.panel;
    const appEl = ev.currentTarget.closest<HTMLElement>('.app');
    let moved = false;
    document.body.classList.add(DragClass.Resizing);
    const rawWidth = (e: PointerEvent) => startW - (e.clientX - start);
    const clamp = (w: number) => Math.round(Math.min(PANEL_WIDTH.max, Math.max(PANEL_WIDTH.min, w)));
    const applyVar = (w: number) => {
      if (!appEl) return;
      appEl.style.setProperty('--panel-w', `${w}px`);
      appEl.style.setProperty('--panel-px', `${w}px`);
    };
    const move = (e: PointerEvent) => {
      moved = true;
      applyVar(clamp(rawWidth(e)));
    };
    const finish = (e: PointerEvent, commit: boolean) => {
      document.body.classList.remove(DragClass.Resizing);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      if (!moved) return;
      if (!commit) {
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
    const up = (e: PointerEvent) => finish(e, true);
    const cancel = (e: PointerEvent) => finish(e, false);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
  };
  return (
    <div
      className="panel-resizer"
      role="separator"
      aria-orientation="vertical"
      title={t('sidebar.resize')}
      onPointerDown={onPointerDown}
      onDoubleClick={() => useStore.getState().setPanelWidth(PANEL_WIDTH.def)}
    />
  );
});
