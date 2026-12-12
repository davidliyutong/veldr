// @vitest-environment jsdom
//
// The kit's menu on a touch screen (web/src/ui/MenuSheet.tsx): a dialog of
// the overlay stack holding a menu of its items, each a menu item that says
// on its second line why it cannot act, else more about it; an item runs
// at a tap and the sheet asks to close once it is done unless the item
// keeps it; a press beside it, Escape and Close ask to close it; the
// arrows move between its items; the keyboard stays where it was.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Copy, Trash2 } from 'lucide-react';

import { closeTopDialog, openDialogs } from '../dialogClose';
import { disabledReasonText, MenuSheet, type SheetItem } from '../ui';
import { resetOverlays } from '../ui/overlay';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  resetOverlays();
});

const render = (el: ReactElement) => act(() => root.render(el));
const $ = <T extends HTMLElement = HTMLElement>(sel: string) => host.querySelector<T>(sel);
const item = (id: string) => $<HTMLButtonElement>(`[data-action="${id}"] [role="menuitem"]`)!;
const flush = () => act(async () => await Promise.resolve());
const key = (el: Element, k: string) =>
  act(() => void el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })));

function sheet(items: SheetItem[], onClose = vi.fn(), extra?: ReactElement) {
  render(
    <MenuSheet title="Actions of Ship it" items={items} onClose={onClose} className="page-sheet" listClassName="page-rows">
      {extra}
    </MenuSheet>,
  );
  return onClose;
}

describe('MenuSheet', () => {
  it('is a dialog of the stack holding a menu of its items, named by its title', () => {
    sheet([
      { id: 'copy', icon: <Copy />, label: 'Copy the title', detail: 'Ship it', run: () => {} },
      { id: 'delete', icon: <Trash2 />, label: 'Delete', danger: true, run: () => {} },
    ]);
    const dialog = $('[role="dialog"]')!;
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.classList.contains('page-sheet')).toBe(true);
    const title = $(`#${CSS.escape(dialog.getAttribute('aria-labelledby')!)}`)!;
    expect(title.textContent).toBe('Actions of Ship it');
    const menu = $('[role="menu"]')!;
    expect(menu.getAttribute('aria-labelledby')).toBe(dialog.getAttribute('aria-labelledby'));
    expect(menu.classList.contains('page-rows')).toBe(true);
    // Its items, in order: rows of the list, each a menu item; a row is no item itself.
    expect(Array.from(menu.querySelectorAll('[role="menuitem"]')).map((b) => b.textContent)).toEqual(['Copy the titleShip it', 'Delete']);
    expect(Array.from(menu.children).every((row) => row.getAttribute('role') === 'none')).toBe(true);
    expect(item('delete').hasAttribute('data-danger')).toBe(true);
    expect($('.ui-sheet-backdrop')!.getAttribute('data-overlay')).toBe('dialog');
    expect(openDialogs()).toBe(1);
  });

  it('says why an item cannot act in place of its detail, and keeps its tap from running it', async () => {
    const run = vi.fn();
    const onClose = sheet([
      { id: 'end', label: 'End the terminal', detail: 'Its program ends', disabledReason: { text: 'Not connected.' }, run },
      { id: 'stop', label: 'Stop the turn', disabledReason: 'running', run },
    ]);
    expect(item('end').getAttribute('aria-disabled')).toBe('true');
    expect(item('end').textContent).toBe('End the terminalNot connected.');
    expect(item('stop').textContent).toBe(`Stop the turn${disabledReasonText('running')}`);
    expect($('[data-action="end"]')!.hasAttribute('data-disabled')).toBe(true);
    await act(async () => item('end').click());
    await flush();
    expect(run).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('runs an item at a tap and asks to close once it is done, unless the item keeps it', async () => {
    let finish!: (stay?: boolean) => void;
    const slow = vi.fn(() => new Promise<boolean | void>((r) => (finish = r)));
    const keep = vi.fn(() => false);
    const onClose = sheet([
      { id: 'copy', label: 'Copy', run: slow },
      { id: 'paste', label: 'Paste', run: keep },
    ]);
    await act(async () => item('paste').click());
    await flush();
    expect(keep).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => item('copy').click());
    expect(slow).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => finish());
    await flush();
    expect(onClose).toHaveBeenCalledTimes(1);
    // Done after the sheet left (closed meanwhile): nothing more is asked,
    // which would close what lies under it.
    await act(async () => item('copy').click());
    render(<></>);
    await act(async () => finish());
    await flush();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('asks to close on a press beside it, Escape and Close, not on a press in it', async () => {
    const onClose = sheet([{ id: 'copy', label: 'Copy', run: () => {} }], vi.fn(), <p className="extra">Text size</p>);
    await act(async () => $('.extra')!.click());
    await act(async () => $('.ui-sheet-title')!.click());
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => $('.ui-sheet-backdrop')!.click());
    expect(onClose).toHaveBeenCalledTimes(1);
    // Escape pressed anywhere: the stack's, the sheet on top.
    await key(document.body, 'Escape');
    expect(onClose).toHaveBeenCalledTimes(2);
    act(() => void closeTopDialog());
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it('moves between its items with the arrows, Home and End, round at either end', async () => {
    sheet([
      { id: 'a', label: 'A', run: () => {} },
      { id: 'b', label: 'B', disabledReason: 'offline', run: () => {} },
      { id: 'c', label: 'C', run: () => {} },
    ]);
    const menu = $('[role="menu"]')!;
    await key(menu, 'ArrowDown');
    expect(document.activeElement).toBe(item('a'));
    // One that cannot act is reached, to read why.
    await key(document.activeElement!, 'ArrowDown');
    expect(document.activeElement).toBe(item('b'));
    await key(document.activeElement!, 'End');
    expect(document.activeElement).toBe(item('c'));
    await key(document.activeElement!, 'ArrowDown');
    expect(document.activeElement).toBe(item('a'));
    await key(document.activeElement!, 'ArrowUp');
    expect(document.activeElement).toBe(item('c'));
    await key(document.activeElement!, 'Home');
    expect(document.activeElement).toBe(item('a'));
  });

  it('leaves the keyboard where it is: not taken when it opens, not given back when it closes', async () => {
    // A phone's field: its keyboard would close, then open again.
    const field = document.createElement('input');
    document.body.appendChild(field);
    field.focus();
    try {
      sheet([{ id: 'a', label: 'A', run: () => {} }]);
      expect(document.activeElement).toBe(field);
      // A hardware keyboard's arrows go into it.
      await key($('[role="menu"]')!, 'ArrowDown');
      expect(document.activeElement).toBe(item('a'));
      render(<></>);
      expect(openDialogs()).toBe(0);
      expect(document.activeElement).not.toBe(field);
    } finally {
      field.remove();
    }
  });
});
