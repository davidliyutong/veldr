// What Close closes while a dialog is open: there is no pane or tab to close
// while a dialog or the palette has the keyboard, so Close Pane and Close
// Tab (Cmd+W and Cmd+Shift+W in the desktop app on macOS, whatever keys
// they are bound to) close the dialog on top instead, as a Mac closes its
// settings window with Cmd+W. Each dialog says how it closes, as its Escape
// or Cancel does, while it is shown (useClosable); the one shown last is on
// top. The keys reach it in the page's capture phase, before the dialog
// and its fields (keymap.ts handleDialogKey), and the menu's items from the
// desktop app's menu (desktop.ts).
import { useEffect, useRef } from 'react';

const shown: Array<{ readonly close: () => void }> = [];
const watchers = new Set<(open: number) => void>();
const told = () => {
  for (const fn of watchers) fn(shown.length);
};

/** How many dialogs are open. */
export const openDialogs = (): number => shown.length;

/** Calls fn with how many dialogs are open whenever it changes (the Mobile
 * PWA dims its status bar under one); returns the stop. */
export function watchDialogs(fn: (open: number) => void): () => void {
  watchers.add(fn);
  return () => void watchers.delete(fn);
}

/** The commands that close the dialog on top while one is open. */
export const CLOSE_COMMANDS: ReadonlySet<string> = new Set(['pane.close', 'tab.close']);

/** Closes the dialog on top; false when none is open. */
export function closeTopDialog(): boolean {
  const top = shown.at(-1);
  if (!top) return false;
  top.close();
  return true;
}

/** Lets Close close a dialog while open is true (as long as it is
 * mounted, by default), by calling close. */
export function useClosable(close: () => void, open = true): void {
  const latest = useRef(close);
  useEffect(() => {
    latest.current = close;
  });
  useEffect(() => {
    if (!open) return;
    const entry = { close: () => latest.current() };
    shown.push(entry);
    told();
    return () => {
      const i = shown.indexOf(entry);
      if (i >= 0) shown.splice(i, 1);
      told();
    };
  }, [open]);
}
