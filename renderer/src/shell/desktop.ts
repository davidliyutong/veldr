import { mainWindow } from '@workspace/ui/window';
import { inWindow, commandWindow } from '@workspace/ui/window';
// The desktop app's menu (desktop/src/menu.ts) sends the page the command of
// an item chosen. Its keys reach the menu only when the page leaves them:
// the page matches every key it sees itself (keymap.ts) with the desktop
// app's bindings, and cancels those it runs.

import { applies, commandEnabled, keyContext, runCommand, type KeyContext } from '../commands/keymap';
import { useKeys } from '../commands/keybindings';
import { host, type DesktopTitlebar, type HostPorts } from '../host';
import { useStore } from '../state/store';
import { useTerms } from '../state/terms';
import { activeNativeFocus } from '../platform/nativeFocus';
import { useDialog } from '@workspace/ui/dialogState';
import { usePluginList } from '../plugin-host/registry';
import { subscribeSuspendedPlugins } from '../plugin-host/platform/host';
import { useSettings } from '../core/settings';
import { currentZoom, watchPaneZooms } from '../core/zoom';
import { CLOSE_COMMANDS, closeTopDialog, watchDialogs } from '@workspace/ui/dialogClose';

/** Where the keyboard is: a dialog, an embedded native view or the main UI. */
function menuContext(): KeyContext {
  if (keyContext() === 'dialog') return 'dialog';
  return activeNativeFocus()?.context ?? 'terminal';
}

/** Runs a command of the menu: while a dialog or the palette is open only
 * commands for dialogs or everywhere run, and Close Pane and Close Tab
 * close the dialog (dialogClose.ts); while a VS Code pane has the
 * keyboard the main UI's commands act on that pane (keymap.ts applies), so
 * cmd+w, which VS Code leaves, closes it. Closing a tab asks first only
 * about unsaved changes and before an agent at work ends; Undo Close
 * brings it back for the undo time (actions.closeTab). */
export function runMenuCommand(command: string) {
  const when = useKeys.getState().commands.find((c) => c.id === command)?.when ?? 'terminal';
  const ctx = menuContext();
  if (ctx === 'dialog' && CLOSE_COMMANDS.has(command)) {
    closeTopDialog();
    return;
  }
  if (ctx !== 'terminal' && !applies(when, ctx)) return;
  // Synchronize layout focus with any native view that currently holds keyboard
  // focus, even when its focus event has not reached the layout yet.
  activeNativeFocus()?.syncFocusedPane?.();
  runCommand(command);
}

/** The commands the menu shows disabled: those that cannot run now, and
 * while a dialog or the palette is open those for the main UI but Close
 * Pane and Close Tab, which close it. */
export function disabledCommands(): string[] {
  const dialog = keyContext() === 'dialog';
  return useKeys
    .getState()
    .commands.filter((c) => !(dialog && CLOSE_COMMANDS.has(c.id)) && ((dialog && !applies(c.when, 'dialog')) || !commandEnabled(c.id)))
    .map((c) => c.id);
}

function setStyleProp(style: CSSStyleDeclaration, name: string, value: string | undefined) {
  if (value === undefined) {
    if (style.getPropertyValue(name) !== '') style.removeProperty(name);
  } else if (style.getPropertyValue(name) !== value) {
    style.setProperty(name, value);
  }
}

/** Applies the desktop shell's integrated title bar attributes and CSS
 * geometry variables to :root (no-op on platforms with a native window
 * frame). Called before the first paint and whenever zoom
 * changes. */
export function applyTitlebar(tb: DesktopTitlebar | undefined = host().window.titlebar) {
  if (typeof mainWindow()?.document === 'undefined') return;
  const root = mainWindow().document.documentElement;
  if (!tb) {
    if ('titlebar' in root.dataset) delete root.dataset.titlebar;
    if ('fullscreen' in root.dataset) delete root.dataset.fullscreen;
    setStyleProp(root.style, '--titlebar-inset-px', undefined);
    setStyleProp(root.style, '--titlebar-min-h-px', undefined);
    setStyleProp(root.style, '--titlebar-top-px', undefined);
    setStyleProp(root.style, '--desktop-zoom', undefined);
    return;
  }
  if (root.dataset.titlebar !== tb.kind) root.dataset.titlebar = tb.kind;
  setStyleProp(root.style, '--titlebar-inset-px', `${tb.inset}px`);
  setStyleProp(root.style, '--titlebar-min-h-px', `${tb.minHeight}px`);
  setStyleProp(root.style, '--titlebar-top-px', `${tb.topSpace}px`);
  setStyleProp(root.style, '--desktop-zoom', String(currentZoom() / 100));
}

/** Runs the menu's commands and keeps its items' enabled states current;
 * returns a function that stops it. */
export function initDesktop(ports: Pick<HostPorts, 'menu' | 'window'> = host()): () => void {
  const tb = ports.window.titlebar;
  applyTitlebar(tb);
  if (!ports.menu.available && !tb) return () => {};
  const off = ports.menu.onCommand(runMenuCommand);
  const offFullScreen = tb?.onFullScreen((full) => {
    if (full) mainWindow().document.documentElement.dataset.fullscreen = 'true';
    else delete mainWindow().document.documentElement.dataset.fullscreen;
  });
  const offState = followMenuState(ports.menu);
  const offTitlebar = useSettings.subscribe(() => applyTitlebar(ports.window.titlebar));
  return () => {
    off();
    offFullScreen?.();
    offState();
    offTitlebar();
  };
}

/** Share the command calculation between app windows. Regular terminal
 * updates must not continuously postpone the next native menu refresh. */
export function followMenuState(menu: HostPorts['menu'], target: Window = commandWindow()): () => void {
  if (!menu.canSetDisabled) return () => {};
  let last: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const update = () => {
    if (timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      const list = inWindow(target, disabledCommands);
      const key = list.join(' ');
      if (key === last) return;
      last = key;
      menu.setDisabledCommands(list);
    }, 50);
  };
  const subs = [
    useStore.subscribe(update),
    useTerms.subscribe(update),
    useDialog.subscribe(update),
    watchDialogs(update),
    useKeys.subscribe(update),
    usePluginList.subscribe(update),
    subscribeSuspendedPlugins(update),
    // Reset Zoom resets the focused pane's own zoom too.
    watchPaneZooms(update),
    useSettings.subscribe(update),
  ];
  update();
  return () => {
    clearTimeout(timer);
    for (const u of subs) u();
  };
}
