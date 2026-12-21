// @state view-scroll | Store namespace and view identity | navigation, eviction or explicit reset | restore a saved position when available | discard oldest snapshots under storage pressure | Last measured position in the view
// @state-input view-history | Retain only the latest positions that fit in storage
import { createViewHistory } from '@workspace/client-core/viewHistory';
import { browserStorage, parsePreference } from '@workspace/client-core/preferences';
import { APP_SLUG } from '@workspace/client-core/brand';

/** Standard scroll-position snapshot reusable across scrollable panels and viewers. */
export interface ScrollSnapshot {
  scrollTop: number;
  scrollLeft?: number;
  /** Fractional vertical progress in [0, 1] when content height may vary across reloads. */
  ratio?: number;
  /** Optional structural anchor (heading id, line number, page number, row key). */
  anchor?: string | number;
}

/** Where a view-scroll store persists entries across navigations or reloads. */
export type ViewScrollBacking = 'session' | 'local' | 'memory';

/** Minimal Web Storage subset for dependency injection and testing. */
export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface ViewScrollOptions<T> {
  /** Namespace distinguishing this panel/viewer's entries (e.g. 'preview', 'files'). */
  namespace: string;
  /** Maximum entries retained in LRU order (default: 100). */
  maxEntries?: number;
  /** Persistence target: 'session' (default), 'local', or 'memory'. */
  backing?: ViewScrollBacking;
  /** Explicit StorageLike implementation overriding `backing` (pass `null` for memory-only). */
  storage?: StorageLike | null;
  /** Debounce delay in ms before writing to storage (default: 150; 0 flushes immediately). */
  debounceMs?: number;
  /** Optional runtime guard for entries read from storage; invalid entries are skipped. */
  validate?: (value: unknown) => value is T;
  /** Optional predicate identifying default/origin states that should be removed instead of saved. */
  isEmpty?: (value: T) => boolean;
}

export type ViewScrollStore<T = ScrollSnapshot> = ReturnType<typeof createViewHistory<T>>;

const DEFAULT_MAX_ENTRIES = 100;
const DEFAULT_DEBOUNCE_MS = 150;
const ENVELOPE_VERSION = 1;

interface Envelope<T> {
  v: typeof ENVELOPE_VERSION;
  entries: Array<[string, T]>;
}

/** Storage key for a view-scroll namespace, prefixed by the product slug. */
export const viewScrollStorageKey = (namespace: string) => `${APP_SLUG}.viewScroll.${namespace}`;

function resolveStorage(backing: ViewScrollBacking, custom?: StorageLike | null): StorageLike | null {
  if (custom !== undefined) return custom;
  return backing === 'memory' ? null : browserStorage(backing);
}

export function createViewScrollStore<T = ScrollSnapshot>(options: ViewScrollOptions<T>): ViewScrollStore<T> {
  const limit = Math.max(1, Math.floor(options.maxEntries ?? DEFAULT_MAX_ENTRIES));
  const store = resolveStorage(options.backing ?? 'session', options.storage);
  const key = viewScrollStorageKey(options.namespace);
  if (!store) return createViewHistory<T>(limit, undefined, options.isEmpty);
  return createViewHistory<T>(
    limit,
    {
      schedule: 'debounce',
      delayMs: Math.max(0, options.debounceMs ?? DEFAULT_DEBOUNCE_MS),
      read() {
        try {
          const saved = parsePreference(store.getItem(key)) as Partial<Envelope<unknown>> | null;
          return saved?.v === ENVELOPE_VERSION ? saved.entries : undefined;
        } catch {
          return undefined;
        }
      },
      restore: (value) => (options.validate && !options.validate(value) ? undefined : (value as T)),
      write(entries) {
        if (!entries.length) store.removeItem(key);
        else store.setItem(key, JSON.stringify({ v: ENVELOPE_VERSION, entries } satisfies Envelope<T>));
      },
    },
    options.isEmpty,
  );
}

/** Validates that an unknown value is a finite `ScrollSnapshot`. */
export function isScrollSnapshot(v: unknown): v is ScrollSnapshot {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  if (typeof o.scrollTop !== 'number' || !Number.isFinite(o.scrollTop) || o.scrollTop < 0) return false;
  if (o.scrollLeft !== undefined && (typeof o.scrollLeft !== 'number' || !Number.isFinite(o.scrollLeft) || o.scrollLeft < 0)) return false;
  if (o.ratio !== undefined && (typeof o.ratio !== 'number' || !Number.isFinite(o.ratio) || o.ratio < 0 || o.ratio > 1)) return false;
  if (o.anchor !== undefined && typeof o.anchor !== 'string' && typeof o.anchor !== 'number') return false;
  return true;
}

/** Whether a snapshot represents the un-scrolled top-left origin with no anchor. */
export function isScrollOrigin(snap: ScrollSnapshot): boolean {
  return snap.scrollTop <= 0 && (snap.scrollLeft ?? 0) <= 0 && (snap.ratio ?? 0) <= 0 && snap.anchor === undefined;
}

/** Captures a scroll container's current position and normalized vertical ratio. */
export function readElementScroll(el: Pick<HTMLElement, 'scrollTop' | 'scrollLeft' | 'scrollHeight' | 'clientHeight'>): ScrollSnapshot {
  const scrollTop = Math.max(0, el.scrollTop);
  const scrollLeft = Math.max(0, el.scrollLeft);
  const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
  const ratio = maxTop > 0 ? Math.min(1, Math.max(0, scrollTop / maxTop)) : 0;
  return scrollLeft > 0 ? { scrollTop, scrollLeft, ratio } : { scrollTop, ratio };
}

/** Restores a scroll container's position from a snapshot, clamped to current bounds. */
export function applyElementScroll(
  el: Pick<HTMLElement, 'scrollTop' | 'scrollLeft' | 'scrollHeight' | 'clientHeight' | 'scrollWidth' | 'clientWidth'>,
  snap: ScrollSnapshot,
  opts?: { preferRatio?: boolean },
): void {
  const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
  const maxLeft = Math.max(0, el.scrollWidth - el.clientWidth);
  const targetTop = opts?.preferRatio && snap.ratio !== undefined && maxTop > 0 ? Math.round(snap.ratio * maxTop) : snap.scrollTop;
  el.scrollTop = Math.min(maxTop, Math.max(0, targetTop));
  if (snap.scrollLeft !== undefined) {
    el.scrollLeft = Math.min(maxLeft, Math.max(0, snap.scrollLeft));
  }
}
