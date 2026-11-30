// Layout leaf contract for the whiteboard plugin: the layout document stores
// `boardId` ONLY (never board content, title, or workspace bindings).
import type { PluginView } from '../../term/layout';

export const WHITEBOARD_PLUGIN = 'whiteboard';
export const WHITEBOARD_VIEW = 'board';

/** Extracts boardId from a whiteboard plugin view leaf, or "" when absent. */
export function boardIdOf(view: PluginView): string {
  return typeof view.boardId === 'string' ? view.boardId : '';
}

/** Builds the minimal layout leaf fields for a whiteboard tab: `boardId` only. */
export function whiteboardViewFields(boardId: string): { plugin: 'whiteboard'; kind: 'board'; boardId: string } {
  return {
    plugin: WHITEBOARD_PLUGIN,
    kind: WHITEBOARD_VIEW,
    boardId,
  };
}
