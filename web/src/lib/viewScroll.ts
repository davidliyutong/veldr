// Unified bounded LRU scroll & view-state persistence for panels and viewers.
// Stores JSON-serializable snapshots keyed by view/document id in sessionStorage
// (default), localStorage, or memory, with debounced writes, safe JSON parsing,
// and progressive oldest-entry eviction on storage quota errors.
import { APP_SLUG } from '../brand';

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

export interface ViewScrollStore<T = ScrollSnapshot> {
  /** Reads the saved entry for `key`, promoting it to most-recently-used. */
  get(key: string): T | undefined;
  /** Reads the saved entry for `key` without updating LRU recency. */
  peek(key: string): T | undefined;
  /** Saves `value` for `key`, or deletes it when `value` is undefined or satisfies `isEmpty`. */
  set(key: string, value: T | undefined): void;
  /** Removes a single entry and schedules persistence. */
  delete(key: string): void;
  /** Removes all entries and clears the backing storage key. */
  clear(): void;
  /** Immediately writes any pending debounced state to storage. */
  flush(): void;
  /** Cancels any pending write timer (flushing first unless `{ flush: false }`). */
  dispose(opts?: { flush?: boolean }): void;
  /** Number of entries currently held in memory. */
  readonly size: number;
  /** Keys ordered from least-recently-used to most-recently-used. */
  keys(): string[];
}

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
  if (backing === 'memory') return null;
  try {
    const target = backing === 'local' ? globalThis.localStorage : globalThis.sessionStorage;
    return target ?? null;
  } catch {
    return null;
  }
}

function hydrateEntries<T>(
  store: StorageLike | null,
  storageKey: string,
  maxEntries: number,
  validate?: (value: unknown) => value is T,
): Map<string, T> {
  const map = new Map<string, T>();
  if (!store) return map;
  let raw: string | null = null;
  try {
    raw = store.getItem(storageKey);
  } catch {
    return map;
  }
  if (!raw) return map;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return map;
  }
  if (!parsed || typeof parsed !== 'object') return map;
  const env = parsed as Partial<Envelope<unknown>>;
  if (env.v !== ENVELOPE_VERSION || !Array.isArray(env.entries)) return map;

  for (const item of env.entries) {
    if (!Array.isArray(item) || item.length !== 2) continue;
    const [k, v] = item as [unknown, unknown];
    if (typeof k !== 'string' || !k) continue;
    if (validate && !validate(v)) continue;
    map.delete(k);
    map.set(k, v as T);
  }
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  return map;
}

/** Creates a bounded LRU store for scroll/view state with debounced storage writes
 * and progressive eviction when storage quota is exceeded. */
export function createViewScrollStore<T = ScrollSnapshot>(options: ViewScrollOptions<T>): ViewScrollStore<T> {
  const maxEntries = Math.max(1, Math.floor(options.maxEntries ?? DEFAULT_MAX_ENTRIES));
  const debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_DEBOUNCE_MS);
  const backing = options.backing ?? 'session';
  const store = resolveStorage(backing, options.storage);
  const storageKey = viewScrollStorageKey(options.namespace);
  const map = hydrateEntries<T>(store, storageKey, maxEntries, options.validate);

  let timer: ReturnType<typeof setTimeout> | undefined;
  let dirty = false;

  const cancelTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const writeNow = () => {
    cancelTimer();
    if (!dirty) return;
    dirty = false;
    if (!store) return;

    if (map.size === 0) {
      try {
        store.removeItem(storageKey);
      } catch {
        /* storage unavailable */
      }
      return;
    }

    // Persist in LRU order; on quota errors drop the oldest half and retry
    // until the payload fits, leaving the in-memory store consistent.
    while (map.size > 0) {
      const payload: Envelope<T> = { v: ENVELOPE_VERSION, entries: [...map.entries()] };
      try {
        store.setItem(storageKey, JSON.stringify(payload));
        return;
      } catch {
        const dropCount = Math.max(1, Math.ceil(map.size / 2));
        for (let i = 0; i < dropCount; i++) {
          const oldest = map.keys().next().value;
          if (oldest === undefined) break;
          map.delete(oldest);
        }
      }
    }
    try {
      store.removeItem(storageKey);
    } catch {
      /* storage unavailable */
    }
  };

  const scheduleWrite = () => {
    dirty = true;
    if (!store) {
      dirty = false;
      return;
    }
    if (debounceMs === 0) {
      writeNow();
      return;
    }
    cancelTimer();
    timer = setTimeout(writeNow, debounceMs);
  };

  return {
    get(key: string): T | undefined {
      if (!map.has(key)) return undefined;
      const val = map.get(key)!;
      map.delete(key);
      map.set(key, val);
      return val;
    },

    peek(key: string): T | undefined {
      return map.get(key);
    },

    set(key: string, value: T | undefined): void {
      if (!key) return;
      if (value === undefined || options.isEmpty?.(value)) {
        if (map.delete(key)) scheduleWrite();
        return;
      }
      map.delete(key);
      map.set(key, value);
      while (map.size > maxEntries) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
      }
      scheduleWrite();
    },

    delete(key: string): void {
      if (map.delete(key)) scheduleWrite();
    },

    clear(): void {
      cancelTimer();
      dirty = false;
      map.clear();
      if (!store) return;
      try {
        store.removeItem(storageKey);
      } catch {
        /* storage unavailable */
      }
    },

    flush(): void {
      writeNow();
    },

    dispose(opts?: { flush?: boolean }): void {
      if (opts?.flush === false) {
        cancelTimer();
        dirty = false;
      } else {
        writeNow();
      }
    },

    get size(): number {
      return map.size;
    },

    keys(): string[] {
      return [...map.keys()];
    },
  };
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
