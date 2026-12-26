// @vitest-environment jsdom
//
// The kit's menu opened at a button (ui/Menu.tsx MenuButton,
// contextMenu.ts openMenuAt): below the button, above it when there is no
// room below, said open on the button, closed by pressing it again, run
// from the keyboard with the active item named, the keyboard given back,
// and a menu with nothing in it saying so. Its other behaviours (filter,
// holds, submenus, reasons) are menus.test.ts's, guards.test.tsx's and
// commandMenus.test.tsx's.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, Fragment } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { ContextMenu, MenuButton } from '@workspace/ui/Menu';
import { closeMenu, openMenuAt, useMenu, type MenuEntry } from '@workspace/ui/contextMenu';
import { resetOverlays } from '@workspace/ui/overlay';
import { t } from '@workspace/ui/kit';

let root: Root | undefined;
afterEach(async () => {
  await act(async () => closeMenu(false));
  await act(async () => root?.unmount());
  root = undefined;
  document.body.innerHTML = '';
  resetOverlays();
  vi.restoreAllMocks();
});

function render(entries: () => MenuEntry[]) {
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(createElement(Fragment, null, createElement(MenuButton, { label: 'More', entries }), createElement(ContextMenu))));
  const button = host.querySelector<HTMLButtonElement>('button')!;
  return button;
}

const rect = (left: number, top: number, width: number, height: number) =>
  ({ left, top, right: left + width, bottom: top + height, width, height, x: left, y: top, toJSON() {} }) as DOMRect;
const menu = () => document.querySelector<HTMLElement>('.context-menu');
const key = (k: string) =>
  act(async () => void document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })));

describe('a menu button', () => {
  it('opens its menu below itself, says so, and closes it when pressed again', async () => {
    const button = render(() => [{ label: 'One', run: () => {} }]);
    vi.spyOn(button, 'getBoundingClientRect').mockReturnValue(rect(100, 50, 24, 24));
    expect(button.getAttribute('aria-haspopup')).toBe('menu');
    expect(button.getAttribute('aria-expanded')).toBe('false');
    await act(async () => button.click());
    expect(menu()).not.toBeNull();
    expect(menu()!.style.left).toBe('100px');
    expect(menu()!.style.top).toBe('76px');
    expect(button.getAttribute('aria-expanded')).toBe('true');
    // A press on the button is its own: it does not close the menu on the
    // way down, its click does.
    await act(async () => void button.dispatchEvent(new Event('pointerdown', { bubbles: true })));
    expect(menu()).not.toBeNull();
    await act(async () => button.click());
    expect(menu()).toBeNull();
    expect(button.getAttribute('aria-expanded')).toBe('false');
  });

  it('opens above itself when there is no room below', async () => {
    const button = render(() => [{ label: 'One', run: () => {} }]);
    vi.spyOn(button, 'getBoundingClientRect').mockReturnValue(rect(100, window.innerHeight - 30, 24, 24));
    const own = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('context-menu') ? rect(0, 0, 160, 200) : own.call(this);
    });
    await act(async () => button.click());
    expect(menu()!.style.top).toBe(`${window.innerHeight - 30 - 200 - 2}px`);
    expect(menu()!.style.minWidth).toBe('160px');
  });

  it('clamps its position in one layout pass without re-measuring on open', async () => {
    const button = render(() => [{ label: 'One', run: () => {} }]);
    vi.spyOn(button, 'getBoundingClientRect').mockReturnValue(rect(window.innerWidth - 10, 50, 24, 24));
    let measures = 0;
    const own = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('context-menu')) {
        measures++;
        return rect(0, 0, 220, 120);
      }
      return own.call(this);
    });
    await act(async () => button.click());
    expect(measures).toBe(1);
    expect(menu()!.style.left).toBe(`${window.innerWidth - 220 - 4}px`);
    expect(menu()!.style.top).toBe('76px');
    expect(menu()!.style.minWidth).toBe('220px');
  });

  it('runs an item from the keyboard, naming the active one, and gives the keyboard back', async () => {
    const ran: string[] = [];
    const button = render(() => [
      { label: 'One', run: () => ran.push('one') },
      { label: 'Two', run: () => ran.push('two') },
    ]);
    await act(async () => button.focus());
    await act(async () => button.click());
    expect(document.activeElement).toBe(menu());
    await key('ArrowDown');
    await key('ArrowDown');
    const activeId = menu()!.getAttribute('aria-activedescendant')!;
    expect(document.getElementById(activeId)?.textContent).toBe('Two');
    await key('Enter');
    expect(ran).toEqual(['two']);
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it('says there is nothing when it has no item', async () => {
    const button = render(() => ['sep']);
    await act(async () => button.click());
    expect(menu()!.textContent).toBe(t('menu.empty'));
    expect(menu()!.querySelector('[role="menuitem"]')!.getAttribute('aria-disabled')).toBe('true');
  });
});

describe('openMenuAt', () => {
  it('toggles the menu of an element, and opens another element’s in its place', async () => {
    const a = document.createElement('button');
    const b = document.createElement('button');
    document.body.append(a, b);
    openMenuAt(a, [{ label: 'A', run: () => {} }]);
    expect(useMenu.getState().menu?.trigger).toBe(a);
    openMenuAt(b, [{ label: 'B', run: () => {} }]);
    expect(useMenu.getState().menu?.trigger).toBe(b);
    openMenuAt(b, [{ label: 'B', run: () => {} }]);
    expect(useMenu.getState().menu).toBeUndefined();
  });
});
