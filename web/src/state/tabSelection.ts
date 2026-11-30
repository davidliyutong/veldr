// Tab multi-selection helpers and batch close built over state/multiSelect.ts.
// Keeps tab-bar Shift+Click range selection, Cmd/Ctrl+Click toggle selection,
// visible-tab filtering (excluding detached tabs), and batch-closing selected
// tabs modular and reusable across the tab bar, context menus, and keybindings.

import { actions } from '../actions';
import {
  clearMulti,
  clickRow,
  extendTo,
  rowIds,
  selectAllRows,
  selectedIds,
  useMulti,
  type MultiScope,
  type MultiSelection,
} from './multiSelect';

/** Multi-selection scope for the tabs of workspace `ws` on machine `m`. */
export const tabScope = (m: string, ws: string): MultiScope => ({ kind: 'tab', m, ws });

/** Visible (non-detached) tab keys of workspace `ws` on machine `m`, in bar order. */
export function visibleTabKeys(m: string, ws: string): string[] {
  return rowIds(tabScope(m, ws));
}

/** Currently selected visible tab keys of workspace `ws` on machine `m`, in bar order. */
export function selectedTabKeys(m: string, ws: string, sel: MultiSelection | undefined = useMulti.getState().sel): string[] {
  return selectedIds(tabScope(m, ws), sel);
}

/** True when 2 or more visible tabs of workspace `ws` are selected together. */
export function hasMultiSelectedTabs(m: string, ws: string, sel: MultiSelection | undefined = useMulti.getState().sel): boolean {
  return selectedTabKeys(m, ws, sel).length > 1;
}

/** True when `key` is part of the current tab selection in workspace `ws`. */
export function isTabSelected(m: string, ws: string, key: string, sel: MultiSelection | undefined = useMulti.getState().sel): boolean {
  return selectedTabKeys(m, ws, sel).includes(key);
}

/** Handles a click on a tab: Shift+Click selects a range, Cmd/Ctrl+Click
 * toggles membership (starting from `primary`), and a plain click clears. */
export function clickTabSelection(
  ev: { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean },
  m: string,
  ws: string,
  key: string,
  primary?: string,
): boolean {
  return clickRow(ev, tabScope(m, ws), key, primary);
}

/** Toggles `key` in workspace `ws`'s tab selection (Cmd/Ctrl+Click equivalent). */
export function toggleTabSelection(m: string, ws: string, key: string, primary?: string): void {
  clickRow({ shiftKey: false, metaKey: true, ctrlKey: true }, tabScope(m, ws), key, primary);
}

/** Selects the contiguous visible tab range between `fromKey` and `toKey`. */
export function selectTabRange(m: string, ws: string, fromKey: string, toKey: string): void {
  extendTo(tabScope(m, ws), fromKey, toKey);
}

/** Selects all visible tabs of workspace `ws`. */
export function selectAllTabs(m: string, ws: string, primary?: string): void {
  selectAllRows(tabScope(m, ws), primary);
}

/** Clears the active tab selection. */
export function clearTabSelection(): void {
  clearMulti();
}

/** Closes all currently selected visible tabs of workspace `ws` together (with
 * one Undo entry and unsaved-changes confirmation) and clears the selection.
 * Returns true if at least one selected tab was targeted for closing. */
export async function closeSelectedTabs(m: string, ws: string): Promise<boolean> {
  const keys = selectedTabKeys(m, ws);
  if (keys.length === 0) return false;
  await actions.closeTabs(m, keys);
  clearMulti();
  return true;
}
