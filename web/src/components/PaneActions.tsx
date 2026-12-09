import { Columns2, CornerDownLeft, Ellipsis, Maximize2, Minimize2, PanelRight, Rows2, X } from 'lucide-react';
import { dockCurrentTab, isDetachedWindow } from '../detachedWindow';
import { useStore } from '../state/store';
import * as L from '../term/layout';
import { actions } from '../actions';
import { withKey } from '../keymap';
import { openMenu } from '../contextMenu';
import { paneMenu } from '../menus';
import { t } from '../i18n';
import { moveToSidebar, panelOfView } from '../panelPanes';

/** A pane's own commands: move panel back to sidebar, split, zoom, the
 * pane's menu and close. Plugin-specific buttons live in TerminalHeaderActions
 * or PaneViewDef.header. A header too narrow for them all hides the less
 * important ones (styles/workspace.css) and shows the menu's button, which has
 * them; close always stays. A press leaves the keyboard where it is. */
export function PaneActions({ m, pane, leaf, zoomed }: { m: string; pane: string; leaf: L.Leaf; zoomed?: boolean }) {
  const viewOnly = useStore((s) => s.viewOnly);
  const detached = isDetachedWindow();
  return (
    <span className="pane-actions" onMouseDown={(e) => (e.target as HTMLElement).closest('button') && e.preventDefault()}>
      {detached && (
        <button title={t('window.returnToMain')} aria-label={t('window.returnToMain')} onClick={() => dockCurrentTab()}>
          <CornerDownLeft />
        </button>
      )}
      {!viewOnly && (
        <>
          {L.isPluginLeaf(leaf) && panelOfView(leaf.view) && (
            <button
              className="split"
              title={t('plugins.moveToSidebar')}
              aria-label={t('plugins.moveToSidebar')}
              onClick={() => void moveToSidebar(m, pane, leaf.view)}
            >
              <PanelRight />
            </button>
          )}
          <button
            className="split"
            title={withKey(t('command.pane.splitRight'), 'pane.splitRight')}
            aria-label={t('command.pane.splitRight')}
            onClick={() => void actions.split(m, pane, 'right')}
          >
            <Columns2 />
          </button>
          <button
            className="split"
            title={withKey(t('command.pane.splitDown'), 'pane.splitDown')}
            aria-label={t('command.pane.splitDown')}
            onClick={() => void actions.split(m, pane, 'down')}
          >
            <Rows2 />
          </button>
          <button
            className="zoom"
            title={withKey(t(zoomed ? 'menu.restorePane' : 'command.pane.zoom'), 'pane.zoom')}
            aria-label={t(zoomed ? 'menu.restorePane' : 'command.pane.zoom')}
            onClick={() => actions.zoom(m, pane)}
          >
            {zoomed ? <Minimize2 /> : <Maximize2 />}
          </button>
          <button
            className="more"
            title={t('pane.more')}
            aria-label={t('pane.more')}
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              openMenu({ clientX: r.left, clientY: r.bottom, preventDefault: () => {}, stopPropagation: () => {} }, paneMenu(m, pane));
            }}
          >
            <Ellipsis />
          </button>
          <button
            className="danger"
            title={withKey(t('command.pane.close'), 'pane.close')}
            aria-label={t('command.pane.close')}
            onClick={() => void actions.closePane(m, pane)}
          >
            <X />
          </button>
        </>
      )}
    </span>
  );
}
