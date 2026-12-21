// @vitest-environment jsdom
//
// The toolbar of a program window's browser window (gui/GuiToolbar.tsx):
// key combinations typed or chosen (gui/combos.ts) reach the program as
// physical keys, the virtual keyboard (gui/GuiKeyboard.tsx) latches its
// modifiers until the next key, and Collapse closes the browser window
// without closing the program window, which the app's other windows mark
// collapsed (gui/collapsed.ts, gui/state.ts) until it is shown again.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('@workspace/ui/Dropdown', async (original) => ({ ...(await original<typeof import('@workspace/ui/Dropdown')>()), pick: vi.fn() }));

import { pick } from '@workspace/ui/Dropdown';
import { comboCodes, formatCombo, parseCombo, PRESETS, recentCombos, rememberCombo } from '../combos';
import { announceCollapsed, announceShown, onCollapsed } from '../collapsed';
import { GuiKeyboard } from '../GuiKeyboard';
import { GuiToolbar } from '../GuiToolbar';
import type { GuiSession } from '../session';
import { guiKey, useGui, type GuiState } from '../state';
import { xKeycode } from '../keycodes';
import { setLocale, t } from '../../../../renderer/src/i18n';
import { tooltipText } from '@workspace/ui/testing';

let root: Root | undefined;
beforeEach(() => setLocale('en'));
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = '';
  localStorage.clear();
  useGui.setState({ machines: {}, unseen: {}, collapsed: {} });
  vi.useRealTimers();
});

function render(el: ReturnType<typeof createElement>) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(el));
  return host;
}

/** A session that records what it is asked to send. */
function fakeSession(control = true) {
  const sent: string[] = [];
  const s = {
    sendCombo: vi.fn((codes: string[]) => {
      if (!control) return false;
      sent.push(`combo ${codes.join(' ')}`);
      return true;
    }),
    pressKey: vi.fn((code: string, down: boolean, capsLock?: boolean) => {
      if (!control) return false;
      sent.push(`${down ? 'down' : 'up'} ${code}${capsLock !== undefined ? ` caps=${capsLock}` : ''}`);
      return true;
    }),
    collapse: vi.fn(),
    focus: vi.fn(),
  };
  return { s: s as unknown as GuiSession, raw: s, sent };
}

describe('key combinations', () => {
  it('are parsed from what one types, modifiers in a fixed order, and shown alike', () => {
    expect(parseCombo('ctrl+shift+p')).toEqual({ mods: ['ControlLeft', 'ShiftLeft'], key: 'KeyP' });
    expect(parseCombo(' Shift + Ctrl + P ')).toEqual({ mods: ['ControlLeft', 'ShiftLeft'], key: 'KeyP' });
    expect(parseCombo('Alt+F4')).toEqual({ mods: ['AltLeft'], key: 'F4' });
    expect(parseCombo('super')).toEqual({ mods: ['MetaLeft'] });
    expect(parseCombo('cmd+space')).toEqual({ mods: ['MetaLeft'], key: 'Space' });
    expect(parseCombo('ctrl+-')).toEqual({ mods: ['ControlLeft'], key: 'Minus' });
    expect(parseCombo('ctrl++')).toEqual({ mods: ['ControlLeft'], key: 'Equal' });
    expect(parseCombo('pgdn')).toEqual({ mods: [], key: 'PageDown' });
    for (const bad of ['', 'ctrl+', 'a+b', 'ctrl+f13', 'hyper+x', '+']) expect(parseCombo(bad), bad).toBeUndefined();
    expect(formatCombo(parseCombo('shift+ctrl+alt+delete')!)).toBe('Ctrl+Alt+Shift+Delete');
    expect(formatCombo(parseCombo('win+left')!)).toBe('Super+←');
    expect(comboCodes(parseCombo('ctrl+alt+t')!)).toEqual(['ControlLeft', 'AltLeft', 'KeyT']);
  });

  it('the menu offers only combinations the display has, each shown as it parses', () => {
    for (const { combo } of PRESETS) {
      const c = parseCombo(combo);
      expect(c, combo).toBeDefined();
      expect(formatCombo(c!), combo).toBe(combo);
      for (const code of comboCodes(c!)) expect(xKeycode(code), code).toBeDefined();
    }
  });

  it('typed ones are kept, the latest first, at most 8, presets not', () => {
    rememberCombo(parseCombo('ctrl+shift+p')!);
    rememberCombo(parseCombo('alt+tab')!); // a preset
    for (let i = 0; i < 9; i++) rememberCombo(parseCombo(`ctrl+${i}`)!);
    rememberCombo(parseCombo('ctrl+3')!);
    const r = recentCombos();
    expect(r).toHaveLength(8);
    expect(r[0]).toBe('Ctrl+3');
    expect(r).not.toContain('Alt+Tab');
    expect(r.filter((x) => x === 'Ctrl+3')).toHaveLength(1);
  });
});

describe('the toolbar', () => {
  const props = (s?: GuiSession) => ({ session: s, input: true, keyboard: false, onKeyboard: () => {} });
  const button = (host: HTMLElement, name: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!;

  it('shows briefly, then only at the top edge or once pinned', async () => {
    vi.useFakeTimers();
    const host = render(createElement(GuiToolbar, props(fakeSession().s)));
    const bar = host.querySelector('.gui-toolbar')!;
    expect(bar.hasAttribute('data-shown')).toBe(true);
    await act(async () => void vi.advanceTimersByTime(3000));
    expect(bar.hasAttribute('data-shown')).toBe(false);
    act(() => void window.dispatchEvent(new MouseEvent('pointermove', { clientY: 3 }) as PointerEvent));
    expect(bar.hasAttribute('data-shown')).toBe(true);
    act(() => void bar.dispatchEvent(new MouseEvent('pointerout', { bubbles: true, relatedTarget: document.body })));
    await act(async () => void vi.advanceTimersByTime(1000));
    act(() => void window.dispatchEvent(new MouseEvent('pointermove', { clientY: 100 }) as PointerEvent));
    expect(bar.hasAttribute('data-shown')).toBe(false);
    // At the edge beside it, then down into the window: it goes all the same.
    act(() => void window.dispatchEvent(new MouseEvent('pointermove', { clientY: 2 }) as PointerEvent));
    expect(bar.hasAttribute('data-shown')).toBe(true);
    act(() => void document.body.dispatchEvent(new MouseEvent('pointermove', { clientY: 300, bubbles: true }) as PointerEvent));
    await act(async () => void vi.advanceTimersByTime(1000));
    expect(bar.hasAttribute('data-shown')).toBe(false);
    act(() => button(host, 'Keep the toolbar shown').click());
    expect(bar.hasAttribute('data-shown')).toBe(true);
    expect(localStorage.getItem('veldr.gui.toolbarPinned')).toBe('1');
  });

  it('sends a combination chosen or typed in its menu; a typed one is remembered', async () => {
    const { s, sent } = fakeSession();
    const host = render(createElement(GuiToolbar, props(s)));
    vi.mocked(pick).mockResolvedValueOnce('Alt+Tab');
    await act(async () => button(host, 'Send keys').click());
    expect(sent).toEqual(['combo AltLeft Tab']);
    const options = vi.mocked(pick).mock.calls[0][1] as unknown as {
      create(q: string): string | undefined;
      items: { label: string; group?: string }[];
    };
    expect(options.create('ctrl+shift+p')).toBe('Send Ctrl+Shift+P');
    expect(options.create('nonsense')).toBeUndefined();
    expect(options.items.find((i) => i.label === 'F5')?.group).toBe('Function keys');
    vi.mocked(pick).mockResolvedValueOnce({ create: 'ctrl+shift+p' } as never);
    await act(async () => button(host, 'Send keys').click());
    expect(sent.at(-1)).toBe('combo ControlLeft ShiftLeft KeyP');
    expect(recentCombos()).toEqual(['Ctrl+Shift+P']);
    // Dismissed: the keyboard goes back to the window.
    vi.mocked(pick).mockResolvedValueOnce(undefined);
    await act(async () => button(host, 'Send keys').click());
    expect(sent).toHaveLength(2);
  });

  it('keys and the keyboard are off for a viewer; Collapse is not, once connected', () => {
    const { s, raw } = fakeSession();
    // The kit's icon buttons: off with why in their hints (aria-disabled, still focusable).
    const off = (b: HTMLButtonElement) => b.getAttribute('aria-disabled') === 'true';
    let host = render(createElement(GuiToolbar, { ...props(undefined), input: false }));
    expect(off(button(host, 'Collapse'))).toBe(true);
    act(() => root!.unmount());
    host = render(createElement(GuiToolbar, { ...props(s), input: false }));
    expect(off(button(host, 'Send keys'))).toBe(true);
    expect(tooltipText(button(host, 'Send keys'))).toContain(t('gui.toolbar.viewOnly'));
    expect(off(button(host, 'Virtual keyboard'))).toBe(true);
    expect(off(button(host, 'Collapse'))).toBe(false);
    // Collapse says what it does at length.
    expect(tooltipText(button(host, 'Collapse'))).toBe(t('gui.collapse.desc'));
    act(() => button(host, 'Collapse').click());
    expect(raw.collapse).toHaveBeenCalledOnce();
  });

  it('names keys in the user’s language, keeping combinations as typed', async () => {
    setLocale('zh-CN');
    const { s, sent } = fakeSession();
    const host = render(createElement(GuiToolbar, props(s)));
    vi.mocked(pick).mockResolvedValueOnce({ create: 'ctrl+shift+space' } as never);
    await act(async () => button(host, '发送按键').click());
    const options = vi.mocked(pick).mock.calls.at(-1)![1] as unknown as {
      create(q: string): string | undefined;
      items: { value: string; label: string }[];
    };
    expect(options.create('ctrl+space')).toBe('发送 Ctrl+空格');
    expect(options.items.find((i) => i.value === 'Page Up')?.label).toBe('向上翻页');
    expect(sent).toEqual(['combo ControlLeft ShiftLeft Space']);
    expect(recentCombos()).toEqual(['Ctrl+Shift+Space']);
  });
});

describe('the virtual keyboard', () => {
  beforeEach(() => {
    // Dispatched events do not register active hardware pointers in jsdom.
    const capture = vi.spyOn(Element.prototype, 'setPointerCapture').mockImplementation(() => {});
    return () => capture.mockRestore();
  });

  const key = (host: HTMLElement, code: string) => host.querySelector<HTMLButtonElement>(`[data-code="${code}"]`)!;
  const tap = (el: HTMLElement) =>
    act(() => {
      el.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      el.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
    });

  it('holds a key while pressed; a modifier latches until the next key is released', () => {
    const { s, sent } = fakeSession();
    const host = render(createElement(GuiKeyboard, { session: s, enabled: true, onHeight: () => {} }));
    tap(key(host, 'ControlLeft'));
    tap(key(host, 'ShiftLeft'));
    expect(key(host, 'ControlLeft').getAttribute('aria-pressed')).toBe('true');
    expect(key(host, 'Digit1').textContent).toBe('!');
    tap(key(host, 'KeyT'));
    expect(sent).toEqual(['down ControlLeft', 'down ShiftLeft', 'down KeyT caps=false', 'up KeyT', 'up ShiftLeft', 'up ControlLeft']);
    expect(key(host, 'ControlLeft').getAttribute('aria-pressed')).toBe('false');
    expect(key(host, 'Digit1').textContent).toBe('1');
    // Pressed again, a latched modifier goes up.
    sent.length = 0;
    tap(key(host, 'AltLeft'));
    tap(key(host, 'AltLeft'));
    expect(sent).toEqual(['down AltLeft', 'up AltLeft']);
  });

  it('two fingers hold two keys, each let go on its own', () => {
    const { s, sent } = fakeSession();
    const host = render(createElement(GuiKeyboard, { session: s, enabled: true, onHeight: () => {} }));
    const finger = (el: HTMLElement, type: string, pointerId: number) =>
      act(() => void el.dispatchEvent(Object.assign(new MouseEvent(type, { bubbles: true }), { pointerId })));
    finger(key(host, 'ControlLeft'), 'pointerdown', 1);
    finger(key(host, 'ControlLeft'), 'pointerup', 1);
    finger(key(host, 'KeyA'), 'pointerdown', 1);
    finger(key(host, 'KeyB'), 'pointerdown', 2);
    finger(key(host, 'KeyA'), 'pointerup', 1);
    expect(sent).toEqual(['down ControlLeft', 'down KeyA caps=false', 'down KeyB caps=false', 'up KeyA']);
    // The latched modifier goes up with the last key let go.
    finger(key(host, 'KeyB'), 'pointerup', 2);
    expect(sent.slice(4)).toEqual(['up KeyB', 'up ControlLeft']);
  });

  it('Caps Lock is a state each key press carries; letters show it', () => {
    const { s, sent } = fakeSession();
    const host = render(createElement(GuiKeyboard, { session: s, enabled: true, onHeight: () => {} }));
    tap(key(host, 'CapsLock'));
    expect(key(host, 'KeyA').textContent).toBe('A');
    expect(key(host, 'Digit1').textContent).toBe('1');
    tap(key(host, 'KeyA'));
    expect(sent).toEqual(['down KeyA caps=true', 'up KeyA']);
  });

  it('nothing latches without control, and leaving the window lets go', () => {
    const viewer = fakeSession(false);
    let host = render(createElement(GuiKeyboard, { session: viewer.s, enabled: true, onHeight: () => {} }));
    tap(key(host, 'ControlLeft'));
    expect(key(host, 'ControlLeft').getAttribute('aria-pressed')).toBe('false');
    act(() => root!.unmount());
    const { s, sent } = fakeSession();
    host = render(createElement(GuiKeyboard, { session: s, enabled: true, onHeight: () => {} }));
    tap(key(host, 'ControlLeft'));
    act(() => void window.dispatchEvent(new Event('blur')));
    expect(key(host, 'ControlLeft').getAttribute('aria-pressed')).toBe('false');
    // Hidden with a modifier latched: it goes up.
    tap(key(host, 'AltLeft'));
    act(() => root!.unmount());
    root = undefined;
    expect(sent.at(-1)).toBe('up AltLeft');
  });
});

describe('a collapsed window', () => {
  const st = (ids: number[]): GuiState => ({
    m: 'm|1',
    phase: 'ready',
    windows: ids.map((id) => ({ id, title: `w${id}`, w: 100, h: 100 })),
  });

  it('is marked until shown again or gone', () => {
    const g = useGui.getState();
    g.setState(st([1, 2]));
    g.markCollapsed('m|1', 1);
    g.markCollapsed('m|1', 9); // no such window
    expect(useGui.getState().collapsed).toEqual({ [guiKey('m|1', 1)]: true });
    g.markSeen('m|1', 1);
    expect(useGui.getState().collapsed).toEqual({});
    g.markCollapsed('m|1', 2);
    g.setState(st([1]));
    expect(useGui.getState().collapsed).toEqual({});
  });

  it('is announced to the app’s other windows, and malformed notes are dropped', async () => {
    const got: unknown[] = [];
    const stop = onCollapsed((n) => got.push(n));
    announceCollapsed({ m: 'm1', id: 7, title: 'Plot' });
    const raw = new BroadcastChannel('veldr-gui');
    raw.postMessage({ collapsed: { m: 'm1', id: 'x', title: 'bad' } });
    raw.close();
    await vi.waitFor(() => expect(got).toEqual([{ m: 'm1', id: 7, title: 'Plot', collapsed: true }]));
    // A window that stayed open after all is shown again.
    useGui.getState().setState({ m: 'm1', phase: 'ready', windows: [{ id: 7, title: 'Plot', w: 1, h: 1 }] });
    useGui.getState().markCollapsed('m1', 7);
    announceShown({ m: 'm1', id: 7, title: 'Plot' });
    await vi.waitFor(() => expect(got).toHaveLength(2));
    expect(got[1]).toEqual({ m: 'm1', id: 7, title: 'Plot', collapsed: false });
    stop();
  });
});
