import { inWindow } from '../window';
// A toolbar that is always one line (docs/features/52-ui-components.md):
// every action has a priority, and as the bar narrows its fields shrink to
// their least width, then its text buttons become icon buttons, then the
// actions of the lowest priority move into a trailing "⋯" menu (the last of
// equals first), in their order; its height never changes, and widening
// brings them back in the order they left. A field whose turn comes collapses
// into an icon button that opens it in place instead, a field not being a
// menu's item.
//
// What fits is a pure function of widths measured once per change of the
// content, not per frame: a hidden layer draws each item in its full form
// (a text button with its label, a field at its preferred and its least
// width, an icon button), measured where it lies; items of the caller's own
// (kind 'custom': a plugin's buttons, a panel's slot) are measured in
// place, where they stay mounted even folded (out of the flow and hidden),
// so their state and the portals into them live on. One ResizeObserver
// watches the bar, the hidden layer and those items; nothing is read in a
// frame that changed nothing. The bar asks its row for its full width as
// its flex basis and for its least as its min-width, so a sibling that
// shrinks more readily (a title) gives way first, and the width the row
// leaves it is what it measures.
//
// The keys (roving, the default): the arrows, Home and End move between
// its controls (React Aria's FocusScope and useFocusManager; its toolbar
// hook is still a beta,
// docs/features/52-ui-components.md#react-aria-for-what-is-general-the-kit-for-what-is-ours),
// and the bar is one stop of Tab: Tab and Shift+Tab leave it from its last or
// first control, and the keyboard coming back lands where it was. A control
// that takes the arrows itself (a field, a tab list) keeps them. Inside a
// header that is the Tab stop itself (a pane's), roving is off: its controls
// take tabIndex -1 and the header moves between them.
import {
  isValidElement,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
  type Ref,
  type RefObject,
} from 'react';
import { FocusScope, useFocusManager, type FocusManager } from 'react-aria';
import { Check, Ellipsis, Search, type LucideIcon } from 'lucide-react';
import { openMenu, type MenuEntry, type MenuItem } from '../contextMenu';
import { t } from '../i18n/kit';
import { disabledTriggerProps, type DisabledReason } from './disabled';
import { IconButton, IconButtonSize } from './IconButton';
import { Tooltip } from './Tooltip';

/** The priority of an action that never folds. */
export const PINNED = Number.POSITIVE_INFINITY;

export interface ActionBarItem {
  /** Unique in the bar, the same over time. */
  id: string;
  /** Its name: a text button's text, an icon's tooltip, a field's
   * accessible name, a folded item's menu item. */
  label: string;
  /** A lucide icon, or an element; a text button without one never
   * becomes an icon button (it folds instead). */
  icon?: LucideIcon | ReactElement;
  /** An icon button (default), a button with its text, a filter field, or
   * content of the caller's own (render). */
  kind?: 'icon' | 'text' | 'field' | 'custom';
  /** Higher stays longer; PINNED never folds. 0 by default. */
  priority?: number;
  /** A click, or Enter or Space on it; a folded item's menu item runs it. */
  onPress?(): void;
  /** A button that opens a menu at itself; folded, a submenu. */
  menu?(): MenuEntry[];
  /** What its press opens, other than its menu (a popover: 'dialog'), for
   * assistive technology (aria-haspopup), and whether that is open now
   * (aria-expanded). Folded, its menu item opens it as a press would. */
  popup?: 'dialog' | 'listbox' | 'menu';
  expanded?: boolean;
  disabledReason?: DisabledReason;
  /** A toggle: aria-pressed; folded, its menu item is checked. */
  pressed?: boolean;
  /** The command whose key its tooltip shows. */
  command?: string;
  /** A key as shown ("⌥Z"), in place of a command's: its tooltip and, folded,
   * its menu item show it. */
  shortcut?: string;
  danger?: boolean;
  busy?: boolean;
  /** A field's text and its changes. */
  value?: string;
  onChange?(value: string): void;
  placeholder?: string;
  /** A field's preferred and least widths (CSS lengths: 12rem, 6rem). */
  width?: string;
  minWidth?: string;
  /** Content of the caller's own (kind 'custom'): measured where it is
   * drawn and kept mounted while folded; its buttons, by their accessible
   * names, are the folded item's menu items. */
  render?(): ReactNode;
  /** The element that holds a custom item's content (a portal's target). */
  slotRef?: Ref<HTMLElement>;
  /** Folded, it is left out of the "⋯" menu: the caller's own menu there
   * (more) already offers it. */
  inMenu?: boolean;
}

export interface ActionBarProps {
  items: readonly ActionBarItem[];
  /** The toolbar's accessible name. */
  label: string;
  /** Items of the "⋯" menu after the folded actions (a panel's blank-area
   * menu, a pane's): given, the "⋯" always shows. */
  more?(): MenuEntry[];
  moreLabel?: string;
  /** Controls after the "⋯" that never fold (Hide, Close). */
  end?: ReactNode;
  /** The bar is one Tab stop with arrows inside (default); false inside a
   * header that is the stop itself. */
  roving?: boolean;
  className?: string;
}

/** What one measuring found, in CSS pixels. */
export interface Widths {
  /** The width the row gives the bar. */
  avail: number;
  /** Each item at its full size (a text button with its text, a field at
   * its preferred width, a custom item as drawn). */
  full: ReadonlyMap<string, number>;
  /** Each field's least width. */
  least: ReadonlyMap<string, number>;
  /** An icon button's. */
  icon: number;
  /** The controls after the "⋯". */
  end: number;
  /** The gap between two controls. */
  gap: number;
}

/** How the bar is drawn at a width. */
export interface Fit {
  /** Text buttons are drawn as icon buttons. */
  compact: boolean;
  /** Items in the "⋯" menu. */
  folded: ReadonlySet<string>;
  /** Fields drawn as an icon button that opens them. */
  collapsed: ReadonlySet<string>;
  /** The "⋯" shows. */
  more: boolean;
  /** The width with every item full (the bar's flex basis), and with all
   * that can fold folded (its min-width). */
  full: number;
  least: number;
}

const kindOf = (i: ActionBarItem) => i.kind ?? 'icon';
const priorityOf = (i: ActionBarItem) => i.priority ?? 0;
const SLACK = 0.5;

/** What fits in widths.avail (a pure function): fields at their least width,
 * then text buttons as icons, then folding from the lowest priority (the last
 * of equals first); open is a field opened from its icon, kept open. */
export function fitActions(items: readonly ActionBarItem[], w: Widths, alwaysMore: boolean, open?: string): Fit {
  const icon = (i: ActionBarItem) => kindOf(i) === 'text' && !!i.icon;
  const width = (i: ActionBarItem, compact: boolean, folded: ReadonlySet<string>, collapsed: ReadonlySet<string>, fieldsFull = false) => {
    if (folded.has(i.id)) return 0;
    if (collapsed.has(i.id)) return w.icon;
    const k = kindOf(i);
    if (k === 'field') return (fieldsFull ? w.full.get(i.id) : w.least.get(i.id)) ?? 0;
    if (k === 'text' && compact && icon(i)) return w.icon;
    if (k === 'icon') return w.full.get(i.id) ?? w.icon;
    return w.full.get(i.id) ?? 0;
  };
  const need = (compact: boolean, folded: ReadonlySet<string>, collapsed: ReadonlySet<string>, more: boolean, fieldsFull = false) => {
    const ws = items.map((i) => width(i, compact, folded, collapsed, fieldsFull)).filter((x) => x > 0);
    if (more) ws.push(w.icon);
    if (w.end > 0) ws.push(w.end);
    return ws.reduce((a, b) => a + b, 0) + Math.max(0, ws.length - 1) * w.gap;
  };
  const none = new Set<string>();
  const full = need(false, none, none, alwaysMore, true);
  // What may fold, the first to go first: the lowest priority, the last of
  // equals; a field opened from its icon stays.
  const order = items
    .map((i, at) => ({ i, at }))
    .filter(({ i }) => priorityOf(i) !== PINNED && i.id !== open)
    .sort((a, b) => priorityOf(a.i) - priorityOf(b.i) || b.at - a.at)
    .map(({ i }) => i);
  const fold = (folded: Set<string>, collapsed: Set<string>, i: ActionBarItem) =>
    kindOf(i) === 'field' ? collapsed.add(i.id) : folded.add(i.id);
  const allFolded = new Set<string>();
  const allCollapsed = new Set<string>();
  for (const i of order) fold(allFolded, allCollapsed, i);
  const anyFolded = (f: ReadonlySet<string>) => alwaysMore || f.size > 0;
  const least = need(true, allFolded, allCollapsed, anyFolded(allFolded));
  const fits = (n: number) => n <= w.avail + SLACK;
  if (fits(need(false, none, none, alwaysMore))) {
    return { compact: false, folded: none, collapsed: none, more: alwaysMore, full, least };
  }
  if (fits(need(true, none, none, alwaysMore))) {
    return { compact: true, folded: none, collapsed: none, more: alwaysMore, full, least };
  }
  const folded = new Set<string>();
  const collapsed = new Set<string>();
  for (const i of order) {
    fold(folded, collapsed, i);
    if (fits(need(true, folded, collapsed, anyFolded(folded)))) break;
  }
  return { compact: true, folded, collapsed, more: anyFolded(folded), full, least };
}

const EMPTY: Widths = { avail: Number.POSITIVE_INFINITY, full: new Map(), least: new Map(), icon: 0, end: 0, gap: 0 };

const width = (el: Element | null | undefined) => (el ? el.getBoundingClientRect().width : 0);

function sameWidths(a: Widths, b: Widths): boolean {
  if (a.avail !== b.avail || a.icon !== b.icon || a.end !== b.end || a.gap !== b.gap) return false;
  for (const [m, n] of [
    [a.full, b.full],
    [a.least, b.least],
  ] as const) {
    if (m.size !== n.size) return false;
    for (const [k, v] of m) if (n.get(k) !== v) return false;
  }
  return true;
}

/** The menu items of a custom item's buttons, read when the menu opens:
 * each by its accessible name, checked while pressed or selected, pressed
 * as a click would. */
function domEntries(root: Element | null | undefined): MenuItem[] {
  if (!root) return [];
  return [...root.querySelectorAll<HTMLElement>('button, [role="button"], [role="tab"]')].flatMap((b) => {
    const label = (b.getAttribute('aria-label') ?? b.textContent ?? '').trim();
    if (!label) return [];
    const on =
      b.getAttribute('aria-pressed') === 'true' || b.getAttribute('aria-selected') === 'true' || b.getAttribute('aria-checked') === 'true';
    const off = (b as HTMLButtonElement).disabled || b.getAttribute('aria-disabled') === 'true';
    const svg = b.querySelector('svg');
    return [
      {
        label,
        icon: on ? (
          <Check />
        ) : svg ? (
          <span className="ui-action-dom-icon" ref={(el) => void (el && !el.firstChild && el.append(svg.cloneNode(true)))} />
        ) : undefined,
        disabled: off,
        run: () => b.click(),
      },
    ];
  });
}

/** Opens a menu below a button, as a click on it would. */
export function openMenuAt(el: Element, entries: MenuEntry[]) {
  const r = el.getBoundingClientRect();
  inWindow(el.ownerDocument.defaultView!, () =>
    openMenu({ clientX: r.left, clientY: r.bottom, preventDefault: () => {}, stopPropagation: () => {}, type: 'click' }, entries),
  );
}

/** The focus manager of the FocusScope it is drawn in, handed up. */
function Grab({ into }: { into: RefObject<FocusManager | null> }) {
  into.current = useFocusManager() ?? null;
  return null;
}

/** Keys that leave a control's own: a field's caret, a tab list's tabs. */
const OWN_KEYS =
  'input:not([type="checkbox"]):not([type="radio"]):not([type="button"]), textarea, select, [contenteditable="true"], [role="tablist"], [role="radiogroup"], [role="listbox"], [role="menu"], [role="grid"]';
const usable = (el: Element) => !el.closest('[data-folded], .ui-action-measure');

export function ActionBar({ items, label, more, moreLabel, end, roving = true, className }: ActionBarProps): ReactElement {
  const size = useContext(IconButtonSize);
  const bar = useRef<HTMLDivElement>(null);
  const layer = useRef<HTMLSpanElement>(null);
  const endRef = useRef<HTMLSpanElement>(null);
  const custom = useRef(new Map<string, HTMLElement>());
  const manager = useRef<FocusManager | null>(null);
  // A custom item's element, by a ref callback that stays the same for its
  // id (a new one each render would give the caller's slotRef null and its
  // element again on every render).
  const customRefs = useRef(new Map<string, (el: HTMLElement | null) => void>());
  const customRef = (id: string) => {
    let fn = customRefs.current.get(id);
    if (!fn) {
      fn = (el) => {
        if (el) custom.current.set(id, el);
        else custom.current.delete(id);
        assign(latest.current.items.find((i) => i.id === id)?.slotRef ?? lastSlot.current.get(id), el);
        if (el) lastSlot.current.set(id, latest.current.items.find((i) => i.id === id)?.slotRef);
      };
      customRefs.current.set(id, fn);
    }
    return fn;
  };
  const lastSlot = useRef(new Map<string, Ref<HTMLElement> | undefined>());
  const [widths, setWidths] = useState<Widths>(EMPTY);
  const [open, setOpen] = useState<string | undefined>();
  const fit = useMemo(() => fitActions(items, widths, !!more, open), [items, widths, more, open]);
  const latest = useRef({ items, fit });
  latest.current = { items, fit };

  // One measuring: the bar, the hidden layer's items and the custom ones.
  const measure = useCallback(() => {
    const el = bar.current;
    const ghosts = layer.current;
    if (!el || !ghosts) return;
    const full = new Map<string, number>();
    const least = new Map<string, number>();
    for (const g of ghosts.querySelectorAll<HTMLElement>('[data-ghost]')) full.set(g.dataset.ghost!, width(g));
    for (const g of ghosts.querySelectorAll<HTMLElement>('[data-ghost-least]')) least.set(g.dataset.ghostLeast!, width(g));
    for (const [id, c] of custom.current) full.set(id, c.isConnected ? width(c) : 0);
    const gap = parseFloat(getComputedStyle(el).columnGap);
    const next: Widths = {
      avail: width(el),
      full,
      least,
      icon: width(ghosts.querySelector('[data-ghost-icon]')),
      end: width(endRef.current),
      gap: Number.isFinite(gap) ? gap : 0,
    };
    setWidths((prev) => (sameWidths(prev, next) ? prev : next));
  }, []);

  // What the content is: a change measures again (the observer sees a
  // ghost change size, but not one that appears or goes).
  const content = items
    .map((i) => `${i.id}\u0000${kindOf(i)}\u0000${i.label}\u0000${i.icon ? 1 : 0}\u0000${i.width}\u0000${i.minWidth}`)
    .join('\u0001');
  useLayoutEffect(measure, [measure, content, !!end]);

  useEffect(() => {
    const el = bar.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => measure());
    ro.observe(el);
    if (layer.current) for (const g of layer.current.children) ro.observe(g);
    for (const c of custom.current.values()) ro.observe(c);
    if (endRef.current) ro.observe(endRef.current);
    return () => ro.disconnect();
  }, [measure, content, !!end]);

  // The keyboard: one Tab stop, the arrows inside (roving).
  const pressing = useRef(false);
  const lastFocused = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const el = bar.current;
    if (!el || !roving) return;
    const onKey = (e: KeyboardEvent) => {
      const fm = manager.current;
      if (!fm || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
      const from = e.target as HTMLElement;
      if (e.key === 'Tab') {
        // From the first or last control the browser goes on past the bar.
        if (e.shiftKey) fm.focusFirst({ accept: usable });
        else fm.focusLast({ accept: usable });
        return;
      }
      const own = from.closest(OWN_KEYS);
      if (own && el.contains(own)) return;
      let moved: Element | null = null;
      if (e.key === 'ArrowRight') moved = fm.focusNext({ from, wrap: true, accept: usable });
      else if (e.key === 'ArrowLeft') moved = fm.focusPrevious({ from, wrap: true, accept: usable });
      else if (e.key === 'Home') moved = fm.focusFirst({ accept: usable });
      else if (e.key === 'End') moved = fm.focusLast({ accept: usable });
      else return;
      if (moved) e.preventDefault();
    };
    // The keyboard coming back from outside lands where it was; a press
    // takes it where it presses.
    const onFocusIn = (e: FocusEvent) => {
      const back = lastFocused.current;
      const came = e.relatedTarget as Node | null;
      if (!pressing.current && back && back !== e.target && back.isConnected && usable(back) && !(came && el.contains(came))) {
        back.focus();
      }
      lastFocused.current = null;
    };
    const onFocusOut = (e: FocusEvent) => {
      const to = e.relatedTarget as Node | null;
      if (!(to && el.contains(to))) lastFocused.current = e.target as HTMLElement;
    };
    const onDown = () => {
      pressing.current = true;
      setTimeout(() => (pressing.current = false));
    };
    el.addEventListener('keydown', onKey);
    el.addEventListener('focusin', onFocusIn);
    el.addEventListener('focusout', onFocusOut);
    el.addEventListener('pointerdown', onDown, true);
    return () => {
      el.removeEventListener('keydown', onKey);
      el.removeEventListener('focusin', onFocusIn);
      el.removeEventListener('focusout', onFocusOut);
      el.removeEventListener('pointerdown', onDown, true);
    };
  }, [roving]);

  // A field opened from its icon takes the keyboard, and closes when it
  // loses it empty.
  const fieldRefs = useRef(new Map<string, HTMLInputElement>());
  const fieldRefFns = useRef(new Map<string, (el: HTMLInputElement | null) => void>());
  const fieldRef = (id: string) => {
    let fn = fieldRefFns.current.get(id);
    if (!fn) {
      fn = (el) => {
        if (el) fieldRefs.current.set(id, el);
        else fieldRefs.current.delete(id);
      };
      fieldRefFns.current.set(id, fn);
    }
    return fn;
  };
  useEffect(() => {
    if (open) fieldRefs.current.get(open)?.focus();
  }, [open]);

  const tab = roving ? undefined : -1;

  const openMore = (button: HTMLElement) => {
    const { items: now, fit: f } = latest.current;
    const entries: MenuEntry[] = [];
    for (const i of now) {
      if (!f.folded.has(i.id) || i.inMenu) continue;
      if (kindOf(i) === 'custom') {
        entries.push(...domEntries(custom.current.get(i.id)));
        continue;
      }
      entries.push(actionMenuItem(i));
    }
    const own = inWindow(button.ownerDocument.defaultView!, () => more?.() ?? []);
    if (entries.length && own.length) entries.push('sep');
    entries.push(...own);
    openMenuAt(button, entries);
  };

  const style: CSSProperties | undefined =
    widths === EMPTY ? undefined : { flexBasis: `${Math.ceil(fit.full)}px`, minWidth: `${Math.ceil(fit.least)}px` };

  const body = (
    <>
      {/* Every item in its full form, hidden, for measuring. */}
      <span className="ui-action-measure" ref={layer} aria-hidden>
        <span className="ui-icon-button" data-size={size} data-ghost-icon="" />
        {items.map((i) => {
          const k = kindOf(i);
          if (k === 'text') {
            return (
              <span key={i.id} className="ui-action-text" data-ghost={i.id}>
                {iconOf(i)}
                <span>{i.label}</span>
              </span>
            );
          }
          if (k === 'field') {
            return [
              <span key={`${i.id}:w`} className="ui-action-field-ghost" data-ghost={i.id} style={{ width: i.width ?? '12rem' }} />,
              <span key={`${i.id}:m`} className="ui-action-field-ghost" data-ghost-least={i.id} style={{ width: i.minWidth ?? '6rem' }} />,
            ];
          }
          return null;
        })}
      </span>
      {items.map((i) => {
        const k = kindOf(i);
        const folded = fit.folded.has(i.id);
        if (k === 'custom') {
          return (
            <span
              key={i.id}
              className="ui-action-custom"
              data-action={i.id}
              data-folded={folded || undefined}
              aria-hidden={folded || undefined}
              ref={customRef(i.id)}
            >
              {i.render?.()}
            </span>
          );
        }
        if (folded) return null;
        if (k === 'field') {
          if (fit.collapsed.has(i.id)) {
            return (
              <IconButton
                key={i.id}
                icon={(i.icon as LucideIcon | ReactElement | undefined) ?? Search}
                label={i.label}
                pressed={!!i.value}
                tabIndex={tab}
                data-action={i.id}
                onPress={() => setOpen(i.id)}
              />
            );
          }
          return (
            <input
              key={i.id}
              ref={fieldRef(i.id)}
              type="search"
              className="ui-action-field"
              data-action={i.id}
              aria-label={i.label}
              placeholder={i.placeholder ?? i.label}
              value={i.value ?? ''}
              tabIndex={tab}
              style={{ flexBasis: i.width ?? '12rem', minWidth: i.minWidth ?? '6rem' }}
              onChange={(e) => i.onChange?.(e.target.value)}
              onBlur={(e) => {
                if (open === i.id && !e.target.value) setOpen(undefined);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && open === i.id && !e.currentTarget.value) {
                  e.preventDefault();
                  setOpen(undefined);
                }
              }}
            />
          );
        }
        const press = (el: HTMLElement) => (i.menu ? openMenuAt(el, i.menu()) : i.onPress?.());
        if (k === 'text' && !(fit.compact && i.icon)) {
          return (
            <Tooltip
              key={i.id}
              content={i.command || i.shortcut || i.disabledReason !== undefined ? i.label : undefined}
              command={i.command}
              shortcut={i.shortcut}
              disabledReason={i.disabledReason}
            >
              <button
                type="button"
                className="ui-action-text"
                data-action={i.id}
                data-danger={i.danger || undefined}
                aria-pressed={i.pressed}
                aria-haspopup={i.menu ? 'menu' : i.popup}
                aria-expanded={!i.menu && i.popup ? !!i.expanded : undefined}
                aria-busy={i.busy || undefined}
                tabIndex={tab}
                onClick={(e) => press(e.currentTarget)}
                {...disabledTriggerProps(i.disabledReason)}
              >
                {iconOf(i)}
                <span>{i.label}</span>
              </button>
            </Tooltip>
          );
        }
        return (
          <IconButton
            key={i.id}
            icon={(i.icon as LucideIcon | ReactElement | undefined) ?? Ellipsis}
            label={i.label}
            command={i.command}
            shortcut={i.shortcut}
            disabledReason={i.disabledReason}
            pressed={i.pressed}
            danger={i.danger}
            busy={i.busy}
            hasPopup={i.menu ? 'menu' : i.popup}
            expanded={!i.menu && i.popup ? !!i.expanded : undefined}
            tabIndex={tab}
            data-action={i.id}
            onPress={(e) => press(e.currentTarget)}
          />
        );
      })}
      {fit.more && (
        <IconButton
          icon={Ellipsis}
          label={moreLabel ?? t('ui.more')}
          hasPopup="menu"
          tabIndex={tab}
          data-action-more=""
          onPress={(e) => openMore(e.currentTarget)}
        />
      )}
      {end && (
        <span className="ui-action-end" ref={endRef}>
          {end}
        </span>
      )}
    </>
  );

  return (
    <div
      ref={bar}
      className={['ui-action-bar', className].filter(Boolean).join(' ')}
      // Inside a header that is the toolbar, a group of its controls.
      role={roving ? 'toolbar' : 'group'}
      aria-label={label}
      style={style}
    >
      {roving ? (
        <FocusScope>
          <Grab into={manager} />
          {body}
        </FocusScope>
      ) : (
        body
      )}
    </div>
  );
}

/** Use the same button in a context menu and in toolbar overflow. */
export function actionMenuItem(i: ActionBarItem): MenuItem {
  return {
    label: i.label,
    icon: i.pressed ? <Check /> : iconOf(i, false),
    ...(i.shortcut ? { hint: i.shortcut } : {}),
    danger: i.danger,
    disabled: i.disabledReason !== undefined,
    disabledReason: i.disabledReason,
    ...(i.menu ? { submenu: i.menu() } : { run: () => i.onPress?.() }),
  };
}

function iconOf(i: ActionBarItem, hidden = true): ReactNode {
  if (!i.icon) return undefined;
  if (isValidElement(i.icon)) return i.icon;
  const Icon = i.icon as LucideIcon;
  return <Icon aria-hidden={hidden || undefined} />;
}

function assign<T>(ref: Ref<T> | undefined, value: T | null) {
  if (!ref) return;
  if (typeof ref === 'function') ref(value);
  else (ref as { current: T | null }).current = value;
}
