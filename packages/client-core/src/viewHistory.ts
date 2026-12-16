// @state view-history | Store instance and view key | new position or eviction | decode the owner's saved entries on first access | discard oldest entries at capacity | Current view and its backing store
type Backing<T> = {
  read(): unknown;
  restore(value: unknown): T | undefined;
  write(entries: [string, T][]): void;
  schedule: 'debounce' | 'throttle';
  delayMs: number;
};

/** Last positions ordered from oldest to newest. Owners keep their own
 * storage format and decide which values can be restored. */
export function createViewHistory<T>(limit: number, backing?: Backing<T>, isEmpty?: (value: T) => boolean) {
  let entries: Map<string, T> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function remember(map: Map<string, T>, key: string, value: T) {
    map.delete(key);
    map.set(key, value);
    if (map.size > limit) map.delete(map.keys().next().value!);
  }

  function history() {
    if (entries) return entries;
    entries = new Map();
    const raw = backing?.read();
    if (backing && Array.isArray(raw)) {
      for (const row of raw) {
        if (!Array.isArray(row) || row.length !== 2 || typeof row[0] !== 'string' || !row[0]) continue;
        const value = backing.restore(row[1]);
        if (value !== undefined) remember(entries, row[0], value);
      }
    }
    return entries;
  }

  function cancel() {
    clearTimeout(timer);
    timer = undefined;
  }

  function save() {
    cancel();
    if (!backing || !entries) return;
    // A quota-limited store can reject a large snapshot. Keep its newest half.
    for (;;) {
      try {
        backing.write([...entries]);
        return;
      } catch {
        if (!entries.size) return;
        const keep = Math.floor(entries.size / 2);
        while (entries.size > keep) entries.delete(entries.keys().next().value!);
      }
    }
  }

  function changed() {
    if (!backing) return;
    if (backing.delayMs === 0) return save();
    if (backing.schedule === 'debounce') cancel();
    timer ??= setTimeout(save, backing.delayMs);
  }

  function remove(key: string) {
    if (history().delete(key)) changed();
  }

  function flush() {
    if (timer !== undefined) save();
  }

  return {
    get(key: string) {
      const map = history();
      const value = map.get(key);
      if (value !== undefined) remember(map, key, value);
      return value;
    },
    peek: (key: string) => history().get(key),
    set(key: string, value: T | undefined) {
      if (!key) return;
      if (value === undefined || isEmpty?.(value)) return remove(key);
      remember(history(), key, value);
      changed();
    },
    delete: remove,
    clear() {
      entries = new Map();
      save();
    },
    flush,
    dispose(opts?: { flush?: boolean }) {
      if (opts?.flush === false) cancel();
      else flush();
      entries = undefined;
    },
    get size() {
      return history().size;
    },
    keys: () => [...history().keys()],
  };
}
