// The rows of the kit's collections (List, Tree and Table of
// ./Collection.tsx) as they are drawn: a tree's nodes flattened under the
// branches expanded, a table's rows in the order of its sorted column, and
// how many rows a page moves. No React here: the components keep the state.

/** A row as drawn, in order. */
export interface FlatRow<T> {
  key: string;
  item: T;
  /** Its depth in a tree, 0 for the roots (and every row of a list). */
  level: number;
  /** Its parent's key in a tree: where ← goes. */
  parent?: string;
  /** Whether a branch is expanded; undefined for a leaf. */
  expanded?: boolean;
  /** Its position among its siblings, from 1, and their number. */
  posinset: number;
  setsize: number;
  /** A branch's children still loading: a placeholder row, which the
   * keyboard and the selection pass over. */
  loading?: boolean;
}

/** A tree node's children: undefined for a leaf, 'loading' while a
 * branch's are not there yet (lazy). */
export type TreeChildren<T> = readonly T[] | 'loading' | undefined;

/** A list's or a table's rows. */
export function flatRows<T>(items: readonly T[], getKey: (item: T) => string): FlatRow<T>[] {
  return items.map((item, i) => ({ key: getKey(item), item, level: 0, posinset: i + 1, setsize: items.length }));
}

/** A tree's rows: each node, then the rows of its children when it is
 * expanded (a placeholder while they load). */
export function flattenTree<T>(
  roots: readonly T[],
  getKey: (item: T) => string,
  childrenOf: (item: T) => TreeChildren<T>,
  expanded: ReadonlySet<string>,
): FlatRow<T>[] {
  const out: FlatRow<T>[] = [];
  const walk = (nodes: readonly T[], level: number, parent: string | undefined) => {
    nodes.forEach((item, i) => {
      const key = getKey(item);
      const children = childrenOf(item);
      const open = children !== undefined && expanded.has(key);
      out.push({ key, item, level, parent, expanded: children === undefined ? undefined : open, posinset: i + 1, setsize: nodes.length });
      if (!open) return;
      if (children === 'loading')
        out.push({ key: `${key}\u0000loading`, item, level: level + 1, parent: key, posinset: 1, setsize: 1, loading: true });
      else walk(children, level + 1, key);
    });
  };
  walk(roots, 0, undefined);
  return out;
}

/** The column a table is sorted by, and which way. */
export interface SortDescriptor {
  column: string;
  direction: 'ascending' | 'descending';
}

/** The sort after a click on column's header: the other way on the
 * column sorted by, else ascending. */
export function nextSort(current: SortDescriptor | null | undefined, column: string): SortDescriptor {
  if (current?.column !== column) return { column, direction: 'ascending' };
  return { column, direction: current.direction === 'ascending' ? 'descending' : 'ascending' };
}

/** items in compare's order, or its reverse; rows that compare equal keep
 * their order. items itself without compare. */
export function sortItems<T>(
  items: readonly T[],
  compare: ((a: T, b: T) => number) | undefined,
  direction: SortDescriptor['direction'],
): readonly T[] {
  if (!compare) return items;
  const sign = direction === 'descending' ? -1 : 1;
  return items
    .map((item, i) => [item, i] as const)
    .sort((a, b) => sign * compare(a[0], b[0]) || a[1] - b[1])
    .map(([item]) => item);
}

/** The rows PageUp and PageDown move: those in view less one; 10 while the
 * view has not been laid out. */
export function pageRows(viewHeight: number, rowHeight: number): number {
  return viewHeight > 0 && rowHeight > 0 ? Math.max(1, Math.floor(viewHeight / rowHeight) - 1) : 10;
}
