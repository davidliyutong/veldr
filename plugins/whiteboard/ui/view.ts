// Layout leaf contract for the whiteboard plugin: the layout document stores
// `boardId` ONLY (never board content, title, or workspace bindings).
import * as L from '@host/layout';

export const WHITEBOARD_PLUGIN = 'whiteboard';
export const WHITEBOARD_VIEW = 'board';
/** Opens a new whiteboard tab on its landing (backend/kernel/config/keybindings/commands.ts). */
export const WHITEBOARD_OPEN_COMMAND = 'whiteboard.open';
/** The right sidebar's panel of every board. */
export const WHITEBOARD_PANEL = 'whiteboard';
/** Shows the panel (backend/kernel/config/keybindings/commands.ts). */
export const WHITEBOARD_PANEL_COMMAND = 'view.panel.whiteboard';

/** Extracts boardId from a whiteboard plugin view leaf, or "" when absent. */
export function boardIdOf(view: L.PluginView): string {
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

/**
 * Binds an empty whiteboard pane (the landing, `boardId === ''`) to a board.
 * Once bound, a whiteboard pane stays on that board until closed; any pane that
 * already has a `boardId`, any non-whiteboard pane, missing pane, or empty
 * target `boardId` returns `layout` unchanged.
 */
export function bindWhiteboardPane(layout: L.Layout, pane: string, boardId: string): L.Layout {
  if (!boardId.trim()) return layout;
  const leaf = L.findLeaf(layout, pane);
  if (
    !leaf ||
    !L.isPluginLeaf(leaf) ||
    leaf.view.plugin !== WHITEBOARD_PLUGIN ||
    leaf.view.kind !== WHITEBOARD_VIEW ||
    boardIdOf(leaf.view) !== ''
  ) {
    return layout;
  }
  return L.setViewFields(layout, pane, whiteboardViewFields(boardId));
}
