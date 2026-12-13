// Layout leaf contract for the whiteboard plugin: the layout document stores
// `boardId` ONLY (never board content, title, or workspace bindings).
import type { PluginView } from '../../workbench/layout';

export const WHITEBOARD_PLUGIN = 'whiteboard';
export const WHITEBOARD_VIEW = 'board';
/** Opens a new whiteboard tab on its landing (backend/kernel/config/keybindings/commands.ts). */
export const WHITEBOARD_OPEN_COMMAND = 'whiteboard.open';
/** The right sidebar's panel of every board. */
export const WHITEBOARD_PANEL = 'whiteboard';
/** Shows the panel (backend/kernel/config/keybindings/commands.ts). */
export const WHITEBOARD_PANEL_COMMAND = 'view.panel.whiteboard';

/** Extracts boardId from a whiteboard plugin view leaf, or "" when absent. */
export function boardIdOf(view: PluginView): string {
  return typeof view.boardId === 'string' ? view.boardId : '';
}

/** Builds the minimal layout leaf fields for a whiteboard tab: `boardId` only. */
export function whiteboardViewFields(boardId: string): { plugin: typeof WHITEBOARD_PLUGIN; kind: typeof WHITEBOARD_VIEW; boardId: string } {
  return {
    plugin: WHITEBOARD_PLUGIN,
    kind: WHITEBOARD_VIEW,
    boardId,
  };
}
