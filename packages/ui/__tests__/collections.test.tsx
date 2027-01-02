// @vitest-environment jsdom
//
// The kit's collections (ui/Collection.tsx): List, Tree and Table share one
// keyboard model (one Tab stop; arrows, Home, End, pages, Space, Enter, F2,
// Delete, ⌘/Ctrl+A, Escape, type-ahead within 700 ms), 52's selection
// rules, the selection mode with its bar, the menus of a row and of the
// empty space, the band, and a first load's placeholder rows; a tree
// folds with ← →, a table sorts by its headers.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ReactElement, act, useState } from 'react';
import { withTestRoot } from '@workspace/ui/testing/teardown';

import { closeMenu, isItem, useMenu, type MenuEntry, type MenuItem } from '@workspace/ui/contextMenu';
import { isMac } from '@workspace/input/keys';
import {
  IconButton,
  List,
  RowContent,
  SelectToggle,
  Table,
  Tree,
  useSelectionMode,
  type CollectionTargets,
  type SelectionModeControl,
  type TreeChildren,
} from '@workspace/ui';
import { TYPEAHEAD_MS } from '@workspace/ui/selection';

interface Item {
  id: string;
  name: string;
  children?: TreeChildren<Item>;
}

const named = (...names: string[]): Item[] => names.map((name) => ({ id: name, name }));
const FRUIT = named('apple', 'apricot', 'banana', 'blueberry', 'cherry', 'coconut', 'date');
const many = (n: number) => named(...Array.from({ length: n }, (_, i) => `row${String(i).padStart(3, '0')}`));

const ui = withTestRoot();
const calls = {
  action: [] as string[],
  rename: [] as string[],
  deleted: [] as string[][],
  menu: [] as string[][],
  blank: 0,
  batch: [] as string[][],
};

beforeEach(() => {
  calls.action = [];
  calls.rename = [];
  calls.deleted = [];
  calls.menu = [];
  calls.blank = 0;
  calls.batch = [];
  useMenu.setState({ menu: undefined });
});
afterEach(() => {
  ui.unmount();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type Kind = 'list' | 'tree' | 'table';

interface HarnessProps {
  kind?: Kind;
  items?: Item[];
  multiple?: boolean;
  mode?: SelectionModeControl;
  withMenus?: boolean;
  rowButtons?: boolean;
  header?: ReactElement;
  loading?: boolean;
  empty?: string;
  error?: string;
  onRetry?: () => void;
  windowed?: { rowHeight: number; initialHeight?: number };
  defaultExpanded?: string[];
  onExpanded?: (keys: ReadonlySet<string>) => void;
  selectable?: (i: Item) => boolean;
  /** A table's rows nested as a tree's (childrenOf). */
  nested?: boolean;
}

function Harness({
  kind = 'list',
  items = FRUIT,
  multiple = true,
  mode,
  withMenus = true,
  rowButtons,
  header,
  loading,
  empty,
  error,
  onRetry,
  windowed,
  defaultExpanded,
  onExpanded,
  selectable,
  nested,
}: HarnessProps) {
  const common = {
    label: 'Fruit',
    items,
    getKey: (i: Item) => i.id,
    textValue: (i: Item) => i.name,
    onAction: (k: string) => void calls.action.push(k),
    onRename: (k: string) => void calls.rename.push(k),
    onDelete: (t: CollectionTargets<Item>) => void calls.deleted.push(t.keys),
    refOf: (i: Item) => ({ kind: 'variable' as const, m: '', name: i.id }),
    multiple,
    selectionMode: mode,
    batchActions: (t: CollectionTargets<Item>) => (
      <button type="button" data-batch="" onClick={() => calls.batch.push(t.keys)}>
        Delete {t.keys.length}
      </button>
    ),
    rowMenu: withMenus
      ? (t: CollectionTargets<Item>): MenuEntry[] => {
          calls.menu.push(t.keys);
          return [{ label: `Delete ${t.keys.length}`, run: () => {} }];
        }
      : undefined,
    blankMenu: withMenus
      ? (): MenuEntry[] => {
          calls.blank++;
          return [{ label: 'New Fruit', run: () => {} }];
        }
      : undefined,
    header,
    loading,
    empty,
    error,
    onRetry,
    windowed,
    selectable,
  };
  const renderRow = (i: Item) => <RowContent title={i.name} />;
  const rowActions = rowButtons
    ? (i: Item) => (
        <>
          <IconButton icon={<span />} label={`Edit ${i.name}`} data-edit={i.id} />
          <IconButton icon={<span />} label={`Copy ${i.name}`} data-copy={i.id} />
        </>
      )
    : undefined;
  if (kind === 'tree')
    return (
      <Tree
        {...common}
        childrenOf={(i) => i.children}
        defaultExpanded={defaultExpanded}
        onExpandedChange={(keys) => onExpanded?.(keys)}
        renderRow={renderRow}
        rowActions={rowActions}
      />
    );
  if (kind === 'table')
    return (
      <Table
        {...common}
        childrenOf={nested ? (i) => i.children : undefined}
        defaultExpanded={nested ? defaultExpanded : undefined}
        onExpandedChange={nested ? (keys) => onExpanded?.(keys) : undefined}
        columns={[
          { key: 'name', header: 'Name', cell: (i) => i.name, compare: (a, b) => a.name.localeCompare(b.name) },
          { key: 'size', header: 'Size', cell: (i) => i.name.length, align: 'end', compare: (a, b) => a.name.length - b.name.length },
          ...(rowButtons
            ? [
                {
                  key: 'tools',
                  header: 'Tools',
                  cell: (i: Item) => <IconButton icon={<span />} label={`Edit ${i.name}`} data-edit={i.id} />,
                },
              ]
            : []),
        ]}
      />
    );
  return <List {...common} renderRow={renderRow} rowActions={rowActions} />;
}

/** A list, and its header's Select toggle, sharing one selection mode. */
function WithMode(props: HarnessProps) {
  const mode = useSelectionMode();
  return (
    <>
      <SelectToggle mode={mode} />
      <Harness {...props} mode={mode} />
    </>
  );
}

const render = ui.renderAsync;
const mod = isMac ? { metaKey: true } : { ctrlKey: true };
const row = (key: string) => ui.host.querySelector<HTMLElement>(`[role="row"][data-sel-id="${key}"]`)!;
const rowKeys = () => [...ui.host.querySelectorAll('[role="row"][data-sel-id]')].map((el) => el.getAttribute('data-sel-id'));
const grid = () => ui.host.querySelector<HTMLElement>('[role="grid"], [role="treegrid"]')!;
const body = () => ui.host.querySelector<HTMLElement>('[data-collection-rows]')!;
const focusedKey = () => document.activeElement?.getAttribute('data-sel-id') ?? null;
const stops = () => [...ui.host.querySelectorAll('[role="row"][tabindex="0"]')].map((el) => el.getAttribute('data-sel-id'));
const selected = () => [...ui.host.querySelectorAll('[role="row"][aria-selected="true"]')].map((el) => el.getAttribute('data-sel-id'));
const press = (k: string, init: KeyboardEventInit = {}, el: Element | null = document.activeElement) => {
  const ev = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init });
  act(() => void el!.dispatchEvent(ev));
  return ev;
};
const click = (el: Element, init: MouseEventInit = {}) =>
  act(() => void el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, detail: 1, ...init })));
const contextMenu = (el: Element) =>
  act(() => void el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 5, clientY: 6 })));
const menuLabels = () => (useMenu.getState().menu?.entries ?? []).filter(isItem).map((e) => e.label);
const menuItem = (label: string) => (useMenu.getState().menu?.entries ?? []).filter(isItem).find((e) => e.label === label) as MenuItem;
const focus = (key: string) => act(() => row(key).focus());

describe.each<Kind>(['list', 'tree', 'table'])('the keyboard model of a %s', (kind) => {
  it('has one Tab stop, moved by the arrows, Home and End', async () => {
    await render(<Harness kind={kind} />);
    expect(stops()).toEqual(['apple']);
    focus('apple');
    press('ArrowDown');
    expect(focusedKey()).toBe('apricot');
    expect(stops()).toEqual(['apricot']);
    press('End');
    expect(focusedKey()).toBe('date');
    press('ArrowDown');
    expect(focusedKey()).toBe('date');
    press('ArrowUp');
    expect(focusedKey()).toBe('coconut');
    press('Home');
    expect(focusedKey()).toBe('apple');
    expect(stops()).toEqual(['apple']);
    // A plain move selects nothing.
    expect(selected()).toEqual([]);
  });

  it('moves a page with PageUp and PageDown', async () => {
    await render(<Harness kind={kind} items={many(30)} />);
    focus('row000');
    // Not laid out: ten rows a page.
    press('PageDown');
    expect(focusedKey()).toBe('row010');
    press('PageUp');
    expect(focusedKey()).toBe('row000');
  });

  it('selects with Space, Shift and ⌘/Ctrl+A, opens with Enter, renames with F2, deletes, and clears with Escape', async () => {
    await render(<Harness kind={kind} />);
    focus('banana');
    press(' ');
    expect(selected()).toEqual(['banana']);
    press(' ');
    expect(selected()).toEqual([]);
    press('ArrowDown', { shiftKey: true });
    press('ArrowDown', { shiftKey: true });
    expect(selected()).toEqual(['banana', 'blueberry', 'cherry']);
    expect(focusedKey()).toBe('cherry');
    press('Enter');
    expect(calls.action).toEqual(['cherry']);
    press('F2');
    expect(calls.rename).toEqual(['cherry']);
    // Delete on a row of the selection: all of it, in the order drawn.
    press('Delete');
    expect(calls.deleted).toEqual([['banana', 'blueberry', 'cherry']]);
    press('Escape');
    expect(selected()).toEqual([]);
    // Escape with nothing selected is not the list's.
    expect(press('Escape').defaultPrevented).toBe(false);
    press('a', mod);
    expect(selected()).toEqual(['apple', 'apricot', 'banana', 'blueberry', 'cherry', 'coconut', 'date']);
    press('Escape');
    press('Delete');
    expect(calls.deleted.at(-1)).toEqual(['cherry']);
  });

  it('goes to the row whose name starts with the letters typed within 700 ms, from the focused row on', async () => {
    vi.useFakeTimers();
    await render(<Harness kind={kind} />);
    focus('banana');
    // From banana on, wrapping round: the first row starting with "a".
    press('a');
    expect(focusedKey()).toBe('apple');
    act(() => void vi.advanceTimersByTime(TYPEAHEAD_MS - 100));
    press('p');
    press('r');
    expect(focusedKey()).toBe('apricot');
    // A pause longer than 700 ms starts a new name.
    act(() => void vi.advanceTimersByTime(TYPEAHEAD_MS + 1));
    press('c');
    expect(focusedKey()).toBe('cherry');
    // The same letter again: the next row starting with it.
    act(() => void vi.advanceTimersByTime(200));
    press('c');
    expect(focusedKey()).toBe('coconut');
    // A name is looked for from the focused row on, round to the first.
    act(() => void vi.advanceTimersByTime(TYPEAHEAD_MS + 1));
    press('c');
    press('h');
    expect(focusedKey()).toBe('cherry');
    // No row by that name: the keyboard stays, nothing is selected.
    act(() => void vi.advanceTimersByTime(TYPEAHEAD_MS + 1));
    press('z');
    expect(focusedKey()).toBe('cherry');
    expect(selected()).toEqual([]);
  });

  it('leaves the rows with Tab and Shift+Tab, and Tab into a row control lands on the stop', async () => {
    await render(<Harness kind={kind} rowButtons />);
    focus('banana');
    press('Tab');
    expect(document.activeElement?.getAttribute('data-edge')).toBe('end');
    focus('banana');
    press('Tab', { shiftKey: true });
    expect(document.activeElement?.getAttribute('data-edge')).toBe('start');
    // The browser's Tab from outside finds apple's button first.
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    outside.focus();
    act(() => ui.host.querySelector<HTMLElement>('[data-edit="apple"]')!.focus());
    expect(focusedKey()).toBe('banana');
    outside.remove();
  });
});

describe('a row with its own controls', () => {
  it('goes through them with → and ←, which leave the selection alone', async () => {
    await render(<Harness rowButtons />);
    focus('banana');
    press('ArrowRight');
    expect(document.activeElement?.getAttribute('data-edit')).toBe('banana');
    press('ArrowRight');
    expect(document.activeElement?.getAttribute('data-copy')).toBe('banana');
    press('ArrowRight');
    // Then the "⋯".
    expect(document.activeElement?.hasAttribute('data-row-menu')).toBe(true);
    press('ArrowLeft');
    press('ArrowLeft');
    press('ArrowLeft');
    expect(focusedKey()).toBe('banana');
    // From a control, ↓ goes on to the next row.
    press('ArrowRight');
    press('ArrowDown');
    expect(focusedKey()).toBe('blueberry');
  });

  it('opens nothing when a control of the row is clicked', async () => {
    await render(<Harness rowButtons />);
    await click(ui.host.querySelector('[data-edit="banana"]')!);
    expect(calls.action).toEqual([]);
  });
});

describe('the selection (52)', () => {
  it('opens on a plain click and ends the selection; ⌘/Ctrl toggles and Shift takes a range in the order drawn', async () => {
    await render(<Harness />);
    expect(grid().getAttribute('aria-multiselectable')).toBe('true');
    await click(row('banana'));
    expect(calls.action).toEqual(['banana']);
    expect(selected()).toEqual([]);
    await click(row('date'), { shiftKey: true });
    expect(selected()).toEqual(['banana', 'blueberry', 'cherry', 'coconut', 'date']);
    await click(row('cherry'), mod);
    expect(selected()).toEqual(['banana', 'blueberry', 'coconut', 'date']);
    await click(row('apple'), mod);
    expect(selected()).toEqual(['apple', 'banana', 'blueberry', 'coconut', 'date']);
    expect(calls.action).toEqual(['banana']);
    // The bar shows with the count and the batch actions.
    expect(ui.host.querySelector('[role="toolbar"]')!.textContent).toContain('5 selected');
    await click(ui.host.querySelector('[data-batch]')!);
    expect(calls.batch).toEqual([['apple', 'banana', 'blueberry', 'coconut', 'date']]);
    // A plain click opens and ends it.
    await click(row('apricot'));
    expect(calls.action).toEqual(['banana', 'apricot']);
    expect(selected()).toEqual([]);
    expect(ui.host.querySelector('[role="toolbar"]')).toBeNull();
  });

  it('drops rows a filter hides; a right click acts on the selection from one of its rows, else on its row', async () => {
    await render(<Harness />);
    await click(row('apple'), mod);
    await click(row('cherry'), mod);
    await click(row('date'), mod);
    await render(<Harness items={named('apple', 'banana', 'cherry', 'date')} />);
    await contextMenu(row('cherry'));
    expect(calls.menu.at(-1)).toEqual(['apple', 'cherry', 'date']);
    expect(menuLabels()).toEqual(['Delete 3']);
    closeMenu(false);
    await render(<Harness items={named('apple', 'banana', 'date')} />);
    expect(selected()).toEqual(['apple', 'date']);
    await contextMenu(row('banana'));
    expect(calls.menu.at(-1)).toEqual(['banana']);
    expect(selected()).toEqual([]);
  });

  it('keeps the keyboard in the list when its row goes', async () => {
    await render(<Harness />);
    focus('banana');
    await render(<Harness items={named('apple', 'apricot', 'blueberry', 'cherry')} />);
    expect(focusedKey()).toBe('blueberry');
  });

  it('selects nothing in a list that is not multiple', async () => {
    await render(<Harness multiple={false} />);
    expect(grid().hasAttribute('aria-multiselectable')).toBe(false);
    await click(row('banana'), mod);
    expect(calls.action).toEqual(['banana']);
    focus('banana');
    press(' ');
    press('a', mod);
    expect(selected()).toEqual([]);
    expect(row('banana').hasAttribute('aria-selected')).toBe(false);
  });
});

describe('the selection mode', () => {
  it('is turned on by the header toggle: check boxes, a click only checks, the bar with Select all, the count, the actions and Done', async () => {
    await render(<WithMode header={<input data-filter="" aria-label="Filter" />} />);
    const toggle = ui.host.querySelector<HTMLElement>('[data-select-toggle]')!;
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(ui.host.querySelector('[data-filter]')).not.toBeNull();
    expect(ui.host.querySelector('[data-check]')).toBeNull();
    await click(toggle);
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(ui.host.querySelectorAll('[data-check]')).toHaveLength(FRUIT.length);
    // The bar takes the header's second row.
    expect(ui.host.querySelector('[data-filter]')).toBeNull();
    const bar = ui.host.querySelector('[role="toolbar"]')!;
    expect(bar.textContent).toContain('Select all');
    expect(bar.textContent).toContain('0 selected');
    expect(bar.querySelector('[data-batch]')).toBeNull();
    await click(row('banana'));
    await click(row('cherry'));
    expect(calls.action).toEqual([]);
    expect(selected()).toEqual(['banana', 'cherry']);
    await click(row('banana'));
    expect(selected()).toEqual(['cherry']);
    // ⌘/Ctrl and Shift clicks work as ever: a range from the row clicked last.
    await click(row('apricot'), mod);
    expect(selected()).toEqual(['apricot', 'cherry']);
    await click(row('date'), { shiftKey: true });
    expect(selected()).toEqual(['apricot', 'banana', 'blueberry', 'cherry', 'coconut', 'date']);
    expect(bar.textContent).toContain('6 selected');
    await click(bar.querySelector('[data-batch]')!);
    expect(calls.batch).toEqual([['apricot', 'banana', 'blueberry', 'cherry', 'coconut', 'date']]);
    // Select all, mixed while only some are; again: none.
    const all = bar.querySelector<HTMLInputElement>('[data-select-all]')!;
    expect(all.indeterminate).toBe(true);
    await click(all);
    expect(selected()).toHaveLength(FRUIT.length);
    expect(all.checked).toBe(true);
    await click(all);
    expect(selected()).toEqual([]);
    // Space on a row checks it; Enter still opens.
    focus('apple');
    press(' ');
    expect(selected()).toEqual(['apple']);
    press('Enter');
    expect(calls.action).toEqual(['apple']);
    // Done ends it, with nothing left checked.
    await click(bar.querySelector('[data-selection-done]')!);
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(ui.host.querySelector('[data-check]')).toBeNull();
    expect(selected()).toEqual([]);
    expect(ui.host.querySelector('[data-filter]')).not.toBeNull();
  });

  it('ends with Escape on a row or on its bar', async () => {
    await render(<WithMode />);
    const toggle = ui.host.querySelector<HTMLElement>('[data-select-toggle]')!;
    await click(toggle);
    await click(row('banana'));
    focus('banana');
    press('Escape');
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(selected()).toEqual([]);
    await click(toggle);
    press('Escape', {}, ui.host.querySelector('[data-selection-done]'));
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
  });

  it('starts from Select in a row’s menu with that row checked (touch’s way in)', async () => {
    await render(<WithMode />);
    await contextMenu(row('cherry'));
    expect(menuLabels()).toEqual(['Delete 1', 'Select']);
    act(() => menuItem('Select').run!());
    closeMenu(false);
    expect(ui.host.querySelector('[data-select-toggle]')!.getAttribute('aria-pressed')).toBe('true');
    expect(selected()).toEqual(['cherry']);
    // In the mode, a row's menu acts on the rows checked, and offers no Select.
    await click(row('date'));
    await contextMenu(row('date'));
    expect(calls.menu.at(-1)).toEqual(['cherry', 'date']);
    expect(menuLabels()).toEqual(['Delete 2']);
    // A right click on a row not checked acts on it and keeps the checks.
    await contextMenu(row('apple'));
    expect(calls.menu.at(-1)).toEqual(['apple']);
    expect(selected()).toEqual(['cherry', 'date']);
  });

  it('keeps its checks over a press outside the list', async () => {
    await render(<WithMode />);
    await click(ui.host.querySelector('[data-select-toggle]')!);
    await click(row('banana'));
    act(() => void document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })));
    expect(selected()).toEqual(['banana']);
  });

  it('always on (a checklist in a dialog): no Done, and Escape is left to what holds the list', async () => {
    await render(<Harness mode={{ on: true, set: () => {}, fixed: true }} />);
    expect(ui.host.querySelectorAll('[data-check]')).toHaveLength(FRUIT.length);
    await click(row('banana'));
    expect(selected()).toEqual(['banana']);
    const bar = ui.host.querySelector('[role="toolbar"]')!;
    expect(bar.querySelector('[data-select-all]')).not.toBeNull();
    expect(bar.querySelector('[data-selection-done]')).toBeNull();
    focus('banana');
    const esc = press('Escape');
    expect(esc.defaultPrevented).toBe(false);
    expect(selected()).toEqual(['banana']);
  });
});

describe('the menus of a row and of the empty space', () => {
  it('opens the row’s menu by right click, Shift+F10, the menu key and its "⋯"', async () => {
    await render(<Harness />);
    await contextMenu(row('banana'));
    expect(calls.menu).toEqual([['banana']]);
    expect(calls.blank).toBe(0);
    closeMenu(false);
    focus('cherry');
    const ev = press('F10', { shiftKey: true });
    expect(ev.defaultPrevented).toBe(true);
    expect(calls.menu.at(-1)).toEqual(['cherry']);
    closeMenu(false);
    focus('date');
    press('ContextMenu');
    expect(calls.menu.at(-1)).toEqual(['date']);
    closeMenu(false);
    await click(row('apple').querySelector('[data-row-menu]')!);
    expect(calls.menu.at(-1)).toEqual(['apple']);
    expect(menuLabels()).toEqual(['Delete 1']);
    expect(calls.action).toEqual([]);
  });

  it('opens the row’s menu on a long press of a finger, and not its click after', async () => {
    vi.useFakeTimers();
    await render(<Harness />);
    const r = row('banana');
    const pointer = (type: string) =>
      act(
        () =>
          void r.dispatchEvent(
            Object.assign(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: 30, clientY: 50 }), {
              pointerType: 'touch',
              pointerId: 3,
              width: 10,
              height: 10,
              pressure: 0.5,
            }),
          ),
      );
    pointer('pointerdown');
    act(() => void vi.advanceTimersByTime(600));
    expect(calls.menu).toEqual([['banana']]);
    expect(menuLabels()).toEqual(['Delete 1']);
    pointer('pointerup');
    await click(r);
    expect(calls.action).toEqual([]);
  });

  it('opens the empty space’s menu there, and from the keyboard on an empty list', async () => {
    await render(<Harness />);
    await contextMenu(body());
    expect(calls.blank).toBe(1);
    expect(menuLabels()).toEqual(['New Fruit']);
    closeMenu(false);
    await render(<Harness items={[]} empty="No fruit" />);
    expect(ui.host.textContent).toContain('No fruit');
    expect(grid().tabIndex).toBe(0);
    act(() => grid().focus());
    press('F10', { shiftKey: true });
    expect(calls.blank).toBe(2);
  });

  it('a row without a menu of its own opens none: the browser’s shows', async () => {
    await render(<Harness withMenus={false} />);
    const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 });
    act(() => void row('banana').dispatchEvent(ev));
    expect(ev.defaultPrevented).toBe(false);
    expect(useMenu.getState().menu).toBeUndefined();
    expect(row('banana').querySelector('[data-row-menu]')).toBeNull();
  });
});

describe('the band', () => {
  const pointer = (el: EventTarget, type: string, x: number, y: number, init: MouseEventInit = {}) =>
    act(() => void el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y, ...init })));
  const layout = () => {
    const sc = body();
    Object.defineProperty(sc, 'clientWidth', { value: 200, configurable: true });
    Object.defineProperty(sc, 'clientHeight', { value: 400, configurable: true });
    sc.getBoundingClientRect = () => ({ top: 0, left: 0, right: 200, bottom: 400, width: 200, height: 400, x: 0, y: 0, toJSON() {} });
    FRUIT.forEach((f, i) => {
      const top = i * 20;
      row(f.id).getBoundingClientRect = () => ({
        top,
        left: 0,
        right: 200,
        bottom: top + 20,
        width: 200,
        height: 20,
        x: 0,
        y: top,
        toJSON() {},
      });
    });
    return sc;
  };
  beforeEach(() => {
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', () => {});
  });

  it('selects the rows a band from the empty space crosses, adds with Shift or ⌘/Ctrl, and Escape puts back what was selected', async () => {
    await render(<Harness />);
    const sc = layout();
    await click(row('apple'), mod);
    // A plain band replaces the selection.
    pointer(sc, 'pointerdown', 150, 25);
    pointer(sc, 'mousedown', 150, 25);
    pointer(window, 'pointermove', 140, 65);
    expect(selected()).toEqual(['apricot', 'banana', 'blueberry']);
    pointer(window, 'pointerup', 140, 65);
    // With Shift it adds.
    pointer(sc, 'pointerdown', 150, 105, { shiftKey: true });
    pointer(sc, 'mousedown', 150, 105, { shiftKey: true });
    pointer(window, 'pointermove', 150, 125);
    expect(selected()).toEqual(['apricot', 'banana', 'blueberry', 'coconut', 'date']);
    pointer(window, 'pointerup', 150, 125);
    // Escape during a band puts back the selection it began from, though
    // the plain press had cleared it.
    pointer(sc, 'pointerdown', 150, 5);
    pointer(sc, 'mousedown', 150, 5);
    pointer(window, 'pointermove', 150, 30);
    expect(selected()).toEqual(['apple', 'apricot']);
    act(() => void window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    expect(selected()).toEqual(['apricot', 'banana', 'blueberry', 'coconut', 'date']);
  });

  it('does not start on a row', async () => {
    await render(<Harness />);
    layout();
    pointer(row('banana'), 'pointerdown', 150, 45);
    pointer(window, 'pointermove', 150, 100);
    expect(selected()).toEqual([]);
  });
});

describe('a first load, no rows and a failure', () => {
  it('draws placeholder rows of the rows’ height, and keeps their space when the rows come', async () => {
    await render(<Harness items={[]} loading />);
    const placeholders = ui.host.querySelectorAll('[data-placeholder]');
    expect(placeholders).toHaveLength(3);
    expect(grid().getAttribute('aria-busy')).toBe('true');
    expect(ui.host.querySelector('.ui-loading, .ui-spinner')).toBeNull();
    const reserved = body().style.getPropertyValue('--ui-reserve');
    expect(reserved).toBe('3');
    await render(<Harness items={named('apple', 'banana')} loading={false} />);
    expect(ui.host.querySelectorAll('[data-placeholder]')).toHaveLength(0);
    expect(rowKeys()).toEqual(['apple', 'banana']);
    expect(body().style.getPropertyValue('--ui-reserve')).toBe(reserved);
    expect(grid().hasAttribute('aria-busy')).toBe(false);
  });

  it('windowed, draws them as high as its rows', async () => {
    await render(<Harness items={[]} loading windowed={{ rowHeight: 24 }} />);
    const heights = [...ui.host.querySelectorAll<HTMLElement>('[data-placeholder]')].map((el) => el.style.height);
    expect(heights).toEqual(['24px', '24px', '24px']);
    expect(body().style.minHeight).toBe('72px');
    await render(<Harness items={named('apple', 'banana')} loading={false} windowed={{ rowHeight: 24 }} />);
    expect(row('apple').style.height).toBe('24px');
    expect(body().style.minHeight).toBe('72px');
  });

  it('draws the kit’s empty and failed states', async () => {
    const retry = vi.fn();
    await render(<Harness items={[]} empty="No fruit yet" />);
    expect(ui.host.querySelector('.empty-note')!.textContent).toContain('No fruit yet');
    await render(<Harness items={FRUIT} error="The machine is offline." onRetry={retry} />);
    expect(ui.host.querySelector('[role="alert"]')!.textContent).toContain('The machine is offline.');
    expect(rowKeys()).toEqual([]);
    await click(ui.host.querySelector('[data-action="retry"]')!);
    expect(retry).toHaveBeenCalled();
  });
});

describe('a windowed list', () => {
  it('draws the rows in view and the keyboard’s, and scrolls to the row it moves to', async () => {
    await render(<Harness items={many(200)} windowed={{ rowHeight: 24, initialHeight: 72 }} />);
    expect(rowKeys().length).toBeLessThan(30);
    expect(grid().getAttribute('aria-rowcount')).toBe('200');
    focus('row000');
    press('End');
    expect(focusedKey()).toBe('row199');
    expect(row('row199').style.top).toBe(`${199 * 24}px`);
    expect(row('row199').getAttribute('aria-rowindex')).toBe('200');
    // Only one Tab stop, though it is far from the rows drawn.
    expect(stops()).toEqual(['row199']);
  });

  it('pages by the rows in view', async () => {
    await render(<Harness items={many(50)} windowed={{ rowHeight: 24, initialHeight: 120 }} />);
    Object.defineProperty(body(), 'clientHeight', { value: 120, configurable: true });
    focus('row000');
    press('PageDown');
    expect(focusedKey()).toBe('row004');
  });
});

describe('a tree', () => {
  const TREE: Item[] = [
    {
      id: 'src',
      name: 'src',
      children: [
        { id: 'src/a.ts', name: 'a.ts' },
        { id: 'src/lib', name: 'lib', children: named('src/lib/x.ts') },
      ],
    },
    { id: 'docs', name: 'docs', children: 'loading' },
    { id: 'readme', name: 'README' },
  ];

  it('expands with →, goes to the first child, back to the parent with ←, and collapses', async () => {
    const seen: string[][] = [];
    await render(<Harness kind="tree" items={TREE} onExpanded={(keys) => seen.push([...keys])} />);
    expect(rowKeys()).toEqual(['src', 'docs', 'readme']);
    expect(row('src').getAttribute('aria-expanded')).toBe('false');
    expect(row('readme').hasAttribute('aria-expanded')).toBe(false);
    expect(row('src').getAttribute('aria-level')).toBe('1');
    focus('src');
    press('ArrowRight');
    expect(seen).toEqual([['src']]);
    expect(rowKeys()).toEqual(['src', 'src/a.ts', 'src/lib', 'docs', 'readme']);
    expect(row('src/a.ts').getAttribute('aria-level')).toBe('2');
    expect(focusedKey()).toBe('src');
    press('ArrowRight');
    expect(focusedKey()).toBe('src/a.ts');
    press('ArrowLeft');
    expect(focusedKey()).toBe('src');
    press('ArrowLeft');
    expect(rowKeys()).toEqual(['src', 'docs', 'readme']);
    // ← on a collapsed root goes nowhere.
    press('ArrowLeft');
    expect(focusedKey()).toBe('src');
  });

  it('draws a placeholder while a branch’s children load, which the keyboard passes over', async () => {
    await render(<Harness kind="tree" items={TREE} defaultExpanded={['docs']} />);
    expect(ui.host.querySelectorAll('[data-placeholder]')).toHaveLength(1);
    focus('docs');
    press('ArrowDown');
    expect(focusedKey()).toBe('readme');
  });

  it('folds with a click on the disclosure and, without onAction, with Enter; a fold drops hidden rows from the selection', async () => {
    await render(<Harness kind="tree" items={TREE} defaultExpanded={['src']} />);
    await click(row('src/a.ts'), mod);
    await click(row('readme'), mod);
    expect(selected()).toEqual(['src/a.ts', 'readme']);
    await click(row('src').querySelector('[data-disclosure]')!);
    expect(rowKeys()).toEqual(['src', 'docs', 'readme']);
    expect(selected()).toEqual(['readme']);
    expect(calls.action).toEqual([]);
  });
});

describe('a table', () => {
  it('sorts by a header, one way then the other, and says so', async () => {
    await render(<Harness kind="table" items={named('cherry', 'fig', 'banana')} />);
    const headers = [...ui.host.querySelectorAll('[role="columnheader"]')];
    expect(headers.map((h) => h.textContent)).toEqual(['Name', 'Size', '']);
    expect(headers[0].getAttribute('aria-sort')).toBe('none');
    expect(rowKeys()).toEqual(['cherry', 'fig', 'banana']);
    await click(ui.host.querySelector('[data-sort-column="name"]')!);
    expect(rowKeys()).toEqual(['banana', 'cherry', 'fig']);
    expect(ui.host.querySelectorAll('[role="columnheader"]')[0].getAttribute('aria-sort')).toBe('ascending');
    await click(ui.host.querySelector('[data-sort-column="name"]')!);
    expect(rowKeys()).toEqual(['fig', 'cherry', 'banana']);
    expect(ui.host.querySelectorAll('[role="columnheader"]')[0].getAttribute('aria-sort')).toBe('descending');
    await click(ui.host.querySelector('[data-sort-column="size"]')!);
    expect(rowKeys()).toEqual(['fig', 'cherry', 'banana']);
    expect(ui.host.querySelectorAll('[role="columnheader"]')[1].getAttribute('aria-sort')).toBe('ascending');
    // Rows are a grid of cells under the headers.
    expect(row('fig').querySelectorAll('[role="gridcell"]')).toHaveLength(3);
  });

  it('goes through a row’s controls in its cells with → and ←', async () => {
    await render(<Harness kind="table" rowButtons />);
    focus('banana');
    press('ArrowRight');
    expect(document.activeElement?.getAttribute('data-edit')).toBe('banana');
    press('ArrowLeft');
    expect(focusedKey()).toBe('banana');
  });

  it('adds a check box column in the selection mode', async () => {
    await render(<WithMode kind="table" />);
    await click(ui.host.querySelector('[data-select-toggle]')!);
    expect(ui.host.querySelectorAll('[role="columnheader"]')).toHaveLength(4);
    expect(row('apple').querySelectorAll('[role="gridcell"]')).toHaveLength(4);
    await click(row('apple'));
    expect(row('apple').querySelector('[data-check]')!.querySelector('svg')).not.toBeNull();
  });
});

describe('a table nested as a tree', () => {
  const NESTED: Item[] = [
    {
      id: 'init',
      name: 'init',
      children: [
        { id: 'sshd', name: 'sshd', children: named('bash', 'zsh') },
        { id: 'cron', name: 'cron' },
      ],
    },
    { id: 'agent', name: 'agent' },
  ];

  it('draws the disclosure and the depth in its first column, and folds with → ← and a click on it', async () => {
    const seen: string[][] = [];
    await render(<Harness kind="table" nested items={NESTED} defaultExpanded={['init']} onExpanded={(keys) => seen.push([...keys])} />);
    expect(ui.host.querySelector('[role="treegrid"]')).not.toBeNull();
    expect(rowKeys()).toEqual(['init', 'sshd', 'cron', 'agent']);
    expect(row('sshd').getAttribute('aria-level')).toBe('2');
    expect(row('sshd').getAttribute('aria-expanded')).toBe('false');
    expect(row('agent').hasAttribute('aria-expanded')).toBe(false);
    // The disclosure is the first cell's, before its content.
    const first = row('sshd').querySelector('[role="gridcell"]')!;
    expect(first.querySelector('[data-disclosure]')).not.toBeNull();
    expect(first.textContent).toBe('sshd');
    focus('sshd');
    press('ArrowRight');
    expect(seen.at(-1)?.sort()).toEqual(['init', 'sshd']);
    expect(rowKeys()).toEqual(['init', 'sshd', 'bash', 'zsh', 'cron', 'agent']);
    press('ArrowRight');
    expect(focusedKey()).toBe('bash');
    press('ArrowLeft');
    expect(focusedKey()).toBe('sshd');
    await click(row('init').querySelector('[data-disclosure]')!);
    expect(rowKeys()).toEqual(['init', 'agent']);
    expect(calls.action).toEqual([]);
  });

  it('sorts siblings among themselves by a header', async () => {
    await render(<Harness kind="table" nested items={NESTED} defaultExpanded={['init', 'sshd']} />);
    await click(ui.host.querySelector('[data-sort-column="name"]')!);
    expect(rowKeys()).toEqual(['agent', 'init', 'cron', 'sshd', 'bash', 'zsh']);
    await click(ui.host.querySelector('[data-sort-column="name"]')!);
    expect(rowKeys()).toEqual(['init', 'sshd', 'zsh', 'bash', 'cron', 'agent']);
  });
});

describe('rows that cannot be selected (a group’s head)', () => {
  const GROUPS: Item[] = [
    { id: 'g:a', name: 'Group A', children: named('apple', 'apricot') },
    { id: 'g:b', name: 'Group B', children: named('banana') },
  ];
  const pickable = (i: Item) => !i.id.startsWith('g:');

  it('are passed over by clicks, ranges, Select all and the count, and draw no check box', async () => {
    await render(<WithMode kind="tree" items={GROUPS} defaultExpanded={['g:a', 'g:b']} selectable={pickable} />);
    await click(row('g:a'), mod);
    expect(selected()).toEqual([]);
    expect(row('g:a').hasAttribute('aria-selected')).toBe(false);
    await click(row('apple'), mod);
    await click(row('banana'), { shiftKey: true });
    expect(selected()).toEqual(['apple', 'apricot', 'banana']);
    await click(ui.host.querySelector('[data-select-toggle]')!);
    expect(ui.host.querySelectorAll('[data-check]')).toHaveLength(3);
    expect(ui.host.querySelectorAll('[data-no-check]')).toHaveLength(2);
    const bar = ui.host.querySelector('[role="toolbar"]')!;
    expect(bar.textContent).toContain('3 selected');
    expect(bar.querySelector<HTMLInputElement>('[data-select-all]')!.checked).toBe(true);
    // In the selection mode a head's click is its own (it folds).
    await click(row('g:b'));
    expect(calls.action).toEqual(['g:b']);
    expect(selected()).toEqual(['apple', 'apricot', 'banana']);
  });

  it('have a menu of their own, without Select', async () => {
    await render(<WithMode kind="tree" items={GROUPS} defaultExpanded={['g:a']} selectable={pickable} />);
    await click(row('apple'), mod);
    await click(row('apricot'), mod);
    contextMenu(row('g:a'));
    expect(calls.menu.at(-1)).toEqual(['g:a']);
    expect(menuLabels()).toEqual(['Delete 1']);
    expect(selected()).toEqual(['apple', 'apricot']);
    act(() => closeMenu(false));
  });
});

describe('performance caches (Wave 5C)', () => {
  it('lazily caches navRows across arrow keydowns and invalidates only when rows or textValue change', async () => {
    const items = many(50);
    const textValue = vi.fn((i: Item) => i.name);
    const getKey = (i: Item) => i.id;
    const renderRow = (i: Item) => <RowContent title={i.name} />;

    await render(<List label="Cached" items={items} getKey={getKey} textValue={textValue} renderRow={renderRow} multiple />);
    // Lazy: zero textValue calls before any keydown.
    expect(textValue).toHaveBeenCalledTimes(0);

    focus('row000');
    press('ArrowDown');
    expect(focusedKey()).toBe('row001');
    // Built once on first keydown (50 rows).
    expect(textValue).toHaveBeenCalledTimes(50);

    // 10 more navigation keys reuse cached navRows without calling textValue again.
    press('ArrowDown');
    press('ArrowDown');
    press('ArrowUp');
    press('End');
    press('Home');
    press('PageDown');
    press('PageUp');
    expect(focusedKey()).toBe('row000');
    expect(textValue).toHaveBeenCalledTimes(50);

    // Changing items invalidates cache and rebuilds once on the next keydown.
    const nextItems = many(51);
    await render(<List label="Cached" items={nextItems} getKey={getKey} textValue={textValue} renderRow={renderRow} multiple />);
    expect(textValue).toHaveBeenCalledTimes(50);
    focus('row000');
    press('ArrowDown');
    expect(focusedKey()).toBe('row001');
    expect(textValue).toHaveBeenCalledTimes(101);
  });

  it('memoizes pickable derivation across focus and selection updates when items and selectable stay stable', async () => {
    const items = many(25);
    const selectable = vi.fn((i: Item) => i.id !== 'row000');
    const getKey = (i: Item) => i.id;
    const textValue = (i: Item) => i.name;
    const renderRow = (i: Item) => <RowContent title={i.name} />;

    await render(
      <List label="Pickable" items={items} getKey={getKey} textValue={textValue} renderRow={renderRow} selectable={selectable} multiple />,
    );
    const callsAfterMount = selectable.mock.calls.length;
    expect(callsAfterMount).toBeGreaterThan(0);

    // Moving focus without changing items or selectable reuses memoized pickable (only row renders call canPick, not keys.filter).
    focus('row001');
    const beforeArrows = selectable.mock.calls.length;
    press('ArrowDown');
    press('ArrowDown');
    expect(focusedKey()).toBe('row003');
    // Each arrow re-renders rows (25 rows * 1 canPick each); without memoized pickable it would be 2x (50 per render).
    expect(selectable.mock.calls.length - beforeArrows).toBeLessThanOrEqual(50);
  });

  it('restores keyboard focus to the row when an inline editor inside it unmounts without changing keys', async () => {
    const items = many(5);
    const getKey = (i: Item) => i.id;
    const textValue = (i: Item) => i.name;

    function InlineEditHarness() {
      const [editing, setEditing] = useState<string | null>(null);
      return (
        <List
          label="Inline edit"
          items={items}
          getKey={getKey}
          textValue={textValue}
          onRename={(key) => setEditing(key)}
          renderRow={(i) =>
            editing === i.id ? (
              <input
                data-inline-rename={i.id}
                defaultValue={i.name}
                onKeyDown={(ev) => {
                  if (ev.key === 'Escape') {
                    ev.stopPropagation();
                    setEditing(null);
                  }
                }}
              />
            ) : (
              <RowContent title={i.name} />
            )
          }
        />
      );
    }

    await render(<InlineEditHarness />);
    focus('row001');
    press('F2');
    const input = ui.host.querySelector<HTMLInputElement>('input[data-inline-rename="row001"]')!;
    expect(input).not.toBeNull();
    act(() => input.focus());
    expect(document.activeElement).toBe(input);

    // Closing the inline input unmounts the focused element without changing items/keys:
    // focus must return to row001 rather than falling to document.body.
    press('Escape', {}, input);
    expect(ui.host.querySelector('input[data-inline-rename]')).toBeNull();
    expect(document.activeElement).toBe(row('row001'));
  });
});
