// @vitest-environment jsdom
//
// useContextMenuTrigger (ui/useContextMenuTrigger.ts): a right click opens
// the menu at the pointer, the menu key and Shift+F10 at the element, a
// long press of a finger at the element; the mouse's presses and other
// keys pass as without it, text fields keep the browser's menu.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { useContextMenuTrigger, type MenuRequest } from '../ui';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
let asked: MenuRequest[];
let disabled = false;
const clicks = vi.fn();
const keys = vi.fn();

function Row() {
  const props = useContextMenuTrigger<HTMLDivElement>(
    (at) => {
      asked.push(at);
      at.preventDefault();
    },
    { isDisabled: disabled },
  );
  // The element's own handlers go with the hook's, never in their place.
  const onClick = (e: React.MouseEvent<HTMLDivElement>) => {
    props.onClick?.(e);
    clicks(e);
  };
  return createElement('div', { ...props, tabIndex: 0, 'data-testid': 'row', onClick }, createElement('input', { 'data-testid': 'field' }));
}

const row = () => host.querySelector<HTMLElement>('[data-testid=row]')!;

beforeEach(async () => {
  asked = [];
  disabled = false;
  clicks.mockClear();
  keys.mockClear();
  host = document.createElement('div');
  document.body.append(host);
  host.addEventListener('keydown', keys);
  root = createRoot(host);
  await act(async () => root.render(createElement(Row)));
  row().getBoundingClientRect = () => ({ left: 20, top: 40, right: 220, bottom: 64, width: 200, height: 24, x: 20, y: 40, toJSON() {} });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
});

const contextMenu = (el: Element, x = 5, y = 6) => {
  const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 2 });
  act(() => void el.dispatchEvent(ev));
  return ev;
};
const key = (el: Element, init: KeyboardEventInit) => {
  const ev = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  act(() => void el.dispatchEvent(ev));
  return ev;
};
const pointer = (type: string, pointerType: string) =>
  act(
    () =>
      void row().dispatchEvent(
        Object.assign(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: 30, clientY: 50 }), {
          pointerType,
          pointerId: 7,
          width: 10,
          height: 10,
          pressure: 0.5,
        }),
      ),
  );

describe('useContextMenuTrigger', () => {
  it('opens at the pointer on a right click', () => {
    const ev = contextMenu(row());
    expect(asked).toMatchObject([{ type: 'contextmenu', clientX: 5, clientY: 6 }]);
    // The caller's openMenu decides whether the browser's menu shows.
    expect(ev.defaultPrevented).toBe(true);
  });

  it('opens at the element with the menu key or Shift+F10, and no second time for the same key', () => {
    const ev = key(row(), { key: 'F10', shiftKey: true });
    expect(asked).toMatchObject([{ type: 'keyboard', clientX: 28, clientY: 64 }]);
    expect(ev.defaultPrevented).toBe(true);
    // The browser's contextmenu event of the same key.
    expect(contextMenu(row(), 0, 0).defaultPrevented).toBe(true);
    expect(asked).toHaveLength(1);
    key(row(), { key: 'ContextMenu' });
    expect(asked.map((a) => a.type)).toEqual(['keyboard', 'keyboard']);
    // Other keys pass on untouched.
    const plain = key(row(), { key: 'F10' });
    const enter = key(row(), { key: 'Enter' });
    expect(asked).toHaveLength(2);
    expect(plain.defaultPrevented || enter.defaultPrevented).toBe(false);
    expect(keys).toHaveBeenCalledTimes(4);
  });

  it('leaves a text field inside its own menu', () => {
    contextMenu(host.querySelector('[data-testid=field]')!);
    key(host.querySelector('[data-testid=field]')!, { key: 'F10', shiftKey: true });
    expect(asked).toEqual([]);
  });

  it('opens at the element on a long press of a finger, and not on a mouse held down', async () => {
    vi.useFakeTimers();
    pointer('pointerdown', 'touch');
    act(() => void vi.advanceTimersByTime(600));
    expect(asked).toMatchObject([{ type: 'longpress', clientX: 28, clientY: 64 }]);
    // The touch screen's own contextmenu of the same press opens nothing more.
    expect(contextMenu(row(), 30, 50).defaultPrevented).toBe(true);
    expect(asked).toHaveLength(1);
    pointer('pointerup', 'touch');
    act(() => void vi.advanceTimersByTime(200));

    // A mouse held down is a press of the mouse: no menu, and its click reaches the element.
    asked = [];
    pointer('pointerdown', 'mouse');
    act(() => void vi.advanceTimersByTime(600));
    pointer('pointerup', 'mouse');
    act(() => void row().dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0, detail: 1 })));
    expect(asked).toEqual([]);
    expect(clicks).toHaveBeenCalledTimes(1);

    // A short tap is no long press.
    pointer('pointerdown', 'touch');
    act(() => void vi.advanceTimersByTime(200));
    pointer('pointerup', 'touch');
    act(() => void vi.advanceTimersByTime(600));
    expect(asked).toEqual([]);
  });

  it('opens nothing while disabled', async () => {
    disabled = true;
    await act(async () => root.render(createElement(Row)));
    contextMenu(row());
    key(row(), { key: 'F10', shiftKey: true });
    expect(asked).toEqual([]);
  });
});
