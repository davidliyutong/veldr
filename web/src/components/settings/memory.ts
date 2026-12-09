// What the settings tab remembers of its pages across switches to other
// tabs, its closing and reloads (the page and scope themselves are the
// store's, state/store.ts lastSettingsView): how far each page was scrolled,
// per scope (useRememberedScroll), and the sub-tabs and choices inside pages
// (useSettingsMemory). A place asked for (openSettings({row})) wins over
// what is remembered.

import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { readPersistent, writePersistent } from '../../lib/persistentState';
import { createViewScrollStore, isScrollSnapshot, type ScrollSnapshot } from '../../lib/viewScroll';

const PREFIX = 'settings.';

/** A choice inside a settings page (a sub-tab, the provider open, a range)
 * kept across visits (the kit's persistent state): `asked` (from a deep
 * link) wins over the one remembered, and is remembered in turn; a
 * remembered value `valid` refuses (an option since removed) gives `def`. */
export function useSettingsMemory<T>(key: string, def: T, valid: (v: unknown) => v is T, asked?: T): [T, (v: T) => void] {
  const [value, setValue] = useState<T>(() => {
    if (asked !== undefined) {
      writePersistent(PREFIX + key, asked);
      return asked;
    }
    const saved = readPersistent<unknown>(PREFIX + key, undefined);
    return saved !== undefined && valid(saved) ? saved : def;
  });
  const set = useCallback(
    (v: T) => {
      setValue(v);
      writePersistent(PREFIX + key, v);
    },
    [key],
  );
  return [value, set];
}

/** A check for `useSettingsMemory` that accepts one of `values`. */
export function oneOf<T extends string>(values: readonly T[]): (v: unknown) => v is T {
  return (v: unknown): v is T => typeof v === 'string' && (values as readonly string[]).includes(v);
}

/** A check for `useSettingsMemory` that accepts any string (an id that may
 * be gone is the caller's to drop). */
export const anyString = (v: unknown): v is string => typeof v === 'string';

/** How far each page was scrolled, per scope; bounded, oldest dropped. */
const scrolls = createViewScrollStore<ScrollSnapshot>({
  namespace: 'settings',
  backing: 'local',
  maxEntries: 80,
  validate: isScrollSnapshot,
  isEmpty: (s) => s.scrollTop <= 0,
});

/** How long a page whose content arrives later (definitions, a plugin's
 * chunk) is given to grow back to the offset it was left at. */
const RESTORE_MS = 4000;

/** Keeps the scroll of `ref`'s element per `key` (a page in a scope): shown
 * again, a page returns to where it was left, once its content has grown to
 * reach it; a page not scrolled before starts at its top. `skip()` true when
 * the key changes (a deep link's row, which brings itself into view, or a
 * search) leaves the position to the page. Input from the user ends a
 * restore under way. */
export function useRememberedScroll(ref: RefObject<HTMLElement | null>, key: string, skip: () => boolean): void {
  const skipRef = useRef(skip);
  skipRef.current = skip;
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const skipped = skipRef.current();
    const target = skipped ? 0 : (scrolls.get(key)?.scrollTop ?? 0);
    if (!skipped) el.scrollTop = target;
    let pending = !skipped && target > 0 && Math.abs(el.scrollTop - target) >= 2;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let ro: ResizeObserver | undefined;
    const stop = () => {
      pending = false;
      clearTimeout(timer);
      ro?.disconnect();
      ro = undefined;
    };
    if (pending) {
      timer = setTimeout(stop, RESTORE_MS);
      const content = el.firstElementChild;
      if (content && typeof ResizeObserver !== 'undefined') {
        ro = new ResizeObserver(() => {
          if (!pending) return;
          el.scrollTop = target;
          if (Math.abs(el.scrollTop - target) < 2) stop();
        });
        ro.observe(content);
      }
    }
    // While restoring, a scroll is the browser clamping to content not
    // there yet, not the user's: nothing is saved until it ends.
    const onScroll = () => {
      if (!pending) scrolls.set(key, { scrollTop: el.scrollTop });
    };
    const onInput = () => {
      if (pending) stop();
    };
    const opts = { passive: true } as const;
    const inputs = ['wheel', 'pointerdown', 'keydown', 'touchstart'] as const;
    el.addEventListener('scroll', onScroll, opts);
    for (const ev of inputs) el.addEventListener(ev, onInput, opts);
    return () => {
      stop();
      el.removeEventListener('scroll', onScroll);
      for (const ev of inputs) el.removeEventListener(ev, onInput);
      scrolls.flush();
    };
  }, [ref, key]);
}

/** Forgets every page's scroll (tests). */
export function forgetSettingsScroll(): void {
  scrolls.clear();
}
