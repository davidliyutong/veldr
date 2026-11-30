// Whiteboard plugin (PLAN.md §11.3): Excalidraw tab backed by hub SQLite
// storage with local bundled fonts, debounced autosave, version conflict
// detection, light/dark theme sync, and multi-workspace bindings.
import { PenTool } from 'lucide-react';
import { actions, current } from '../../actions';
import { t } from '../../i18n';
import { useStore } from '../../state/store';
import type { PluginDef } from '../api';
import { applyWhiteboardMessage, boardTitleOf, openNewWhiteboard, useWhiteboards } from './state';
import { boardIdOf, WHITEBOARD_PLUGIN, WHITEBOARD_VIEW } from './view';
import { WhiteboardPane } from './WhiteboardPane';

export const whiteboardPlugin: PluginDef = {
  id: WHITEBOARD_PLUGIN,
  title: 'whiteboard.title',
  description: 'whiteboard.description',
  icon: PenTool,
  paneViews: {
    [WHITEBOARD_VIEW]: {
      icon: PenTool,
      title: (_m, v) => boardTitleOf(boardIdOf(v)),
      useGone(_m, v) {
        const id = boardIdOf(v);
        const gone = useWhiteboards((s) => !!id && !!s.deleted[id]);
        return gone ? t('whiteboard.deleted') : undefined;
      },
      component: WhiteboardPane,
    },
  },
  commands: {
    'whiteboard.open': {
      enabled: () => !useStore.getState().viewOnly && !!actions.focusedContext(),
      run() {
        const c = current();
        const m = c?.m ?? actions.focusedContext()?.m;
        if (m) void openNewWhiteboard(m, c?.ws?.id);
      },
    },
  },
  newTabItems: () => [
    {
      id: WHITEBOARD_PLUGIN,
      title: 'whiteboard.newTab',
      icon: PenTool,
      run: (m, ws) => void openNewWhiteboard(m, ws),
    },
  ],
  onMessage: (_m, data) => applyWhiteboardMessage(data),
};
