// The places shown, in order, for Go Back and Go Forward (pane.back,
// pane.forward; cmd+[ and cmd+] in the desktop app on macOS), as a browser
// keeps the pages it showed: going back and forward moves along it, and a
// place shown otherwise after going back drops what lay ahead. A place is a
// pane of a machine (going to it shows its machine, workspace and tab), a
// workspace shown without a pane (an empty one: going to it shows it), or a
// page of the settings tab in a scope (going to it shows the settings tab
// at that page).
// Panes closed since are passed over, and so are the settings tab's pages
// once the tab is closed, and the place shown already: closing a pane
// focuses one beside it, which is then both the latest place and the one
// before the closed pane, and a step that went "back" to where the user is
// would look like a key that does nothing.
// The history lives in the page only.
import * as L from './layout';

/** A pane of a machine. */
export interface Spot {
  m: string;
  pane: string;
}

/** A page of the settings tab, in a scope: a machine's id, none for the
 * user's settings. */
export interface SettingsSpot {
  settings: string;
  machine?: string;
}

/** A workspace of a machine shown without a pane to focus. */
export interface WorkspaceSpot {
  m: string;
  ws: string;
}

/** A place the history keeps. */
export type Place = Spot | WorkspaceSpot | SettingsSpot;

export const isSettingsSpot = (p: Place): p is SettingsSpot => 'settings' in p;
export const isWorkspaceSpot = (p: Place): p is WorkspaceSpot => 'ws' in p;
export const isPaneSpot = (p: Place): p is Spot => 'pane' in p;

export const MAX_HISTORY = 100;

let spots: Place[] = [];
let at = -1;

function same(a: Place | undefined, b: Place): boolean {
  if (!a) return false;
  if (isSettingsSpot(a) || isSettingsSpot(b))
    return isSettingsSpot(a) && isSettingsSpot(b) && a.settings === b.settings && a.machine === b.machine;
  if (isWorkspaceSpot(a) || isWorkspaceSpot(b)) return isWorkspaceSpot(a) && isWorkspaceSpot(b) && a.m === b.m && a.ws === b.ws;
  return a.m === b.m && a.pane === b.pane;
}

/** Records the place shown now (a pane focused, an empty workspace, a page
 * of the settings tab), unless it is where the history is. */
export function noteFocus(place: Place) {
  if (same(spots[at], place)) return;
  spots = [...spots.slice(0, at + 1), place].slice(-MAX_HISTORY);
  at = spots.length - 1;
}

/** The place step away (-1 back, 1 forward), passing over places that are
 * gone (open says whether one is still there) and the place the history is
 * at; undefined at an end. */
function target(step: -1 | 1, open: (p: Place) => boolean): number | undefined {
  for (let i = at + step; i >= 0 && i < spots.length; i += step) if (!same(spots[at], spots[i]) && open(spots[i])) return i;
  return undefined;
}

/** The panes focused, the latest first. */
export function recentSpots(): readonly Spot[] {
  return spots.filter(isPaneSpot).reverse();
}

export function canGo(step: -1 | 1, open: (p: Place) => boolean): boolean {
  return target(step, open) !== undefined;
}

/** Moves along the history and returns the place to show. */
export function go(step: -1 | 1, open: (p: Place) => boolean): Place | undefined {
  const i = target(step, open);
  if (i === undefined) return undefined;
  at = i;
  return spots[i];
}

/** Whether a machine's layout holds a pane. */
export const paneOpen = (layout: L.Layout | undefined, pane: string) => !!layout && L.locate(layout, pane) !== null;

/** Forgets the history (tests). */
export function resetHistory() {
  spots = [];
  at = -1;
}
