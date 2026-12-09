// Unified bounded LRU scroll & view-state persistence (web/src/lib/viewScroll.ts).
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyElementScroll,
  createViewScrollStore,
  isScrollOrigin,
  isScrollSnapshot,
  readElementScroll,
  viewScrollStorageKey,
  type ScrollSnapshot,
  type StorageLike,
} from '../lib/viewScroll';

function memoryStorage(opts?: { maxBytes?: number; failGet?: boolean; failAllWrites?: boolean }): StorageLike & {
  data: Map<string, string>;
  writes: number;
} {
  const data = new Map<string, string>();
  const adapter = {
    data,
    writes: 0,
    getItem(key: string) {
      if (opts?.failGet) throw new Error('storage blocked');
      return data.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      adapter.writes++;
      if (opts?.failAllWrites) throw new DOMException('Quota exceeded', 'QuotaExceededError');
      if (opts?.maxBytes !== undefined && value.length > opts.maxBytes) {
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      }
      data.set(key, value);
    },
    removeItem(key: string) {
      data.delete(key);
    },
  };
  return adapter;
}

describe('viewScroll', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('evicts the least-recently-used entry beyond maxEntries and promotes on get', () => {
    const store = createViewScrollStore<ScrollSnapshot>({
      namespace: 'lru',
      maxEntries: 3,
      backing: 'memory',
    });
    store.set('a', { scrollTop: 10 });
    store.set('b', { scrollTop: 20 });
    store.set('c', { scrollTop: 30 });
    expect(store.keys()).toEqual(['a', 'b', 'c']);

    // Reading 'a' promotes it to MRU; peek does not affect recency.
    expect(store.get('a')).toEqual({ scrollTop: 10 });
    expect(store.peek('b')).toEqual({ scrollTop: 20 });
    expect(store.keys()).toEqual(['b', 'c', 'a']);

    // Inserting 'd' evicts 'b' (the oldest).
    store.set('d', { scrollTop: 40 });
    expect(store.keys()).toEqual(['c', 'a', 'd']);
    expect(store.get('b')).toBeUndefined();
    expect(store.size).toBe(3);
  });

  it('debounces writes, flushes immediately on flush/dispose, and rehydrates cleanly', () => {
    vi.useFakeTimers();
    const backing = memoryStorage();
    const first = createViewScrollStore<ScrollSnapshot>({
      namespace: 'preview',
      storage: backing,
      debounceMs: 120,
      validate: isScrollSnapshot,
      isEmpty: isScrollOrigin,
    });

    first.set('/a.md', { scrollTop: 50, ratio: 0.2 });
    first.set('/a.md', { scrollTop: 180, ratio: 0.5 });
    first.set('/b.md', { scrollTop: 420, ratio: 0.9, anchor: 'sec-2' });
    // Debounced: nothing written yet.
    expect(backing.writes).toBe(0);

    vi.advanceTimersByTime(119);
    expect(backing.writes).toBe(0);

    vi.advanceTimersByTime(1);
    expect(backing.writes).toBe(1);

    // Setting an origin snapshot deletes the entry; dispose flushes pending writes.
    first.set('/a.md', { scrollTop: 0, ratio: 0 });
    expect(first.peek('/a.md')).toBeUndefined();
    first.dispose();
    expect(backing.writes).toBe(2);

    // A fresh store against the same backing restores persisted state.
    const second = createViewScrollStore<ScrollSnapshot>({
      namespace: 'preview',
      storage: backing,
      debounceMs: 0,
      validate: isScrollSnapshot,
    });
    expect(second.get('/a.md')).toBeUndefined();
    expect(second.get('/b.md')).toEqual({ scrollTop: 420, ratio: 0.9, anchor: 'sec-2' });

    // Clear removes the backing key completely.
    second.clear();
    expect(second.size).toBe(0);
    expect(backing.data.has(viewScrollStorageKey('preview'))).toBe(false);
  });

  it('handles corrupt JSON, wrong envelope versions, blocked reads, and invalid entries safely', () => {
    const key = viewScrollStorageKey('corrupt');

    const badJson = memoryStorage();
    badJson.data.set(key, '{not valid json');
    expect(createViewScrollStore({ namespace: 'corrupt', storage: badJson }).size).toBe(0);

    const wrongVersion = memoryStorage();
    wrongVersion.data.set(key, JSON.stringify({ v: 99, entries: [['x', { scrollTop: 10 }]] }));
    expect(createViewScrollStore({ namespace: 'corrupt', storage: wrongVersion }).size).toBe(0);

    const mixed = memoryStorage();
    mixed.data.set(
      key,
      JSON.stringify({
        v: 1,
        entries: [
          ['valid', { scrollTop: 120, ratio: 0.5 }],
          ['negative', { scrollTop: -5 }],
          ['badRatio', { scrollTop: 10, ratio: 2 }],
          [123, { scrollTop: 10 }],
          ['ok2', { scrollTop: 40, scrollLeft: 12, anchor: 42 }],
        ],
      }),
    );
    const loaded = createViewScrollStore<ScrollSnapshot>({
      namespace: 'corrupt',
      storage: mixed,
      validate: isScrollSnapshot,
    });
    expect(loaded.keys()).toEqual(['valid', 'ok2']);
    expect(loaded.get('ok2')).toEqual({ scrollTop: 40, scrollLeft: 12, anchor: 42 });

    const blocked = memoryStorage({ failGet: true, failAllWrites: true });
    const resilient = createViewScrollStore<ScrollSnapshot>({
      namespace: 'corrupt',
      storage: blocked,
      debounceMs: 0,
    });
    expect(() => resilient.set('k', { scrollTop: 15 })).not.toThrow();
    expect(() => resilient.clear()).not.toThrow();
  });

  it('progressively evicts oldest entries when storage quota is exceeded', () => {
    // Allow enough space for ~2 entries, but not 6 entries.
    const tight = memoryStorage({ maxBytes: 150 });
    const store = createViewScrollStore<ScrollSnapshot>({
      namespace: 'quota',
      storage: tight,
      debounceMs: 0,
      maxEntries: 10,
    });
    for (let i = 1; i <= 6; i++) {
      store.set(`doc-${i}`, { scrollTop: i * 100 });
    }
    // Newest entry survived and persisted within quota; oldest entries were dropped.
    expect(store.peek('doc-6')).toEqual({ scrollTop: 600 });
    expect(store.peek('doc-1')).toBeUndefined();
    expect(tight.data.get(viewScrollStorageKey('quota'))?.length).toBeLessThanOrEqual(150);

    const restored = createViewScrollStore<ScrollSnapshot>({
      namespace: 'quota',
      storage: tight,
      validate: isScrollSnapshot,
    });
    expect(restored.get('doc-6')).toEqual({ scrollTop: 600 });
  });

  it('reads and applies DOM element scroll snapshots with clamping and optional ratio preference', () => {
    const el = { scrollTop: 250, scrollLeft: 30, scrollHeight: 1500, clientHeight: 500, scrollWidth: 800, clientWidth: 400 };
    const snap = readElementScroll(el);
    expect(snap).toEqual({ scrollTop: 250, scrollLeft: 30, ratio: 0.25 });

    // Restoring into a taller viewport with preferRatio scales proportionally.
    const taller = { scrollTop: 0, scrollLeft: 0, scrollHeight: 2500, clientHeight: 500, scrollWidth: 800, clientWidth: 400 };
    applyElementScroll(taller, snap, { preferRatio: true });
    expect(taller.scrollTop).toBe(500);
    expect(taller.scrollLeft).toBe(30);

    // Restoring into a shorter viewport clamps safely to max scroll bounds.
    const shorter = { scrollTop: 0, scrollLeft: 0, scrollHeight: 600, clientHeight: 500, scrollWidth: 410, clientWidth: 400 };
    applyElementScroll(shorter, snap);
    expect(shorter.scrollTop).toBe(100);
    expect(shorter.scrollLeft).toBe(10);
  });
});
