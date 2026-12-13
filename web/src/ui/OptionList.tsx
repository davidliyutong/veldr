// The list of the kit's choices (options.ts): a dropdown's, a field's
// suggestions, the command palette's. It draws rows and nothing else: the
// field the keyboard is in (a search, the palette's input, the field a
// Combobox completes) owns the keys and names the row they are on with
// aria-activedescendant, so the list does not take the keyboard itself
// (but where no field is shown on a touch screen: `keyboard`).
//
// A row shows its icon, its label with the characters a query matched
// marked, its description (cut first when the row is too narrow; at its
// start for a path), a second line (its detail, or why it is disabled), its
// key, a button of its own, and a check: a box with several to choose, a
// mark on the one chosen. Group headers are rows of their own. Long lists
// stay fast: only the rows in view are drawn (lib/windowed.ts), each placed
// by its height (optionMetrics), and the row the keys move to is scrolled
// into view, the pointer's is not.
import { useLayoutEffect, useRef, useState, type MouseEvent, type MutableRefObject } from 'react';
import { Check, Plus } from 'lucide-react';
import { Highlight } from '../components/Highlight';
import type { MatchRange } from '../lib/match';
import { revealTop, rowOffsets, visibleRows } from '../lib/windowed';
import { disabledReasonText } from './disabled';
import { IconButton, IconButtonSize } from './IconButton';
import { itemDisabled, selectable, type DropdownItem, type DropdownRow } from './options';
import { TooltipTargets } from './Tooltip';

/** The rows' heights and tops, and the height they take together. */
export interface OptionMetrics {
  heights: number[];
  offsets: number[];
  total: number;
}

/** A second line: the item's detail, or why it cannot be chosen. */
function secondLine(item: DropdownItem): string | undefined {
  return item.disabledReason !== undefined ? disabledReasonText(item.disabledReason) : item.detail;
}

/** Where rows of rowPx go (a header headerPx, a row of two lines 1.75 rows). */
export function optionMetrics(rows: readonly DropdownRow[], rowPx: number, headerPx = rowPx): OptionMetrics {
  const two = Math.round(rowPx * 1.75);
  const heights = rows.map((r) => (r.kind === 'group' ? headerPx : r.kind === 'item' && secondLine(r.item) ? two : rowPx));
  const offsets = rowOffsets(heights);
  return { heights, offsets, total: offsets[offsets.length - 1] };
}

/** The class names of a look: a dropdown's rows, or the palette's (taller,
 * its own stylesheet's). */
const LOOKS = {
  picker: { list: 'picker-list', rows: 'picker-rows', row: 'picker-row', active: 'active', empty: 'picker-empty muted' },
  palette: { list: 'palette-list', rows: 'palette-rows', row: 'palette-item', active: 'sel', empty: 'muted pad' },
} as const;

export interface OptionListProps<V extends string> {
  /** Names the list (`${id}-list`) and its rows (optionId). */
  id: string;
  rows: readonly DropdownRow<V>[];
  metrics: OptionMetrics;
  /** The list's height; it scrolls beyond. None: as tall as its rows. */
  height?: number;
  /** The height it shows, when the room around it makes it shorter than
   * height (measured): the rows drawn are those in this. */
  viewHeight?: number;
  /** The keyboard's row (-1: none). */
  active: number;
  /** Set when a key moved the keyboard's row: it is scrolled into view. */
  reveal: MutableRefObject<boolean>;
  /** The pointer moved onto a row that can be chosen. */
  onActive(i: number): void;
  onPress(i: number, e: MouseEvent): void;
  /** The values chosen: checked with several, marked with one. */
  chosen?: ReadonlySet<string>;
  multiple?: boolean;
  /** aria-selected names the keyboard's row (a list of commands, where
   * nothing is chosen) rather than what is chosen. */
  selectsActive?: boolean;
  /** Its accessible name. */
  label: string;
  /** The list itself takes the keyboard (no field does): it can be
   * focused, and names the keyboard's row. */
  keyboard?: boolean;
  /** Shown when there is no row. */
  emptyText: string;
  look?: keyof typeof LOOKS;
  /** A context menu on a row that can be chosen. */
  onItemContextMenu?(e: MouseEvent, value: V): void;
  /** The list's element. */
  listRef?(el: HTMLDivElement | null): void;
}

/** The id of a list's row, for aria-activedescendant. */
export const optionId = (id: string, i: number) => `${id}-o${i}`;

export function OptionList<V extends string>(p: OptionListProps<V>) {
  const look = LOOKS[p.look ?? 'picker'];
  const { offsets, heights, total } = p.metrics;
  const list = useRef<HTMLDivElement | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const view = p.viewHeight ?? p.height ?? total;

  // The keyboard's row in view.
  useLayoutEffect(() => {
    const el = list.current;
    if (!p.reveal.current || !el || p.active < 0) return;
    p.reveal.current = false;
    const top = revealTop(el.scrollTop, view, offsets[p.active], offsets[p.active + 1]);
    if (top !== el.scrollTop) {
      el.scrollTop = top;
      setScrollTop(top);
    }
  }, [p.active, offsets, view]);

  const [from, to] = visibleRows(offsets, scrollTop, view);
  const options = p.rows.filter((r) => r.kind !== 'group').length;
  let pos = p.rows.slice(0, from).filter((r) => r.kind !== 'group').length;

  return (
    <div
      ref={(el) => {
        list.current = el;
        p.listRef?.(el);
      }}
      id={`${p.id}-list`}
      className={look.list}
      role="listbox"
      aria-label={p.label}
      aria-multiselectable={p.multiple || undefined}
      tabIndex={p.keyboard ? -1 : undefined}
      aria-activedescendant={p.keyboard && p.active >= 0 ? optionId(p.id, p.active) : undefined}
      style={p.height !== undefined ? { height: p.height } : undefined}
      onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
      // The keyboard stays in the field: a press on a row does not take it.
      onMouseDown={(e) => e.preventDefault()}
    >
      {p.rows.length === 0 ? (
        <div className={look.empty}>{p.emptyText}</div>
      ) : (
        <div className={look.rows} style={{ height: total }}>
          {p.rows.slice(from, to).map((r, k) => {
            const i = from + k;
            const style = { top: offsets[i], height: heights[i] };
            if (r.kind === 'group') {
              return (
                <div key={`g:${r.label}`} className="picker-group" style={style} role="presentation">
                  <span className="ellipsis">{r.label}</span>
                </div>
              );
            }
            pos++;
            const on = r.kind === 'item' && !!p.chosen?.has(r.item.value);
            const disabled = r.kind === 'item' && itemDisabled(r.item);
            const second = r.kind === 'item' ? secondLine(r.item) : undefined;
            return (
              <div
                key={r.kind === 'create' ? 'create' : `i:${r.item.value}`}
                id={optionId(p.id, i)}
                className={[look.row, i === p.active && look.active, disabled && 'disabled', second && 'two-line']
                  .filter(Boolean)
                  .join(' ')}
                style={style}
                role="option"
                data-option-index={i}
                data-value={r.kind === 'item' ? r.item.value : undefined}
                aria-selected={p.selectsActive ? i === p.active : on}
                aria-disabled={disabled || undefined}
                aria-setsize={options}
                aria-posinset={pos}
                onPointerMove={() => selectable(r) && i !== p.active && p.onActive(i)}
                onClick={(e) => p.onPress(i, e)}
                onContextMenu={(e) => {
                  if (!disabled && r.kind === 'item' && p.onItemContextMenu) {
                    e.preventDefault();
                    e.stopPropagation();
                    p.onItemContextMenu(e, r.item.value);
                  }
                }}
              >
                {r.kind === 'create' ? (
                  <>
                    <Plus className="picker-icon" />
                    <span className="picker-label ellipsis">{r.label}</span>
                  </>
                ) : (
                  <ItemContent
                    item={r.item}
                    ranges={r.ranges}
                    descriptionRanges={r.descriptionRanges}
                    on={on}
                    multiple={p.multiple}
                    second={second}
                  />
                )}
              </div>
            );
          })}
        </div>
      )}
      <TooltipTargets
        container={list}
        selector="[role='option']"
        placement="right"
        longPress={false}
        content={(el) => {
          const idx = Number(el.dataset.optionIndex);
          const r = Number.isInteger(idx) ? p.rows[idx] : undefined;
          if (!r || r.kind !== 'item') return undefined;
          if (r.item.title) return r.item.title;
          const cut = [...el.querySelectorAll<HTMLElement>('.ellipsis')].some((x) => x.scrollWidth > x.clientWidth);
          if (!cut) return undefined;
          const sec = secondLine(r.item);
          return [r.item.label, r.item.description].filter(Boolean).join(' · ') + (sec ? `\n${sec}` : '');
        }}
      />
    </div>
  );
}

function ItemContent<V extends string>({
  item,
  ranges,
  descriptionRanges,
  on,
  multiple,
  second,
}: {
  item: DropdownItem<V>;
  ranges?: MatchRange[];
  descriptionRanges?: MatchRange[];
  on: boolean;
  multiple?: boolean;
  second?: string;
}) {
  const action = item.action;
  return (
    <>
      {multiple && <span className={`picker-check ${on ? 'on' : ''}`}>{on && <Check />}</span>}
      {item.icon && <span className="picker-icon">{item.icon}</span>}
      <span className="picker-text">
        <span className="picker-line">
          <span className="picker-label ellipsis" style={item.font ? { fontFamily: item.font } : undefined}>
            <Highlight text={item.label} ranges={ranges} />
          </span>
          {item.description && (
            <span className={`picker-description ellipsis${item.clipStart ? ' clip-start' : ''}`}>
              {item.clipStart ? (
                // Laid out right to left so that the start overflows; the text itself left to right.
                <bdi dir="ltr">
                  <Highlight text={item.description} ranges={descriptionRanges} />
                </bdi>
              ) : (
                <Highlight text={item.description} ranges={descriptionRanges} />
              )}
            </span>
          )}
        </span>
        {second && <span className={`picker-detail ellipsis${item.disabledReason !== undefined ? ' picker-reason' : ''}`}>{second}</span>}
      </span>
      {item.hint && <span className="hint muted small">{item.hint}</span>}
      {action && (
        <span
          className="picker-action"
          // Its press is its own: the row is not chosen, the keyboard stays.
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => e.stopPropagation()}
        >
          <IconButtonSize.Provider value="sm">
            <IconButton icon={action.icon} label={action.label} tabIndex={-1} onPress={() => action.onPress()} />
          </IconButtonSize.Provider>
        </span>
      )}
      {!multiple && on && <Check className="picker-current" />}
    </>
  );
}
