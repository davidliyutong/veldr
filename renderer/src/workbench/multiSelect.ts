import { commandWindow } from '@workspace/ui/window';
// @state row-selection | Window and list | Selection gesture or visible row change | Intersect the selection with current rows | Clear on dismissal or successful bulk close | Window selection
// @state-input terminal-layout | Exclude closed tabs and workspaces
// @state-input persistent-ui | Exclude folded machines from workspace ranges
// Rows selected together in the sidebar and the tab bar, to act on them at
// once: machines, workspaces (of any machines unfolded in the sidebar, each
// known by its machine and its id, wsKey), or tabs of one workspace (a
// tab known by its first pane, since tabs have no ids of their own). A
// click with ⌘ (Ctrl elsewhere) adds or removes a row, Shift adds the rows
// from the last one clicked, ⌘/Ctrl+A takes every row of the list and
// Escape or a press outside the rows clears; a plain click clears the
// selection and does what it always does. A click that selects moves the
// keyboard to its row (rowKeys.ts selectPress). The workspace shown and the tab shown start a selection.
// Rows that went away (closed, removed, here or by another client) drop
// out when it is read.

import { create } from 'zustand';
import { detachedRecordForTab, useDetachedTabs } from './detachedWindow';
import * as L from '../core/layout';
import { readPersistent, restoreOptionalBoolean, useRememberedState, writePersistent } from '@workspace/ui/persistentState';
import { terms } from '../state/terms';
import { useStore } from '../state/store';
import { clickSelection, rangeOf, selectAll, selectRange, selectToggle, type Selection } from '@workspace/ui/selection';

export type MultiScope = { kind: 'machine' } | { kind: 'workspace' } | { kind: 'tab'; m: string; ws: string };
type MultiSelection = Selection & MultiScope;
export const tabScope = (m: string, ws: string): MultiScope => ({ kind: 'tab', m, ws });

export const useMulti = create<{ sel?: MultiSelection }>(() => ({}));

/** A tab's id in a selection: its first pane. */
export const tabId = (tab: L.Tab) => L.tabPanes(tab)[0] ?? '';

/** The workspaces' list, of every machine. */
export const WORKSPACES: MultiScope = { kind: 'workspace' };
/** A workspace's id in a selection: its machine and its own. */
export const wsKey = (m: string, ws: string) => `${m}\u0000${ws}`;
/** The machine and the workspace of a wsKey. */
export function ofWsKey(key: string): [m: string, ws: string] {
  const i = key.indexOf('\u0000');
  return [key.slice(0, i), key.slice(i + 1)];
}
/** Workspace keys by machine, in their order. */
export function wsByMachine(keys: readonly string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const k of keys) {
    const [m, ws] = ofWsKey(k);
    out.set(m, [...(out.get(m) ?? []), ws]);
  }
  return out;
}

// Keyboard ranges and the sidebar use the same saved choice and default.
const OPEN = 'sidebar.machineOpen';
function machineUnfolded(m: string) {
  return restoreOptionalBoolean(readPersistent(OPEN, null, { scope: m })) ?? useStore.getState().machines[m]?.status !== 'disabled';
}

export function useMachineUnfolded(m: string) {
  return useRememberedState(
    m,
    () => machineUnfolded(m),
    (open) => writePersistent(OPEN, open, { scope: m }),
  );
}

const sameScope = (a: MultiScope, b: MultiScope) =>
  a.kind === 'tab' ? b.kind === 'tab' && a.m === b.m && a.ws === b.ws : a.kind === b.kind;

/** The rows of a list, by id, in their order. */
export function rowIds(scope: MultiScope): string[] {
  if (scope.kind === 'machine') return useStore.getState().order;
  // Workspaces folded away are out of sight: nothing acts on them.
  if (scope.kind === 'workspace')
    return useStore
      .getState()
      .order.filter(machineUnfolded)
      .flatMap((m) => (terms.presented(m)?.workspaces ?? []).map((w) => wsKey(m, w.id)));
  const ws = terms.presented(scope.m)?.workspaces.find((w) => w.id === scope.ws);
  if (!ws) return [];
  const records = useDetachedTabs.getState().records;
  return ws.tabs.filter((tb) => !detachedRecordForTab(scope.m, tb, records)).map(tabId);
}

/** The rows selected in a list that are still there, in the list's order;
 * none when the selection is of another list. */
export function selectedIds(scope: MultiScope, sel = useMulti.getState().sel): string[] {
  if (!sel || !sameScope(sel, scope)) return [];
  return rowIds(scope).filter((id) => sel.selection.includes(id));
}

/** A group action requires several visible rows, including the triggering row when supplied. */
export function selectedGroup(scope: MultiScope, row?: string) {
  const ids = selectedIds(scope);
  return ids.length > 1 && (row === undefined || ids.includes(row)) ? ids : undefined;
}

export function targetIds(scope: MultiScope, id: string): string[] {
  return selectedGroup(scope, id) ?? [id];
}

export function clearMulti() {
  if (useMulti.getState().sel) useMulti.setState({ sel: undefined });
}

/** While rows are selected, a press outside every row (the sidebar's or
 * the tab bar's empty space, a terminal, a panel) clears the selection;
 * a press in a menu, a dialog or a selection bar is part of acting on it. */
const outside = (e: Event) => {
  const el = e.target as Element | null;
  if (!el || typeof el.closest !== 'function' || el.closest('[data-nav], [role="menu"], [role="dialog"], [data-selection-keep]')) return;
  clearMulti();
};
const hasSelection = (sel?: MultiSelection) => !!sel?.selection.length;
if (typeof commandWindow()?.document !== 'undefined')
  useMulti.subscribe((s, prev) => {
    const active = hasSelection(s.sel);
    if (active === hasSelection(prev.sel)) return;
    if (active) commandWindow()?.document.addEventListener('pointerdown', outside, true);
    else commandWindow()?.document.removeEventListener('pointerdown', outside, true);
  });

const store = (scope: MultiScope, s: Selection) =>
  useMulti.setState({ sel: s.selection.length ? { ...scope, selection: s.selection, cursor: s.cursor, anchor: s.anchor } : undefined });

/** The selection of a list to build on: the current one, else one of the
 * row shown (primary) when there is one. */
function base(scope: MultiScope, primary?: string): Selection {
  const cur = useMulti.getState().sel;
  if (cur && sameScope(cur, scope)) return cur;
  return primary ? { selection: [primary], cursor: primary, anchor: primary } : { selection: [] };
}

/** A click on a row: with ⌘/Ctrl it adds or removes the row, with Shift
 * it adds the rows from the anchor, and true is returned (the click does
 * nothing else); a plain click clears the selection and returns false. */
export function clickRow(
  ev: { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean },
  scope: MultiScope,
  id: string,
  primary?: string,
): boolean {
  const how = clickSelection(ev);
  if (how === 'only') {
    clearMulti();
    return false;
  }
  const b = base(scope, primary);
  store(scope, how === 'toggle' ? selectToggle(b, id) : selectRange(b, rowIds(scope), id));
  return true;
}

/** Every row of a list (⌘/Ctrl+A). */
export function selectAllRows(scope: MultiScope, primary?: string) {
  store(scope, selectAll(base(scope, primary), rowIds(scope)));
}

/** The rows from the anchor to id (Shift with an arrow key), the anchor
 * being the row the keyboard left when none is set. */
export function extendTo(scope: MultiScope, from: string, id: string) {
  const b = base(scope, from);
  const anchor = b.anchor ?? from;
  store(scope, { selection: rangeOf(rowIds(scope), anchor, id), cursor: id, anchor });
}

/** Names as a sentence lists them: the first few, then how many more. */
export function nameList(names: readonly string[], sep: string, more: (n: number) => string, max = 5): string {
  const shown = names.slice(0, max).join(sep);
  return names.length > max ? shown + more(names.length - max) : shown;
}
