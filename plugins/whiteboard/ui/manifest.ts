// Lightweight static manifest for the Whiteboard plugin: shared by the lazy
// shell in plugins/index.ts and the full plugin in index.ts so real board
// titles, live rename subscriptions, and keepMounted work before Excalidraw loads.
import { PenTool } from 'lucide-react';
import { useAccess } from '@host/access';
import { useTerms } from '@host/terminals';
import { pluginViews } from '@host/layout';
import { onReconnect } from '@host/reconnect';
import { actions } from '@host/workspace';
import { NewTabGroup } from '@host/contributions';
import type { LazyPluginStub } from '@host/manifest';
import { retainBoardSummaries, loadWhiteboards, applyWhiteboardMessage, boardTitleOf, useWhiteboards } from './state';
import { boardIdOf, WHITEBOARD_OPEN_COMMAND, WHITEBOARD_PANEL, WHITEBOARD_PANEL_COMMAND, WHITEBOARD_PLUGIN, WHITEBOARD_VIEW } from './view';

export const whiteboardManifest = {
  id: WHITEBOARD_PLUGIN,
  title: 'whiteboard.title',
  description: 'whiteboard.description',
  icon: PenTool,
  panels: [{ id: WHITEBOARD_PANEL, title: 'whiteboard.panel.title', icon: PenTool, command: WHITEBOARD_PANEL_COMMAND }],
  paneViews: {
    [WHITEBOARD_VIEW]: {
      icon: PenTool,
      title: (_m, v) => boardTitleOf(boardIdOf(v)),
      // The title is the board's: the tabs follow a rename even before Excalidraw loads.
      subscribe: (fn) => {
        const release = retainBoardSummaries();
        let wanted = false;
        const check = () => {
          wanted = Object.values(useTerms.getState().machines).some(({ layout }) =>
            layout?.workspaces.some((ws) => pluginViews(ws, WHITEBOARD_PLUGIN, WHITEBOARD_VIEW).some(({ view }) => boardIdOf(view))),
          );
          const state = useWhiteboards.getState();
          if (wanted && !state.loaded && !state.loading && !state.listError) void loadWhiteboards().catch(() => {});
        };
        const off = useWhiteboards.subscribe((s, prev) => {
          if (s.boards !== prev.boards) fn();
        });
        const layouts = useTerms.subscribe((s, prev) => {
          if (
            Object.entries(s.machines).some(([m, v]) => v.layout !== prev.machines[m]?.layout) ||
            Object.keys(s.machines).length !== Object.keys(prev.machines).length
          )
            check();
        });
        const access = useAccess.subscribe(check);
        const reconnect = onReconnect(() => {
          if (wanted && !useWhiteboards.getState().loaded) void loadWhiteboards().catch(() => {});
        });
        check();
        return () => {
          access();
          layouts();
          off();
          reconnect();
          release();
        };
      },
      keepMounted: (v) => (boardIdOf(v) ? ('document' as const) : undefined),
    },
  },
  commands: {
    [WHITEBOARD_OPEN_COMMAND]: { enabled: () => !!actions.focusedContext() },
  },
  newTabItems: [{ id: WHITEBOARD_PLUGIN, title: 'whiteboard.newTab', icon: PenTool, group: NewTabGroup.Notes }],
  onMessage: (_m, data) => applyWhiteboardMessage(data),
} as const satisfies LazyPluginStub;
