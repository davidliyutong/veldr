import { forgetClientScope, setClientScope } from '@workspace/client-core/clientScope';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PRELUDE_MAX_BYTES,
  PRELUDE_MAX_ENTRIES,
  PRELUDE_MAX_TOTAL_BYTES,
  onPrelude,
  preludeOf,
  setPrelude,
} from '@workspace/terminal/preludes';

const SCOPE = 'test/preludes-lru';

describe('terminal preludes bounded LRU cache', () => {
  beforeEach(() => {
    setClientScope(SCOPE);
  });

  afterEach(() => {
    forgetClientScope(SCOPE);
    setClientScope('');
  });

  it('exports the expected entry and aggregate byte caps', () => {
    expect(PRELUDE_MAX_ENTRIES).toBe(32);
    expect(PRELUDE_MAX_TOTAL_BYTES).toBe(16 << 20);
  });

  it('evicts least-recently-used entries past PRELUDE_MAX_ENTRIES and refreshes LRU order on read and identical write', () => {
    const payload = (i: number) => new Uint8Array([i & 0xff, (i >> 8) & 0xff]);
    for (let i = 0; i < PRELUDE_MAX_ENTRIES; i++) {
      expect(setPrelude('m', `t-${i}`, payload(i))).toBe(true);
    }

    // Touch t-0 via preludeOf() read and t-1 via identical setPrelude() write.
    expect(preludeOf('m', 't-0')?.bytes).toEqual(payload(0));
    expect(setPrelude('m', 't-1', payload(1))).toBe(true);

    // Inserting one more entry must evict t-2 (now the oldest untouched entry).
    expect(setPrelude('m', `t-${PRELUDE_MAX_ENTRIES}`, payload(PRELUDE_MAX_ENTRIES))).toBe(true);
    expect(preludeOf('m', 't-2')).toBeUndefined();
    expect(preludeOf('m', 't-0')).toBeDefined();
    expect(preludeOf('m', 't-1')).toBeDefined();
    expect(preludeOf('m', `t-${PRELUDE_MAX_ENTRIES}`)).toBeDefined();
  });

  it('enforces PRELUDE_MAX_TOTAL_BYTES including UTF-16 note bytes', () => {
    // 8 * 2 MiB == 16 MiB fits exactly within PRELUDE_MAX_TOTAL_BYTES.
    for (let i = 0; i < 8; i++) {
      expect(setPrelude('m', `big-${i}`, new Uint8Array(PRELUDE_MAX_BYTES).fill(i + 1))).toBe(true);
    }
    for (let i = 0; i < 8; i++) {
      expect(preludeOf('m', `big-${i}`)).toBeDefined();
    }

    // Adding a 9th entry exceeds 16 MiB and evicts the oldest (big-0).
    expect(setPrelude('m', 'big-8', new Uint8Array(1024).fill(9))).toBe(true);
    expect(preludeOf('m', 'big-0')).toBeUndefined();
    expect(preludeOf('m', 'big-1')).toBeDefined();
    expect(preludeOf('m', 'big-8')).toBeDefined();

    // Clear and verify note UTF-16 byte accounting triggers eviction too.
    forgetClientScope(SCOPE);
    const almostTwoMiB = PRELUDE_MAX_BYTES - 200;
    const note200 = 'n'.repeat(200); // 400 bytes in UTF-16 -> each entry is 2 MiB + 200 B.
    for (let i = 0; i < 8; i++) {
      expect(setPrelude('m', `noted-${i}`, new Uint8Array(almostTwoMiB).fill(i + 1), note200)).toBe(true);
    }
    // 8 * (2 MiB + 200 B) > 16 MiB, so noted-0 must have been evicted.
    expect(preludeOf('m', 'noted-0')).toBeUndefined();
    expect(preludeOf('m', 'noted-1')).toBeDefined();
    expect(preludeOf('m', 'noted-7')).toBeDefined();
  });

  it('prefers evicting entries without active listeners first and NEVER invokes listeners on LRU eviction', () => {
    const callbacks: Array<ReturnType<typeof vi.fn>> = [];
    const offs: Array<() => void> = [];
    try {
      // Attach an active listener to the oldest entry t-0 only.
      const cb0 = vi.fn();
      offs.push(onPrelude('m', 't-0', cb0));
      for (let i = 0; i < PRELUDE_MAX_ENTRIES; i++) {
        setPrelude('m', `t-${i}`, new Uint8Array([i + 1]));
      }
      expect(cb0).toHaveBeenCalledTimes(1);
      cb0.mockClear();

      // Insert t-32: t-1 (oldest WITHOUT a listener) is evicted before t-0!
      setPrelude('m', 't-32', new Uint8Array([33]));
      expect(preludeOf('m', 't-1')).toBeUndefined();
      expect(preludeOf('m', 't-0')).toBeDefined();
      expect(cb0).not.toHaveBeenCalled();

      // Now attach listeners to ALL 32 surviving entries (t-0 and t-2..t-32).
      callbacks.push(cb0);
      for (let i = 2; i <= PRELUDE_MAX_ENTRIES; i++) {
        const cb = vi.fn();
        callbacks.push(cb);
        offs.push(onPrelude('m', `t-${i}`, cb));
      }
      // Touch t-0 back so t-2 is oldest, then force eviction with every entry listened.
      // Wait: keep t-0 as oldest (it was just read above, so t-2 is now oldest).
      setPrelude('m', 't-33', new Uint8Array([34]));
      expect(preludeOf('m', 't-2')).toBeUndefined();
      // CRITICAL INVARIANT: ZERO listeners fired during LRU eviction!
      for (const cb of callbacks) expect(cb).not.toHaveBeenCalled();

      // Explicit removal on a surviving listened entry STILL notifies its listener.
      const cb3 = callbacks[2]; // t-3
      setPrelude('m', 't-3', undefined);
      expect(cb3).toHaveBeenCalledTimes(1);
    } finally {
      for (const off of offs) off();
    }
  });

  it('reclaims aggregate byte accounting on forgetClientScope', () => {
    const scopeA = `${SCOPE}/a`;
    const scopeB = `${SCOPE}/b`;
    try {
      setClientScope(scopeA);
      for (let i = 0; i < 8; i++) {
        expect(setPrelude('m', `a-${i}`, new Uint8Array(PRELUDE_MAX_BYTES).fill(1))).toBe(true);
      }
      setClientScope(scopeB);
      forgetClientScope(scopeA);
      for (let i = 0; i < 8; i++) {
        expect(setPrelude('m', `b-${i}`, new Uint8Array(PRELUDE_MAX_BYTES).fill(2))).toBe(true);
      }
      for (let i = 0; i < 8; i++) {
        expect(preludeOf('m', `b-${i}`)).toBeDefined();
      }
    } finally {
      forgetClientScope(scopeA);
      forgetClientScope(scopeB);
    }
  });
});
