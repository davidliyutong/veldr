// Validation, URL construction and screen-bounds clamping for standalone
// detached tab windows (secondary BrowserWindows showing a single tab's core
// panes without sidebars).

import { CONTRACT_LIMITS, decodeOpenTabOptions, type OpenTabWindowOptions } from '../../web/src/host/contract';

/** Maximum number of concurrent detached tab windows. */
export const MAX_DETACHED_WINDOWS = 16;

export const DETACHED_MIN_WIDTH = CONTRACT_LIMITS.minTabWidth;
export const DETACHED_MIN_HEIGHT = CONTRACT_LIMITS.minTabHeight;
export const DETACHED_DEFAULT_WIDTH = 1040;
export const DETACHED_DEFAULT_HEIGHT = 720;

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Validates an open-tab-window request from the renderer; rejects malformed
 * ids and clamps dimensions. */
export function parseOpenTabRequest(v: unknown): OpenTabWindowOptions | undefined {
  return decodeOpenTabOptions(v, false);
}

/** Builds the app-origin URL for a detached tab window (never takes a URL from the page). */
export function detachedWindowUrl(origin: string, m: string, pane: string): string {
  return `${origin}/window/tab?m=${encodeURIComponent(m)}&pane=${encodeURIComponent(pane)}`;
}

/** Clamps requested window bounds onto a display workArea so the titlebar and
 * body are always reachable on screen. */
export function clampWindowBounds(req: Pick<OpenTabWindowOptions, 'x' | 'y' | 'width' | 'height'>, workArea: Rect): Rect {
  const width = Math.min(workArea.width, Math.max(DETACHED_MIN_WIDTH, req.width ?? DETACHED_DEFAULT_WIDTH));
  const height = Math.min(workArea.height, Math.max(DETACHED_MIN_HEIGHT, req.height ?? DETACHED_DEFAULT_HEIGHT));
  const defaultX = workArea.x + Math.round((workArea.width - width) / 2);
  const defaultY = workArea.y + Math.round((workArea.height - height) / 2);
  const maxX = workArea.x + Math.max(0, workArea.width - width);
  const maxY = workArea.y + Math.max(0, workArea.height - height);
  const x = req.x !== undefined ? Math.min(maxX, Math.max(workArea.x, req.x)) : defaultX;
  const y = req.y !== undefined ? Math.min(maxY, Math.max(workArea.y, req.y)) : defaultY;
  return { x, y, width, height };
}

/** True when screen point (px, py) lies inside rect. */
export function pointInBounds(px: number, py: number, rect: Rect): boolean {
  return px >= rect.x && px <= rect.x + rect.width && py >= rect.y && py <= rect.y + rect.height;
}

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
]);

/** Application-level commands that stay enabled in the native menu while a
 * detached window is focused (unless disabled by the main window). */
const DETACHED_APP_MENU_COMMANDS: ReadonlySet<string> = new Set(['app.settings', 'app.keyboardShortcuts']);

/** Computes which application menu commands should be disabled given the main
 * window's disabled set and whether a detached tab window currently has focus.
 * Focusing a detached window enables detached-supported commands even when the
 * main window has no visible tabs, and disables main-only workspace/tab/panel
 * commands so native accelerators cannot mutate the main window. */
export function menuDisabledFor(allCommands: readonly string[], mainDisabled: ReadonlySet<string>, detachedFocused: boolean): Set<string> {
  if (!detachedFocused) return new Set(mainDisabled);
  const next = new Set<string>();
  for (const id of allCommands) {
    if (id === 'tab.close' || DETACHED_COMMANDS.has(id)) continue;
    if (DETACHED_APP_MENU_COMMANDS.has(id) && !mainDisabled.has(id)) continue;
    next.add(id);
  }
  return next;
}

export interface QuitWindow<T = unknown> {
  window: T;
  kind: 'main' | 'detached';
  unsaved: boolean;
}

/** Picks the next tracked window to close during app quit. Dirty windows are
 * prompted before any clean window closes so cancelling quit on an unsaved
 * editor never destroys clean windows (including the main window). */
export function nextQuitTarget<T>(windows: readonly QuitWindow<T>[]): QuitWindow<T> | undefined {
  return (
    windows.find((w) => w.unsaved && w.kind === 'detached') ??
    windows.find((w) => w.unsaved && w.kind === 'main') ??
    windows.find((w) => !w.unsaved && w.kind === 'detached') ??
    windows.find((w) => !w.unsaved && w.kind === 'main')
  );
}
