// The browser pane's leaf: {view: {id, plugin: 'browser', kind: 'page', ...}}
// (BrowserPane.tsx), and the ids the plugin shares with its lazy shell
// (plugins/index.ts) and the app. A type import alone: light enough for
// that shell.
import type { PluginView } from '@host/layout';

import { BROWSER_PLUGIN, BROWSER_VIEW } from '@host/contracts';
export { BROWSER_PLUGIN, BROWSER_VIEW };

/** The Port Forwards panel of the right sidebar. */
export const FORWARDS_PANEL = 'browser.forwards';
/** The plugin's commands (backend/kernel/config/keybindings/commands.ts). */
export const BrowserCommand = {
  Open: 'browser.open',
  Reload: 'browser.reload',
  FocusAddress: 'browser.focusAddress',
  /** Shows the Port Forwards panel. */
  Forwards: 'browser.forwards',
} as const;

/** Whether a pane's view is a browser pane's. */
export const isBrowserView = (view: PluginView): boolean => view.plugin === BROWSER_PLUGIN && view.kind === BROWSER_VIEW;
