// The panels placed at the left (PanelPlace 'left', which a panel opts into
// with PanelDef.places): a section each at the bottom of the left sidebar,
// under the machines, in the rail's order. Unlike the right sidebar and the
// dock, which show one panel at a time, the sections stay together, each
// folded to its header or open, the open ones sharing the room: what is put
// here is small and looked at beside the machines (Web Apps). A section is
// the panel's header, its title a toggle that folds it (kept in this
// browser), and its body, which folded stays mounted, hidden, so that the
// header keeps the body's actions ("+", "⋯"). The header's menu is the
// panel's own ("⋯"), then where it may go (placeEntries); its title dragged
// moves it among the places it may be in, or onto the panes, when it may be
// elsewhere.
import { memo, type MouseEvent } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { openMenu, type MenuEntry } from '@workspace/ui/contextMenu';
import { panelPlacement, useStore } from '../state/store';
import { usePanels } from '../plugin-host/registry';
import type { PanelDef } from '../plugin-host/api';
import { t } from '../i18n';
import { dragPanel, PanelBody, PanelHead, placeEntries, railGroups, usePanelFrame } from './RightBar';

export const SidebarPanels = memo(function SidebarPanels() {
  const panels = usePanels();
  const railOrder = useStore((s) => s.railOrder);
  const hiddenRailPanels = useStore((s) => s.hiddenRailPanels);
  const panelPlaces = useStore((s) => s.panelPlaces);
  const { left } = railGroups(panels, { railOrder, hiddenRailPanels, panelPlaces });
  if (!left.length) return null;
  return (
    <div className="sidebar-panels">
      {left.map((p) => (
        <SidebarPanel key={p.id} panel={p} panels={panels} />
      ))}
    </div>
  );
});

const SidebarPanel = memo(function SidebarPanel({ panel, panels }: { panel: PanelDef; panels: readonly PanelDef[] }) {
  const folded = useStore((s) => s.foldedPanels.includes(panel.id));
  const frame = usePanelFrame();
  const title = t(panel.title);
  const movable = panelPlacement(panel.id).allowed.length > 1;
  // Read when opened: the section, the body's parent, must not follow what
  // the body says of its header (that would render the body again).
  const menu = (e: MouseEvent) => {
    const mine = frame.store.get().menu?.() ?? [];
    const places = placeEntries(panels, panel.id);
    const entries: MenuEntry[] = mine.length && places.length ? [...mine, 'sep', ...places] : [...mine, ...places];
    if (entries.length) openMenu(e, entries);
  };
  return (
    <section className="sidebar-panel" data-panel-section={panel.id} data-folded={folded ? '' : undefined} aria-label={title}>
      <div onContextMenu={menu}>
        <PanelHead
          panel={panel}
          frame={frame}
          className="sidebar-panel-head"
          section
          heading={
            <button
              type="button"
              className="sidebar-panel-toggle"
              aria-expanded={!folded}
              onPointerDown={movable ? (e) => dragPanel(e, panel, true) : undefined}
              onClick={() => useStore.getState().setPanelFolded(panel.id, !folded)}
            >
              <span className="caret">{folded ? <ChevronRight aria-hidden /> : <ChevronDown aria-hidden />}</span>
              <span className="ui-panel-header-title">{title}</span>
            </button>
          }
        />
      </div>
      <PanelBody panel={panel} frame={frame} className="sidebar-panel-body" hidden={folded} />
    </section>
  );
});
