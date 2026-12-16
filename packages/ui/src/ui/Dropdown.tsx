// The kit's dropdowns (docs/features/52-ui-components.md): one list of
// options (options.ts, drawn by OptionList) in a Popover, opened three ways:
//
// - Dropdown: a button showing the value (or values) chosen that opens the
//   list below it, where a <select> would be; the wheel over it while it is
//   closed steps through its options (useWheelStep); a letter typed on it
//   opens the list searching for that letter. Select is its common form.
// - pick() / pickMany(): the list opened at an element or at a point, in a
//   root of its own, resolving with what was chosen (undefined when
//   dismissed).
//
// The list: a search field at its top filters as one types (lib/match.ts,
// the matched characters marked); a list of more than SEARCH_AT options,
// one whose options have no bound, or one that offers to create what is
// typed, shows it from the start, a shorter one once a key is typed (the
// field has the keyboard all along,
// hidden, so the keys work the same either way). Groups under headers,
// rows with icons, descriptions, second lines and keys, disabled rows that
// say why. ↑ ↓ PgUp PgDn Home End move, Enter chooses (with several,
// accepts), Space chooses or, with several, toggles (once an arrow moved,
// or while nothing is typed; else it is typed), Escape closes it through
// the overlay stack with the keyboard back where it was, Tab closes a
// single choice as a <select> does and goes round a multiple one's
// controls. With several: check boxes, Shift+click a range, Select Shown,
// Clear and Done. On touch screens a tap opens it, the rows are taller, and
// a short list takes the keyboard itself, so no on-screen keyboard rises.
//
// The Popover places it (below its anchor, above when there is more room
// there, kept in the window, again when what its anchor is in scrolls: it
// holds a field), closes it on a press outside, draws it above the dialog
// it opened from and plays its exit. It is as wide as its anchor within MIN_WIDTH..MAX_WIDTH, a
// phone's width less the gutters on a phone.
//
// React Aria's useSelect, useComboBox and useListBox were not used: they
// draw every option (their virtualizer is React Aria Components', not a
// hook), where a branch list has thousands; useListBox moves the keyboard
// into the list (or needs useComboBox's input), whose filtering, Escape and
// blur rules would fight the overlay stack's (52); useSelect's typeahead
// jumps where ours filters, as the menus' does. The ARIA pattern they
// implement (a combobox field with aria-activedescendant over a listbox)
// is the one drawn here.
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { createRoot } from 'react-dom/client';
import { ChevronDown } from 'lucide-react';
import { t } from '../i18n/kit';
import { disabledTriggerProps, type DisabledReason } from './disabled';
import { optionRowPx, rowPx } from './rowSize';
import { OptionList, optionId, optionMetrics } from './OptionList';
import {
  drawnItems,
  dropdownRows,
  itemDisabled,
  rowForKey,
  rowKey,
  SEARCH_AT,
  selectable,
  selectionSummary,
  stepRow,
  type DropdownItem,
  type RowOptions,
} from './options';
import { escapeTop } from './overlay';
import { Popover, type PopoverAnchor, type PopoverCloseReason } from './Popover';
import { exitDuration, Presence, PresenceContext } from './presence';
import { Tooltip } from './Tooltip';
import { UiProvider } from './UiProvider';
import { useWheelStep } from './useWheelStep';

export interface DropdownOptions<V extends string = string> extends RowOptions {
  items: readonly DropdownItem<V>[];
  /** The search field's placeholder. */
  placeholder?: string;
  /** Its options come from data without a bound (sessions, agents): the
   * search field shows from the start, as a long list's, however few they
   * are today. */
  unbounded?: boolean;
  /** Shown when no item matches (and there is no row to create one). */
  emptyText?: string;
  /** The list's accessible name. */
  label?: string;
  /** Context menu on a row that can be chosen (the list closes first). */
  onItemContextMenu?(ev: MouseEvent, value: V): void;
}

/** An element, or a point of the window (where the pointer was). */
export type PickAnchor = Element | { x: number; y: number };

/** The gutter kept from the window's edges. */
const MARGIN = 8;
/** The widest list, and the narrowest unless the window is narrower. */
const MAX_WIDTH = 480;
const MIN_WIDTH = 260;
/** A window this narrow (a phone) gets lists as wide as itself less the gutters. */
const PHONE_WIDTH = 480;

/** How wide a list opened at an anchor anchorWidth wide is in a window
 * viewWidth wide: as the anchor, between MIN_WIDTH and MAX_WIDTH, at most
 * the window less its gutters; on a phone the window less the gutters. */
export function listWidth(anchorWidth: number, viewWidth: number): number {
  if (viewWidth <= PHONE_WIDTH) return viewWidth - 2 * MARGIN;
  return Math.min(Math.max(anchorWidth, MIN_WIDTH), MAX_WIDTH, viewWidth - 2 * MARGIN);
}

const coarsePointer = () => typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;

/** A key that types a character (no modifier but Shift). */
const typesCharacter = (e: KeyboardEvent) => e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey;

// ---- the list ----

interface ListProps<V extends string> extends DropdownOptions<V> {
  anchor: PickAnchor;
  multiple: boolean;
  selected: readonly V[];
  /** Names the list (its button's aria-controls). */
  id?: string;
  /** The button that opened it: a press on it is its own (it toggles the
   * list), and the keyboard goes back to it. */
  owner?: RefObject<HTMLElement | null>;
  /** What was typed on the closed button: the first query. */
  initialQuery?: string;
  /** One item chosen (single). */
  onChoose(value: V): void;
  /** The selection changed (multiple). */
  onSelect(values: V[]): void;
  onCreate(query: string): void;
  /** Accepted (multiple: Enter, Done). */
  onDone(): void;
  /** Escape, a press outside, the keyboard leaving. */
  onCancel(): void;
}

function DropdownList<V extends string>(p: ListProps<V>) {
  const ownId = useId();
  const id = p.id ?? ownId;
  const [query, setQuery] = useState(p.initialQuery ?? '');
  const rows = useMemo(() => dropdownRows(p.items, query, p), [p.items, query, p.create, p.keepOrder]);
  const selected = useMemo(() => new Set<string>(p.selected), [p.selected]);
  // The keyboard's row, by its value so that it stays on its item when the
  // items change (a change of the selection may build them anew); the
  // first one while none is set: the current value (single, no query),
  // else the first match, the create row when nothing else matches.
  const [activeKey, setActiveKey] = useState<string>();
  const first = useMemo(() => {
    let i = -1;
    if (!query && !p.multiple && p.selected.length) i = rows.findIndex((r) => r.kind === 'item' && r.item.value === p.selected[0]);
    if (i < 0 || !selectable(rows[i])) i = rows.findIndex((r) => r.kind === 'item' && !itemDisabled(r.item));
    return i < 0 ? stepRow(rows, -1, 1) : i;
  }, [rows]);
  const found = activeKey === undefined ? -1 : rows.findIndex((r) => rowKey(r) === activeKey);
  const active = found >= 0 ? found : first;
  const setActive = (i: number) => setActiveKey(i >= 0 ? rowKey(rows[i]) : undefined);
  // Space toggles once arrows moved (or with no query).
  const navigating = useRef(false);
  const reveal = useRef(true);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement | null>(null);
  const returnTo = useRef<Element | null>(null);
  const touch = useMemo(coarsePointer, []);
  // The search shows in a long list, one without a bound and one that
  // creates from the start, in a short one once something is typed.
  const searchShown = query !== '' || p.items.length > SEARCH_AT || !!p.unbounded || !!p.create;
  // A short list on a touch screen takes the keyboard itself: a hidden
  // field with it would raise the on-screen keyboard.
  const listKeys = touch && !searchShown;

  // Rows' heights: touch screens get at least the touch row height.
  const base = rowPx();
  const itemPx = optionRowPx(touch);
  const metrics = useMemo(() => optionMetrics(rows, itemPx, base), [rows, itemPx, base]);
  const wanted = rows.length ? Math.min(metrics.total, base * 12) : Math.round(base * 1.5);
  // The room the window leaves it (the popover's max-height shrinks the
  // list below what it wants): measured once laid out.
  const [room, setRoom] = useState(0);
  useEffect(() => {
    const el = list.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setRoom(el.clientHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const view = room > 0 ? Math.min(room, wanted) : wanted;

  // As wide as its anchor, again when the window changes.
  const anchorWidth = () => (p.anchor instanceof Element ? p.anchor.getBoundingClientRect().width : 0);
  const [width, setWidth] = useState(() => listWidth(anchorWidth(), window.innerWidth));
  useEffect(() => {
    const again = () => setWidth(listWidth(anchorWidth(), window.innerWidth));
    window.addEventListener('resize', again);
    return () => window.removeEventListener('resize', again);
  }, [p.anchor]);
  const anchor = useMemo<PopoverAnchor>(
    () => (p.anchor instanceof Element ? { current: p.anchor } : { x: p.anchor.x, y: p.anchor.y }),
    [p.anchor],
  );

  useLayoutEffect(() => {
    returnTo.current = p.owner?.current ?? document.activeElement;
    const field = input.current;
    if (listKeys) list.current?.focus({ preventScroll: true });
    else if (field) {
      field.focus({ preventScroll: true });
      field.setSelectionRange(field.value.length, field.value.length);
    }
    // Once, as it opens.
  }, []);

  const finish = (f: () => void) => {
    f();
    if (returnTo.current instanceof HTMLElement && returnTo.current.isConnected) returnTo.current.focus({ preventScroll: true });
  };
  const onClose = (reason: PopoverCloseReason) => (reason === 'escape' ? finish(p.onCancel) : p.onCancel());

  const anchorKey = useRef<V | undefined>(undefined);
  const values = (set: Set<string>): V[] => {
    const inItems = p.items.filter((i) => set.has(i.value)).map((i) => i.value);
    return [...inItems, ...p.selected.filter((v) => !inItems.includes(v) && set.has(v))];
  };
  const toggle = (v: V) => {
    const next = new Set(selected);
    if (next.has(v)) next.delete(v);
    else next.add(v);
    p.onSelect(values(next));
  };
  const shown = rows.flatMap((r) => (r.kind === 'item' && !itemDisabled(r.item) ? [r.item.value] : []));
  const run = (i: number, shift = false) => {
    const r = rows[i];
    if (!selectable(r)) return;
    if (r.kind === 'create') {
      if (p.multiple) {
        p.onCreate(r.query);
        setQuery('');
      } else finish(() => p.onCreate(r.query));
    } else if (r.kind === 'item') {
      if (!p.multiple) return finish(() => p.onChoose(r.item.value));
      if (shift && anchorKey.current !== undefined) {
        const from = rows.findIndex((x) => x.kind === 'item' && !itemDisabled(x.item) && x.item.value === anchorKey.current);
        if (from >= 0) {
          const [lo, hi] = from < i ? [from, i] : [i, from];
          const turnOn = !selected.has(r.item.value);
          const next = new Set(selected);
          for (let k = lo; k <= hi; k++) {
            const row = rows[k];
            if (row?.kind === 'item' && !itemDisabled(row.item)) {
              if (turnOn) next.add(row.item.value);
              else next.delete(row.item.value);
            }
          }
          return p.onSelect(values(next));
        }
      }
      anchorKey.current = r.item.value;
      toggle(r.item.value);
    }
  };

  const search = (q: string) => {
    navigating.current = false;
    reveal.current = true;
    setActiveKey(undefined);
    setQuery(q);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    // A multiple choice's Tab is the popover's: round its controls.
    if (e.key === 'Tab' && p.multiple) return;
    // Keys stay in the list: no shortcuts of the page while it is open.
    e.stopPropagation();
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') {
      // The stack's: the list on top closes, the keyboard going back.
      e.preventDefault();
      escapeTop();
      return;
    }
    // The footer's buttons keep their own keys.
    if (e.target !== input.current && e.target !== list.current) return;
    const to = rowForKey(e.key, rows, active, Math.max(1, Math.floor(view / itemPx) - 1));
    if (to !== undefined) {
      e.preventDefault();
      navigating.current = true;
      reveal.current = true;
      setActive(to);
      return;
    }
    switch (e.key) {
      case 'Tab':
        // A single choice closes as a <select> does.
        e.preventDefault();
        return finish(p.onCancel);
      case 'Enter':
        e.preventDefault();
        if (p.multiple && rows[active]?.kind !== 'create') return finish(p.onDone);
        return run(active);
      case ' ':
        if (query && !navigating.current) return;
        e.preventDefault();
        return run(active);
    }
    // A character typed while the list has the keyboard starts the search.
    if (e.target === list.current && typesCharacter(e)) {
      e.preventDefault();
      search(query + e.key);
      input.current?.focus({ preventScroll: true });
    }
  };

  return (
    <Popover open anchor={anchor} trigger={p.owner} onClose={onClose} role="none" focus="none" className="picker">
      <div
        className="picker-body"
        style={{ width }}
        onKeyDown={onKeyDown}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
        }}
      >
        <input
          ref={input}
          className="picker-search"
          data-shown={searchShown}
          type="text"
          role="combobox"
          aria-expanded
          aria-controls={`${id}-list`}
          aria-autocomplete="list"
          aria-activedescendant={active >= 0 ? optionId(id, active) : undefined}
          aria-label={p.label ?? p.placeholder ?? t('picker.search')}
          placeholder={p.placeholder ?? t('picker.search')}
          spellCheck={false}
          autoComplete="off"
          tabIndex={searchShown ? 0 : -1}
          value={query}
          onChange={(e) => search(e.target.value)}
        />
        <OptionList<V>
          id={id}
          rows={rows}
          metrics={metrics}
          height={Math.max(base, wanted)}
          viewHeight={view}
          active={active}
          reveal={reveal}
          keyboard={listKeys}
          onActive={setActive}
          onPress={(i, e) => run(i, e.shiftKey)}
          chosen={selected}
          multiple={p.multiple}
          label={p.label ?? p.placeholder ?? t('picker.search')}
          emptyText={p.emptyText ?? t('picker.noMatch')}
          onItemContextMenu={
            p.onItemContextMenu &&
            ((e, v) => {
              finish(p.onCancel);
              p.onItemContextMenu!(e, v);
            })
          }
          listRef={(el) => {
            list.current = el;
          }}
        />
        {p.multiple && (
          <div className="picker-footer">
            <span className="muted ellipsis">{t('picker.selected', { count: selected.size })}</span>
            <span className="spacer" />
            <button
              type="button"
              className="ghost sm"
              disabled={!shown.length}
              onClick={() => p.onSelect(values(new Set([...selected, ...shown])))}
            >
              {t('picker.selectShown')}
            </button>
            <button type="button" className="ghost sm" disabled={!selected.size} onClick={() => p.onSelect([])}>
              {t('picker.clear')}
            </button>
            <button type="button" className="primary sm" onClick={() => finish(p.onDone)}>
              {t('picker.done')}
            </button>
          </div>
        )}
      </div>
    </Popover>
  );
}

// ---- the button form ----

type Data = { [key: `data-${string}`]: string | undefined };

interface ButtonProps<V extends string> extends DropdownOptions<V>, Data {
  /** What the button says when nothing is chosen. */
  noneLabel?: string;
  /** Called with the query of the create row (create gives its label). */
  onCreate?(query: string): void;
  disabled?: boolean;
  /** It cannot be changed now, and says why (its tooltip): disabled. */
  disabledReason?: DisabledReason;
  /** The value comes from elsewhere (a machine's setting inherited from
   * the user's): drawn muted. */
  inherited?: boolean;
  className?: string;
  /** The button's accessible name (the setting it chooses). */
  'aria-label'?: string;
  /** What the button shows in place of the chosen item's label and icon
   * (the scope selector's value followed). */
  display?: { label: string; icon?: ReactNode };
  /** The button's hint (what it chooses, more of the value). */
  tooltip?: ReactNode;
  /** Whether the wheel over the closed button steps through the options
   * (default true): false for a choice a stray wheel must not make (what
   * an agent may do on the machine). */
  wheel?: boolean;
}

export interface SingleDropdownProps<V extends string> extends ButtonProps<V> {
  multiple?: false;
  value: V | undefined;
  onChange(value: V): void;
}

export interface MultiDropdownProps<V extends string> extends ButtonProps<V> {
  multiple: true;
  value: readonly V[];
  /** Each change, while the list is open. */
  onChange(values: V[]): void;
}

export type DropdownProps<V extends string> = SingleDropdownProps<V> | MultiDropdownProps<V>;

/** A button showing the current value(s) that opens the list below it. */
export function Dropdown<V extends string>(props: DropdownProps<V>) {
  const [open, setOpen] = useState(false);
  // A letter typed on the closed button, which the list opens searching for.
  const [typed, setTyped] = useState<string>();
  const id = useId();
  const button = useRef<HTMLButtonElement | null>(null);
  const off = !!props.disabled || props.disabledReason !== undefined;
  const drawn = useMemo(() => drawnItems(props.items), [props.items]);
  const single = props.multiple ? undefined : props;
  const wheel = useWheelStep<V, HTMLButtonElement>({
    options: drawn,
    value: single?.value,
    onChange: (v) => single?.onChange(v),
    disabled: off || !single || props.wheel === false,
  });
  const setButton = useCallback(
    (el: HTMLButtonElement | null) => {
      button.current = el;
      wheel(el);
    },
    [wheel],
  );
  const values: readonly V[] = props.multiple ? props.value : props.value === undefined ? [] : [props.value];
  const current = !props.multiple && props.value !== undefined ? props.items.find((i) => i.value === props.value) : undefined;
  const text =
    props.display?.label ??
    (props.multiple
      ? selectionSummary(props.items, values, props.noneLabel)
      : (current?.label ?? props.value ?? props.noneLabel ?? t('picker.none')));
  const icon = props.display ? props.display.icon : current?.icon;
  const show = (q?: string) => {
    setTyped(q);
    setOpen(true);
  };
  const close = () => setOpen(false);
  const className = ['picker-button', props.inherited && 'inherited', props.className].filter(Boolean).join(' ');
  const data = Object.fromEntries(Object.entries(props).filter(([k]) => k.startsWith('data-'))) as Data;
  return (
    <>
      <Tooltip content={props.tooltip} disabledReason={props.disabledReason}>
        <button
          {...data}
          ref={setButton}
          type="button"
          className={className}
          disabled={props.disabled}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={open ? `${id}-list` : undefined}
          aria-label={props['aria-label']}
          onClick={() => (open ? close() : show())}
          onKeyDown={(e) => {
            if (open) return;
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              show();
            } else if (typesCharacter(e) && e.key !== ' ') {
              // Typeahead: the list opens on what is typed.
              e.preventDefault();
              show(e.key);
            }
          }}
          {...disabledTriggerProps(props.disabledReason)}
        >
          {icon && <span className="picker-icon">{icon}</span>}
          <span
            className={`ellipsis ${values.length || props.display ? '' : 'muted'}`}
            style={!props.display && current?.font ? { fontFamily: current.font } : undefined}
          >
            {text}
          </span>
          <ChevronDown className="picker-chevron" />
        </button>
      </Tooltip>
      <Presence value={open && button.current}>
        {(anchor) => (
          <DropdownList<V>
            items={props.items}
            placeholder={props.placeholder}
            unbounded={props.unbounded}
            emptyText={props.emptyText}
            label={props.label}
            create={props.create}
            keepOrder={props.keepOrder}
            onItemContextMenu={props.onItemContextMenu}
            id={id}
            anchor={anchor}
            owner={button}
            initialQuery={typed}
            multiple={!!props.multiple}
            selected={values}
            onChoose={(v) => {
              close();
              if (!props.multiple && v !== props.value) props.onChange(v);
            }}
            onSelect={(v) => props.multiple && props.onChange(v)}
            onCreate={(q) => {
              if (!props.multiple) close();
              props.onCreate?.(q);
            }}
            onDone={close}
            onCancel={close}
          />
        )}
      </Presence>
    </>
  );
}

// ---- the imperative form ----

let openPick: (() => void) | undefined;

/** Mounts a list in a root of its own until it settles, and while its exit
 * plays after; a list opened while another is open cancels that one. */
function mount<R>(render: (settle: (r: R) => void) => ReactNode, cancelled: R, signal?: AbortSignal): Promise<R> {
  if (signal?.aborted) return Promise.resolve(cancelled);
  openPick?.();
  return new Promise<R>((resolve) => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    let done = false;
    const view = (state: 'open' | 'closed') => (
      <UiProvider>
        <PresenceContext.Provider value={state}>{render(settle)}</PresenceContext.Provider>
      </UiProvider>
    );
    const end = () => {
      root.unmount();
      host.remove();
    };
    const settle = (r: R) => {
      if (done) return;
      done = true;
      signal?.removeEventListener('abort', cancel);
      if (openPick === cancel) openPick = undefined;
      resolve(r);
      const ms = exitDuration();
      if (!ms) return void queueMicrotask(end);
      root.render(view('closed'));
      setTimeout(end, ms);
    };
    const cancel = () => settle(cancelled);
    signal?.addEventListener('abort', cancel, { once: true });
    openPick = cancel;
    root.render(view('open'));
  });
}

export interface PickOptions<V extends string> extends DropdownOptions<V> {
  signal?: AbortSignal;
  /** The current value: marked, and the first row without a query. */
  value?: V;
}

/** Opens a list at anchor and resolves with the item chosen, undefined
 * when dismissed; with create, { create: query } for the create row. */
export function pick<V extends string>(
  anchor: PickAnchor,
  options: PickOptions<V> & { create(query: string): string | undefined },
): Promise<V | { create: string } | undefined>;
export function pick<V extends string>(anchor: PickAnchor, options: PickOptions<V>): Promise<V | undefined>;
export function pick<V extends string>(anchor: PickAnchor, options: PickOptions<V>): Promise<V | { create: string } | undefined> {
  return mount<V | { create: string } | undefined>(
    (settle) => (
      <DropdownList<V>
        {...options}
        anchor={anchor}
        multiple={false}
        selected={options.value === undefined ? [] : [options.value]}
        onChoose={settle}
        onSelect={() => {}}
        onCreate={(query) => settle({ create: query })}
        onDone={() => {}}
        onCancel={() => settle(undefined)}
      />
    ),
    undefined,
    options.signal,
  );
}

export interface PickManyOptions<V extends string> extends Omit<DropdownOptions<V>, 'create'> {
  signal?: AbortSignal;
  /** Checked when the list opens. */
  value?: readonly V[];
}

/** Opens a list of check boxes at anchor and resolves with the values
 * checked when accepted (Enter, Done), undefined when dismissed. */
export function pickMany<V extends string>(anchor: PickAnchor, options: PickManyOptions<V>): Promise<V[] | undefined> {
  return mount<V[] | undefined>((settle) => <ManyList anchor={anchor} options={options} settle={settle} />, undefined, options.signal);
}

function ManyList<V extends string>({
  anchor,
  options,
  settle,
}: {
  anchor: PickAnchor;
  options: PickManyOptions<V>;
  settle(r: V[] | undefined): void;
}) {
  const [values, setValues] = useState<V[]>(() => [...(options.value ?? [])]);
  return (
    <DropdownList<V>
      {...options}
      anchor={anchor}
      multiple
      selected={values}
      onChoose={() => {}}
      onSelect={setValues}
      onCreate={() => {}}
      onDone={() => settle(values)}
      onCancel={() => settle(undefined)}
    />
  );
}
