// Lightweight static manifest for the Whiteboard plugin: shared by the lazy
// shell in plugins/index.ts and the full plugin in index.ts so real board
// titles, live rename subscriptions, and keepMounted work before Excalidraw loads.
import { PenTool } from 'lucide-react';
import { actions } from '../../actions';
import { useStore } from '../../state/store';
import { NewTabGroup } from '../api';
import type { LazyPluginStub } from '../lazy';
import { applyWhiteboardMessage, boardTitleOf, useWhiteboards } from './state';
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
      subscribe: (fn) =>
        useWhiteboards.subscribe((s, prev) => {
          if (s.boards !== prev.boards) fn();
        }),
      keepMounted: (v) => (boardIdOf(v) ? ('document' as const) : undefined),
    },
  },
  commands: {
    [WHITEBOARD_OPEN_COMMAND]: { enabled: () => !useStore.getState().viewOnly && !!actions.focusedContext() },
  },
  newTabItems: [{ id: WHITEBOARD_PLUGIN, title: 'whiteboard.newTab', icon: PenTool, group: NewTabGroup.Notes }],
  onMessage: (_m, data) => applyWhiteboardMessage(data),
} as const satisfies LazyPluginStub;
