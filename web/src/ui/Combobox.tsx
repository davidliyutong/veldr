// A field with suggestions (docs/features/52-ui-components.md): what is
// typed stays the field's, and the kit's list of options (OptionList) offers
// what completes it under the field, in a Popover: a folder's subfolders
// and the folders used before (PathInput), the hosts of an ssh
// configuration (Add Machine). The caller says what is offered for what is
// typed; the field keeps the keyboard throughout (aria-activedescendant
// names the suggestion the arrows are on).
//
// Keys: ↓ ↑ go through the suggestions (round from the last to the first),
// Enter takes the one they are on, else is the caller's (onEnter); Tab
// takes it too, or the one tabPick names, else moves on; Escape hides them
// (the overlay stack's: in a dialog the next Escape closes the dialog). A
// press on one takes it. They show while the field has the keyboard and
// offers some, hidden by Escape, a press outside or a suggestion taken
// until it is typed in again (a taken one may keep them: a folder's
// subfolders come next).
import { useId, useMemo, useRef, useState, type InputHTMLAttributes, type KeyboardEvent, type RefObject } from 'react';
import { optionRowPx, rowPx as pageRowPx } from './rowSize';
import { OptionList, optionId, optionMetrics } from './OptionList';
import { dropdownRows, itemDisabled, type DropdownItem } from './options';
import { Popover } from './Popover';

export interface ComboboxProps<V extends string> extends Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'onKeyDown'> {
  value: string;
  onChange(value: string): void;
  /** What is offered for what is typed, in their order (groups under
   * their headers); the caller matches them. */
  items: readonly DropdownItem<V>[];
  /** A suggestion taken (Enter or Tab on it, a press); true keeps the
   * suggestions shown (what it led to is offered next). */
  onPick(value: V): boolean | void;
  /** Enter while no suggestion is chosen with the arrows. */
  onEnter?(): void;
  /** What Tab takes while no suggestion is chosen with the arrows (the
   * first that completes what is typed); none: Tab moves on. */
  tabPick?(): V | undefined;
  /** The caller's own keys, before the list's, with the suggestion the
   * arrows are on (Shift+Delete forgets it). */
  onKeyDown?(e: KeyboardEvent<HTMLInputElement>, active: V | undefined): void;
  /** The list's accessible name. */
  label?: string;
  /** A line over the suggestions saying where they come from. */
  caption?: string;
  /** The wrapper's class, besides ui-combobox. */
  className?: string;
  /** The field's class. */
  inputClassName?: string;
  inputRef?: RefObject<HTMLInputElement | null>;
}

/** The most rows shown before the list scrolls. */
const ROWS = 10;

export function Combobox<V extends string>({
  value,
  onChange,
  items,
  onPick,
  onEnter,
  tabPick,
  onKeyDown,
  label,
  caption,
  className,
  inputClassName,
  inputRef,
  onFocus,
  onBlur,
  ...rest
}: ComboboxProps<V>) {
  const id = useId();
  const own = useRef<HTMLInputElement | null>(null);
  const field = inputRef ?? own;
  const [focused, setFocused] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [active, setActive] = useState(-1);
  const reveal = useRef(false);
  const rows = useMemo(() => dropdownRows(items, '', { keepOrder: true }), [items]);
  // The arrows start again when what is offered changes.
  const offerKey = items.map((i) => i.value).join('\n');
  const [offered, setOffered] = useState(offerKey);
  if (offered !== offerKey) {
    setOffered(offerKey);
    setActive(-1);
  }
  const shown = focused && !hidden && items.length > 0;
  const options = rows.flatMap((r, i) => (r.kind === 'item' && !itemDisabled(r.item) ? [i] : []));
  const at = rows[active];
  const activeValue = at?.kind === 'item' ? at.item.value : undefined;

  const base = pageRowPx();
  const touch = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
  const rowPx = optionRowPx(touch);
  const metrics = useMemo(() => optionMetrics(rows, rowPx, base), [rows, rowPx, base]);
  const height = Math.min(metrics.total, rowPx * ROWS);
  const width = field.current?.getBoundingClientRect().width || undefined;

  const take = (v: V) => {
    const keep = onPick(v);
    setActive(-1);
    if (!keep) setHidden(true);
  };
  const step = (dir: 1 | -1) => {
    if (!options.length) return;
    const at = options.indexOf(active);
    reveal.current = true;
    setActive(options[at < 0 ? (dir > 0 ? 0 : options.length - 1) : (at + dir + options.length) % options.length]);
  };

  return (
    <div className={`ui-combobox${className ? ` ${className}` : ''}`}>
      <input
        spellCheck={false}
        autoComplete="off"
        {...rest}
        ref={field}
        className={inputClassName}
        value={value}
        role="combobox"
        aria-expanded={shown}
        aria-controls={shown ? `${id}-list` : undefined}
        aria-autocomplete="list"
        aria-activedescendant={shown && active >= 0 ? optionId(id, active) : undefined}
        onChange={(e) => {
          setHidden(false);
          onChange(e.target.value);
        }}
        onFocus={(e) => {
          setFocused(true);
          setHidden(false);
          onFocus?.(e);
        }}
        onBlur={(e) => {
          setFocused(false);
          onBlur?.(e);
        }}
        onKeyDown={(e) => {
          onKeyDown?.(e, shown ? activeValue : undefined);
          if (e.defaultPrevented || e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (shown && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
            e.preventDefault();
            step(e.key === 'ArrowDown' ? 1 : -1);
          } else if (shown && e.key === 'Tab' && !e.shiftKey) {
            const v = activeValue ?? tabPick?.();
            if (v === undefined) return;
            e.preventDefault();
            take(v);
          } else if (e.key === 'Enter') {
            if (shown && activeValue !== undefined) {
              e.preventDefault();
              take(activeValue);
            } else if (onEnter) {
              e.preventDefault();
              onEnter();
            }
          }
        }}
      />
      <Popover open={shown} anchor={field} onClose={() => setHidden(true)} role="none" focus="none" className="picker ui-combobox-list">
        <div className="picker-body" style={{ width }}>
          {caption && <div className="picker-caption muted small">{caption}</div>}
          <OptionList<V>
            id={id}
            rows={rows}
            metrics={metrics}
            height={height}
            active={active}
            reveal={reveal}
            onActive={setActive}
            onPress={(i) => {
              const r = rows[i];
              if (r?.kind === 'item' && !itemDisabled(r.item)) take(r.item.value);
            }}
            label={label ?? caption ?? ''}
            emptyText=""
          />
        </div>
      </Popover>
    </div>
  );
}
