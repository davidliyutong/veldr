// What the user opened in a conversation (a tool call, a thought, a
// subagent, a long prompt's rest, a notice's details), kept per chat by the
// item's id: an item drawn again (it left the list's window and came back,
// the pane was shown again or moved) opens as the user left it. In the
// page's memory only, bounded: the MAX_CHATS chats used last, MAX_ITEMS
// opened items each.
import { createContext, useCallback, useContext, useState } from 'react';
import { chatMemory } from '../chatMemory';
import type { ChatSource } from '@workspace/conversation/source';

/** The chats whose opened items are kept, the least recently used going first. */
export const MAX_CHATS = 100;
/** The opened items kept per chat, the earliest opened going first. */
export const MAX_ITEMS = 500;

export interface OpenItems {
  has(key: string): boolean;
  set(key: string, open: boolean): void;
}

const opened = chatMemory(MAX_CHATS, () => new Set<string>());

/** The opened items of a source's conversation. */
export function openItemsOf(source: ChatSource): OpenItems {
  const items = opened.get(source);
  return {
    has: (key) => items.has(key),
    set(key, open) {
      items.delete(key);
      if (!open) return;
      items.add(key);
      while (items.size > MAX_ITEMS) items.delete(items.values().next().value!);
    },
  };
}

/** Forgets every chat's opened items (tests). */
export function clearOpenItems(): void {
  opened.clear();
}

export const OpenItemsContext = createContext<OpenItems | undefined>(undefined);

/** `useState(false)` for whether an item (or a part of it, `key`) is open,
 * kept with its conversation's opened items. */
export function useItemOpen(key: string): [boolean, (open: boolean | ((prev: boolean) => boolean)) => void] {
  const items = useContext(OpenItemsContext);
  const [open, setOpen] = useState(() => items?.has(key) ?? false);
  const set = useCallback(
    (v: boolean | ((prev: boolean) => boolean)) =>
      setOpen((prev) => {
        const next = typeof v === 'function' ? v(prev) : v;
        // Idempotent: an updater called twice keeps the same.
        items?.set(key, next);
        return next;
      }),
    [items, key],
  );
  return [open, set];
}
