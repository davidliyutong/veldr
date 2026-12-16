import { describe, expect, test } from 'bun:test';
import { asciiKeystrokes, textToKeysyms, UnicodeKeycodePool, unicodeToKeysym } from '../keymap.ts';

describe('unicodeToKeysym & textToKeysyms', () => {
  test('maps ASCII, Latin-1, CJK, and emoji code points to X11 KeySyms', () => {
    expect(unicodeToKeysym(0x20)).toBe(0x20);
    expect(unicodeToKeysym(0x41)).toBe(0x41);
    expect(unicodeToKeysym(0x7e)).toBe(0x7e);
    expect(unicodeToKeysym(0xe9)).toBe(0x00e9); // é
    expect(unicodeToKeysym('你'.codePointAt(0)!)).toBe(0x01004f60);
    expect(unicodeToKeysym('好'.codePointAt(0)!)).toBe(0x0100597d);
    expect(unicodeToKeysym('🚀'.codePointAt(0)!)).toBe(0x0101f680);
    expect(unicodeToKeysym(0)).toBeUndefined();
    expect(unicodeToKeysym(0x1f)).toBeUndefined();
    expect(unicodeToKeysym(0x7f)).toBeUndefined();
    expect(unicodeToKeysym(0xd800)).toBeUndefined();
  });

  test('converts mixed UTF-16 text including surrogate pairs and control normalization', () => {
    expect(textToKeysyms('你好\r\nHi\t🚀\x00\b')).toEqual([
      0x01004f60, // 你
      0x0100597d, // 好
      0xff0d, // Return (\r\n collapsed)
      0x48, // H
      0x69, // i
      0xff09, // Tab
      0x0101f680, // 🚀
      0xff08, // BackSpace
    ]);
  });
});

describe('UnicodeKeycodePool', () => {
  test('allocates, reuses cached bindings, evicts LRU, and resets cleanly', () => {
    const pool = new UnicodeKeycodePool([200, 201, 202]);
    expect(pool.capacity).toBe(3);

    const a = pool.allocate(0x01004f60); // 你
    const b = pool.allocate(0x0100597d); // 好
    const c = pool.allocate(0x01004e16); // 世
    expect(a).toEqual({ keycode: 200, remap: true });
    expect(b).toEqual({ keycode: 201, remap: true });
    expect(c).toEqual({ keycode: 202, remap: true });

    // Reusing 你 hits cache and refreshes LRU position so 好 becomes oldest.
    expect(pool.allocate(0x01004f60)).toEqual({ keycode: 200, remap: false });

    // 4th unique symbol evicts LRU (201 = 好).
    const d = pool.allocate(0x0100754c); // 界
    expect(d).toEqual({ keycode: 201, remap: true });
    expect(pool.stats()).toEqual({ capacity: 3, used: 3, hits: 1, misses: 4, evictions: 1 });

    // Reset clears cached mappings and accepts new free keycodes.
    pool.reset([210, 211]);
    expect(pool.capacity).toBe(2);
    expect(pool.allocate(0x01004f60)).toEqual({ keycode: 210, remap: true });

    // Invalid keycodes are filtered out; empty list falls back to default pool.
    pool.reset([0, 7, 256, 220, 220]);
    expect(pool.capacity).toBe(1);
    expect(pool.allocate(0x01004f60)).toEqual({ keycode: 220, remap: true });
    pool.reset([]);
    expect(pool.capacity).toBe(48);
  });
});

describe('asciiKeystrokes', () => {
  test('maps printable US-layout ASCII and whitespace while skipping non-ASCII', () => {
    const strokes = asciiKeystrokes('aB!\n你');
    expect(strokes).toEqual([
      { keycode: 38, shift: false }, // a
      { keycode: 56, shift: true }, // B
      { keycode: 10, shift: true }, // !
      { keycode: 36, shift: false }, // \n
    ]);
  });
});
