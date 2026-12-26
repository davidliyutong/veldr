import { Columns2, CornerDownLeft, Maximize2, Minimize2, PanelRight, Rows2, X } from 'lucide-react';
import { dockCurrentTab, detachedRecordForPane, portalTabs } from '../workbench/detachedWindow';
import * as L from '../core/layout';
import { terms } from '../state/terms';
import { actions } from '../actions';
import { paneMenu } from '../commands/menus';
import { t } from '../i18n';
import { moveToSidebar, panelOfView } from '../workbench/panelPanes';
import { ActionBar, type ActionBarItem } from '@workspace/ui/ActionBar';
import { IconButton } from '@workspace/ui/IconButton';

/** How long a pane's own buttons stay as its header narrows, against the
 * content actions before them (a plugin's, 0 unless it says): Return to
 * the Main Window and Move to Sidebar longest, then Maximize, then the
 * splits. Folded, the pane's menu ("⋯") has them all already. */
const PRIORITY = { split: 20, zoom: 30, place: 40 };

/** A pane's header's buttons, one line that never wraps (the kit's
 * ActionBar): the content actions (a terminal's plugins' buttons, each with
 * its priority), then the pane's own (back to the main window, Move to
 * Sidebar, split, maximize), its menu ("⋯", with every command of the pane
 * and what folded) and Close, which always stays. What does not fit folds
 * into the menu, the lowest priority first. The header is the Tab stop
 * (PaneHeader): the buttons take tabIndex -1, and a press leaves the
 * keyboard where it is. */
export function PaneActions({
  m,
  pane,
  leaf,
  zoomed,
  content = [],
}: {
  m: string;
  pane: string;
  leaf: L.Leaf;
  zoomed?: boolean;
  /** The content's actions, before the pane's own. */
  content?: readonly ActionBarItem[];
}) {
  const items: ActionBarItem[] = [...content, ...paneOwnActions(m, pane, leaf, { zoomed })];
  return (
    <ActionBar
      className="pane-actions"
      label={t('pane.actions')}
      items={items}
      roving={false}
      more={() => paneMenu(m, pane)}
      moreLabel={t('pane.more')}
      end={
        <IconButton
          icon={X}
          label={t('command.pane.close')}
          command="pane.close"
          danger
          tabIndex={-1}
          data-pane-close=""
          onPress={() => {
            const layout = terms.presented(m);
            const live = layout && L.findLeaf(layout, pane);
            if (L.samePane(leaf, live)) void actions.closePane(m, pane);
          }}
        />
      }
    />
  );
}

/** A pane's own items of its header's toolbar, after its content's: back to
 * the main window (a detached window's), Move to Sidebar (a panel's pane,
 * unless the header has its own button for it: `placed`), the splits and
 * Maximize (Restore while maximized). A panel shown as a pane gives them to
 * its panel's header, which is the pane's (plugins/panelHeader.tsx). */
export function paneOwnActions(m: string, pane: string, leaf: L.Leaf, o: { zoomed?: boolean; placed?: boolean }): ActionBarItem[] {
  if (L.isHeld(pane)) return [];
  const { zoomed } = o;
  const detached = detachedRecordForPane(m, pane);
  const items: ActionBarItem[] = [];
  if (detached) {
    items.push({
      id: 'pane.returnToMain',
      label: t('window.returnToMain'),
      icon: CornerDownLeft,
      priority: PRIORITY.place,
      inMenu: true,
      onPress: () => dockCurrentTab(portalTabs().find((p) => p.winId === detached.winId)?.target),
    });
  }
  const panel = L.isPluginLeaf(leaf) && !o.placed ? panelOfView(leaf.view) : undefined;
  if (panel && L.isPluginLeaf(leaf)) {
    const view = leaf.view;
    items.push({
      id: 'pane.moveToSidebar',
      label: t('plugins.moveToSidebar'),
      icon: PanelRight,
      priority: PRIORITY.place,
      inMenu: true,
      onPress: () => void moveToSidebar(m, pane, view),
    });
  }
  items.push(
    {
      id: 'pane.splitRight',
      label: t('command.pane.splitRight'),
      icon: Columns2,
      command: 'pane.splitRight',
      priority: PRIORITY.split,
      inMenu: true,
      onPress: () => void actions.split(m, pane, 'right'),
    },
    {
      id: 'pane.splitDown',
      label: t('command.pane.splitDown'),
      icon: Rows2,
      command: 'pane.splitDown',
      priority: PRIORITY.split,
      inMenu: true,
      onPress: () => void actions.split(m, pane, 'down'),
    },
    {
      id: 'pane.zoom',
      label: t(zoomed ? 'menu.restorePane' : 'command.pane.zoom'),
      icon: zoomed ? Minimize2 : Maximize2,
      command: 'pane.zoom',
      priority: PRIORITY.zoom,
      inMenu: true,
      onPress: () => actions.zoom(m, pane),
    },
  );
  return items;
}
