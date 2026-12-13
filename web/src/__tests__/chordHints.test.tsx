// @vitest-environment jsdom
//
// What can follow a chord's first strokes (which-key): keymap.ts chordNext
// lists each next key with its command (or how many longer chords go on
// from it), from the bindings in effect where the chord was typed; the
// strip (components/ChordHints.tsx) shows them WHICH_KEY_DELAY_MS after the
// chord starts, the chord then waits WHICH_KEY_WAIT_MS, and the strip goes
// when the chord completes, is cancelled (Escape, a press) or times out.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {} } }));

import { ChordHints, WHICH_KEY_DELAY_MS, WHICH_KEY_WAIT_MS } from '../components/ChordHints';
import { useKeys, type Binding } from '../commands/keybindings';
import { CHORD_MS, cancelChord, chordNext, defineCommands, handleKey, pendingChord } from '../commands/keymap';
import { keyLabel } from '../commands/keys';
import { resetOverlays } from '../ui/overlay';

const ran: string[] = [];
defineCommands({
  'test.one': { run: () => void ran.push('one') },
  'test.two': { run: () => void ran.push('two') },
  'test.deep': { run: () => void ran.push('deep') },
  'test.off': { enabled: () => false, run: () => void ran.push('off') },
  'test.editor': { run: () => void ran.push('editor') },
});

const chords: Binding[] = [
  { key: 'ctrl+k c', command: 'test.one', when: 'terminal' },
  { key: 'ctrl+k ctrl+t', command: 'test.two', when: 'terminal' },
  { key: 'ctrl+k g x', command: 'test.deep', when: 'terminal' },
  { key: 'ctrl+k g y', command: 'test.deep', when: 'terminal' },
  { key: 'ctrl+k o', command: 'test.off', when: 'terminal' },
  { key: 'ctrl+k e', command: 'test.editor', when: 'editor' },
];

const initial = useKeys.getState().effective;
const press = (init: KeyboardEventInit, ctx: 'terminal' | 'shell' = 'terminal') =>
  handleKey(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }), ctx);
const ctrlK = (ctx: 'terminal' | 'shell' = 'terminal') => press({ key: 'k', code: 'KeyK', ctrlKey: true }, ctx);

let root: Root | undefined;
const strip = () => document.querySelector<HTMLElement>('[data-chord-hints]');
const mount = (corner = false) => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(createElement(ChordHints, { corner })));
};

beforeEach(() => {
  vi.useFakeTimers();
  ran.length = 0;
  useKeys.setState({ effective: [...initial, ...chords] });
});

afterEach(() => {
  act(() => cancelChord());
  act(() => root?.unmount());
  root = undefined;
  resetOverlays();
  useKeys.setState({ effective: initial });
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('chordNext', () => {
  it('lists the next keys of the chord typed so far, where it was typed, in the bindings order', () => {
    expect(chordNext()).toEqual([]);
    ctrlK();
    expect(chordNext()).toEqual([
      { key: 'c', command: 'test.one', more: 0 },
      { key: 'ctrl+t', command: 'test.two', more: 0 },
      { key: 'g', more: 2 },
      { key: 'o', command: 'test.off', more: 0 },
      { key: 'e', command: 'test.editor', more: 0 },
    ]);
    press({ key: 'g', code: 'KeyG' });
    expect(chordNext().map((n) => [n.key, n.command])).toEqual([
      ['x', 'test.deep'],
      ['y', 'test.deep'],
    ]);
    press({ key: 'x', code: 'KeyX' });
    expect(ran).toEqual(['deep']);
    expect(chordNext()).toEqual([]);
  });

  it("leaves out in a terminal what does not run there (when 'editor')", () => {
    ctrlK('shell');
    expect(chordNext().map((n) => n.key)).toEqual(['c', 'ctrl+t', 'g', 'o']);
  });
});

describe('the strip', () => {
  it('shows after a short wait, lists keys and commands, and goes when the chord runs', () => {
    mount();
    act(() => void ctrlK());
    act(() => void vi.advanceTimersByTime(WHICH_KEY_DELAY_MS - 1));
    expect(strip()).toBeNull();
    act(() => void vi.advanceTimersByTime(1));
    const el = strip()!;
    expect(el).toBeTruthy();
    expect(el.getAttribute('role')).toBe('status');
    expect(el.querySelector('.chord-hints-prefix')?.textContent).toBe(pendingChord());
    const rows = [...el.querySelectorAll('li')];
    expect(rows.map((li) => li.querySelector('kbd')?.textContent)).toEqual(['c', 'ctrl+t', 'g', 'o', 'e'].map((k) => keyLabel(k)));
    expect(rows[0].textContent).toContain('test.one');
    // A key that goes on: how many commands follow it.
    expect(rows[2].textContent).toContain('2');
    // What cannot run now is greyed.
    expect(rows[3].hasAttribute('data-disabled')).toBe(true);
    expect(rows[0].hasAttribute('data-disabled')).toBe(false);
    // It is the overlay stack's, and native views give way to it.
    expect(el.getAttribute('data-float')).toBe('edge');

    // Shown, the chord waits longer than it would.
    act(() => void vi.advanceTimersByTime(CHORD_MS + 100));
    expect(pendingChord()).not.toBe('');
    act(() => void press({ key: 'c', code: 'KeyC' }));
    expect(ran).toEqual(['one']);
    expect(strip()).toBeNull();
  });

  it('follows a longer chord to its next stroke', () => {
    mount();
    act(() => void ctrlK());
    act(() => void vi.advanceTimersByTime(WHICH_KEY_DELAY_MS));
    act(() => void press({ key: 'g', code: 'KeyG' }));
    expect([...strip()!.querySelectorAll('li kbd')].map((k) => k.textContent)).toEqual([keyLabel('x'), keyLabel('y')]);
    expect(strip()!.querySelector('.chord-hints-prefix')?.textContent).toBe(keyLabel('ctrl+k g'));
  });

  it('never shows for a chord typed from memory', () => {
    mount();
    act(() => void ctrlK());
    act(() => void vi.advanceTimersByTime(WHICH_KEY_DELAY_MS / 2));
    act(() => void press({ key: 'c', code: 'KeyC' }));
    act(() => void vi.advanceTimersByTime(WHICH_KEY_DELAY_MS * 2));
    expect(strip()).toBeNull();
    expect(ran).toEqual(['one']);
  });

  it('goes with Escape (no binding follows: the key is swallowed), a press elsewhere, or the time out', () => {
    mount();
    act(() => void ctrlK());
    act(() => void vi.advanceTimersByTime(WHICH_KEY_DELAY_MS));
    expect(strip()).toBeTruthy();
    let swallowed = false;
    act(() => void (swallowed = press({ key: 'Escape', code: 'Escape' })));
    expect(swallowed).toBe(true);
    expect(strip()).toBeNull();
    expect(ran).toEqual([]);

    act(() => void ctrlK());
    act(() => void vi.advanceTimersByTime(WHICH_KEY_DELAY_MS));
    act(() => void document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })));
    expect(strip()).toBeNull();
    expect(pendingChord()).toBe('');

    act(() => void ctrlK());
    act(() => void vi.advanceTimersByTime(WHICH_KEY_DELAY_MS + WHICH_KEY_WAIT_MS));
    expect(strip()).toBeNull();
    expect(pendingChord()).toBe('');
  });

  it('lies at the bottom of a window without a status bar', () => {
    mount(true);
    act(() => void ctrlK());
    act(() => void vi.advanceTimersByTime(WHICH_KEY_DELAY_MS));
    expect(strip()!.hasAttribute('data-corner')).toBe(true);
  });
});
