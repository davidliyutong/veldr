// Core commands permitted inside a detached standalone tab window (shortcuts,
// native menu dispatch, and command palette). Kept as a pure leaf so
// plugins/registry.ts can query it without pulling detachedWindow.ts, host/,
// or state/terms.ts. Plugin commands opt in via `CommandDef.detached`.

import { DETACHED_COMMANDS } from '@workspace/desktop-contract/detachedMenu';
import { PREVIEW_CYCLE_COMMAND } from '@workspace/session-views/terminalPreview/cycle';

export const DETACHED_CORE_COMMANDS: ReadonlySet<string> = new Set([
  ...DETACHED_COMMANDS,
  'tab.close',
  'pane.actions',
  'pane.rename',
  PREVIEW_CYCLE_COMMAND,
  'app.undo',
]);
