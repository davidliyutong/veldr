// Rows selected together on the phone (docs/features/53-mobile-pwa.md#selecting-rows):
// one list at a time is selecting, started from a row (its sheet's Select,
// or holding a row that has no sheet) with that row checked. A tap checks
// or unchecks a row, the bar on top counts them and selects all or none,
// and Cancel, leaving the list or an action run on them ends it. Only rows
// shown stay selected (the kit's model, web/src/ui/selection.ts): one that
// leaves the list (archived, ended, answered elsewhere) leaves the
// selection, so no action reaches a row out of sight.
import { useEffect, useMemo } from 'react';
import { create } from 'zustand';
import { prune, selectToggle, type Selection } from '../../../web/src/ui/selection.ts';

/** The lists whose rows are selected together: the home list's sessions,
 * Chats not open, the actions of unknown outcome. */
export type SelectList = 'home' | 'notOpen' | 'uncertain';

interface SelectModeState {
  /** The list selecting, if one is. */
  readonly list: SelectList | null;
  readonly selection: Selection;
}

const NONE: Selection = { selection: [] };

export const useSelectMode = create<SelectModeState>(() => ({ list: null, selection: NONE }));

/** list starts selecting, with the row key checked. */
export function startSelecting(list: SelectList, key?: string): void {
  useSelectMode.setState({ list, selection: key ? { selection: [key], cursor: key, anchor: key } : NONE });
}

/** Ends list's selection (any list's without one). */
export function stopSelecting(list?: SelectList): void {
  if (list && useSelectMode.getState().list !== list) return;
  useSelectMode.setState({ list: null, selection: NONE });
}

/** What a list draws of its selection. */
export interface ListSelection {
  /** The list is selecting. */
  readonly active: boolean;
  /** The rows checked, among those shown. */
  readonly picked: ReadonlySet<string>;
  /** The rows checked, in the rows' order. */
  readonly keys: readonly string[];
  /** Checks or unchecks a row. */
  readonly toggle: (key: string) => void;
  /** Checks every row shown (all), or none. */
  readonly all: (all: boolean) => void;
  readonly stop: () => void;
}

/** list's selection over the rows shown (their keys, in order); leaving the
 * list (its component unmounted) ends it. */
export function useListSelection(list: SelectList, shown: readonly string[]): ListSelection {
  const active = useSelectMode((s) => s.list === list);
  const selection = useSelectMode((s) => (s.list === list ? s.selection : NONE));
  const shownKey = shown.join('\u0000');
  // A row no longer shown leaves the selection.
  useEffect(() => {
    if (!active) return;
    const next = prune(selection, shown);
    if (next !== selection) useSelectMode.setState({ selection: next });
    // shownKey stands for shown.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, selection, shownKey]);
  useEffect(() => () => stopSelecting(list), [list]);
  return useMemo(() => {
    const checked = new Set(selection.selection);
    const keys = shown.filter((k) => checked.has(k));
    return {
      active,
      picked: new Set(keys),
      keys,
      toggle: (key: string) => {
        if (useSelectMode.getState().list === list) useSelectMode.setState((s) => ({ selection: selectToggle(s.selection, key) }));
      },
      all: (all: boolean) => {
        if (useSelectMode.getState().list === list) useSelectMode.setState({ selection: all ? { selection: [...shown] } : NONE });
      },
      stop: () => stopSelecting(list),
    };
    // shownKey stands for shown.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, selection, shownKey, list]);
}
