// Core commands permitted inside a detached standalone tab window (shortcuts,
// native menu dispatch, and command palette). Kept as a pure leaf so
// plugins/registry.ts can query it without pulling detachedWindow.ts, host/,
// or state/terms.ts. Plugin commands opt in via `CommandDef.detached`.

import { PREVIEW_CYCLE_COMMAND } from './components/terminalPreview/cycle';

export const DETACHED_CORE_COMMANDS: ReadonlySet<string> = new Set([
  'pane.splitRight',
  'pane.splitDown',
  'pane.zoom',
  'pane.close',
  'pane.leave',
  'pane.actions',
  'pane.rename',
  'pane.focusLeft',
  'pane.focusRight',
  'pane.focusUp',
  'pane.focusDown',
  'pane.focusNext',
  'pane.focusPrevious',
  'tab.close',
  'find.open',
  'find.next',
  'find.previous',
  // The focused terminal's agent preview curtain, which detached windows draw too.
  PREVIEW_CYCLE_COMMAND,
  'view.zoomIn',
  'view.zoomOut',
  'view.zoomReset',
  'app.commandPalette',
  // Each window has its own undo history and its own controls to hint.
  'app.undo',
  'app.undoHistory',
  'app.keyHints',
]);
