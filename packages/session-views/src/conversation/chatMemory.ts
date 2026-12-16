import { LRUCache } from 'lru-cache';
import type { ChatSource } from '@workspace/conversation/source';

// A stable chat ID survives a remount. An anonymous source retains its
// entries only while the source itself is reachable.
export function chatMemory<T extends object>(max: number, create: () => T) {
  const named = new LRUCache<string, T>({ max });
  let anonymous = new WeakMap<ChatSource, T>();
  return {
    get(source: ChatSource): T {
      if (source.id) {
        let value = named.get(source.id);
        if (!value) named.set(source.id, (value = create()));
        return value;
      }
      let value = anonymous.get(source);
      if (!value) anonymous.set(source, (value = create()));
      return value;
    },
    clear() {
      named.clear();
      anonymous = new WeakMap();
    },
  };
}
