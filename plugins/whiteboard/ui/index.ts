// Whiteboard plugin: Excalidraw tabs of boards the hub holds and stores in
// its SQLite database, drawn live in every window that shows them with one
// window drawing at a time (board.ts), with local bundled fonts, light/dark
// theme sync and multi-workspace bindings; a new tab starts on a landing (a
// new board or a recent one), and a right sidebar panel lists, opens,
// renames and deletes every board of the hub.
import { createElement } from 'react';
import { Pencil } from 'lucide-react';
import { t } from '@host/i18n';
import { canEditBoards } from './access';
import type { PluginDef } from '@host/contributions';
import { manifestBase } from '@host/manifest';
import { startRename, WhiteboardHeader } from './Header';
import { whiteboardManifest } from './manifest';
import { retainBoardSummaries, openWhiteboardLanding, useWhiteboards } from './state';
import { dropBoards } from './board';
import { boardIdOf, WHITEBOARD_OPEN_COMMAND, WHITEBOARD_VIEW } from './view';
import { WhiteboardPane } from './paneBody';
import { retainingPlugin, updatePanelCommand, updatePaneBody } from '@host/registry';
import { openBoard, WhiteboardsPanel } from './panelCommand';

export let whiteboardPlugin: PluginDef = {
  ...manifestBase(whiteboardManifest),
  activate(ctx) {
    ctx.onDeactivate(retainBoardSummaries());
    ctx.onDeactivate(() => {
      if (!retainingPlugin('whiteboard')) dropBoards();
    });
  },
  panels: [{ ...whiteboardManifest.panels[0], component: WhiteboardsPanel }],
  paneViews: {
    [WHITEBOARD_VIEW]: {
      ...whiteboardManifest.paneViews[WHITEBOARD_VIEW],
      useGone(_m, v) {
        const id = boardIdOf(v);
        const gone = useWhiteboards((s) => !!id && !!s.deleted[id]);
        return gone ? t('whiteboard.deleted') : undefined;
      },
      // The title, renamed in place, and who draws.
      header: WhiteboardHeader,
      startRename,
      menu(m, v) {
        const id = boardIdOf(v);
        const s = useWhiteboards.getState();
        if (!id || !s.boards[id] || s.deleted[id] || !canEditBoards()) return [];
        return [{ label: t('whiteboard.panel.rename'), icon: createElement(Pencil), hint: 'F2', run: () => startRename(m, v) }];
      },
      component: WhiteboardPane,
    },
  },
  commands: {
    [WHITEBOARD_OPEN_COMMAND]: {
      ...whiteboardManifest.commands[WHITEBOARD_OPEN_COMMAND],
      run: openBoard,
    },
  },
  newTabItems: () => [{ ...whiteboardManifest.newTabItems[0], run: (m) => void openWhiteboardLanding(m) }],
};

// A pane edit replaces its body. The surrounding plugin still owns
// document metadata, commands and subscriptions.
if (import.meta.hot) {
  import.meta.hot.accept('./paneBody', (next) => {
    updatePaneBody(whiteboardPlugin, WHITEBOARD_VIEW, next?.WhiteboardPane, (owner) => {
      whiteboardPlugin = owner;
    });
  });
  import.meta.hot.accept('./panelCommand', (next) => {
    if (!next) return;
    whiteboardPlugin = updatePanelCommand(
      whiteboardPlugin,
      whiteboardManifest.panels[0].id,
      next.WhiteboardsPanel,
      WHITEBOARD_OPEN_COMMAND,
      next.openBoard,
      (restored) => {
        whiteboardPlugin = restored;
      },
    );
  });
}
