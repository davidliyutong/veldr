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
import { detachedRecordForTab, useDetachedTabs } from '../workbench/detachedWindow';
import * as L from '../workbench/layout';
import { readPersistent } from '../lib/persistentState';
import { terms } from './terms';
import { useStore } from './store';
import { clickSelection, rangeOf, selectAll, selectRange, selectToggle, type Selection } from '../ui/selection';

export type MultiKind = 'machine' | 'workspace' | 'tab';

/** Which list: the machines, the workspaces, or a workspace's tabs. */
export interface MultiScope {
  kind: MultiKind;
  m?: string;
  ws?: string;
}

export interface MultiSelection extends Selection, MultiScope {}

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

/** Whether the sidebar shows machine m's workspaces: unfolded, as the user
 * left it (this browser keeps it), else unless it is disabled (Sidebar.tsx
 * MachineItem reads the same). */
export function machineUnfolded(m: string): boolean {
  const fold = readPersistent<boolean | null>('sidebar.machineOpen', null, { scope: m });
  return fold ?? useStore.getState().machines[m]?.status !== 'disabled';
}

const sameScope = (a: MultiScope, b: MultiScope) => a.kind === b.kind && (a.m ?? '') === (b.m ?? '') && (a.ws ?? '') === (b.ws ?? '');

/** The rows of a list, by id, in their order. */
export function rowIds(scope: MultiScope): string[] {
  if (scope.kind === 'machine') return useStore.getState().order;
  // Workspaces folded away are out of sight: nothing acts on them.
  if (scope.kind === 'workspace')
    return useStore
      .getState()
      .order.filter(machineUnfolded)
      .flatMap((m) => (terms.layout(m)?.workspaces ?? []).map((w) => wsKey(m, w.id)));
  const layout = scope.m ? terms.layout(scope.m) : undefined;
  if (!layout) return [];
  const ws = layout.workspaces.find((w) => w.id === scope.ws);
  if (!ws) return [];
  const records = useDetachedTabs.getState().records;
  return ws.tabs.filter((tb) => !detachedRecordForTab(scope.m!, tb, records)).map(tabId);
}

/** The rows selected in a list that are still there, in the list's order;
 * none when the selection is of another list. */
export function selectedIds(scope: MultiScope, sel = useMulti.getState().sel): string[] {
  if (!sel || !sameScope(sel, scope)) return [];
  return rowIds(scope).filter((id) => sel.selection.includes(id));
}

/** Whether a row is one of several selected: its menu, drag and keys act on all of them. */
export function inMulti(scope: MultiScope, id: string, sel = useMulti.getState().sel): boolean {
  const ids = selectedIds(scope, sel);
  return ids.length > 1 && ids.includes(id);
}

/** The rows a menu, drag or key on a row acts on: the selection when the
 * row is one of several selected, else the row alone. */
export function targetIds(scope: MultiScope, id: string): string[] {
  return inMulti(scope, id) ? selectedIds(scope) : [id];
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
if (typeof document !== 'undefined')
  useMulti.subscribe((s, prev) => {
    if (!!s.sel === !!prev.sel) return;
    if (s.sel) document.addEventListener('pointerdown', outside, true);
    else document.removeEventListener('pointerdown', outside, true);
  });

const store = (scope: MultiScope, s: Selection) =>
  useMulti.setState({ sel: { kind: scope.kind, m: scope.m, ws: scope.ws, selection: s.selection, cursor: s.cursor, anchor: s.anchor } });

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
