// Whiteboard plugin (PLAN.md §11.3): Excalidraw tab backed by hub SQLite
// storage with local bundled fonts, debounced autosave, version conflict
// detection, light/dark theme sync, and multi-workspace bindings; a new tab
// starts on a landing (a new board or a recent one), and a right sidebar
// panel lists, opens, renames and deletes every board of the hub.
import { createElement } from 'react';
import { Pencil } from 'lucide-react';
import { actions } from '../../actions';
import { t } from '../../i18n';
import { useStore } from '../../state/store';
import type { PluginDef } from '../api';
import { manifestBase } from '../lazy';
import { startRename, WhiteboardHeader } from './Header';
import { whiteboardManifest } from './manifest';
import { openWhiteboardLanding, useWhiteboards } from './state';
import { boardIdOf, WHITEBOARD_OPEN_COMMAND, WHITEBOARD_VIEW } from './view';
import { WhiteboardPane } from './WhiteboardPane';
import { WhiteboardsPanel } from './WhiteboardsPanel';

export const whiteboardPlugin: PluginDef = {
  ...manifestBase(whiteboardManifest),
  panels: [{ ...whiteboardManifest.panels[0], component: WhiteboardsPanel }],
  paneViews: {
    [WHITEBOARD_VIEW]: {
      ...whiteboardManifest.paneViews[WHITEBOARD_VIEW],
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
    },
  },
  commands: {
    [WHITEBOARD_OPEN_COMMAND]: {
      ...whiteboardManifest.commands[WHITEBOARD_OPEN_COMMAND],
      run() {
        const m = actions.focusedContext()?.m;
        if (m) void openWhiteboardLanding(m);
      },
    },
  },
  newTabItems: () => [{ ...whiteboardManifest.newTabItems[0], run: (m) => void openWhiteboardLanding(m) }],
};
