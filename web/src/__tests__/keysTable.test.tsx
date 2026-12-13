// @vitest-environment jsdom
//
// The keyboard shortcuts page draws its commands in the kit's Table: only
// the rows in view of the table (windowed), the row recording keys kept
// drawn while it has the keyboard; its headers sort it; a conflict says why
// in a tooltip; Enter on a row records its keys, a click does not; in view
// only nothing changes them and its menu says why. A command held down
// (push-to-talk) records a modifier held alone or tapped twice, and
// push-to-talk leaves the keys to a recorder and to the search by keys.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {} } }));

import { KeyboardShortcuts } from '../components/KeyboardShortcuts';
import { useMenu, type MenuItem } from '../contextMenu';
import { t } from '../i18n';
import { useKeys } from '../commands/keybindings';
import { bindingLabel, commandLabel } from '../commands/keymap';
import { GESTURE_HOLD_MS, keyLabel } from '../commands/keys';
import { installPushToTalk } from '../plugins/ai/pushToTalk';
import { hoverText } from './hoverText';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let body: HTMLDivElement;
let root: Root;
const saved = useKeys.getState();

const render = (viewOnly = false) => act(async () => root.render(createElement(KeyboardShortcuts, { query: '', viewOnly })));

beforeEach(async () => {
  // The rows' places below are counted at a 16 px root font size.
  document.documentElement.style.fontSize = '16px';
  useKeys.setState({
    sections: [
      { id: 'app', order: 1 },
      { id: 'tab', order: 2 },
    ],
    commands: Array.from({ length: 300 }, (_, i) => ({ id: `x.c${i}`, section: i < 150 ? 'app' : 'tab', when: 'terminal' })),
    effective: [],
    user: [],
  } as never);
  body = document.createElement('div');
  body.className = 'settings-body';
  document.body.append(body);
  root = createRoot(body);
  await render();
});

afterEach(async () => {
  await act(async () => root.unmount());
  body.remove();
  useKeys.setState(saved);
  useMenu.setState({ menu: undefined });
});

const drawn = () =>
  [...body.querySelectorAll<HTMLElement>('.keys-table [role="row"][data-sel-id]')].map((r) => r.getAttribute('data-sel-id'));
const row = (id: string) => body.querySelector<HTMLElement>(`.keys-table [role="row"][data-sel-id="${id}"]`)!;
/** A double click on a row, focused by the press as a pointer's is. */
const dblclick = (id: string) =>
  act(async () => {
    row(id).focus();
    row(id).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
  });
/** The table's rows' scroller, scrolled to top, 300 pixels high. */
const scrollTo = async (top: number) => {
  const scroller = body.querySelector<HTMLElement>('.keys-table [data-collection-rows]')!;
  Object.defineProperty(scroller, 'clientHeight', { value: 300, configurable: true });
  Object.defineProperty(scroller, 'scrollTop', { value: top, configurable: true });
  await act(async () => void scroller.dispatchEvent(new Event('scroll')));
};

describe('keyboard shortcuts table', () => {
  it('draws the rows in view and a few more, and the others as they scroll into view', async () => {
    await scrollTo(0);
    const rows = drawn();
    expect(rows[0]).toBe('x.c0');
    expect(rows.length).toBeGreaterThan(5);
    expect(rows.length).toBeLessThan(40);
    expect(body.querySelector('.keys-table [role="grid"]')?.getAttribute('aria-rowcount')).toBe('301');
    await scrollTo(6000);
    // The row with the keyboard's stop (the first) stays drawn, the others in view.
    expect(drawn()).not.toContain('x.c1');
    expect(drawn().some((id) => Number(id!.slice(3)) > 150)).toBe(true);
    // Each row says its section.
    expect(row(drawn().at(-1)!).textContent).toContain('Tabs');
  });

  it('keeps the row recording keys drawn while it is scrolled away', async () => {
    await scrollTo(0);
    await dblclick('x.c3');
    expect(row('x.c3').querySelector('.key-recorder')).not.toBeNull();
    await scrollTo(6000);
    expect(drawn()).toContain('x.c3');
    expect(document.activeElement).toBe(row('x.c3').querySelector('.key-recorder'));
  });

  it('sorts by a column’s header, in the sections’ order until then', async () => {
    await act(async () =>
      useKeys.setState({
        commands: [
          { id: 'x.b', section: 'tab', when: 'terminal' },
          { id: 'x.c', section: 'app', when: 'terminal' },
          { id: 'x.a', section: 'app', when: 'terminal' },
        ],
      } as never),
    );
    expect(drawn()).toEqual(['x.c', 'x.a', 'x.b']);
    await act(async () => body.querySelector<HTMLButtonElement>('[data-sort-column="command"]')!.click());
    expect(drawn()).toEqual(['x.a', 'x.b', 'x.c']);
    expect(body.querySelector('[role="columnheader"][aria-sort="ascending"]')?.textContent).toBe(t('keys.command'));
  });

  it('says in a tooltip which other commands a conflicting key runs', async () => {
    await act(async () =>
      useKeys.setState({
        commands: [
          { id: 'x.one', section: 'app', when: 'terminal' },
          { id: 'x.two', section: 'app', when: 'terminal' },
        ],
        effective: [
          { key: 'ctrl+k', command: 'x.one', when: 'terminal' },
          { key: 'ctrl+k', command: 'x.two', when: 'terminal' },
        ],
        conflicts: [{ key: 'ctrl+k', commands: ['x.one', 'x.two'] }],
      } as never),
    );
    const conflict = row('x.one').querySelector<HTMLElement>('[data-conflict]')!;
    expect(conflict.closest('.key-chip')?.classList.contains('conflict')).toBe(true);
    expect(conflict.getAttribute('title')).toBeNull();
    expect(hoverText(conflict)).toBe(t('keys.conflict', { commands: commandLabel('x.two') }));
  });

  it('records keys on Enter, not on a click', async () => {
    await act(async () => row('x.c1').click());
    expect(body.querySelector('.key-recorder')).toBeNull();
    await act(async () => {
      row('x.c1').focus();
      row('x.c1').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(row('x.c1').querySelector('.key-recorder')).not.toBeNull();
  });

  it('changes nothing in view only, and its menu says why', async () => {
    await render(true);
    expect(row('x.c0').querySelector('[data-key-add]')).toBeNull();
    await dblclick('x.c0');
    expect(body.querySelector('.key-recorder')).toBeNull();
    await act(
      async () =>
        void row('x.c0').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 1, clientY: 1 })),
    );
    const entries = useMenu.getState().menu!.entries.filter((e): e is MenuItem => e !== 'sep');
    expect(entries.map((e) => e.label)).toEqual([t('keys.change'), t('keys.add'), t('keys.removeAll'), t('keys.reset'), t('keys.copyId')]);
    expect(entries.slice(0, 4).every((e) => e.disabled && e.disabledReason === 'viewOnly')).toBe(true);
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
  const record = dblclick;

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
