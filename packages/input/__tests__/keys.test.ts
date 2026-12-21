// Shared keyboard normalization, stroke decoding and display labels (@workspace/input/keys).
// backend/kernel/config/keybindings runs spec/vectors/keys/parse.json too.
import { describe, expect, it } from 'vitest';
import parseVectors from '../../../spec/vectors/keys/parse.json';
import eventVectors from '../../../spec/vectors/keys/events.json';
import { altOnly, gestureOf, KeyError, keyLabel, normalizeKeys, strokeOf } from '@workspace/input/keys';

describe('@workspace/input/keys', () => {
  it('normalizes as the hub does', () => {
    expect(parseVectors.cases.length).toBeGreaterThan(30);
    for (const c of parseVectors.cases as { input: string; key?: string; error?: string }[]) {
      if (c.error) {
        let code = '';
        try {
          normalizeKeys(c.input);
        } catch (e) {
          code = e instanceof KeyError ? e.code : String(e);
        }
        expect(code, c.input).toBe(c.error);
      } else {
        expect(normalizeKeys(c.input), c.input).toBe(c.key);
        expect(normalizeKeys(c.key!), c.key).toBe(c.key);
      }
    }
  });

  it('names pressed keys', () => {
    for (const c of eventVectors.cases) {
      const ev = {
        key: c.key,
        code: c.code,
        metaKey: c.mods.includes('cmd'),
        ctrlKey: c.mods.includes('ctrl'),
        altKey: c.mods.includes('alt'),
        shiftKey: c.mods.includes('shift'),
      };
      expect(strokeOf(ev) ?? null, c.description).toBe(c.stroke);
    }
  });

  it('formats keys, altOnly and modifier gestures', () => {
    expect(keyLabel('ctrl+b shift+slash', false)).toBe('Ctrl+B ?');
    expect(keyLabel('ctrl+b comma', false)).toBe('Ctrl+B ,');
    expect(keyLabel('ctrl+b minus', false)).toBe('Ctrl+B -');
    expect(keyLabel('ctrl+b shift+g', false)).toBe('Ctrl+B Shift+G');
    expect(keyLabel('ctrl+shift+equal', false)).toBe('Ctrl++');
    expect(keyLabel('ctrl+b space', false)).toBe('Ctrl+B Space');
    expect(keyLabel('ctrl+shift+tab', false)).toBe('Ctrl+Shift+Tab');
    expect(keyLabel('alt+1', false)).toBe('Alt+1');
    // macOS shows its menus' symbols, modifiers in their order.
    expect(keyLabel('cmd+shift+bracketright', true)).toBe('⌘}');
    expect(keyLabel('cmd+shift+p', true)).toBe('⇧⌘P');
    expect(keyLabel('cmd+alt+left', true)).toBe('⌥⌘←');
    expect(keyLabel('cmd+ctrl+down', true)).toBe('⌃⌘↓');
    expect(keyLabel('cmd+shift+enter', true)).toBe('⇧⌘↩');
    expect(keyLabel('ctrl+k ctrl+s', true)).toBe('⌃K ⌃S');
    expect(altOnly('alt+t')).toBe(true);
    expect(altOnly('cmd+alt+t')).toBe(false);
    expect(keyLabel('alt', true)).toBe('⌥');
    expect(keyLabel('alt alt', true)).toBe('⌥ ⌥');
    expect(keyLabel('ctrl', false)).toBe('Ctrl');
    expect(altOnly('alt')).toBe(false);
    expect(gestureOf('cmd cmd')).toEqual({ modifier: 'cmd', double: true });
    expect(gestureOf('cmd+k')).toBeUndefined();
  });
});
