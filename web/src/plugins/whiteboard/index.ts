// Whiteboard plugin (PLAN.md §11.3): Excalidraw tab backed by hub SQLite
// storage with local bundled fonts, debounced autosave, version conflict
// detection, light/dark theme sync, and multi-workspace bindings; a new tab
// starts on a landing (a new board or a recent one), and a right sidebar
// panel lists, opens, renames and deletes every board of the hub.
import { createElement } from 'react';
import { PenTool, Pencil } from 'lucide-react';
import { actions } from '../../actions';
import { t } from '../../i18n';
import { useStore } from '../../state/store';
import { NewTabGroup, type PluginDef } from '../api';
import { startRename, WhiteboardHeader } from './Header';
import { applyWhiteboardMessage, boardTitleOf, openWhiteboardLanding, useWhiteboards } from './state';
import { boardIdOf, WHITEBOARD_OPEN_COMMAND, WHITEBOARD_PANEL, WHITEBOARD_PANEL_COMMAND, WHITEBOARD_PLUGIN, WHITEBOARD_VIEW } from './view';
import { WhiteboardPane } from './WhiteboardPane';
import { WhiteboardsPanel } from './WhiteboardsPanel';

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
      // The title, renamed in place, and the board's save state.
      header: WhiteboardHeader,
      startRename,
      menu(m, v) {
        const id = boardIdOf(v);
        const s = useWhiteboards.getState();
        if (!id || !s.boards[id] || s.deleted[id] || useStore.getState().viewOnly) return [];
        return [{ label: t('whiteboard.panel.rename'), icon: createElement(Pencil), hint: 'F2', run: () => startRename(m, v) }];
      },
      component: WhiteboardPane,
      keepMounted: (v) => (boardIdOf(v) ? 'document' : undefined),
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
