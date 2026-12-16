import type { StorageLike } from '../../lib/viewScroll';

export function memoryStorage(opts?: { maxBytes?: number; failGet?: boolean; failAllWrites?: boolean }): StorageLike & {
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
