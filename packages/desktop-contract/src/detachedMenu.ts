/** Commands handled directly by a detached tab window (tab.close closes the
 * detached window itself; app-level Settings / Shortcuts route to the main
 * window from the native application menu). */
export const DETACHED_COMMANDS: ReadonlySet<string> = new Set([
  'pane.splitRight',
  'pane.splitDown',
  'pane.zoom',
  'pane.close',
  'pane.leave',
  'pane.focusLeft',
  'pane.focusRight',
  'pane.focusUp',
  'pane.focusDown',
  'pane.focusNext',
  'pane.focusPrevious',
  'find.open',
  'find.next',
  'find.previous',
  'view.zoomIn',
  'view.zoomOut',
  'view.zoomReset',
  'app.commandPalette',
  'app.undoHistory',
]);
