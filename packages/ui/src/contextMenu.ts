import { isHtmlElement } from './window';
import { windowStore, commandWindow } from './window';
// In-app menus: one at a time, opened at the pointer by openMenu (a right
// click, a long press, Shift+F10) or below an element by openMenuAt (a
// menu button, ui/Menu.tsx MenuButton), and drawn by the kit's menu
// (ui/Menu.tsx). Menus of any length stay usable: typing filters the items
// of the menu that has the keyboard (filterMenu), and a menu taller than
// the window scrolls.

import type { ReactNode } from 'react';
import { create } from 'zustand';
import { t } from './i18n/kit';
import { match, type MatchRange } from './lib/match';
import type { DisabledReason } from './ui/disabled';
import { shownAs } from './ui/folded';

export interface MenuItem {
  label: string;
  /** Key binding of the same command, shown on the right. */
  hint?: string;
  icon?: ReactNode;
  danger?: boolean;
  disabled?: boolean;
  /** Shown under the label while the disabled item is active. */
  disabledReason?: DisabledReason;
  /** Items shown beside this one when it is pointed at (or opened with →,
   * Enter or a click); such an item runs nothing itself. */
  submenu?: MenuEntry[];
  /** More text the filter matches, not shown (a workspace's machine). */
  keywords?: string;
  /** Drawn with the inline items beside it in one row of tiles, its icon
   * over its label (the new-tab menu's kinds of tab): ← and → move along
   * the row, ↑ and ↓ leave it. A tile shows no hint, hold or submenu. */
  inline?: boolean;
  /** The item acts only when held: for an action started with the pointer
   * that ends several things or a running program at once (docs/features/
   * 52-ui-components.md, the guards). The text says what it ends ("Ends 3
   * terminals."), shown under the label; the item fills while the pointer
   * is held on it (HOLD_MS) and runs when full. A plain click only says to
   * hold; Enter and Space, which cannot be held on a menu, ask in a
   * confirmation that carries the same text. */
  hold?: string;
  run?(): void;
}

export type MenuEntry = MenuItem | 'sep';

/** A menu can outlive the view or contribution that supplied it. */
export function ownedMenu(entries: MenuEntry[], current: () => boolean): MenuEntry[] {
  return entries.map((item) =>
    item === 'sep'
      ? item
      : {
          ...item,
          ...(item.run
            ? {
                run: () => {
                  if (current()) item.run!();
                },
              }
            : {}),
          ...(item.submenu ? { submenu: ownedMenu(item.submenu, current) } : {}),
        },
  );
}

export interface MenuState {
  x: number;
  y: number;
  entries: MenuEntry[];
  /** Element focused before the menu opened, focused again when the menu
   * closes from the keyboard or runs an item. */
  restore: Element | null;
  seq: number;
  /** The button it was opened from (openMenuAt): a press on it is its own
   * (it closes the menu), and it says the menu is open. */
  trigger?: Element;
  /** That button's rectangle when it opened: the menu goes above it when
   * there is no room below. */
  anchor?: { left: number; top: number; right: number; bottom: number };
}

export const useMenu = windowStore(() => create<{ menu?: MenuState }>(() => ({})));

let seq = 0;

export const isItem = (e: MenuEntry | undefined): e is MenuItem => typeof e === 'object';

/** Entries without leading, trailing or repeated separators. */
export function tidy(entries: MenuEntry[]): MenuEntry[] {
  const out: MenuEntry[] = [];
  for (const e of entries) if (isItem(e) || (out.length && out[out.length - 1] !== 'sep')) out.push(e);
  if (out[out.length - 1] === 'sep') out.pop();
  return out;
}

/** Whether an item can be the active one: it can run, or, with `reasons`,
 * it is disabled and says why (disabledReason), which shows while it is. */
export const reachable = (e: MenuEntry | undefined, reasons = false): e is MenuItem =>
  isItem(e) && (!e.disabled || (reasons && e.disabledReason !== undefined));

/** Index of the next enabled item from `cur` in direction `step`, wrapping
 * around; -1 when there is none. With `reasons`, disabled items that say
 * why are stopped at too (the arrows, to read the reason). */
export function stepIndex(entries: MenuEntry[], cur: number, step: 1 | -1, reasons = false): number {
  const n = entries.length;
  for (let k = 1; k <= n; k++) {
    const i = (((cur + step * k) % n) + n) % n;
    if (reachable(entries[i], reasons)) return i;
  }
  return -1;
}

/** Menus with this many items or more show their filter field from the
 * start; shorter ones show it once a key is typed. */
export const FILTER_FIELD_AT = 10;

/** An entry of a menu as shown: its index among the menu's entries and,
 * while filtering, the characters of its label the query matched. */
export interface ShownEntry {
  entry: MenuEntry;
  index: number;
  ranges?: MatchRange[];
}

/** The entries a filter shows, in the menu's order: every entry without a
 * query; else the items whose label (or keywords) match it, without
 * separators. Disabled items stay, so the filter never hides why an item
 * cannot run. */
export function filterMenu(entries: readonly MenuEntry[], query: string): ShownEntry[] {
  if (!query.trim()) return entries.map((entry, index) => ({ entry, index }));
  const out: ShownEntry[] = [];
  entries.forEach((entry, index) => {
    if (!isItem(entry)) return;
    const m = match(query, entry.label);
    if (m) out.push({ entry, index, ranges: m.ranges });
    else if (entry.keywords && match(query, entry.keywords)) out.push({ entry, index });
  });
  return out;
}

// An empty context menu falls through to the browser. An empty menu opened
// by a button explains why no action is available.
export function openMenu(
  ev: { clientX: number; clientY: number; preventDefault(): void; stopPropagation(): void; type?: string },
  entries: MenuEntry[],
  empty?: string,
) {
  const list = shownEntries(entries, ev.type === 'click' ? (empty ?? t('menu.empty')) : empty);
  if (!list) return;
  ev.preventDefault();
  ev.stopPropagation();
  useMenu.setState({ menu: { x: ev.clientX, y: ev.clientY, entries: list, restore: commandWindow().document.activeElement, seq: ++seq } });
}

/** Opens a menu below an element (a menu button), or above it when there
 * is no room below; opened again from the same element, it closes. With no
 * items it says there is nothing (`empty`), as a button's menu does. */
export function openMenuAt(el: Element, entries: MenuEntry[], empty?: string) {
  if (useMenu.getState().menu?.trigger === el) return closeMenu(true);
  const list = shownEntries(entries, empty ?? t('menu.empty'))!;
  // A button folded into a toolbar's "⋯" opens its menu at that "⋯".
  const r = shownAs(el).getBoundingClientRect();
  const anchor = { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
  useMenu.setState({
    menu: { x: r.left, y: r.bottom + 2, entries: list, restore: commandWindow().document.activeElement, seq: ++seq, trigger: el, anchor },
  });
}

/** The entries a menu shows: without stray separators or empty submenus;
 * with no item, the disabled `empty` item (none without one). The empty
 * item is the menu's own word that it has nothing, not an action that
 * cannot run: it gives no reason. */
function shownEntries(entries: MenuEntry[], empty: string | undefined): MenuEntry[] | undefined {
  const list = tidy(entries.map((e) => (isItem(e) && e.submenu ? { ...e, submenu: tidy(e.submenu) } : e))).filter(
    (e) => !isItem(e) || !e.submenu || e.submenu.some(isItem),
  );
  if (list.some(isItem)) return list;
  return empty === undefined ? undefined : [{ label: empty, disabled: true }];
}

/** Closes the menu; `restore` focuses what was focused before it opened. */
export function closeMenu(restore: boolean) {
  const m = useMenu.getState().menu;
  if (!m) return;
  useMenu.setState({ menu: undefined });
  if (restore && isHtmlElement(m.restore) && m.restore.isConnected) m.restore.focus({ preventScroll: true });
}
