// The key bar (terminal/keybar.ts, terminal/keys.ts): every key sends the key
// events whose bytes, in each of the terminal's modes, are those
// spec/vectors/vt-keys.json pins for the desktop's keyboard
// (key bar → encoder → bytes), and so do the characters of the phone's
// keyboard with a modifier the bar holds; a modifier tapped holds for the
// next key, tapped twice locks; a held key repeats, faster and faster.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import keyTable from '../../../spec/vectors/vt-keys.json';
import { vtFromBytes } from '@workspace/terminal/vt/module';
import { Terminal } from '@workspace/terminal/vt/terminal';
import { translate } from '../i18n/index.ts';
import { ALL_KEYS, FIXED_ROW, PAGES, type BarKeyEvent } from '../terminal/keybar.ts';
import {
  barKeyInput,
  charKeyEvent,
  DOUBLE_TAP_MS,
  holdToRepeat,
  NO_MODIFIERS,
  REPEAT_DELAY_MS,
  repeatInterval,
  StickyModifiers,
  type HeldModifiers,
} from '../terminal/keys.ts';

// The tests run in mobile/ (pnpm -C mobile test); under jsdom a module's URL is no file's.
const vt = vtFromBytes(readFileSync(resolve(process.cwd(), '../packages/terminal/src/vt/ghostty-vt.wasm')));

interface Row {
  name: string;
  event: Record<string, unknown>;
  options?: { mac?: boolean };
  bytes: Record<string, string> | null;
}
const rows = (keyTable as { rows: Row[] }).rows;
/** The terminal's modes, as the key table's rows name them. */
const MODES: Record<string, string> = { legacy: '', app: '\x1b[?1h\x1b=', kitty: '\x1b[>1u' };

const flag = (v: unknown) => v === true;
/** The table's row of a key event: the same key, physical key and modifiers. */
function rowOf(e: BarKeyEvent): Row | undefined {
  return rows.find(
    (r) =>
      r.bytes !== null &&
      r.event.key === e.key &&
      r.event.code === e.code &&
      flag(r.event.ctrlKey) === !!e.ctrlKey &&
      flag(r.event.altKey) === !!e.altKey &&
      flag(r.event.shiftKey) === !!e.shiftKey &&
      !r.event.metaKey &&
      !r.event.altGraph &&
      !r.event.isComposing &&
      r.options?.mac !== true,
  );
}

/** The bytes a key event with held modifiers sends in a mode. */
function bytesOf(e: BarKeyEvent, mode: string, held: HeldModifiers = NO_MODIFIERS): string {
  const t = new Terminal(vt, 20, 5, {});
  try {
    t.writeText(MODES[mode]!);
    const k = barKeyInput(e, held);
    return k ? new TextDecoder().decode(t.encodeKey(k)) : '';
  } finally {
    t.dispose();
  }
}

describe('the key bar against the key table', () => {
  for (const k of ALL_KEYS) {
    if (k.kind !== 'key') continue;
    it(`${k.id} sends the table's bytes in every mode`, () => {
      for (const e of k.events) {
        const row = rowOf(e);
        expect(row, `a row of vt-keys.json for ${JSON.stringify(e)}`).toBeDefined();
        for (const [mode, want] of Object.entries(row!.bytes!)) expect(bytesOf(e, mode), `${row!.name} (${mode})`).toBe(want);
      }
    });
  }

  // A modifier the bar holds and a key of the bar, or a character of the
  // phone's keyboard (its US key filled in), as the desktop's keyboard sends them.
  const held = (mods: Partial<HeldModifiers>): HeldModifiers => ({ ...NO_MODIFIERS, ...mods });
  const combos: Array<[string, BarKeyEvent, HeldModifiers]> = [
    ['Ctrl+C', charKeyEvent('c')!, held({ ctrl: true })],
    ['Ctrl+D', charKeyEvent('d')!, held({ ctrl: true })],
    ['Alt+B', charKeyEvent('b')!, held({ alt: true })],
    ['Alt+Y', charKeyEvent('y')!, held({ alt: true })],
    ['Shift+Y', charKeyEvent('y')!, held({ shift: true })],
    ['Shift+A', charKeyEvent('a')!, held({ shift: true })],
    ['Ctrl+Left', { key: 'ArrowLeft', code: 'ArrowLeft' }, held({ ctrl: true })],
    ['Ctrl+Up', { key: 'ArrowUp', code: 'ArrowUp' }, held({ ctrl: true })],
    ['Alt+Left', { key: 'ArrowLeft', code: 'ArrowLeft' }, held({ alt: true })],
    ['Shift+Up', { key: 'ArrowUp', code: 'ArrowUp' }, held({ shift: true })],
    ['Shift+Right', { key: 'ArrowRight', code: 'ArrowRight' }, held({ shift: true })],
    ['Ctrl+Shift+Left', { key: 'ArrowLeft', code: 'ArrowLeft' }, held({ ctrl: true, shift: true })],
    ['Shift+Tab', { key: 'Tab', code: 'Tab' }, held({ shift: true })],
    ['Ctrl+Shift+Tab', { key: 'Tab', code: 'Tab' }, held({ ctrl: true, shift: true })],
    ['Alt+Escape', { key: 'Escape', code: 'Escape' }, held({ alt: true })],
    ['Alt+Enter', { key: 'Enter', code: 'Enter' }, held({ alt: true })],
    ['Shift+Home', { key: 'Home', code: 'Home' }, held({ shift: true })],
  ];
  for (const [name, e, mods] of combos) {
    it(`a held modifier and a key send ${name} as the table has it`, () => {
      const row = rows.find((r) => r.name === name);
      expect(row?.bytes).toBeTruthy();
      for (const [mode, want] of Object.entries(row!.bytes!)) expect(bytesOf(e, mode, mods), `${name} (${mode})`).toBe(want);
    });
  }

  it('fills in the physical key of a character the phone typed, and types others as text', () => {
    expect(charKeyEvent('|')).toEqual({ key: '|', code: 'Backslash', shiftKey: true });
    expect(charKeyEvent('a')).toEqual({ key: 'a', code: 'KeyA' });
    expect(charKeyEvent('7')).toEqual({ key: '7', code: 'Digit7' });
    expect(charKeyEvent(' ')).toEqual({ key: ' ', code: 'Space' });
    expect(charKeyEvent('é')).toBeUndefined();
    expect(charKeyEvent('你')).toBeUndefined();
  });

  it('names every key for a screen reader in both languages, and lays out two rows', () => {
    for (const k of ALL_KEYS) {
      expect(translate('en', k.aria), k.id).not.toBe(k.aria);
      expect(translate('zh-CN', k.aria), k.id).not.toBe(k.aria);
    }
    for (const p of PAGES) {
      expect(translate('en', p.label)).not.toBe(p.label);
      expect(translate('zh-CN', p.label)).not.toBe(p.label);
    }
    expect(FIXED_ROW.map((k) => k.id)).toEqual(['esc', 'tab', 'ctrl', 'alt', 'shift', 'left', 'down', 'up', 'right', 'hideKeyboard']);
    expect(PAGES.map((p) => p.id)).toEqual(['combos', 'navigation', 'symbols', 'agent']);
    expect(new Set(ALL_KEYS.map((k) => k.id)).size).toBe(ALL_KEYS.length);
  });
});

describe('the modifiers held on the bar', () => {
  it('holds once for the next key, locks on a second tap soon after, and lets go on a third', () => {
    let now = 1000;
    const m = new StickyModifiers(() => now);
    const changes = vi.fn();
    m.subscribe(changes);
    m.tap('ctrl');
    expect(m.get('ctrl')).toBe('once');
    expect(m.held()).toEqual({ ctrl: true, alt: false, shift: false });
    m.consume();
    expect(m.get('ctrl')).toBe('off');
    // Two taps in a row lock it: keys after keys keep it.
    m.tap('alt');
    now += DOUBLE_TAP_MS - 50;
    m.tap('alt');
    expect(m.get('alt')).toBe('locked');
    m.consume();
    m.consume();
    expect(m.get('alt')).toBe('locked');
    m.tap('alt');
    expect(m.get('alt')).toBe('off');
    // A second tap long after lets go rather than locks.
    m.tap('shift');
    now += DOUBLE_TAP_MS + 1;
    m.tap('shift');
    expect(m.get('shift')).toBe('off');
    expect(m.any()).toBe(false);
    expect(changes).toHaveBeenCalledTimes(7);
  });
});

describe('a held key', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('fires at once, repeats after a delay, faster with each repeat, and stops when let go', () => {
    const fired: boolean[] = [];
    const release = holdToRepeat((repeat) => fired.push(repeat));
    expect(fired).toEqual([false]);
    vi.advanceTimersByTime(REPEAT_DELAY_MS - 1);
    expect(fired).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(fired).toEqual([false, true]);
    vi.advanceTimersByTime(repeatInterval(0));
    vi.advanceTimersByTime(repeatInterval(1));
    expect(fired).toHaveLength(4);
    expect(repeatInterval(1)).toBeLessThan(repeatInterval(0));
    expect(repeatInterval(100)).toBe(35);
    release();
    vi.advanceTimersByTime(5000);
    expect(fired).toHaveLength(4);
  });
});
