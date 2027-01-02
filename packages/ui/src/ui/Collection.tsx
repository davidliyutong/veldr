import { isDomElement, commandWindow, useWindow } from '../window';
// The kit's collections: List (rows one under another), Tree (rows nested,
// expanded and collapsed, children loaded when asked for) and Table (rows
// under column headers that sort them, nested as a tree's when they have
// children), on one model
// (docs/features/52-ui-components.md#selection):
//
// - One row is the Tab stop (a roving tabindex), drawn with the focus ring;
//   Tab and Shift+Tab leave the rows. ↑ ↓ Home End PageUp PageDown move
//   (Shift extends the selection); in a tree ← collapses a branch or goes
//   to the parent and → expands it or goes to its first child; elsewhere
//   ← → go through a row's own controls. Letters typed within TYPEAHEAD_MS
//   of each other name the next row, from the focused one on, whose text
//   (textValue) starts with them. Space selects the row or not (checks it
//   in the selection mode), Enter opens it (onAction), F2 renames it,
//   Delete (⌘⌫ on macOS) deletes it or the selection it is part of (the
//   caller makes that undoable), ⌘/Ctrl+A selects every row, Escape clears
//   the selection and ends the selection mode.
// - The selection is ui/useSelection.ts's: a plain click opens the row and
//   ends the selection, ⌘/Ctrl toggles a row, Shift takes a range in the
//   order drawn, rows hidden (filtered out, folded) leave it, a menu on a
//   row of it acts on all of it.
// - The selection mode (useSelectionMode; its header toggle SelectToggle,
//   or Select in a row's menu, touch screens' way in): a check box before
//   every row, a click only checks a row, and the SelectionBar in place of
//   the header's second row (header): Select all, the count, the caller's
//   actions on the rows (batchActions), Done.
// - Menus of two layers, opened by a right click, Shift+F10 or the menu
//   key, and a finger's long press: a row's (rowMenu; on the selection
//   when the row is part of it) and the empty space's (blankMenu: the
//   panel's actions and view options). A row's "⋯" opens its menu too.
// - A press on the empty space dragged selects the rows a band crosses
//   (useMarquee), adding them with Shift or ⌘/Ctrl; Escape puts back the
//   selection the drag began from.
// - A first load draws placeholder rows of the rows' height (loading); the
//   space they took stays reserved, so the content does not jump in. No
//   rows and a failure draw the kit's states (States.tsx).
// - windowed: only the rows in view (and the one with the keyboard) are
//   drawn, each rowHeight high (core/sizes.ts useSize('row'), which follows
//   the density), for lists of thousands of rows; otherwise every row is
//   drawn, at least the density's row high (--h-row).
// - Rows that stand for objects (refOf) are dragged as them (the row, or
//   the selection it is part of; objectTransfer.ts), to whatever target
//   takes them (DropTarget.tsx), with a pointer that hovers (a finger's
//   long press is the row's menu); ⌘X (Ctrl+X) cuts them instead, to be
//   pasted where they go, and shows them cut until then (Escape leaves
//   the cut).
//
// React Aria's useGridList, useTree and useTable are not used. Their
// selection is not 52's (a click selects and a double click opens, or a
// click toggles while anything is selected; a finger's long press starts
// selecting, where 52 opens the row's menu); their rows ride on usePress,
// which stops the clicks and mouse downs the band, the list's own space and
// the callers' handlers need; their collections keep the selection in
// React Stately's manager, where callers keep theirs in a store, and
// PageUp/PageDown read laid-out elements a windowed list does not have.
// Their useTypeSelect is private in react-aria 3.54 and waits 1000 ms. The
// keys are selection.ts's navigationKey and TypeAhead.
import {
  isValidElement,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactElement,
  type ReactNode,
  type SyntheticEvent,
} from 'react';
import { ArrowDown, ArrowUp, Check, ChevronRight, Ellipsis, ListChecks } from 'lucide-react';
import { mergeProps } from 'react-aria';
import { openMenu, type MenuEntry } from '../contextMenu';
import { t } from '../i18n/kit';
import { isMac } from '@workspace/input/keys';
import { revealTop, useScrollView, visibleRange } from '../lib/windowed';
import type { ObjectRef } from '../objects';
import {
  flatRows,
  flattenTree,
  nextSort,
  pageRows,
  sortItems,
  type FlatRow,
  type SortDescriptor,
  type TreeChildren,
} from './collectionRows';
import { IconButton, IconButtonSize } from './IconButton';
import { List as ListContainer, type ListContainerProps } from './ListRow';
import { clearCut, cutObjects, isCut, startObjectDrag, useCut } from './objectTransfer';
import { showToast } from './toast';
import { SelectionBar } from './SelectionBar';
import {
  clickSelection,
  navigationKey,
  selectBand,
  selectOnly,
  selectRange,
  selectToggle,
  targetsOf,
  TypeAhead,
  type NavRow,
  type Selection,
} from './selection';
import { EmptyState, ErrorState } from './States';
import { useContextMenuTrigger } from './useContextMenuTrigger';
import { bandRows, Marquee, useMarquee } from './useMarquee';
import { SEL_ID, useSelection, type SelectionStore } from './useSelection';

/** Placeholder rows a first load draws (CollectionProps.loading). */
export const PLACEHOLDER_ROWS = 3;

/** The rows a menu, an action or a key acts on: their keys, their items,
 * and with refOf the references of what they stand for (for commandsFor
 * and commandItem). */
export interface CollectionTargets<T> {
  keys: string[];
  items: T[];
  refs: ObjectRef[];
}

/** What a row's renderer knows of the row. */
export interface RowState {
  key: string;
  /** The row has the keyboard's stop. */
  focused: boolean;
  /** Selected (checked, in the selection mode). */
  selected: boolean;
  /** The selection mode is on: the row shows its check box. */
  selecting: boolean;
  /** The row shown now (currentKey). */
  current: boolean;
  /** Its depth in a tree; 0 elsewhere. */
  level: number;
  /** A branch's state; undefined for a leaf. */
  expanded?: boolean;
}

/** A list's selection mode, on or off; made by useSelectionMode, given to
 * the list (selectionMode) and to its header's toggle (SelectToggle). */
export interface SelectionModeControl {
  readonly on: boolean;
  set(on: boolean): void;
  /** Always on (a checklist in a dialog): no Done, and Escape is left to
   * what holds the list. */
  readonly fixed?: boolean;
}

/** What every collection takes. */
export interface CollectionProps<T> {
  /** Its accessible name. */
  label: string;
  items: readonly T[];
  /** A row's key: unique, the same for the same object over time. */
  getKey(item: T): string;
  /** What type-ahead matches: the row's name as shown. */
  textValue(item: T): string;
  /** The reference of the object a row stands for, given to the menus
   * and the batch actions (refs); its rows are then dragged and cut (⌘X)
   * as their objects. */
  refOf?(item: T): ObjectRef;
  /** false: rows are not dragged nor cut as their objects (refOf). */
  dragRows?: boolean;
  /** Opens a row: a plain click, Enter (a tree's branch without it
   * expands or collapses). */
  onAction?(key: string, item: T): void;
  /** The row shown now (aria-current). */
  currentKey?: string;
  /** Several rows can be selected together. */
  multiple?: boolean;
  /** The selection kept by the caller (a store); here otherwise. */
  selection?: SelectionStore;
  /** A plain click selects its row (rows that open nothing). */
  selectOnClick?: boolean;
  /** Whether a row can be selected; every row by default. A row that is no
   * object of its own (a group's head) is never selected: no check box,
   * not counted, not taken by Select all, a range or a band, and its menu
   * acts on it alone. */
  selectable?(item: T): boolean;
  /** A press outside the list keeps the selection. */
  keepOutside?: boolean;
  /** The selection mode (useSelectionMode); with it, a row's menu offers
   * Select. */
  selectionMode?: SelectionModeControl;
  /** The actions on the rows selected, in the selection bar. */
  batchActions?(targets: CollectionTargets<T>): ReactNode;
  /** F2 on a row. */
  onRename?(key: string, item: T): void;
  /** Delete on a row: it, or the selection it is part of. The caller
   * makes it undoable (undoToast) or asks (docs/features/52, Guards). */
  onDelete?(targets: CollectionTargets<T>): void;
  /** A row's menu: on the selection when the row is part of it (each item
   * counts the rows it applies to). */
  rowMenu?(targets: CollectionTargets<T>): MenuEntry[];
  /** The empty space's menu: the panel's actions and view options. */
  blankMenu?(): MenuEntry[];
  /** Above the rows: the header's second row (a filter field); the
   * selection bar takes its place while it shows. */
  header?: ReactNode;
  /** Loading: a first load (no items yet) draws placeholder rows. Given
   * at all, the space of placeholderRows rows stays reserved. */
  loading?: boolean;
  placeholderRows?: number;
  /** What shows when there are no rows: a line, drawn in an EmptyState,
   * or an EmptyState of the caller's (with its next step). */
  empty?: ReactNode;
  /** A failure in place of the rows: why, drawn in an ErrorState with
   * onRetry, or an ErrorState of the caller's. */
  error?: ReactNode;
  onRetry?(): void;
  /** Only the rows in view are drawn, every row rowHeight high
   * (useSize('row')); initialHeight is the view's height until measured. */
  windowed?: { rowHeight: number; initialHeight?: number };
  className?: string;
}

/** The pieces of a row the collection makes, which each kind places. */
interface RowParts {
  /** The check box, in the selection mode. */
  check: ReactNode;
  /** The row's own controls and its "⋯". */
  trailing: ReactNode;
}

interface ViewProps<T> extends CollectionProps<T> {
  kind: 'list' | 'tree' | 'table';
  /** Rows nested in branches: a tree's, or a table's drawn as one. */
  nested?: boolean;
  rows: readonly FlatRow<T>[];
  cells(row: FlatRow<T>, state: RowState, parts: RowParts): ReactNode;
  /** A table's column headers. */
  head?(selecting: boolean): ReactNode;
  rowClass?: string;
  gridStyle?: CSSProperties;
  onToggle?(key: string, open: boolean): void;
  rowActions?(item: T, state: RowState): ReactNode;
}

/** Fields keep their keys. */
const FIELD = 'textarea, select, [contenteditable]:not([contenteditable="false"]), input:not([type="checkbox"]):not([type="radio"])';
/** What a click on does not open the row, and what ← → go through. */
const CONTROL = 'button, a[href], input, textarea, select, [role="button"], [tabindex]';
const ROW = `[role="row"][${SEL_ID}]`;

const isField = (el: EventTarget | null) => isDomElement(el) && !!el.closest(FIELD);
const deleteKey = (e: { key: string; metaKey: boolean }) => e.key === 'Delete' || (isMac && e.metaKey && e.key === 'Backspace');
const levelStyle = (level: number) => ({ '--ui-level': level }) as CSSProperties;

/** Where a menu opens and how it was asked for (openMenu's first argument). */
type MenuAt = Parameters<typeof openMenu>[0];

/** handlers that act only on events from outside the rows (the empty
 * space's menu). */
function outsideRows<P extends object>(props: P): P {
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(props)) {
    out[name] =
      typeof value === 'function' && /^on[A-Z]/.test(name)
        ? (e: SyntheticEvent) => {
            if (!(isDomElement(e.target) && e.target.closest(ROW))) (value as (e: SyntheticEvent) => void)(e);
          }
        : value;
  }
  return out as P;
}

/** The selection mode's state, for a list and its header's toggle. */
export function useSelectionMode(initial = false): SelectionModeControl {
  const [on, setOn] = useState(initial);
  return useMemo(() => ({ on, set: setOn }), [on]);
}

/** The header's Select toggle: turns the list's selection mode on and off. */
export function SelectToggle({ mode }: { mode: SelectionModeControl }) {
  return (
    <IconButton
      icon={ListChecks}
      label={t('ui.selection.select')}
      pressed={mode.on}
      onPress={() => mode.set(!mode.on)}
      data-select-toggle=""
    />
  );
}

/** Whether rows are dragged with this pointer: not on a touch screen alone,
 * where a long press opens a row's menu. */
function pointerDrags(): boolean {
  return (
    typeof commandWindow() === 'undefined' ||
    typeof commandWindow().matchMedia !== 'function' ||
    !commandWindow().matchMedia('(hover: none)').matches
  );
}

function CollectionRow({
  rowKey,
  className,
  focused,
  selected,
  current,
  aria,
  style,
  menu,
  onClick,
  drag,
  cut,
  children,
}: {
  rowKey: string;
  className: string;
  focused: boolean;
  selected: boolean | undefined;
  current: boolean;
  aria: { level?: number; expanded?: boolean; posinset?: number; setsize?: number; rowindex?: number };
  style?: CSSProperties;
  menu?: (at: MenuAt) => void;
  onClick(ev: MouseEvent<HTMLDivElement>): void;
  /** The objects a drag of the row carries (refOf). */
  drag?: () => ObjectRef[];
  cut?: boolean;
  children: ReactNode;
}) {
  const trigger = useContextMenuTrigger<HTMLDivElement>((at) => menu?.(at), { isDisabled: !menu });
  return (
    <div
      {...mergeProps(trigger, { onClick })}
      role="row"
      className={className}
      {...{ [SEL_ID]: rowKey }}
      tabIndex={focused ? 0 : -1}
      aria-selected={selected}
      aria-current={current || undefined}
      aria-level={aria.level}
      aria-expanded={aria.expanded}
      aria-posinset={aria.posinset}
      aria-setsize={aria.setsize}
      aria-rowindex={aria.rowindex}
      data-cut={cut || undefined}
      draggable={drag ? true : undefined}
      onDragStart={
        drag &&
        ((ev) => {
          // A field in the row (a rename) selects its text instead.
          if (isField(ev.target)) return;
          const refs = drag();
          if (!refs.length) return ev.preventDefault();
          startObjectDrag(ev.dataTransfer, refs);
          ev.dataTransfer.effectAllowed = 'copyMove';
        })
      }
      style={style}
    >
      {children}
    </div>
  );
}

const SKELETON_WIDTHS = ['62%', '44%', '72%'];

/** A row of a first load, or of a branch's children loading. */
function PlaceholderRow({ index, level = 0, style }: { index: number; level?: number; style?: CSSProperties }) {
  return (
    <div
      role="row"
      aria-hidden="true"
      className="ui-collection-row ui-collection-placeholder"
      data-placeholder=""
      style={{ ...levelStyle(level), ...style }}
    >
      <span className="ui-skeleton" style={{ width: SKELETON_WIDTHS[index % SKELETON_WIDTHS.length] }} />
    </div>
  );
}

/** The placeholder rows of a first load, for a list that draws its rows
 * itself (a tree with drags of its own, a list of sections): count rows,
 * each rowHeight high (useSize('row')), else the density's row high, so the
 * content that comes does not jump in. Hidden from assistive technology:
 * the list says it is busy. */
export function PlaceholderRows({ count = PLACEHOLDER_ROWS, rowHeight }: { count?: number; rowHeight?: number }): ReactElement {
  return (
    <div className="ui-placeholder-rows" aria-hidden="true" data-placeholder-rows="">
      {Array.from({ length: count }, (_, i) => (
        <PlaceholderRow key={i} index={i} style={rowHeight ? { height: rowHeight, minHeight: 0 } : undefined} />
      ))}
    </div>
  );
}

/** A state (empty, failed) where the rows go. */
function StateRow({ children }: { children: ReactNode }) {
  return (
    <div role="row" className="ui-collection-state">
      <div role="gridcell">{children}</div>
    </div>
  );
}

function View<T>(p: ViewProps<T>): ReactElement {
  const document = useWindow()?.document;

  const { kind, rows } = p;
  const nested = kind === 'tree' || !!p.nested;
  const multiple = !!p.multiple;
  const mode = multiple && !!p.selectionMode?.on;
  const fixed = mode && !!p.selectionMode?.fixed;
  const windowed = p.windowed;
  const h = windowed?.rowHeight ?? 0;

  const keys = useMemo(() => rows.filter((r) => !r.loading).map((r) => r.key), [rows]);
  const byKey = useMemo(() => new Map(rows.filter((r) => !r.loading).map((r) => [r.key, r] as const)), [rows]);
  const indexOf = useMemo(() => new Map(rows.map((r, i) => [r.key, i] as const)), [rows]);
  // The rows that can be selected: the selection's (selectable).
  const selectable = p.selectable;
  const canPick = useCallback(
    (key: string) => {
      const r = byKey.get(key);
      return !!r && (!selectable || selectable(r.item));
    },
    [byKey, selectable],
  );
  const pickable = useMemo(() => (selectable ? keys.filter(canPick) : keys), [selectable, keys, canPick]);

  const sel = useSelection({
    ids: pickable,
    store: p.selection,
    enabled: multiple,
    selectOnClick: p.selectOnClick,
    keepOutside: mode || p.keepOutside,
  });
  const grid = sel.listProps.ref;
  const scroller = useRef<HTMLDivElement | null>(null);
  const view = useScrollView(windowed?.initialHeight ?? 0, windowed ? h : undefined);
  const viewRef = view.ref;
  const setScroller = useCallback(
    (el: HTMLDivElement | null) => {
      scroller.current = el;
      if (windowed) viewRef(el);
    },
    [windowed, viewRef],
  );
  const typeahead = useMemo(() => new TypeAhead(), []);

  // The row with the keyboard's stop: the one focused last, else the
  // selection's cursor, else the one at the place the last one was.
  const [focusKey, setFocusKey] = useState<string>();
  const lastIndex = useRef(0);
  const roving =
    focusKey !== undefined && byKey.has(focusKey)
      ? focusKey
      : sel.cursor !== undefined && byKey.has(sel.cursor)
        ? sel.cursor
        : keys.length
          ? keys[Math.min(lastIndex.current, keys.length - 1)]
          : undefined;
  useEffect(() => {
    const i = roving === undefined ? -1 : keys.indexOf(roving);
    if (i >= 0) lastIndex.current = i;
  }, [roving, keys]);

  const rowEl = (key: string) => grid.current?.querySelector<HTMLElement>(`[role="row"][${SEL_ID}="${CSS.escape(key)}"]`) ?? null;

  // Focus moved to a row not drawn yet (windowed) lands once it is.
  const pending = useRef<string | undefined>(undefined);
  const [, setFocusGen] = useState(0);
  const focusRow = (key: string) => {
    setFocusKey(key);
    const el = scroller.current;
    const i = indexOf.get(key);
    if (windowed && el && i !== undefined) el.scrollTop = revealTop(el.scrollTop, el.clientHeight, i * h, (i + 1) * h);
    const row = rowEl(key);
    if (row) row.focus();
    else {
      pending.current = key;
      setFocusGen((n) => n + 1);
    }
  };

  // The keyboard stays in the list when its row goes (deleted, folded) or an
  // inline editor inside a row unmounts without changing row keys.
  const focusInside = useRef(false);
  const lostFrom = useRef<Element | undefined>(undefined);
  useLayoutEffect(() => {
    if (pending.current === undefined && lostFrom.current === undefined && !focusInside.current) return;
    if (pending.current !== undefined) {
      const row = rowEl(pending.current);
      if (row) {
        pending.current = undefined;
        row.focus();
      }
      return;
    }
    const lost = lostFrom.current;
    lostFrom.current = undefined;
    const active = document.activeElement;
    if (!((lost && !lost.isConnected) || focusInside.current) || (active && active !== document.body) || roving === undefined) return;
    rowEl(roving)?.focus({ preventScroll: true });
  });

  const targetsFor = (ks: string[]): CollectionTargets<T> => {
    const items = ks.map((k) => byKey.get(k)!.item);
    return { keys: ks, items, refs: p.refOf ? items.map((item) => p.refOf!(item)) : [] };
  };

  // Rows that stand for objects are dragged and cut as them: the row, or
  // the selection it is part of (checked rows, in the selection mode).
  const objects = !!p.refOf && p.dragRows !== false;
  const cut = useCut();
  const objectKeys = (key: string): string[] => (multiple && canPick(key) ? targetsOf(sel.state, key, keys) : [key]);
  const dragRefs = objects && pointerDrags() ? (key: string) => targetsFor(objectKeys(key)).refs : undefined;

  const act = (key: string) => {
    const row = byKey.get(key);
    if (!row) return;
    if (p.onAction) p.onAction(key, row.item);
    else if (row.expanded !== undefined) p.onToggle?.(key, !row.expanded);
  };

  const moveTo = (to: string, extend: boolean, at: string | undefined) => {
    if (multiple) {
      const s = sel.state;
      if (extend) sel.set(selectRange(s.anchor ? s : { ...s, anchor: at ?? to }, keys, to));
      else if (mode) sel.set({ ...s, cursor: to, anchor: to });
      else sel.set({ selection: p.selectOnClick ? [to] : [], cursor: to, anchor: to });
    }
    focusRow(to);
  };

  const page = () => {
    const el = scroller.current;
    if (!el) return pageRows(0, 0);
    const one = windowed ? h : roving !== undefined ? (rowEl(roving)?.offsetHeight ?? 0) : 0;
    return pageRows(el.clientHeight, one);
  };

  // Tab leaves the rows: from the edge past them, the browser moves on.
  const leave = (back: boolean) =>
    scroller.current?.querySelector<HTMLElement>(`[data-edge="${back ? 'start' : 'end'}"]`)?.focus({ preventScroll: true });

  const endMode = () => p.selectionMode?.set(false);
  // Lazily built on first keydown and reused across arrow/typeahead strokes
  // until rows or textValue identity changes.
  const navRowsCache = useRef<{ rows: readonly FlatRow<T>[]; textValue: CollectionProps<T>['textValue']; navRows: NavRow[] } | null>(null);

  const onKeyDown = (ev: KeyboardEvent<HTMLDivElement>) => {
    // A row's menu key opened its menu.
    if (ev.defaultPrevented) return;
    const target = ev.target as HTMLElement;
    if (isField(target)) return;
    const found = target.closest<HTMLElement>(ROW);
    const row = found && scroller.current?.contains(found) ? found : null;
    const rowKey = row?.getAttribute(SEL_ID) ?? undefined;
    const at = rowKey ?? roving;
    const onRow = !!row && target === row;
    const plain = !ev.metaKey && !ev.ctrlKey && !ev.altKey;
    const mod = isMac ? ev.metaKey && !ev.ctrlKey : ev.ctrlKey && !ev.metaKey;
    const consume = () => {
      ev.preventDefault();
      ev.stopPropagation();
    };

    if (ev.key === 'Tab' && plain) {
      if (row) leave(ev.shiftKey);
      return;
    }
    // ← → through a row's own controls (a tree's row itself folds).
    if (row && plain && !ev.shiftKey && (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight') && (!nested || !onRow)) {
      const controls = [...row.querySelectorAll<HTMLElement>(CONTROL)].filter((el) => el !== row);
      const i = controls.findIndex((el) => el === target || el.contains(target));
      const next = ev.key === 'ArrowRight' ? controls[i + 1] : i === 0 ? row : i > 0 ? controls[i - 1] : undefined;
      next?.focus();
      return consume();
    }
    let navRows: NavRow[];
    const cachedNav = navRowsCache.current;
    if (cachedNav && cachedNav.rows === rows && cachedNav.textValue === p.textValue) {
      navRows = cachedNav.navRows;
    } else {
      navRows = rows.map((r) => ({
        id: r.key,
        parent: r.parent,
        expanded: r.expanded,
        label: r.loading ? undefined : p.textValue(r.item),
        skip: r.loading,
      }));
      navRowsCache.current = { rows, textValue: p.textValue, navRows };
    }
    const nav = navigationKey(ev, navRows, at, { page: page(), multi: multiple, typeahead, mac: isMac });
    if (nav) {
      if (nav.kind === 'move') moveTo(nav.to, nav.extend, at);
      else if (nav.kind === 'expand') p.onToggle?.(nav.id, true);
      else if (nav.kind === 'collapse') p.onToggle?.(nav.id, false);
      else if (nav.kind === 'selectAll') sel.selectAll();
      else if (ev.key === 'ArrowRight' && row && onRow) row.querySelector<HTMLElement>(CONTROL)?.focus();
      return consume();
    }
    // ⌘X (Ctrl+X) cuts the row's objects, or the selection's, to be
    // pasted where they go (DropTarget.tsx).
    if (objects && mod && !ev.altKey && !ev.shiftKey && (ev.key ?? '').toLowerCase() === 'x' && at !== undefined && byKey.has(at)) {
      const s = sel.state;
      const picked = new Set(s.selection);
      const ks = rowKey !== undefined ? objectKeys(rowKey) : picked.size ? keys.filter((k) => picked.has(k)) : [at];
      const refs = targetsFor(ks).refs;
      if (refs.length && cutObjects(refs)) showToast(t('ui.drop.cut', { n: refs.length, key: isMac ? '⌘V' : 'Ctrl+V' }), 'info');
      return consume();
    }
    if (ev.key === 'Escape' && plain && !ev.shiftKey) {
      // What was cut from here first.
      if (objects && cut?.length && rows.some((row) => !row.loading && isCut(p.refOf!(row.item), cut))) {
        clearCut();
        return consume();
      }
      if (mode && fixed) return;
      if (mode) {
        endMode();
        return consume();
      }
      if (multiple && sel.count) {
        sel.clear();
        return consume();
      }
      return;
    }
    if (at === undefined) return;
    if (ev.key === ' ' && multiple && (plain || mod) && !ev.shiftKey && (onRow || target === grid.current)) {
      sel.set(selectToggle(sel.state, at));
      return consume();
    }
    if (ev.key === 'Enter' && plain && !ev.shiftKey && onRow) {
      act(at);
      return consume();
    }
    if (ev.key === 'F2' && plain && !ev.shiftKey && p.onRename) {
      const r = byKey.get(at);
      if (!r) return;
      p.onRename(at, r.item);
      return consume();
    }
    if (deleteKey(ev) && p.onDelete) {
      // On a row: it, or the selection it is part of; on the list itself
      // (after a click with a modifier): the selection.
      const s = sel.state;
      const picked = new Set(s.selection);
      const ks = rowKey !== undefined ? targetsOf(s, rowKey, keys) : picked.size ? keys.filter((k) => picked.has(k)) : [at];
      p.onDelete(targetsFor(ks));
      return consume();
    }
  };

  // Tab into the rows lands on their one stop, not on a control of
  // another row; a press focuses what it presses.
  const pressing = useRef(false);
  const onPointerDownCapture = () => {
    pressing.current = true;
    setTimeout(() => (pressing.current = false), 0);
  };
  const onFocus = (ev: FocusEvent<HTMLDivElement>) => {
    focusInside.current = true;
    const target = ev.target as HTMLElement;
    const found = target.closest<HTMLElement>(ROW);
    const sc = scroller.current;
    if (!found || !sc?.contains(found)) return;
    // Tab lands on the first control the browser finds: a control of a row
    // (rows other than the stop are not Tab stops themselves).
    const from = ev.relatedTarget as Node | null;
    const stop = roving !== undefined ? rowEl(roving) : null;
    if (!pressing.current && target !== found && !(from && sc.contains(from)) && !isField(target) && stop) {
      stop.focus();
      return;
    }
    const key = found.getAttribute(SEL_ID)!;
    if (key !== focusKey) setFocusKey(key);
  };
  const onBlur = (ev: FocusEvent<HTMLDivElement>) => {
    const to = ev.relatedTarget as Node | null;
    if (to && grid.current?.contains(to)) return;
    focusInside.current = false;
    if (!to) lostFrom.current = ev.target as Element;
  };

  const rowClick = (ev: MouseEvent<HTMLDivElement>, key: string) => {
    // A long press's click, after its menu.
    if (ev.defaultPrevented) return;
    const r = byKey.get(key);
    if (!r) return;
    setFocusKey(key);
    const target = ev.target as Element;
    if (target.closest('[data-disclosure]')) {
      if (r.expanded !== undefined) p.onToggle?.(key, !r.expanded);
      return;
    }
    const control = target.closest(CONTROL);
    if (control && control !== ev.currentTarget && ev.currentTarget.contains(control)) return;
    const pick = multiple && canPick(key);
    if (mode && pick) {
      if (clickSelection(ev) === 'only') sel.set(selectToggle(sel.state, key));
      else sel.click(ev, key);
      return;
    }
    if (pick && !mode && sel.click(ev, key)) return;
    // A row that is not selected opens with a plain click only.
    if (!pick && multiple && clickSelection(ev) !== 'only') return;
    act(key);
  };

  const hasRowMenu = !!p.rowMenu || (multiple && !!p.selectionMode);
  const openRowMenu = (key: string, at: MenuAt) => {
    if (!byKey.has(key)) return;
    setFocusKey(key);
    const pick = multiple && canPick(key);
    let ks: string[];
    if (!pick) ks = [key];
    else if (mode) {
      const checked = new Set(sel.state.selection);
      ks = checked.has(key) ? keys.filter((k) => checked.has(k)) : [key];
    } else ks = sel.menu(key);
    const entries: MenuEntry[] = p.rowMenu ? [...p.rowMenu(targetsFor(ks))] : [];
    const sm = p.selectionMode;
    if (pick && sm && !mode) {
      const several = ks.length > 1;
      entries.push('sep', {
        label: t('ui.selection.select'),
        icon: <ListChecks />,
        run: () => {
          sm.set(true);
          if (!several) sel.set(selectOnly(key));
        },
      });
    }
    // Not the empty space's menu, whatever this one has.
    at.stopPropagation();
    openMenu(at, entries);
  };
  const openFromButton = (key: string, e: MouseEvent<HTMLButtonElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    openRowMenu(key, {
      clientX: r.left,
      clientY: r.bottom,
      type: 'click',
      preventDefault: () => e.preventDefault(),
      stopPropagation: () => e.stopPropagation(),
    });
  };

  const blankTrigger = useContextMenuTrigger<HTMLDivElement>((at) => openMenu(at, p.blankMenu?.() ?? []), { isDisabled: !p.blankMenu });

  // The band: what it covers is reckoned from the rows' offsets when
  // windowed (rows out of view have no elements), else from the elements.
  const bandBase = useRef<Selection>({ selection: [] });
  const marquee = useMarquee({
    scroller,
    enabled: multiple,
    rowSelector: ROW,
    rowsIn: (top, bottom) => {
      const el = scroller.current;
      if (!el) return [];
      if (!windowed) return bandRows(el, top, bottom, SEL_ID);
      const out: string[] = [];
      for (let i = Math.max(0, Math.floor(top / h)); i < Math.min(rows.length, Math.ceil(bottom / h)); i++)
        if (!rows[i].loading) out.push(rows[i].key);
      return out;
    },
    onBand: (ids, additive) => sel.set(selectBand(bandBase.current, ids, additive)),
    onCancel: () => sel.set(bandBase.current),
  });
  const onScrollerPointerDown = (ev: PointerEvent<HTMLDivElement>) => {
    // Before a plain press on the space clears it: what Escape puts back.
    bandBase.current = sel.state;
    marquee.onPointerDown(ev);
  };

  // Leaving the selection mode leaves nothing checked.
  const wasMode = useRef(mode);
  const clear = sel.clear;
  useEffect(() => {
    if (wasMode.current && !mode) clear();
    wasMode.current = mode;
  }, [mode, clear]);

  const showBar = multiple && (mode || sel.count > 0);
  const head = showBar ? (
    <SelectionBar
      count={sel.count}
      total={pickable.length}
      onSelectAll={(all) => (all ? sel.selectAll() : sel.clear())}
      onClear={sel.clear}
      onDone={mode && !fixed ? endMode : undefined}
    >
      {sel.count > 0 && p.batchActions?.(targetsFor(sel.selected))}
    </SelectionBar>
  ) : (
    p.header
  );
  const onHeadKeyDown = (ev: KeyboardEvent<HTMLDivElement>) => {
    if (!mode || fixed || ev.key !== 'Escape' || ev.defaultPrevented || isField(ev.target)) return;
    endMode();
    ev.preventDefault();
    ev.stopPropagation();
  };

  const trailingFor = (row: FlatRow<T>, state: RowState): ReactNode => {
    const actions = p.rowActions?.(row.item, state);
    if (!actions && !p.rowMenu) return null;
    return (
      <IconButtonSize.Provider value="sm">
        <span className="ui-collection-actions">
          {actions}
          {p.rowMenu && (
            <IconButton
              icon={Ellipsis}
              label={t('ui.row.more')}
              tabIndex={-1}
              hasPopup="menu"
              onPress={(e) => openFromButton(row.key, e)}
              data-row-menu=""
            />
          )}
        </span>
      </IconButtonSize.Provider>
    );
  };

  const renderRow = (row: FlatRow<T>, i: number, style?: CSSProperties) => {
    if (row.loading) return <PlaceholderRow key={row.key} index={i} level={row.level} style={style} />;
    const pick = multiple && canPick(row.key);
    const selected = pick && sel.isSelected(row.key);
    const state: RowState = {
      key: row.key,
      focused: row.key === roving,
      selected,
      selecting: mode,
      current: row.key === p.currentKey,
      level: row.level,
      expanded: row.expanded,
    };
    const check =
      mode && pick ? (
        <span className="ui-collection-check" data-check="" aria-hidden="true">
          {selected && <Check />}
        </span>
      ) : mode ? (
        <span className="ui-collection-check" data-no-check="" aria-hidden="true" />
      ) : null;
    const rowindex = windowed ? i + (kind === 'table' ? 2 : 1) : undefined;
    return (
      <CollectionRow
        key={row.key}
        rowKey={row.key}
        className={['ui-collection-row', p.rowClass].filter(Boolean).join(' ')}
        focused={state.focused}
        selected={pick ? selected : undefined}
        current={state.current}
        aria={
          nested
            ? {
                level: row.level + 1,
                expanded: row.expanded,
                posinset: row.posinset,
                setsize: row.setsize,
                rowindex: kind === 'tree' ? undefined : rowindex,
              }
            : { rowindex }
        }
        style={nested ? { ...levelStyle(row.level), ...style } : style}
        menu={hasRowMenu ? (at) => openRowMenu(row.key, at) : undefined}
        onClick={(ev) => rowClick(ev, row.key)}
        drag={dragRefs && (() => dragRefs(row.key))}
        cut={objects && !!cut?.length && isCut(p.refOf!(row.item), cut)}
      >
        {/* A row's own icon buttons are the inline size (IconButton.tsx). */}
        <IconButtonSize.Provider value="sm">{p.cells(row, state, { check, trailing: trailingFor(row, state) })}</IconButtonSize.Provider>
      </CollectionRow>
    );
  };

  const reserve = p.loading !== undefined ? (p.placeholderRows ?? PLACEHOLDER_ROWS) : 0;
  let content: ReactNode;
  if (p.error !== undefined && p.error !== null && p.error !== false)
    content = <StateRow>{isValidElement(p.error) ? p.error : <ErrorState onRetry={p.onRetry}>{p.error}</ErrorState>}</StateRow>;
  else if (!rows.length && p.loading)
    content = Array.from({ length: reserve }, (_, i) => <PlaceholderRow key={i} index={i} style={windowed ? { height: h } : undefined} />);
  else if (!rows.length)
    content =
      p.empty !== undefined && p.empty !== null && p.empty !== false ? (
        <StateRow>{isValidElement(p.empty) ? p.empty : <EmptyState>{p.empty}</EmptyState>}</StateRow>
      ) : null;
  else if (windowed) {
    const [first, last] = visibleRange(rows.length, h, view.top, view.height || rows.length * h);
    const shown: number[] = [];
    for (let i = first; i < last; i++) shown.push(i);
    // The keyboard's row stays drawn out of view, so Tab still finds it.
    const at = roving === undefined ? -1 : (indexOf.get(roving) ?? -1);
    if (at >= 0 && (at < first || at >= last)) shown.splice(at < first ? 0 : shown.length, 0, at);
    content = (
      <div className="ui-collection-window" style={{ height: rows.length * h }}>
        {shown.map((i) => renderRow(rows[i], i, { top: i * h, height: h }))}
      </div>
    );
  } else content = rows.map((r, i) => renderRow(r, i));

  // The placeholders' space, kept once the rows come: in pixels when
  // windowed, else in rows of the density's height (ui.css).
  const reserved = !reserve ? undefined : windowed ? { minHeight: reserve * h } : ({ '--ui-reserve': reserve } as CSSProperties);

  return (
    <div className={['ui-collection', p.className].filter(Boolean).join(' ')} data-collection={kind} data-selecting={mode ? '' : undefined}>
      {head !== undefined && head !== null && head !== false && (
        <div className="ui-collection-head" onKeyDown={onHeadKeyDown}>
          {head}
        </div>
      )}
      <div
        {...mergeProps(outsideRows(blankTrigger), { onKeyDown, onFocus, onBlur, onPointerDownCapture })}
        ref={grid}
        role={nested ? 'treegrid' : 'grid'}
        className="ui-collection-grid"
        aria-label={p.label}
        aria-multiselectable={multiple || undefined}
        aria-busy={p.loading || undefined}
        aria-rowcount={windowed ? keys.length + (kind === 'table' ? 1 : 0) : undefined}
        tabIndex={keys.length ? -1 : 0}
        style={p.gridStyle}
      >
        {p.head?.(mode)}
        <div
          ref={setScroller}
          role="rowgroup"
          className="ui-collection-body ui-marquee-host"
          style={reserved}
          data-collection-rows=""
          onPointerDown={onScrollerPointerDown}
          onMouseDown={mode ? undefined : sel.listProps.onMouseDown}
          onScroll={windowed ? view.onScroll : undefined}
        >
          <span className="ui-collection-edge" tabIndex={-1} data-edge="start" role="none" />
          {content}
          <span className="ui-collection-edge" tabIndex={-1} data-edge="end" role="none" />
          <Marquee rect={marquee.rect} />
        </div>
      </div>
    </div>
  );
}

/** A collection of rows, one under another. */
export interface ListCollectionProps<T> extends CollectionProps<T> {
  /** A row's content (RowContent). */
  renderRow(item: T, state: RowState): ReactNode;
  /** A row's own controls (IconButtons, drawn small), before its "⋯". */
  rowActions?(item: T, state: RowState): ReactNode;
  children?: undefined;
}

function ListCollection<T>(props: ListCollectionProps<T>): ReactElement {
  const { items, getKey, renderRow } = props;
  const rows = useMemo(() => flatRows(items, getKey), [items, getKey]);
  return (
    <View
      {...props}
      kind="list"
      rows={rows}
      cells={(row, state, parts) => (
        <div role="gridcell" className="ui-collection-cell">
          {parts.check}
          <span className="ui-collection-content">{renderRow(row.item, state)}</span>
          {parts.trailing}
        </div>
      )}
    />
  );
}

/** A collection (items), or a list of ListRows as before (children). */
export type ListProps<T> = ListCollectionProps<T> | ListContainerProps;

/** A list: with items, the kit's collection of rows (keyboard, selection,
 * menus, band, states); with children, a list of ListRows. */
export function List<T>(props: ListProps<T>): ReactElement {
  return props.items !== undefined ? <ListCollection {...props} /> : <ListContainer {...props} />;
}

/** A collection of rows nested in branches. */
export interface TreeProps<T> extends CollectionProps<T> {
  /** A node's children: undefined for a leaf, 'loading' while a branch's
   * are being fetched (start fetching on onExpandedChange). */
  childrenOf(item: T): TreeChildren<T>;
  /** The branches expanded (controlled); defaultExpanded otherwise. */
  expanded?: ReadonlySet<string>;
  defaultExpanded?: Iterable<string>;
  onExpandedChange?(expanded: ReadonlySet<string>, key: string, open: boolean): void;
  renderRow(item: T, state: RowState): ReactNode;
  rowActions?(item: T, state: RowState): ReactNode;
}

export function Tree<T>(props: TreeProps<T>): ReactElement {
  const { items, getKey, childrenOf, renderRow, onExpandedChange } = props;
  const [own, setOwn] = useState<ReadonlySet<string>>(() => new Set(props.defaultExpanded ?? []));
  const controlled = props.expanded !== undefined;
  const expanded = props.expanded ?? own;
  const rows = useMemo(() => flattenTree(items, getKey, childrenOf, expanded), [items, getKey, childrenOf, expanded]);
  const onToggle = (key: string, open: boolean) => {
    if (expanded.has(key) === open) return;
    const next = new Set(expanded);
    if (open) next.add(key);
    else next.delete(key);
    if (!controlled) setOwn(next);
    onExpandedChange?.(next, key, open);
  };
  return (
    <View
      {...props}
      kind="tree"
      rows={rows}
      onToggle={onToggle}
      cells={(row, state, parts) => (
        <div role="gridcell" className="ui-collection-cell">
          {parts.check}
          <span
            className="ui-tree-disclosure"
            data-disclosure={row.expanded !== undefined ? '' : undefined}
            data-open={row.expanded ? '' : undefined}
            aria-hidden="true"
          >
            {row.expanded !== undefined && <ChevronRight />}
          </span>
          <span className="ui-collection-content">{renderRow(row.item, state)}</span>
          {parts.trailing}
        </div>
      )}
    />
  );
}

/** A column of a Table. */
export interface TableColumn<T> {
  key: string;
  /** Its name, in its header. */
  header: string;
  /** A row's cell (a cell may hold the row's own controls). */
  cell(item: T, state: RowState): ReactNode;
  /** Its track of the rows' grid ('8rem', 'minmax(0, 2fr)'); an equal
   * share by default. */
  width?: string;
  align?: 'start' | 'end';
  /** Sorts the rows by it (its header sorts); without it, sortable leaves
   * sorting to the caller (onSortChange). */
  compare?(a: T, b: T): number;
  sortable?: boolean;
}

/** A collection of rows under column headers. */
export interface TableProps<T> extends CollectionProps<T> {
  columns: readonly TableColumn<T>[];
  /** The column sorted by (controlled; null: none); defaultSort otherwise. */
  sort?: SortDescriptor | null;
  defaultSort?: SortDescriptor;
  onSortChange?(sort: SortDescriptor): void;
  /** Rows nested in branches (a tree table, a process tree): a node's
   * children as a Tree's (undefined for a leaf, 'loading' while they are
   * fetched), its first column drawing the disclosure and the depth, the
   * keys a Tree's; siblings sort among themselves. */
  childrenOf?(item: T): TreeChildren<T>;
  /** The branches expanded (controlled); defaultExpanded otherwise. */
  expanded?: ReadonlySet<string>;
  defaultExpanded?: Iterable<string>;
  onExpandedChange?(expanded: ReadonlySet<string>, key: string, open: boolean): void;
}

export function Table<T>(props: TableProps<T>): ReactElement {
  const { columns, getKey, childrenOf, onExpandedChange } = props;
  const [own, setOwn] = useState<SortDescriptor | null>(props.defaultSort ?? null);
  const sort = props.sort !== undefined ? props.sort : own;
  const by = sort ? columns.find((c) => c.key === sort.column) : undefined;
  const order = (list: readonly T[]) => (sort && by ? sortItems(list, by.compare, sort.direction) : list);
  const items = useMemo(() => (sort && by ? sortItems(props.items, by.compare, sort.direction) : props.items), [props.items, by, sort]);
  const [ownOpen, setOwnOpen] = useState<ReadonlySet<string>>(() => new Set(props.defaultExpanded ?? []));
  const expanded = props.expanded ?? ownOpen;
  const rows = useMemo(
    () =>
      childrenOf
        ? flattenTree(
            items,
            getKey,
            (item) => {
              const children = childrenOf(item);
              return children === undefined || children === 'loading' ? children : order(children);
            },
            expanded,
          )
        : flatRows(items, getKey),
    // order follows sort and by.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [items, getKey, childrenOf, expanded, sort, by],
  );
  const onToggle = (key: string, open: boolean) => {
    if (expanded.has(key) === open) return;
    const next = new Set(expanded);
    if (open) next.add(key);
    else next.delete(key);
    if (props.expanded === undefined) setOwnOpen(next);
    onExpandedChange?.(next, key, open);
  };
  const setSort = (column: string) => {
    const next = nextSort(sort, column);
    if (props.sort === undefined) setOwn(next);
    props.onSortChange?.(next);
  };
  const more = !!props.rowMenu;
  const tracks = [...columns.map((c) => c.width ?? 'minmax(0, 1fr)'), ...(more ? ['var(--ui-table-more)'] : [])].join(' ');
  const align = (c: TableColumn<T>) => (c.align === 'end' ? 'end' : undefined);
  return (
    <View
      {...props}
      items={items}
      kind="table"
      nested={!!childrenOf}
      onToggle={childrenOf ? onToggle : undefined}
      rows={rows}
      rowClass="ui-table-row"
      gridStyle={{ '--ui-table-columns': tracks } as CSSProperties}
      head={(selecting) => (
        <div role="rowgroup" className="ui-table-head">
          <div role="row" className="ui-table-row" aria-rowindex={1}>
            {selecting && <div role="columnheader" className="ui-table-cell" aria-label={t('ui.selection.select')} />}
            {columns.map((c) => {
              const sortable = !!(c.compare || c.sortable);
              const dir = sort?.column === c.key ? sort.direction : undefined;
              return (
                <div
                  key={c.key}
                  role="columnheader"
                  className="ui-table-cell"
                  data-align={align(c)}
                  aria-sort={sortable ? (dir ?? 'none') : undefined}
                >
                  {sortable ? (
                    <button type="button" className="ui-table-sort" onClick={() => setSort(c.key)} data-sort-column={c.key}>
                      <span className="ellipsis">{c.header}</span>
                      {dir === 'ascending' && <ArrowUp aria-hidden="true" />}
                      {dir === 'descending' && <ArrowDown aria-hidden="true" />}
                    </button>
                  ) : (
                    <span className="ellipsis">{c.header}</span>
                  )}
                </div>
              );
            })}
            {more && <div role="columnheader" className="ui-table-cell" aria-label={t('ui.row.more')} />}
          </div>
        </div>
      )}
      cells={(row, state, parts) => (
        <>
          {parts.check && (
            <div role="gridcell" className="ui-table-cell">
              {parts.check}
            </div>
          )}
          {columns.map((c, i) => (
            <div key={c.key} role="gridcell" className="ui-table-cell" data-align={align(c)}>
              {childrenOf && i === 0 && (
                <span
                  className="ui-tree-disclosure"
                  data-disclosure={row.expanded !== undefined ? '' : undefined}
                  data-open={row.expanded ? '' : undefined}
                  aria-hidden="true"
                >
                  {row.expanded !== undefined && <ChevronRight />}
                </span>
              )}
              {c.cell(row.item, state)}
            </div>
          ))}
          {more && (
            <div role="gridcell" className="ui-table-cell">
              {parts.trailing}
            </div>
          )}
        </>
      )}
    />
  );
}
