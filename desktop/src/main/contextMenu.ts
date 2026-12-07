// Shows the shell's right-click menus (contextMenu.ts) with Electron: in the
// browser pane's web pages, and in the app's windows where the page drew
// no menu of its own.
import { BrowserWindow, clipboard, Menu, shell, type ContextMenuParams, type MenuItemConstructorOptions, type WebContents } from 'electron';
import { appWindowMenu, browserViewMenu, isWebAddress, type ContextAction, type ContextEntry } from '../contextMenu';
import { isExternal } from '../policy';
import { translateFor } from './prefs';
import { MAIN_WINDOW_ID, type MainState } from './state';

function run(wc: WebContents, p: ContextMenuParams, action: ContextAction): void {
  if (wc.isDestroyed()) return;
  switch (action) {
    case 'back':
      return wc.navigationHistory.goBack();
    case 'forward':
      return wc.navigationHistory.goForward();
    case 'reload':
      return wc.reload();
    case 'copyLink':
      if (isWebAddress(p.linkURL)) clipboard.writeText(p.linkURL);
      return;
    case 'openLinkExternal':
      if (isWebAddress(p.linkURL) && isExternal(p.linkURL)) void shell.openExternal(p.linkURL).catch(console.error);
      return;
    case 'copyImage':
      return wc.copyImageAt(p.x, p.y);
    case 'copyImageAddress':
      if (isWebAddress(p.srcURL)) clipboard.writeText(p.srcURL);
      return;
    case 'inspect':
      // In a window of its own, as the browser pane's Developer Tools open.
      if (!wc.isDevToolsOpened()) wc.openDevTools({ mode: 'detach' });
      return wc.inspectElement(p.x, p.y);
  }
}

function ownerWindow(state: MainState, wc: WebContents): BrowserWindow | undefined {
  const direct = BrowserWindow.fromWebContents(wc);
  if (direct && !direct.isDestroyed()) return direct;
  const adapted = state.adapters.lookupBrowserContents(wc);
  const windowId = adapted ? state.browserHost?.windowIdOfWebContents(adapted) : undefined;
  if (!windowId) return undefined;
  if (windowId === MAIN_WINDOW_ID) {
    return state.mainWindow && !state.mainWindow.isDestroyed() ? state.mainWindow : undefined;
  }
  if (!windowId.startsWith('detached:')) return undefined;
  const entry = state.detachedWindows.get(windowId.slice('detached:'.length));
  return entry && !entry.win.isDestroyed() ? entry.win : undefined;
}

function show(state: MainState, wc: WebContents, p: ContextMenuParams, entries: ContextEntry[]): void {
  if (!entries.length) return;
  const template: MenuItemConstructorOptions[] = entries.map((e) =>
    e === 'sep'
      ? { type: 'separator' }
      : {
          label: translateFor(state, e.key),
          enabled: e.enabled ?? true,
          ...(e.role ? { role: e.role } : { click: () => run(wc, p, e.action!) }),
        },
  );
  // At the pointer, anchored to the window that owns `wc` even when unfocused.
  const win = ownerWindow(state, wc);
  Menu.buildFromTemplate(template).popup({ ...(win ? { window: win } : {}), frame: p.frame ?? undefined });
}

/** A web page's right-click in the browser pane (a native view). */
export function browserContextMenu(state: MainState, wc: WebContents, p: ContextMenuParams): void {
  if (wc.isDestroyed()) return;
  const nav = { canGoBack: wc.navigationHistory.canGoBack(), canGoForward: wc.navigationHistory.canGoForward() };
  show(state, wc, p, browserViewMenu(p, nav));
}

/** A right-click an app window's page left to the browser. */
export function appContextMenu(state: MainState, wc: WebContents, p: ContextMenuParams): void {
  // DevTools draws its own menus.
  if (wc.isDestroyed() || wc.getURL().startsWith('devtools:')) return;
  show(state, wc, p, appWindowMenu(p, { inspect: state.dev }));
}
