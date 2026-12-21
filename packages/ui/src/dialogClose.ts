// What Close closes while a dialog is open: there is no pane or tab to close
// while a dialog or the palette has the keyboard, so Close Pane and Close
// Tab (Cmd+W and Cmd+Shift+W in the desktop app on macOS, whatever keys
// they are bound to) close the dialog on top instead, as a Mac closes its
// settings window with Cmd+W. Dialogs are the overlay stack's (ui/overlay.ts):
// each says how it closes, as its Escape or Cancel does, while it is shown;
// the stack knows which is on top. The keys reach it in the page's capture
// phase, before the dialog and its fields (keymap.ts handleDialogKey), and
// the menu's items from the desktop app's menu (desktop.ts).
import { closeTop, openOverlays, useOverlay, watchOverlays } from './ui/overlay';

/** How many dialogs are open. */
export const openDialogs = (): number => openOverlays('dialog');

/** Calls fn with how many dialogs are open whenever it changes (the Mobile
 * PWA dims its status bar under one); returns the stop. */
export function watchDialogs(fn: (open: number) => void): () => void {
  let last = openDialogs();
  return watchOverlays(() => {
    const now = openDialogs();
    if (now === last) return;
    last = now;
    fn(now);
  });
}

/** The commands that close the dialog on top while one is open. */
export const CLOSE_COMMANDS: ReadonlySet<string> = new Set(['pane.close', 'tab.close']);

/** Closes the dialog on top; false when none is open. */
export function closeTopDialog(): boolean {
  return closeTop('dialog', 'command');
}

/** Lets Close close a dialog drawn without the kit's Dialog (a page of the
 * Mobile PWA) while open is true (as long as it is mounted, by default), by
 * calling close. Its Escape and its keyboard stay its own. */
export function useClosable(close: () => void, open = true): void {
  useOverlay({ layer: 'dialog', open, onClose: () => close(), escape: false, returnFocus: false });
}
