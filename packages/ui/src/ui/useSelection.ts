import { useWindow } from '../window';
// The rows of one list selected together, the same in every list
// (docs/features/52-ui-components.md#selection):
//
// - a plain click selects the row alone and does what the row does (opens
//   it); with ⌘ (Ctrl elsewhere) it adds or removes the row, with Shift it
//   takes the rows from the last one clicked, with both it adds them; a
//   click with a modifier only selects, and moves the keyboard to the
//   list, so Escape, ⌘/Ctrl+A and Delete reach it and not what had the
//   keyboard before (a terminal);
// - rows no longer shown (removed, or hidden by a filter or a fold) leave
//   the selection: nothing acts on a row out of sight;
// - a right click on a row of the selection keeps it, and its menu acts on
//   all of it; on any other row it selects that row;
// - Escape, a press on the list's empty space, and a press outside the
//   list clear it.
//
// Each list has its own selection, kept here or in the caller's store.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { isMac } from '@workspace/input/keys';
import {
  clearKeepCursor,
  clickAdds,
  clickSelection,
  prune,
  selectAddRange,
  selectAll as allOf,
  selectForMenu,
  selectOnly,
  selectRange,
  selectToggle,
  stepId,
  targetsOf,
  type Selection,
} from './selection';

/** Where a list keeps its selection, when not in the hook itself (a store
 * that outlives the component, or one other code reads). */
export interface SelectionStore {
  value: Selection;
  set(s: Selection): void;
}

/** A row's id on its element: the hook finds rows by it. */
export const SEL_ID = 'data-sel-id';

/** Presses there are not "outside the list": its menu, a dialog over it,
 * and whatever the caller marks (the bar of the selection's actions). */
const KEEP = '[role="menu"], [role="dialog"], [data-selection-keep]';

type Click = { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean };

export interface SelectionOptions {
  /** The rows shown, in order (after filters and folds). */
  ids: readonly string[];
  /** The caller's own state; the hook keeps it otherwise. */
  store?: SelectionStore;
  /** False: nothing is selected by clicks or keys (a viewer). */
  enabled?: boolean;
  /** A plain click selects its row (lists whose rows do not open
   * anything); otherwise a plain click clears and leaves the row to do
   * what it does. */
  selectOnClick?: boolean;
  /** Delete (⌘⌫ on macOS) on the rows the keyboard's row stands for. */
  onDelete?(ids: string[]): void;
  /** F2 on the keyboard's row. */
  onRename?(id: string): void;
  /** A press outside the list keeps the selection (a list whose actions
   * are far from it). */
  keepOutside?: boolean;
}

export interface RowSelection {
  [SEL_ID]: string;
  picked: boolean;
  /** The row's click: true when it only selected. */
  onPick(ev: React.MouseEvent): boolean;
}

export interface ListSelection {
  /** The rows selected, in the list's order. */
  selected: string[];
  count: number;
  cursor?: string;
  isSelected(id: string): boolean;
  /** The rows a menu, a key or a drag on id acts on: the selection when
   * id is one of several selected, else id alone. */
  targets(id: string): string[];
  /** A click on a row: true when it only selected. */
  click(ev: Click, id: string): boolean;
  /** A right click on a row, before its menu is built: selects as a right
   * click does and returns the rows the menu acts on. */
  menu(id: string): string[];
  set(s: Selection): void;
  state: Selection;
  clear(): void;
  selectAll(): void;
  /** Spread on the element holding the rows. */
  listProps: {
    ref: React.RefObject<HTMLDivElement | null>;
    tabIndex: number;
    onKeyDown(ev: React.KeyboardEvent): void;
    onMouseDown(ev: React.MouseEvent): void;
  };
  /** What a row needs: for a ListRow, spread as it is. */
  rowProps(id: string): RowSelection;
}

const EMPTY: Selection = { selection: [] };

/** The key that deletes: Delete, or ⌘⌫ on macOS. */
const deleteKey = (e: { key: string; metaKey: boolean }) => e.key === 'Delete' || (isMac && e.metaKey && e.key === 'Backspace');

export function useSelection(o: SelectionOptions): ListSelection {
  const document = useWindow()?.document;

  const { ids } = o;
  const [own, setOwn] = useState<Selection>(EMPTY);
  const raw = o.store ? o.store.value : own;
  const setRaw = o.store ? o.store.set : setOwn;
  // Rows that went away or were filtered out are not selected any more:
  // what is read is always pruned, and the state follows.
  const state = useMemo(() => prune(raw, ids), [raw, ids]);
  useEffect(() => {
    if (state !== raw) setRaw(state);
  }, [state, raw, setRaw]);
  const ref = useRef<HTMLDivElement | null>(null);
  // The handlers read the latest state without being made again per row.
  const live = useRef({ state, ids, o });
  live.current = { state, ids, o };

  const set = useCallback((s: Selection) => setRaw(s), [setRaw]);
  const clear = useCallback(() => {
    const s = live.current.state;
    if (s.selection.length) setRaw(clearKeepCursor(s));
  }, [setRaw]);
  const selectAll = useCallback(() => setRaw(allOf(live.current.state, live.current.ids)), [setRaw]);

  const click = useCallback(
    (ev: Click, id: string): boolean => {
      const { state: s, ids: shown, o: opts } = live.current;
      if (opts.enabled === false) return false;
      const how = clickSelection(ev);
      if (how === 'only') {
        if (opts.selectOnClick) setRaw(selectOnly(id));
        else setRaw({ selection: [], cursor: id, anchor: id });
        return false;
      }
      if (how === 'toggle') setRaw(selectToggle(s, id));
      else setRaw(clickAdds(ev) ? selectAddRange(s, shown, id) : selectRange(s, shown, id));
      // The keyboard goes to the list: its keys must not reach what had
      // it before (a terminal would take Escape and Delete).
      const list = ref.current;
      if (list && !list.contains(document.activeElement)) list.focus({ preventScroll: true });
      return true;
    },
    [setRaw],
  );

  const menu = useCallback(
    (id: string): string[] => {
      const { state: s, ids: shown, o: opts } = live.current;
      if (opts.enabled === false) return [id];
      const next = selectForMenu(s, id);
      // A lone row under a menu is not shown as a selection of one in
      // lists whose click opens: only the cursor moves there.
      if (next.selection.length > 1) setRaw(next);
      else setRaw(opts.selectOnClick ? next : { selection: [], cursor: id, anchor: id });
      return targetsOf(next, id, shown);
    },
    [setRaw],
  );

  const targets = useCallback((id: string) => targetsOf(live.current.state, id, live.current.ids), []);

  const focusRow = (id: string) => {
    const row = ref.current?.querySelector<HTMLElement>(`[${SEL_ID}="${CSS.escape(id)}"]`);
    if (!row) return;
    const el = row.matches('button, [tabindex]') ? row : (row.querySelector<HTMLElement>('button, [tabindex]') ?? row);
    el.focus({ preventScroll: false });
  };

  const onKeyDown = useCallback(
    (ev: React.KeyboardEvent) => {
      const { state: s, ids: shown, o: opts } = live.current;
      const off = opts.enabled === false;
      // A field in a row (a name being edited) keeps its keys.
      if ((ev.target as HTMLElement).closest('input, textarea, select, [contenteditable="true"]')) return;
      const mod = isMac ? ev.metaKey && !ev.ctrlKey : ev.ctrlKey && !ev.metaKey;
      // The row the keyboard is on: the focused one, else the cursor.
      const focused = (ev.target as HTMLElement).closest<HTMLElement>(`[${SEL_ID}]`)?.getAttribute(SEL_ID) ?? undefined;
      const at = focused ?? s.cursor;
      const done = () => {
        ev.preventDefault();
        ev.stopPropagation();
      };
      if (ev.key === 'Escape') {
        if (off || !s.selection.length) return;
        setRaw(clearKeepCursor(s));
        return done();
      }
      if (mod && !ev.shiftKey && !ev.altKey && ev.key.toLowerCase() === 'a') {
        if (off || !shown.length) return;
        setRaw(allOf(s, shown));
        return done();
      }
      if ((ev.key === 'ArrowDown' || ev.key === 'ArrowUp') && !ev.metaKey && !ev.ctrlKey && !ev.altKey) {
        const to = stepId(shown, at, ev.key === 'ArrowDown' ? 1 : -1);
        if (to === undefined) return;
        // A viewer moves between the rows, and selects none.
        if (off) {
          if (ev.shiftKey) return;
          focusRow(to);
          return done();
        }
        if (ev.shiftKey) {
          const from: Selection = s.anchor ? s : { ...s, anchor: at ?? to };
          setRaw(selectRange(from, shown, to));
        } else setRaw({ selection: opts.selectOnClick ? [to] : [], cursor: to, anchor: to });
        focusRow(to);
        return done();
      }
      if (off) return;
      if (ev.key === ' ' && (ev.ctrlKey || ev.metaKey) && at !== undefined) {
        setRaw(selectToggle(s, at));
        return done();
      }
      if (deleteKey(ev) && opts.onDelete) {
        // On a row: that row, or the selection it is part of. On the list
        // itself (after a click with a modifier): the selection.
        const picked = new Set(s.selection);
        const rows =
          focused !== undefined
            ? targetsOf(s, focused, shown)
            : picked.size
              ? shown.filter((id) => picked.has(id))
              : at !== undefined
                ? [at]
                : [];
        if (!rows.length) return;
        opts.onDelete(rows);
        return done();
      }
      if (ev.key === 'F2' && opts.onRename && at !== undefined && !ev.shiftKey && !mod && !ev.altKey) {
        opts.onRename(at);
        return done();
      }
    },
    [setRaw],
  );

  // A press on the list's own space, between or below its rows, clears.
  const onMouseDown = useCallback(
    (ev: React.MouseEvent) => {
      if (ev.button !== 0 || clickSelection(ev) !== 'only') return;
      if ((ev.target as HTMLElement).closest(`[${SEL_ID}], button, input, a, [role="button"]`)) return;
      clear();
    },
    [clear],
  );

  // A press anywhere else clears too, while several rows are selected.
  const many = state.selection.length > 0;
  const keepOutside = o.keepOutside;
  useEffect(() => {
    if (!many || keepOutside) return;
    const onDown = (ev: PointerEvent) => {
      const el = ev.target as Element | null;
      if (!el || typeof el.closest !== 'function') return;
      if (ref.current?.contains(el) || el.closest(KEEP)) return;
      clear();
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [many, keepOutside, clear]);

  const picked = useMemo(() => new Set(state.selection), [state]);
  const selected = useMemo(() => ids.filter((id) => picked.has(id)), [ids, picked]);

  const rowProps = useCallback(
    (id: string): RowSelection => ({
      [SEL_ID]: id,
      picked: picked.has(id),
      onPick: (ev) => click(ev, id),
    }),
    [picked, click],
  );

  return {
    selected,
    count: selected.length,
    cursor: state.cursor,
    isSelected: (id) => picked.has(id),
    targets,
    click,
    menu,
    set,
    state,
    clear,
    selectAll,
    listProps: { ref, tabIndex: -1, onKeyDown, onMouseDown },
    rowProps,
  };
}
