// @vitest-environment jsdom
//
// The keyboard shortcuts table draws only the rows in view of the
// settings' scrolling page, the others standing in as space, and all of
// them while a row records keys; a command held down (push-to-talk) records
// a modifier held alone or tapped twice, and push-to-talk leaves the keys
// to a recorder and to the search by keys.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {} } }));

import { KeyboardShortcuts } from '../components/KeyboardShortcuts';
import { useKeys } from '../keybindings';
import { bindingLabel } from '../keymap';
import { GESTURE_HOLD_MS, keyLabel } from '../keys';
import { installPushToTalk } from '../plugins/ai/pushToTalk';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let body: HTMLDivElement;
let root: Root;
let scrollTop = 0;
const saved = useKeys.getState();

beforeEach(async () => {
  useKeys.setState({
    sections: [
      { id: 'app', order: 1 },
      { id: 'tab', order: 2 },
    ],
    commands: Array.from({ length: 300 }, (_, i) => ({ id: `x.c${i}`, section: i < 150 ? 'app' : 'tab', when: 'terminal' })),
    effective: [],
    user: [],
  } as never);
  // The settings' body: 300 pixels high, scrolled as the test says.
  body = document.createElement('div');
  body.className = 'settings-body';
  Object.defineProperty(body, 'clientHeight', { get: () => 300 });
  Object.defineProperty(body, 'scrollTop', { get: () => scrollTop });
  body.getBoundingClientRect = () => ({ top: 0, left: 0, right: 600, bottom: 300, width: 600, height: 300, x: 0, y: 0, toJSON() {} });
  document.body.append(body);
  root = createRoot(body);
  await act(async () => root.render(createElement(KeyboardShortcuts, { query: '', viewOnly: false })));
});

afterEach(async () => {
  await act(async () => root.unmount());
  body.remove();
  scrollTop = 0;
  useKeys.setState(saved);
});

const drawn = () => [...body.querySelectorAll<HTMLElement>('.keys-row[data-command]')].map((r) => r.dataset.command);

describe('keyboard shortcuts table', () => {
  it('draws the rows in view and a few more, and the others as they scroll into view', async () => {
    const rows = drawn();
    expect(rows[0]).toBe('x.c0');
    expect(rows.length).toBeGreaterThan(5);
    expect(rows.length).toBeLessThan(40);
    // The space of the rows not drawn keeps the page's height.
    const spacer = body.querySelector<HTMLElement>('.keys-table > [aria-hidden]:last-of-type')!;
    expect(parseFloat(spacer.style.height)).toBeGreaterThan(5000);
    // The table's top is the page's (its rectangle moves up as the page scrolls).
    const table = body.querySelector<HTMLElement>('.keys-table')!;
    table.getBoundingClientRect = () => ({
      top: -scrollTop,
      left: 0,
      right: 600,
      bottom: 0,
      width: 600,
      height: 0,
      x: 0,
      y: 0,
      toJSON() {},
    });
    scrollTop = 6000;
    await act(async () => void body.dispatchEvent(new Event('scroll')));
    expect(drawn()).not.toContain('x.c0');
    expect(drawn().some((id) => Number(id!.slice(3)) > 150)).toBe(true);
    expect(body.querySelector('.keys-section')?.textContent).toBe('Tabs');
  });

  it('draws every row while one records keys', async () => {
    await act(
      async () => void body.querySelector('.keys-row[data-command="x.c0"]')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })),
    );
    expect(drawn()).toHaveLength(300);
  });
});

describe('recording a gesture', () => {
  const recorder = () => body.querySelector<HTMLElement>('.key-recorder')!;
  const key = (type: 'keydown' | 'keyup', init: KeyboardEventInit) =>
    act(async () => void recorder().dispatchEvent(new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init })));
  const tapAlt = async () => {
    await key('keydown', { key: 'Alt', code: 'AltLeft', altKey: true });
    await key('keyup', { key: 'Alt', code: 'AltLeft' });
  };
  const record = (id: string) =>
    act(
      async () => void body.querySelector(`.keys-row[data-command="${id}"]`)!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })),
    );

  beforeEach(async () => {
    await act(async () =>
      useKeys.setState({
        sections: [{ id: 'app', order: 1 }],
        commands: [
          { id: 'x.ptt', section: 'app', when: 'always', gestures: true },
          { id: 'x.plain', section: 'app', when: 'terminal' },
        ],
        effective: [],
        defaults: [],
        user: [],
      } as never),
    );
  });

  it('records a modifier held or tapped twice for a command held down, and saves it', async () => {
    const put = vi.fn(
      async (_url: string, init?: RequestInit) => new Response(JSON.stringify({ effective: {} }), { status: init ? 200 : 404 }),
    );
    vi.stubGlobal('fetch', put);
    try {
      await record('x.ptt');
      await tapAlt();
      expect(recorder().textContent).toBe(bindingLabel('alt'));
      await tapAlt();
      expect(recorder().textContent).toBe(bindingLabel('alt alt'));
      // Option combined with a key is a stroke, not a gesture.
      await key('keydown', { key: 'Alt', code: 'AltLeft', altKey: true });
      await key('keydown', { key: 'k', code: 'KeyK', altKey: true });
      await key('keyup', { key: 'Alt', code: 'AltLeft' });
      expect(recorder().textContent).toContain(bindingLabel('alt+k'));
      await tapAlt();
      await tapAlt();
      await key('keydown', { key: 'Enter', code: 'Enter' });
      expect(put).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(put.mock.calls[0][1]!.body))).toEqual([{ key: 'alt alt', command: 'x.ptt' }]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('leaves the keys of push-to-talk to the recorder and to the search by keys while either has the keyboard', async () => {
    vi.useFakeTimers();
    const st = { starts: 0 };
    const off = installPushToTalk({
      bindings: () => [
        { key: 'alt', command: 'ai.pushToTalk', when: 'always' },
        { key: 'ctrl+shift+space', command: 'ai.pushToTalk', when: 'always' },
      ],
      isEnabled: () => true,
      onStart: () => st.starts++,
      onStop: () => {},
      onCancel: () => {},
    });
    const space = { key: ' ', code: 'Space', ctrlKey: true, shiftKey: true };
    try {
      await record('x.ptt');
      await key('keydown', { key: 'Alt', code: 'AltLeft', altKey: true });
      await act(async () => void vi.advanceTimersByTime(GESTURE_HOLD_MS + 100));
      await key('keyup', { key: 'Alt', code: 'AltLeft' });
      expect(recorder().textContent).toBe(bindingLabel('alt'));
      await key('keydown', space);
      expect(recorder().textContent).toBe(bindingLabel('ctrl+shift+space'));
      expect(st.starts).toBe(0);
      await key('keydown', { key: 'Escape', code: 'Escape' });
      // The search by keys, while its field has the keyboard.
      await act(async () => body.querySelector<HTMLButtonElement>('.key-search button')!.click());
      const field = body.querySelector<HTMLElement>('.key-search .key-recorder')!;
      expect(document.activeElement).toBe(field);
      await act(async () => void field.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...space })));
      expect(field.textContent).toBe(keyLabel('ctrl+shift+space'));
      expect(st.starts).toBe(0);
      await act(async () => field.blur());
      expect(window.dispatchEvent(new KeyboardEvent('keydown', { cancelable: true, ...space }))).toBe(false);
      expect(st.starts).toBe(1);
    } finally {
      off();
      vi.useRealTimers();
    }
  });

  it('records no gesture for other commands', async () => {
    await record('x.plain');
    await tapAlt();
    expect(recorder().textContent).toBe('Press the keys, then Enter (Esc cancels)');
    await key('keydown', { key: 'Escape', code: 'Escape' });
    expect(body.querySelector('.key-recorder')).toBeNull();
  });
});
