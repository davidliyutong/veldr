import { inWindow } from '../window';
import { isDomElement, useWindow } from '../window';
// The kit's menu (docs/features/52-ui-components.md): the one menu of a
// window, opened at the pointer (openMenu: a right click, a long press,
// Shift+F10) or at an element (openMenuAt, MenuButton: a button that opens
// its menu below itself), its items built from the command registry where
// they run commands (commandItem.ts). contextMenu.ts holds what is open;
// this draws it.
//
// A list of items (kept inside the window, scrolling when taller than it);
// an item with a submenu opens it beside itself, and inline items beside
// each other are one row of tiles. Keys: arrows, PgUp, PgDn, Home, End,
// Enter and Space, → opens a submenu and ← or Escape closes it (in a row of
// tiles ← and → move along it, ↑ and ↓ leave it).
// Typing filters the items (a field shows what is typed; menus of
// FILTER_FIELD_AT items or more show it from the start), Backspace widens
// the filter and Escape clears it before it closes the menu. The keys stop
// at a disabled item that says why, which shows as its second line. An item
// that ends things fills while held and runs when full; Enter on it asks
// instead. The keyboard goes back where it was when the menu closes from
// the keyboard or runs an item; the menu container keeps it and names the
// active item (aria-activedescendant).
//
// React Aria's useMenu, useMenuTrigger and useSubmenuTrigger were weighed
// and not used: useMenu moves the keyboard onto each item and types ahead
// by jumping (useTypeSelect) where these menus filter; useMenuItem rides on
// usePress, whose press handling would end a held item's hold and swallows
// presses rows rely on; disabled items are unreachable there, where ours
// stop the keys to say why; and the open menu, its stack and its focus are
// the overlay stack's (overlay.ts), not useMenuTrigger's overlay state.
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight, Ellipsis, Search, type LucideIcon } from 'lucide-react';
import {
  closeMenu,
  FILTER_FIELD_AT,
  filterMenu,
  isItem,
  openMenuAt,
  reachable,
  stepIndex,
  useMenu,
  type MenuEntry,
  type MenuItem,
  type MenuState,
  type ShownEntry,
} from '../contextMenu';
import { Highlight } from './Highlight';
import { confirmDialog } from '../dialogState';
import { t } from '../i18n/kit';
import { disabledReasonText } from './disabled';
import { HOLD_MS } from './HoldButton';
import { IconButton, type IconButtonProps } from './IconButton';
import { escapeTop, useOverlay } from './overlay';
import { Presence } from './presence';
import { TooltipTargets } from './Tooltip';

/** The window's menu: the one open, and the one closed last while its
 * exit plays (mounted once per window: the app, a detached tab's). */
export function ContextMenu() {
  const menu = useMenu((s) => s.menu);
  return <Presence value={menu}>{(m) => <MenuView key={m.seq} menu={m} />}</Presence>;
}

function MenuView({ menu }: { menu: MenuState }) {
  const { x, y, entries } = menu;
  const ref = useRef<HTMLDivElement>(null);
  const trigger = useMemo(() => ({ current: menu.trigger ?? null }), [menu.trigger]);
  return <MenuList ref={ref} x={x} y={y} entries={entries} root={ref} anchor={menu.anchor} trigger={trigger} />;
}

export interface MenuButtonProps extends Omit<IconButtonProps, 'icon' | 'onPress' | 'hasPopup' | 'expanded' | 'controls' | 'ref'> {
  /** The button's icon: More (⋯) by default. */
  icon?: LucideIcon;
  /** The items, built when it opens. */
  entries(): MenuEntry[];
  /** What the menu says when it has no item (default: Nothing available). */
  empty?: string;
}

/** An icon button that opens a menu below itself (above it when there is
 * no room below), as a right click would open it at the pointer: pressed
 * again it closes it; it says whether it is open (aria-expanded). */
export function MenuButton({ icon = Ellipsis, entries, empty, ...rest }: MenuButtonProps) {
  const ref = useRef<HTMLButtonElement | null>(null);
  const open = useMenu((s) => !!s.menu && !!ref.current && s.menu.trigger === ref.current);
  return (
    <IconButton
      {...rest}
      ref={ref}
      icon={icon}
      hasPopup="menu"
      expanded={open}
      onPress={() => {
        const el = ref.current;
        if (el) inWindow(el.ownerDocument.defaultView!, () => openMenuAt(el, entries(), empty));
      }}
    />
  );
}

/** Rows a page key moves. */
const PAGE = 8;

/** A list of items at x, y (see the header). */
function MenuList({
  ref,
  x,
  y,
  entries,
  root,
  flipX,
  anchor,
  trigger,
  onBack,
}: {
  ref: React.RefObject<HTMLDivElement | null>;
  x: number;
  y: number;
  entries: MenuEntry[];
  root: React.RefObject<HTMLDivElement | null>;
  /** Where a submenu goes when it does not fit to the right: the left edge
   * of the item that opened it. */
  flipX?: number;
  /** The element's rectangle it was opened at: above it when there is no
   * room below. */
  anchor?: MenuState['anchor'];
  /** The button that opened it: a press on it is its own. */
  trigger?: React.RefObject<Element | null>;
  onBack?(): void;
}) {
  const window = useWindow();
  const document = window?.document;

  const [query, setQuery] = useState('');
  const shown = useMemo(() => filterMenu(entries, query), [entries, query]);
  const list = useMemo(() => shown.map((s) => s.entry), [shown]);
  // The field, once shown, stays: clearing the filter keeps it.
  const [typed, setTyped] = useState(false);
  const filtering = typed || entries.filter(isItem).length >= FILTER_FIELD_AT;
  const [active, setActive] = useState(-1);
  // Names the line that says why the active item is disabled.
  const reasonId = useId();
  /** Why an item cannot run, while it is the active one and says. */
  const whyShown = (e: MenuItem, i: number) =>
    e.disabled && e.disabledReason !== undefined && i === active ? disabledReasonText(e.disabledReason) : undefined;
  const [sub, setSub] = useState<{ index: number; x: number; y: number; flipX: number }>();
  const subRef = useRef<HTMLDivElement>(null);
  const items = useRef<(HTMLDivElement | null)[]>([]);
  const field = useRef<HTMLInputElement>(null);
  // The keyboard's item is scrolled into view; the pointer's is not.
  const reveal = useRef(false);
  // An item that acts when held (MenuItem.hold): the one the pointer holds,
  // and the one let go too early, which says to keep holding.
  const [holding, setHolding] = useState(-1);
  const [nudged, setNudged] = useState(-1);
  const holdTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(holdTimer.current), []);
  // A popover of the overlay stack: Escape closes the topmost list (a
  // submenu first, back to its parent), a press outside them all closes the
  // menu; its submenu counts as inside it.
  const overlay = useOverlay<HTMLDivElement>({
    layer: 'popover',
    inside: subRef,
    trigger,
    onClose: (reason) => {
      if (!onBack) inWindow(window, () => closeMenu(reason !== 'outside'));
      else if (reason === 'escape') onBack();
    },
  });

  // Keep the menu inside the window in a single layout pass before paint
  // (no state re-render), then take the keyboard.
  const anchorTop = anchor?.top;
  useLayoutEffect(() => {
    const el = ref.current!;
    el.style.minWidth = '';
    const r = el.getBoundingClientRect();
    const rawLeft = x + r.width > window.innerWidth - 4 && flipX !== undefined ? flipX - r.width : x;
    // At an element: above it when it does not fit below and does above.
    const rawTop =
      anchorTop !== undefined && y + r.height > window.innerHeight - 4 && anchorTop - r.height - 2 >= 4 ? anchorTop - r.height - 2 : y;
    const left = Math.max(4, Math.min(rawLeft, window.innerWidth - r.width - 4));
    const top = Math.max(4, Math.min(rawTop, window.innerHeight - r.height - 4));
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
    // The width found first stays while the filter narrows the items.
    if (r.width) el.style.minWidth = `${r.width}px`;
    (field.current ?? el).focus({ preventScroll: true });
  }, [x, y, flipX, anchorTop]);

  // The field appears with the first key typed and takes the keyboard.
  useEffect(() => {
    const f = field.current;
    if (!filtering || !f || document.activeElement !== ref.current) return;
    f.focus({ preventScroll: true });
    f.setSelectionRange(f.value.length, f.value.length);
  }, [filtering]);

  useLayoutEffect(() => {
    if (!reveal.current || active < 0) return;
    reveal.current = false;
    items.current[active]?.scrollIntoView?.({ block: 'nearest' });
  }, [active]);

  const move = (i: number) => {
    reveal.current = true;
    setActive(i);
  };

  const filter = (q: string) => {
    setQuery(q);
    if (q) setTyped(true);
    setSub(undefined);
    // The first match has the keyboard.
    move(
      q
        ? stepIndex(
            filterMenu(entries, q).map((s) => s.entry),
            -1,
            1,
          )
        : -1,
    );
  };

  const openSub = (i: number) => {
    const e = list[i];
    const el = items.current[i];
    if (!isItem(e) || !e.submenu || e.disabled || !el) return;
    const r = el.getBoundingClientRect();
    setSub({ index: i, x: r.right - 2, y: r.top - 5, flipX: r.left + 2 });
  };

  useEffect(() => {
    if (root !== ref) return;
    const inMenu = (t: EventTarget | null) => isDomElement(t) && !!t.closest('.context-menu');
    const close = () => inWindow(window, () => closeMenu(false));
    // Scrolling a list would leave the menu away from its row; scroll events
    // do not bubble, so they are caught on the way down. A menu's own
    // scrolling keeps it.
    const scrolled = (e: Event) => !inMenu(e.target) && inWindow(window, () => closeMenu(false));
    window.addEventListener('scroll', scrolled, true);
    window.addEventListener('blur', close);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('scroll', scrolled, true);
      window.removeEventListener('blur', close);
      window.removeEventListener('resize', close);
    };
  }, []);

  const run = (i: number) => {
    const e = list[i];
    if (!isItem(e) || e.disabled) return;
    if (e.submenu) return openSub(i);
    // Focus goes back first, so an item that moves it (rename, split) wins.
    inWindow(window, () => closeMenu(true));
    if (e.hold === undefined) return void inWindow(window, () => e.run?.());
    // A key cannot be held on a menu: it asks instead.
    void confirmDialog({ title: e.label, message: e.hold, confirm: e.label, danger: true }).then(
      (ok) => ok && inWindow(window, () => e.run?.()),
    );
  };

  const stopHold = (early: boolean) => {
    if (holdTimer.current === undefined) return;
    window.clearTimeout(holdTimer.current);
    holdTimer.current = undefined;
    if (early) setNudged(holding);
    setHolding(-1);
  };

  const startHold = (i: number) => {
    const e = list[i];
    if (!isItem(e) || e.disabled || e.hold === undefined || holdTimer.current !== undefined) return;
    setNudged(-1);
    setHolding(i);
    holdTimer.current = window.setTimeout(() => {
      holdTimer.current = undefined;
      inWindow(window, () => closeMenu(true));
      inWindow(window, () => e.run?.());
    }, HOLD_MS);
  };

  /** Whether item i is a tile of a row (MenuItem.inline). */
  const tile = (i: number) => i >= 0 && i < list.length && isItem(list[i]) && !!(list[i] as MenuItem).inline;
  /** The first and the last index of the row of tiles i is in. */
  const rowEdge = (i: number, dir: 1 | -1) => {
    let at = i;
    while (tile(at + dir)) at += dir;
    return at;
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    // Keys stay in the menu: no prefix bindings while it is open.
    e.stopPropagation();
    const inField = e.target === field.current;
    const plain = !e.metaKey && !e.ctrlKey && !e.altKey;
    // Along a row of tiles: the next or the previous of it.
    const along = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (along && !inField && tile(active) && tile(active + along)) {
      e.preventDefault();
      move(stepIndex(list, active, along, true));
      return;
    }
    switch (e.key) {
      case 'ArrowRight':
        // In the field the caret moves unless the item opens a submenu.
        if (active < 0 || !(isItem(list[active]) && list[active].submenu)) {
          if (inField) return;
          break;
        }
        openSub(active);
        break;
      case 'ArrowLeft':
        if (!onBack) {
          if (inField) return;
          break;
        }
        onBack();
        break;
      // The keys stop at disabled items that say why, to show it.
      case 'ArrowDown':
        move(stepIndex(list, tile(active) ? rowEdge(active, 1) : active, 1, true));
        break;
      case 'ArrowUp':
        move(stepIndex(list, active < 0 ? 0 : tile(active) ? rowEdge(active, -1) : active, -1, true));
        break;
      case 'PageDown':
        move(pageFrom(list, active, PAGE));
        break;
      case 'PageUp':
        move(pageFrom(list, active, -PAGE));
        break;
      case 'Home':
        move(stepIndex(list, -1, 1, true));
        break;
      case 'End':
        move(stepIndex(list, list.length, -1, true));
        break;
      case 'Enter':
        if (active >= 0) run(active);
        break;
      case ' ':
        // While filtering, a space is typed.
        if (query) return inField ? undefined : filter(query + ' ');
        if (active >= 0) run(active);
        break;
      case 'Escape':
        // The stack's once the filter is clear: the list on top closes.
        if (query) filter('');
        else escapeTop();
        break;
      case 'Tab':
        inWindow(window, () => closeMenu(true));
        break;
      case 'Backspace':
        if (inField) return;
        if (query) filter(query.slice(0, -1));
        break;
      default:
        // A character typed on the menu starts the filter; in the field it types.
        if (inField || !plain || e.key.length !== 1) return;
        filter(query + e.key);
    }
    e.preventDefault();
  };

  /** An item of the list, the i-th shown (a tile of a row when inline). */
  const item = ({ entry: e, index, ranges, i }: ShownItem) => (
    <div
      key={index}
      ref={(el) => {
        items.current[i] = el;
      }}
      id={`${reasonId}-item${i}`}
      role="menuitem"
      aria-disabled={e.disabled || undefined}
      aria-describedby={whyShown(e, i) ? `${reasonId}-${i}` : undefined}
      aria-haspopup={e.submenu ? 'menu' : undefined}
      aria-expanded={e.submenu ? sub?.index === i : undefined}
      className={`context-item ${e.inline ? 'context-tile' : ''} ${i === active ? 'sel' : ''} ${e.danger ? 'danger' : ''} ${e.disabled ? 'disabled' : ''} ${e.hold !== undefined ? 'hold' : ''}`}
      data-holding={holding === i || undefined}
      style={e.hold !== undefined ? { ['--hold-ms' as string]: `${HOLD_MS}ms` } : undefined}
      onPointerDown={(ev) => ev.button === 0 && startHold(i)}
      onPointerUp={() => stopHold(true)}
      onPointerLeave={() => stopHold(true)}
      onPointerCancel={() => stopHold(false)}
      onMouseEnter={() => {
        setActive(reachable(e, true) ? i : -1);
        if (e.submenu) openSub(i);
        else setSub(undefined);
      }}
      // A held item's click is the end of a press: only the hold
      // itself runs it. A click no press came before (assistive
      // technology) asks, as the keyboard does.
      onClick={(ev) => (e.hold === undefined || ev.detail === 0) && run(i)}
    >
      <span className="context-icon">{e.icon}</span>
      {e.hold === undefined && !whyShown(e, i) ? (
        <span className="ellipsis">
          <Highlight text={e.label} ranges={ranges} />
        </span>
      ) : (
        // A second line under the label: what a held item ends,
        // or why the active item is disabled.
        <span className="context-hold">
          <span className="ellipsis">
            <Highlight text={e.label} ranges={ranges} />
          </span>
          {e.hold && <span className="context-hold-what small">{e.hold}</span>}
          {whyShown(e, i) && (
            <span id={`${reasonId}-${i}`} className="context-hold-what small">
              {whyShown(e, i)}
            </span>
          )}
        </span>
      )}
      {e.hold !== undefined ? (
        <span className="hint muted small" role={nudged === i ? 'status' : undefined}>
          {t(nudged === i ? 'menu.holdMore' : 'menu.hold')}
        </span>
      ) : (
        e.hint && !e.inline && <span className="hint muted small">{e.hint}</span>
      )}
      {e.submenu && (
        <span className="hint context-chevron">
          <ChevronRight />
        </span>
      )}
    </div>
  );

  const subEntry = sub ? list[sub.index] : undefined;
  return (
    <>
      <div
        ref={(el) => {
          ref.current = el;
          overlay.ref(el);
        }}
        className="context-menu"
        data-float=""
        {...overlay.props}
        role="menu"
        tabIndex={-1}
        aria-activedescendant={active >= 0 && isItem(list[active]) ? `${reasonId}-item${active}` : undefined}
        onKeyDown={onKeyDown}
        onContextMenu={(e) => e.preventDefault()}
        onMouseDown={(e) => e.target !== field.current && e.preventDefault()}
      >
        {filtering && (
          <label className="context-filter">
            <Search />
            <input
              ref={field}
              value={query}
              placeholder={t('menu.filter')}
              aria-label={t('menu.filter')}
              spellCheck={false}
              autoComplete="off"
              onChange={(e) => filter(e.target.value)}
            />
          </label>
        )}
        <div className="context-list">
          {rows(shown).map((row) =>
            row.kind === 'sep' ? (
              <div key={row.index} role="separator" className="context-sep" />
            ) : row.kind === 'tiles' ? (
              <div key={row.items[0].index} className="context-row" role="none">
                {row.items.map(item)}
              </div>
            ) : (
              item(row.item)
            ),
          )}
          {query && !shown.length && <div className="context-empty muted">{t('menu.noMatch')}</div>}
        </div>
      </div>
      <TooltipTargets
        container={ref}
        selector=".context-item"
        placement="right"
        longPress={false}
        content={(el) => {
          const text = el.querySelector<HTMLElement>('.ellipsis') ?? el;
          return text.scrollWidth > text.clientWidth ? (text.textContent ?? '') : undefined;
        }}
      />
      {sub && isItem(subEntry) && subEntry.submenu && (
        <MenuList
          key={`${query}\n${sub.index}`}
          ref={subRef}
          x={sub.x}
          y={sub.y}
          flipX={sub.flipX}
          entries={subEntry.submenu}
          root={root}
          onBack={() => {
            setSub(undefined);
            (field.current ?? ref.current)?.focus({ preventScroll: true });
          }}
        />
      )}
    </>
  );
}

/** The enabled item about delta rows from cur, kept within the list: the
 * nearest enabled one at or before the row reached (after it going up);
 * disabled ones that say why count as enabled (reachable). */
type ShownItem = { entry: MenuItem; index: number; ranges: ShownEntry['ranges']; i: number };
type ShownRow = { kind: 'sep'; index: number } | { kind: 'item'; item: ShownItem } | { kind: 'tiles'; items: ShownItem[] };

/** The shown entries as the list draws them: inline items beside each
 * other in one row of tiles, each other item and separator a row. */
function rows(shown: readonly ShownEntry[]): ShownRow[] {
  const out: ShownRow[] = [];
  shown.forEach(({ entry, index, ranges }, i) => {
    if (!isItem(entry)) return void out.push({ kind: 'sep', index });
    const item = { entry, index, ranges, i };
    const last = out[out.length - 1];
    if (!entry.inline) out.push({ kind: 'item', item });
    else if (last?.kind === 'tiles') last.items.push(item);
    else out.push({ kind: 'tiles', items: [item] });
  });
  return out;
}

function pageFrom(list: readonly MenuEntry[], cur: number, delta: number): number {
  const enabled = list.map((e, i) => (reachable(e, true) ? i : -1)).filter((i) => i >= 0);
  if (!enabled.length) return -1;
  if (cur < 0) return delta > 0 ? enabled[0] : enabled[enabled.length - 1];
  const target = Math.max(0, Math.min(list.length - 1, cur + delta));
  const at = delta > 0 ? [...enabled].reverse().find((i) => i <= target) : enabled.find((i) => i >= target);
  return at ?? cur;
}
