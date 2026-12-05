// Whiteboard plugin (PLAN.md §11.3): Excalidraw tab backed by hub SQLite
// storage with local bundled fonts, debounced autosave, version conflict
// detection, light/dark theme sync, and multi-workspace bindings; a new tab
// starts on a landing (a new board or a recent one), and a right sidebar
// panel lists, opens, renames and deletes every board of the hub.
import { PenTool } from 'lucide-react';
import { actions } from '../../actions';
import { t } from '../../i18n';
import { useStore } from '../../state/store';
import { NewTabGroup, type PluginDef } from '../api';
import { applyWhiteboardMessage, boardTitleOf, openWhiteboardLanding, useWhiteboards } from './state';
import { boardIdOf, WHITEBOARD_OPEN_COMMAND, WHITEBOARD_PANEL, WHITEBOARD_PANEL_COMMAND, WHITEBOARD_PLUGIN, WHITEBOARD_VIEW } from './view';
import { WhiteboardPane } from './WhiteboardPane';
import { WhiteboardsActions, WhiteboardsPanel } from './WhiteboardsPanel';

export const whiteboardPlugin: PluginDef = {
  id: WHITEBOARD_PLUGIN,
  title: 'whiteboard.title',
  description: 'whiteboard.description',
  icon: PenTool,
  panels: [
    {
      id: WHITEBOARD_PANEL,
      title: 'whiteboard.panel.title',
      icon: PenTool,
      command: WHITEBOARD_PANEL_COMMAND,
      component: WhiteboardsPanel,
      actions: WhiteboardsActions,
    },
  ],
  paneViews: {
    [WHITEBOARD_VIEW]: {
      icon: PenTool,
      title: (_m, v) => boardTitleOf(boardIdOf(v)),
      // The title is the board's: the tabs follow a rename.
      subscribe: (fn) =>
        useWhiteboards.subscribe((s, prev) => {
          if (s.boards !== prev.boards) fn();
        }),
      useGone(_m, v) {
        const id = boardIdOf(v);
        const gone = useWhiteboards((s) => !!id && !!s.deleted[id]);
        return gone ? t('whiteboard.deleted') : undefined;
      },
      component: WhiteboardPane,
    },
  },
  commands: {
    [WHITEBOARD_OPEN_COMMAND]: {
      enabled: () => !useStore.getState().viewOnly && !!actions.focusedContext(),
      run() {
        const m = actions.focusedContext()?.m;
        if (m) void openWhiteboardLanding(m);
      },
    },
  },
  newTabItems: () => [
    {
      id: WHITEBOARD_PLUGIN,
      title: 'whiteboard.newTab',
      icon: PenTool,
      group: NewTabGroup.Notes,
      run: (m) => void openWhiteboardLanding(m),
    },
  ],
  onMessage: (_m, data) => applyWhiteboardMessage(data),
};
