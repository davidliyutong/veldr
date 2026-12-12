// The options of the kit's lists of choices (docs/features/52-ui-components.md):
// a dropdown's (Dropdown, Select, pick(), pickMany()), a field's suggestions
// (Combobox), the command palette's and the scope selector's. One model for
// all of them, so their rows, their search and their keys are the same: an
// item has a label, and may have an icon, a description after the label, a
// second line (detail), a key (hint), a group it is listed under, a button of
// its own, and be disabled, with a reason drawn as its second line.
//
// The rows a query shows (dropdownRows): each group's header and its
// matching items, the best first (lib/match.ts, whose matched characters
// are marked), an item matching by its label ranked before one matching by
// its description, detail or keywords; a row that creates what the query
// names first, when the list offers one.
import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { t } from '../i18n/kit';
import { match, type MatchRange } from '../lib/match';
import type { DisabledReason } from './disabled';

export interface DropdownItem<V extends string = string> {
  value: V;
  label: string;
  /** Muted text after the label (a branch's upstream, a path). */
  description?: string;
  /** Cut a description too long at its start, keeping its end (a path's
   * last folders), rather than at its end. */
  clipStart?: boolean;
  /** The row's tooltip (else, when the row is cut, its label and
   * description in full). */
  title?: string;
  /** A second line (a commit's subject). */
  detail?: string;
  icon?: ReactNode;
  /** The header it is listed under; groups keep the order of their first
   * item (local branches, then each remote's). */
  group?: string;
  disabled?: boolean;
  /** Why it cannot be chosen, drawn as its second line; an item with a
   * reason is disabled. */
  disabledReason?: DisabledReason;
  /** More text the search matches, not shown. */
  keywords?: string;
  /** A key shown at the row's end (a command's, in the palette). */
  hint?: string;
  /** The font family its label is drawn in (a font named in itself). */
  font?: string;
  /** A button of its own at the row's end (forget a folder used before):
   * pressing it does not choose the row, nor move the keyboard. */
  action?: { label: string; icon: LucideIcon; onPress(): void };
}

/** Lists with more options than this show their search field from the
 * start; shorter ones show it once a key is typed
 * (docs/features/52-ui-components.md#lists-dropdowns-and-fields). */
export const SEARCH_AT = 8;

export interface RowOptions {
  /** The label of a row that creates what the query names ("Create
   * branch 'foo'"); undefined for none (an invalid name). Not offered for
   * a query that is an item's label. */
  create?(query: string): string | undefined;
  /** Keep the items' order while filtering (else the best matches first,
   * within each group). */
  keepOrder?: boolean;
}

export type DropdownRow<V extends string = string> =
  | { kind: 'group'; label: string }
  | { kind: 'create'; label: string; query: string }
  | { kind: 'item'; item: DropdownItem<V>; ranges?: MatchRange[]; descriptionRanges?: MatchRange[] };

/** Whether an item cannot be chosen. */
export const itemDisabled = (item: DropdownItem): boolean => !!item.disabled || item.disabledReason !== undefined;

/** The rows a query shows: the create row first, then each group's header
 * and matching items (the best first unless keepOrder). An item matches by
 * its label, else (ranked below) by its description, detail or keywords. */
export function dropdownRows<V extends string>(items: readonly DropdownItem<V>[], query: string, o: RowOptions = {}): DropdownRow<V>[] {
  const q = query.trim();
  const groups = new Map<string | undefined, Array<{ row: DropdownRow<V>; rank: number }>>();
  for (const item of items) if (!groups.has(item.group)) groups.set(item.group, []);
  for (const item of items) {
    let row: DropdownRow<V> | undefined;
    let rank = 0;
    if (!q) row = { kind: 'item', item };
    else {
      const m = match(q, item.label);
      if (m) {
        row = { kind: 'item', item, ranges: m.ranges };
        rank = 3 + m.score;
      } else {
        const other = match(q, [item.description, item.detail, item.keywords].filter(Boolean).join(' '));
        if (other) {
          row = { kind: 'item', item, descriptionRanges: item.description ? match(q, item.description)?.ranges : undefined };
          rank = other.score;
        }
      }
    }
    if (row) groups.get(item.group)!.push({ row, rank });
  }
  const out: DropdownRow<V>[] = [];
  const label = q && o.create && !items.some((i) => i.label === q) ? o.create(q) : undefined;
  if (label) out.push({ kind: 'create', label, query: q });
  for (const [group, list] of groups) {
    if (!list.length) continue;
    if (group) out.push({ kind: 'group', label: group });
    if (q && !o.keepOrder) list.sort((a, b) => b.rank - a.rank);
    for (const { row } of list) out.push(row);
  }
  return out;
}

/** The items in the order the list draws them without a query (grouped
 * under their headers): the order the wheel steps them in. */
export function drawnItems<V extends string>(items: readonly DropdownItem<V>[]): DropdownItem<V>[] {
  return dropdownRows(items, '', { keepOrder: true }).flatMap((r) => (r.kind === 'item' ? [r.item] : []));
}

/** Whether a row can be chosen. */
export const selectable = (r: DropdownRow | undefined): boolean =>
  !!r && (r.kind === 'create' || (r.kind === 'item' && !itemDisabled(r.item)));

/** A row's key, which stays with its item when the rows change. */
export const rowKey = (r: DropdownRow | undefined): string | undefined =>
  r?.kind === 'create' ? '\0create' : r?.kind === 'item' ? r.item.value : undefined;

/** The selectable row delta steps from i, kept within the rows (none
 * wraps); from -1 the first (going down) or the last (going up). */
export function stepRow(rows: readonly DropdownRow[], i: number, delta: number): number {
  const sel = rows.map((r, k) => (selectable(r) ? k : -1)).filter((k) => k >= 0);
  if (!sel.length) return -1;
  if (i < 0) return delta > 0 ? sel[0] : sel[sel.length - 1];
  let at = sel.findIndex((k) => k >= i);
  if (at < 0) at = sel.length - 1;
  return sel[Math.max(0, Math.min(sel.length - 1, at + delta))];
}

/** The row a key moves the keyboard to in a list a page of rows high:
 * ↑ ↓ PgUp PgDn Home End; undefined for any other key. */
export function rowForKey(key: string, rows: readonly DropdownRow[], active: number, page: number): number | undefined {
  switch (key) {
    case 'ArrowDown':
      return stepRow(rows, active, 1);
    case 'ArrowUp':
      return stepRow(rows, active, -1);
    case 'PageDown':
      return stepRow(rows, active, page);
    case 'PageUp':
      return stepRow(rows, active, -page);
    case 'Home':
      return stepRow(rows, -1, 1);
    case 'End':
      return stepRow(rows, -1, -1);
  }
  return undefined;
}

/** What the button of a multiple choice says: nothing chosen, the one
 * chosen, all, or how many. */
export function selectionSummary(items: readonly DropdownItem[], values: readonly string[], noneLabel?: string): string {
  if (!values.length) return noneLabel ?? t('picker.none');
  if (values.length === 1) return items.find((i) => i.value === values[0])?.label ?? values[0];
  const enabled = items.filter((i) => !itemDisabled(i));
  if (enabled.length > 1 && enabled.every((i) => values.includes(i.value))) return t('picker.all');
  return t('picker.selected', { count: values.length });
}
