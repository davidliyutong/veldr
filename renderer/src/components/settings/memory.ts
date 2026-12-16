// @state settings-memory | Settings page and scope | Navigation or explicit deep link | Restore until content fits or the user interacts | Stop on leave and flush the last measured position | Local page preferences
// @state-input view-scroll | Restore a position per page and scope
// @state-input persistent-ui | A deep link overrides a remembered choice
import { useLayoutEffect, useRef, type RefObject } from 'react';
import { usePersistentState } from '@workspace/ui/persistentState';
import { useStore } from '../../state/store';
import { createViewScrollStore, isScrollSnapshot, type ScrollSnapshot } from '../../lib/viewScroll';

const PREFIX = 'settings.';

/** A choice inside a settings page (a sub-tab, the provider open, a range)
 * kept across visits (the kit's persistent state): `asked` (from a deep
 * link) wins over the one remembered, and is remembered in turn; a
 * remembered value `valid` refuses (an option since removed) gives `def`. */
export function useSettingsMemory<T>(key: string, def: T, valid: (v: unknown) => v is T, asked?: T): [T, (v: T) => void] {
  const row = useStore((s) => s.settingsTab?.view.row);
  const [value, set] = usePersistentState<T>(PREFIX + key, def, {
    restore: (saved) => (asked !== undefined ? asked : valid(saved) ? saved : def),
  });
  // Two links may lead to different rows of the same sub-tab. Apply a link
  // once, after the view commits, leaving subsequent user choices alone.
  useLayoutEffect(() => {
    if (asked !== undefined) set(asked);
  }, [row, asked, set]);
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
    // A pending restore owns the observer, deadline and input listeners together.
    const restoring = new AbortController();
    const { signal } = restoring;
    const stop = () => restoring.abort();
    if (target > 0 && Math.abs(el.scrollTop - target) >= 2) {
      const timer = setTimeout(stop, RESTORE_MS);
      const content = el.firstElementChild;
      const observer =
        content && typeof ResizeObserver !== 'undefined'
          ? new ResizeObserver(() => {
              if (signal.aborted) return;
              el.scrollTop = target;
              if (Math.abs(el.scrollTop - target) < 2) stop();
            })
          : undefined;
      if (content) observer?.observe(content);
      for (const input of ['wheel', 'pointerdown', 'keydown', 'touchstart']) el.addEventListener(input, stop, { passive: true, signal });
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          observer?.disconnect();
        },
        { once: true },
      );
    } else stop();
    // Ignore scrolls clamped to content still arriving.
    const onScroll = () => {
      if (signal.aborted) scrolls.set(key, { scrollTop: el.scrollTop });
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      stop();
      el.removeEventListener('scroll', onScroll);
      scrolls.flush();
    };
  }, [ref, key]);
}

/** Forgets every page's scroll (tests). */
export function forgetSettingsScroll(): void {
  scrolls.clear();
}
