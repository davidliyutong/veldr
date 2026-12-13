// The browser pane's leaf: {view: {id, plugin: 'browser', kind: 'page', ...}}
// (BrowserPane.tsx), and the ids the plugin shares with its lazy shell
// (plugins/index.ts) and the app. A type import alone: light enough for
// that shell.
import type { PluginView } from '../../workbench/layout';

/** The plugin's id, and the kind of its pane. */
export const BROWSER_PLUGIN = 'browser';
export const BROWSER_VIEW = 'page';

/** The Port Forwards panel of the right sidebar. */
export const FORWARDS_PANEL = 'browser.forwards';
/** The left sidebar's section of web apps (the desktop app's). */
export const WEBAPPS_SIDEBAR = 'web-apps';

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
