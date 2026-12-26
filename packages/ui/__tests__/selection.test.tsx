// @vitest-environment jsdom
//
// The kit's selection of a list's rows (ui/selection.ts, useSelection,
// ListRow's opt-in props, SelectionBar), batches over single-id calls
// (runBatch), the inline rename field (InlineRename) and the band dragged
// over rows (useMarquee).

import { fillInput } from '@workspace/ui/testing/input';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, useRef } from 'react';
import { withTestRoot } from '@workspace/ui/testing/teardown';

import {
  InlineRename,
  List,
  ListRow,
  Marquee,
  SelectionBar,
  bandRows,
  renameClick,
  runBatch,
  stemEnd,
  useMarquee,
  useSelection,
  type ListSelection,
} from '@workspace/ui';
import {
  FoldClicks,
  clearKeepCursor,
  clickAdds,
  prune,
  selectAddRange,
  selectBand,
  selectForMenu,
  selectOnly,
  targetsOf,
  type Selection,
} from '@workspace/ui/selection';
import { isMac } from '@workspace/input/keys';

const ui = withTestRoot();

const render = ui.renderAsync;
const mod = isMac ? { metaKey: true } : { ctrlKey: true };
const click = (el: Element, init: MouseEventInit = {}) =>
  act(async () => void el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...init })));
const key = (el: Element, k: string, init: KeyboardEventInit = {}) =>
  act(async () => void el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init })));

it('only treats a fast second click on the same folding row as a double click', () => {
  const clicks = new FoldClicks();
  const pair = (delay: number, next = 'a') => {
    expect(clicks.double('a', { detail: 1, timeStamp: 100 })).toBe(false);
    return clicks.double(next, { detail: 2, timeStamp: 100 + delay });
  };
  expect(pair(150)).toBe(true);
  expect(pair(320)).toBe(false);
  expect(pair(150, 'b')).toBe(false);
});

describe('the reducer', () => {
  const ids = ['a', 'b', 'c', 'd', 'e'];
  it('adds a range with Shift and ⌘/Ctrl, and keeps what was selected', () => {
    expect(clickAdds({ shiftKey: true, metaKey: true, ctrlKey: false }, true)).toBe(true);
    expect(clickAdds({ shiftKey: true, metaKey: false, ctrlKey: true }, true)).toBe(false);
    expect(clickAdds({ shiftKey: true, metaKey: false, ctrlKey: true }, false)).toBe(true);
    const s: Selection = { selection: ['a'], cursor: 'c', anchor: 'c' };
    expect(selectAddRange(s, ids, 'e')).toEqual({ selection: ['a', 'c', 'd', 'e'], cursor: 'e', anchor: 'c' });
  });
  it('drops rows no longer shown, and is the same object when none went', () => {
    const s: Selection = { selection: ['a', 'c', 'e'], cursor: 'c', anchor: 'a' };
    expect(prune(s, ids)).toBe(s);
    expect(prune(s, ['a', 'b', 'e'])).toEqual({ selection: ['a', 'e'], cursor: undefined, anchor: 'a' });
  });
  it('acts on the selection from one of its rows, on the row alone otherwise', () => {
    const s: Selection = { selection: ['d', 'b'] };
    expect(targetsOf(s, 'b', ids)).toEqual(['b', 'd']);
    expect(targetsOf(s, 'a', ids)).toEqual(['a']);
    expect(targetsOf({ selection: ['b'] }, 'b', ids)).toEqual(['b']);
  });
  it('a right click keeps a selection it is inside and replaces one it is outside', () => {
    const s: Selection = { selection: ['b', 'd'], cursor: 'd', anchor: 'b' };
    expect(selectForMenu(s, 'b').selection).toEqual(['b', 'd']);
    expect(selectForMenu(s, 'a')).toEqual(selectOnly('a'));
  });
  it('clears but keeps the keyboard row; a band replaces or adds', () => {
    expect(clearKeepCursor({ selection: ['a', 'b'], cursor: 'b', anchor: 'a' })).toEqual({ selection: [], cursor: 'b', anchor: 'b' });
    const base: Selection = { selection: ['a'], cursor: 'a', anchor: 'a' };
    expect(selectBand(base, ['c', 'd'], false).selection).toEqual(['c', 'd']);
    expect(selectBand(base, ['a', 'c'], true).selection).toEqual(['a', 'c']);
  });
});

describe('useSelection with ListRow', () => {
  let sel: ListSelection;
  const opened: string[] = [];
  const deleted: string[][] = [];
  const renamed: string[] = [];
  function Rows({ ids, selectOnClick }: { ids: string[]; selectOnClick?: boolean }) {
    sel = useSelection({ ids, selectOnClick, onDelete: (x) => deleted.push(x), onRename: (id) => renamed.push(id) });
    return createElement(
      'div',
      null,
      createElement('button', { id: 'outside' }, 'outside'),
      createElement(SelectionBar, { count: sel.count, onClear: sel.clear }, createElement('button', { id: 'act' }, 'act')),
      createElement(List, {
        multiselectable: true,
        label: 'rows',
        ...sel.listProps,
        children: ids.map((id) => createElement(ListRow, { key: id, title: id, onOpen: () => opened.push(id), ...sel.rowProps(id) })),
      }),
    );
  }
  const row = (id: string) => ui.host.querySelector(`[data-sel-id="${id}"]`)!;
  const main = (id: string) => row(id).querySelector('.ui-row-main')!;
  const picked = () => [...ui.host.querySelectorAll('.ui-row.picked')].map((el) => el.getAttribute('data-sel-id'));

  beforeEach(() => {
    opened.length = 0;
    deleted.length = 0;
    renamed.length = 0;
  });

  it('opens on a plain click only; ⌘/Ctrl toggles and Shift takes a range without opening', async () => {
    await render(createElement(Rows, { ids: ['a', 'b', 'c', 'd'] }));
    expect(ui.host.querySelector('[role="listbox"]')!.getAttribute('aria-multiselectable')).toBe('true');
    expect(row('a').getAttribute('role')).toBe('option');
    await click(main('a'));
    expect(opened).toEqual(['a']);
    expect(picked()).toEqual([]);
    await click(main('c'), { shiftKey: true });
    expect(opened).toEqual(['a']);
    expect(picked()).toEqual(['a', 'b', 'c']);
    expect(row('b').getAttribute('aria-selected')).toBe('true');
    expect(row('d').getAttribute('aria-selected')).toBe('false');
    await click(main('b'), mod);
    expect(picked()).toEqual(['a', 'c']);
    await click(main('d'), mod);
    expect(sel.selected).toEqual(['a', 'c', 'd']);
    expect(opened).toEqual(['a']);
    // A plain click navigates and ends the selection.
    await click(main('b'));
    expect(opened).toEqual(['a', 'b']);
    expect(picked()).toEqual([]);
  });

  it('moves the keyboard to the list on a modifier click, so Escape, ⌘/Ctrl+A and Delete reach it', async () => {
    await render(createElement(Rows, { ids: ['a', 'b', 'c'] }));
    (ui.host.querySelector('#outside') as HTMLElement).focus();
    await click(main('b'), mod);
    const list = ui.host.querySelector('[role="listbox"]')!;
    expect(document.activeElement).toBe(list);
    await key(list, 'a', mod);
    expect(sel.selected).toEqual(['a', 'b', 'c']);
    await key(list, 'Delete');
    expect(deleted).toEqual([['a', 'b', 'c']]);
    await key(list, 'Escape');
    expect(sel.count).toBe(0);
    // Escape with nothing selected is not the list's: it goes on.
    const seen = vi.fn();
    ui.host.addEventListener('keydown', seen);
    await key(list, 'Escape');
    expect(seen).toHaveBeenCalledTimes(1);
    ui.host.removeEventListener('keydown', seen);
  });

  it('extends with Shift+arrows, renames with F2 and deletes the focused row or its selection', async () => {
    await render(createElement(Rows, { ids: ['a', 'b', 'c', 'd'] }));
    (main('b') as HTMLElement).focus();
    await key(main('b'), 'ArrowDown', { shiftKey: true });
    expect(sel.selected).toEqual(['b', 'c']);
    expect(document.activeElement).toBe(main('c'));
    await key(main('c'), 'Delete');
    expect(deleted).toEqual([['b', 'c']]);
    await key(main('c'), 'F2');
    expect(renamed).toEqual(['c']);
    (main('a') as HTMLElement).focus();
    await key(main('a'), 'Delete');
    expect(deleted[1]).toEqual(['a']);
  });

  it('prunes rows a filter hides, and a right click acts on the selection or selects its row', async () => {
    await render(createElement(Rows, { ids: ['a', 'b', 'c', 'd'] }));
    await click(main('a'), mod);
    await click(main('c'), mod);
    await click(main('d'), mod);
    let targets: string[] = [];
    await act(async () => void (targets = sel.menu('c')));
    expect(targets).toEqual(['a', 'c', 'd']);
    await render(createElement(Rows, { ids: ['a', 'b', 'd'] }));
    expect(sel.selected).toEqual(['a', 'd']);
    await act(async () => void (targets = sel.menu('b')));
    expect(targets).toEqual(['b']);
    expect(sel.count).toBe(0);
  });

  it('clears on a press outside the list, but not on its bar, a menu or a dialog', async () => {
    await render(createElement(Rows, { ids: ['a', 'b', 'c'] }));
    await click(main('a'), mod);
    await click(main('b'), mod);
    const down = (el: Element) => act(async () => void el.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })));
    await down(ui.host.querySelector('#act')!);
    expect(sel.count).toBe(2);
    const menu = document.createElement('div');
    menu.setAttribute('role', 'menu');
    document.body.appendChild(menu);
    await down(menu);
    menu.remove();
    expect(sel.count).toBe(2);
    await down(ui.host.querySelector('#outside')!);
    expect(sel.count).toBe(0);
    // The list's own empty space clears too.
    await click(main('a'), mod);
    await act(
      async () => void ui.host.querySelector('[role="listbox"]')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 })),
    );
    expect(sel.count).toBe(0);
  });

  it('selects on a plain click in lists whose rows open nothing', async () => {
    await render(createElement(Rows, { ids: ['a', 'b'], selectOnClick: true }));
    await click(main('b'));
    expect(sel.selected).toEqual(['b']);
  });

  it('a row and a list without the props are a list item and a list, as before', async () => {
    await render(createElement(List, { label: 'plain', children: createElement(ListRow, { title: 'one', onOpen: () => {} }) }));
    expect(ui.host.querySelector('.ui-list')!.getAttribute('role')).toBe('list');
    const r = ui.host.querySelector('.ui-row')!;
    expect(r.getAttribute('role')).toBe('listitem');
    expect(r.hasAttribute('aria-selected')).toBe(false);
    expect(r.className).toBe('ui-row openable');
  });
});

describe('SelectionBar', () => {
  it('shows the count, the actions and Clear; the box selects every row and is mixed in between', async () => {
    const all = vi.fn();
    const clear = vi.fn();
    await render(
      createElement(SelectionBar, { count: 2, total: 5, onSelectAll: all, onClear: clear }, createElement('button', null, 'Delete 2')),
    );
    const bar = ui.host.querySelector('.ui-selection-bar')!;
    expect(bar.textContent).toContain('2 selected');
    const box = bar.querySelector('input')!;
    expect(box.indeterminate).toBe(true);
    await click(box);
    expect(all).toHaveBeenCalledWith(true);
    await click(bar.querySelector('button[aria-label="Clear selection"]')!);
    expect(clear).toHaveBeenCalled();
    await render(createElement(SelectionBar, { count: 0, onClear: clear }));
    expect(ui.host.querySelector('.ui-selection-bar')).toBeNull();
  });
});

describe('runBatch', () => {
  it('runs every item, keeps their order and collects failures', async () => {
    let running = 0;
    let most = 0;
    const r = await runBatch(
      [1, 2, 3, 4, 5, 6],
      async (n) => {
        most = Math.max(most, ++running);
        await Promise.resolve();
        if (n % 2) await Promise.resolve();
        running--;
        if (n === 3) throw new Error('no');
      },
      { concurrency: 2 },
    );
    expect(most).toBe(2);
    expect(r.done).toEqual([1, 2, 4, 5, 6]);
    expect(r.failed.map((f) => f.item)).toEqual([3]);
    expect(r.skipped).toEqual([]);
  });
  it('stops after a failure that would repeat', async () => {
    const r = await runBatch(
      ['a', 'b', 'c'],
      async (x) => {
        if (x === 'b') throw new Error('locked');
      },
      { concurrency: 1, stop: (e) => (e as Error).message === 'locked' },
    );
    expect(r.done).toEqual(['a']);
    expect(r.failed.map((f) => f.item)).toEqual(['b']);
    expect(r.skipped).toEqual(['c']);
  });
});

describe('InlineRename', () => {
  const input = () => ui.host.querySelector('input') as HTMLInputElement;

  it('selects everything, or a file name without its extension', async () => {
    expect(stemEnd('a.tar.gz')).toBe(5);
    expect(stemEnd('.env')).toBe(4);
    expect(stemEnd('Makefile')).toBe(8);
    await render(createElement(InlineRename, { value: 'notes.md', select: 'stem', onDone: () => {} }));
    expect(document.activeElement).toBe(input());
    expect([input().selectionStart, input().selectionEnd]).toEqual([0, 5]);
  });

  it('saves on Enter and on leaving, cancels on Escape, once', async () => {
    const done = vi.fn();
    await render(createElement(InlineRename, { value: 'old', onDone: done }));
    await fillInput(input(), '  new  ');
    await key(input(), 'Enter');
    expect(done).toHaveBeenCalledWith('new');
    await act(async () => input().blur());
    expect(done).toHaveBeenCalledTimes(1);
    const cancelled = vi.fn();
    await render(createElement(InlineRename, { key: 2, value: 'old', onDone: cancelled }));
    await fillInput(input(), 'x');
    await key(input(), 'Escape');
    expect(cancelled).toHaveBeenCalledWith(undefined);
  });

  it('leaves Enter to an input method while it composes', async () => {
    const done = vi.fn();
    await render(createElement(InlineRename, { value: 'old', onDone: done }));
    await key(input(), 'Enter', { isComposing: true });
    expect(done).not.toHaveBeenCalled();
  });

  it('treats an emptied or unchanged name as cancelling when asked to', async () => {
    const done = vi.fn();
    await render(createElement(InlineRename, { value: 'old', empty: 'cancel', unchanged: 'cancel', onDone: done }));
    await fillInput(input(), '   ');
    await key(input(), 'Enter');
    expect(done).toHaveBeenLastCalledWith(undefined);
    const same = vi.fn();
    await render(createElement(InlineRename, { key: 2, value: 'old', empty: 'cancel', unchanged: 'cancel', onDone: same }));
    await key(input(), 'Enter');
    expect(same).toHaveBeenLastCalledWith(undefined);
  });

  it('keeps the field open with the reason when a name is refused or the save fails', async () => {
    const done = vi.fn();
    let fail = true;
    const commit = vi.fn(async () => {
      if (fail) throw new Error('name taken');
    });
    await render(
      createElement(InlineRename, {
        value: 'old',
        onDone: done,
        commit,
        validate: (v: string) => (v.includes(' ') ? 'no spaces' : undefined),
      }),
    );
    await fillInput(input(), 'a b');
    await key(input(), 'Enter');
    expect(ui.host.querySelector('[role="alert"]')!.textContent).toBe('no spaces');
    expect(commit).not.toHaveBeenCalled();
    await fillInput(input(), 'ab');
    expect(ui.host.querySelector('[role="alert"]')).toBeNull();
    await key(input(), 'Enter');
    expect(ui.host.querySelector('[role="alert"]')!.textContent).toBe('name taken');
    expect(done).not.toHaveBeenCalled();
    fail = false;
    await key(input(), 'Enter');
    expect(commit).toHaveBeenCalledTimes(2);
    expect(done).toHaveBeenCalledWith(undefined);
  });

  it('a double click with a modifier, or on a field, does not start a rename', () => {
    const el = document.createElement('span');
    const field = document.createElement('input');
    const base = { shiftKey: false, metaKey: false, ctrlKey: false, altKey: false };
    expect(renameClick({ ...base, target: el })).toBe(true);
    expect(renameClick({ ...base, shiftKey: true, target: el })).toBe(false);
    expect(renameClick({ ...base, metaKey: true, target: el })).toBe(false);
    expect(renameClick({ ...base, target: field })).toBe(false);
  });
});

describe('useMarquee', () => {
  const bands: { ids: string[]; additive: boolean }[] = [];
  let started = 0;
  let cancelled = 0;
  function Band() {
    const scroller = useRef<HTMLDivElement>(null);
    const m = useMarquee({
      scroller,
      // Rows 20 px high.
      rowsIn: (top, bottom) => ['a', 'b', 'c', 'd'].filter((_, i) => i * 20 < bottom && (i + 1) * 20 > top),
      onBand: (ids, additive) => bands.push({ ids, additive }),
      onStart: () => started++,
      onCancel: () => cancelled++,
    });
    return createElement(
      'div',
      { ref: scroller, id: 'scroller', className: 'ui-marquee-host', onPointerDown: m.onPointerDown },
      createElement('div', { 'data-sel-id': 'a', id: 'row' }, 'a'),
      createElement(Marquee, { rect: m.rect }),
    );
  }
  const pointer = (el: EventTarget, type: string, x: number, y: number, init: MouseEventInit = {}) =>
    act(
      async () =>
        void el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y, ...init })),
    );

  beforeEach(() => {
    bands.length = 0;
    started = 0;
    cancelled = 0;
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', () => {});
  });
  afterEach(() => vi.unstubAllGlobals());

  it('starts on empty space after a few pixels, reports the rows under it and ends with the pointer', async () => {
    await render(createElement(Band));
    const el = ui.host.querySelector('#scroller') as HTMLElement;
    Object.defineProperty(el, 'clientWidth', { value: 200 });
    Object.defineProperty(el, 'clientHeight', { value: 200 });
    await pointer(el, 'pointerdown', 10, 5);
    await pointer(window, 'pointermove', 11, 6);
    expect(started).toBe(0);
    expect(ui.host.querySelector('.ui-marquee')).toBeNull();
    await pointer(window, 'pointermove', 30, 45);
    expect(started).toBe(1);
    expect(bands.at(-1)).toEqual({ ids: ['a', 'b', 'c'], additive: false });
    expect(ui.host.querySelector('.ui-marquee')).not.toBeNull();
    expect(el.classList.contains('ui-marquee-active')).toBe(true);
    await pointer(window, 'pointerup', 30, 45);
    expect(ui.host.querySelector('.ui-marquee')).toBeNull();
    expect(el.classList.contains('ui-marquee-active')).toBe(false);
  });

  it('does not start on a row, adds with a modifier, and Escape cancels', async () => {
    await render(createElement(Band));
    const el = ui.host.querySelector('#scroller') as HTMLElement;
    Object.defineProperty(el, 'clientWidth', { value: 200 });
    Object.defineProperty(el, 'clientHeight', { value: 200 });
    await pointer(ui.host.querySelector('#row')!, 'pointerdown', 10, 5);
    await pointer(window, 'pointermove', 30, 45);
    expect(started).toBe(0);
    await pointer(el, 'pointerdown', 10, 5, { shiftKey: true });
    await pointer(window, 'pointermove', 10, 30);
    expect(bands.at(-1)).toEqual({ ids: ['a', 'b'], additive: true });
    await act(async () => void window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    expect(cancelled).toBe(1);
    expect(ui.host.querySelector('.ui-marquee')).toBeNull();
  });

  it('finds the rows of a list drawn whole from their elements', () => {
    const list = document.createElement('div');
    list.getBoundingClientRect = () => ({ top: 100, left: 0, right: 100, bottom: 300, width: 100, height: 200, x: 0, y: 100, toJSON() {} });
    ['a', 'b', 'c'].forEach((id, i) => {
      const r = document.createElement('div');
      r.setAttribute('data-sel-id', id);
      const top = 100 + i * 20;
      r.getBoundingClientRect = () => ({ top, left: 0, right: 100, bottom: top + 20, width: 100, height: 20, x: 0, y: top, toJSON() {} });
      list.appendChild(r);
    });
    expect(bandRows(list, 25, 45)).toEqual(['b', 'c']);
    expect(bandRows(list, 0, 1)).toEqual(['a']);
  });
});
