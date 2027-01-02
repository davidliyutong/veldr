// Native application menu construction, command dispatch, and enabled-state syncing.
import { BrowserWindow, Menu, type BaseWindow } from 'electron';
import { NAME } from '../../../backend/shared/lib/brand';
import { channels } from '../bridge';
import { DETACHED_COMMANDS, menuDisabledFor } from '../detached';
import { menuCommands, menuTemplate } from '../menu';
import { translateFor } from './prefs';
import { detachedForWindow, MAIN_WINDOW_ID, type MainState } from './state';

const mainDisabled = (state: MainState) => state.windows.get(MAIN_WINDOW_ID)?.disabledCommands ?? new Set<string>();

/** A command of the menu, for the focused app window's page. In a detached tab
 * window, pane/find/zoom/palette commands act on that window and tab.close
 * closes it (running its close guard); in other secondary windows (program
 * windows, standalone VS Code) closing a pane or tab closes that window. */
export function runMenuCommand(state: MainState, command: string, focused: BaseWindow | undefined, showMain: () => void): void {
  const det = detachedForWindow(state, focused);
  if (det) {
    if (command === 'tab.close') {
      det.win.close();
      return;
    }
    if (menuDisabledFor([command], mainDisabled(state), true, det.disabledCommands).has(command)) return;
    if (DETACHED_COMMANDS.has(command)) {
      state.mainWindow?.webContents.send(channels.command, command, det.id);
      return;
    }
  }
  if (focused && focused !== state.mainWindow && (command === 'pane.close' || command === 'tab.close')) {
    focused.close();
    return;
  }
  if (!state.mainWindow) return showMain();
  if (!state.mainWindow.isFocused()) showMain();
  state.mainWindow.webContents.send(channels.command, command);
}

export function effectiveDisabled(state: MainState): Set<string> {
  const focused = BrowserWindow.getFocusedWindow() ?? undefined;
  const entry = detachedForWindow(state, focused);
  return menuDisabledFor(menuCommands(), mainDisabled(state), !!entry, entry?.disabledCommands);
}

export function syncMenuEnabled(state: MainState): void {
  const menu = Menu.getApplicationMenu();
  if (!menu) return;
  const eff = effectiveDisabled(state);
  for (const id of menuCommands()) {
    const item = menu.getMenuItemById(id);
    if (item) item.enabled = !eff.has(id);
  }
}

export function buildAppMenu(state: MainState, showMain: () => void): void {
  const template = menuTemplate(
    state.bindings,
    NAME,
    (key, vars) => translateFor(state, key, vars),
    (command) => (_item, focused) => runMenuCommand(state, command, focused, showMain),
    state.platform,
    effectiveDisabled(state),
    state.updates && (() => void state.updates?.check('asked')),
    state.hub?.retryWorkspace,
  );
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
