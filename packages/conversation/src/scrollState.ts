// @state chat-scroll | Client and conversation | hub removal | restore the last retained position | evict matching positions and persist | Local reading position
// @state-input client-scope | Forget only entries for the removed account and hub
// Reading position memory for chats (an in-memory LRU mirrored to the
// browser's storage). Survives tab switches, LRU pane eviction, page reloads,
// restarts and a phone that put the app away; bounded to the
// MAX_SAVED_SCROLLS chats read last, and forgotten with the client's scope.
// @state-input view-history | Restore retained chat positions and retire evicted ones
import { createViewHistory } from '@workspace/client-core/viewHistory';
import { storage } from '@workspace/client-core/brand';
import { inClientScope, onForgetClientScope } from '@workspace/client-core/clientScope';

/** Saved reading state of a chat across pane hiding, unmount/remount or reload. */
export interface SavedScrollState {
  atEnd: boolean;
  scrollTop: number;
  /** First visible `[data-item]` id near the viewport top (resilient to layout shifts). */
  anchorItemId?: string;
  /** Offset of that item's top relative to the scroll container's top. */
  anchorOffset?: number;
  /** Stored journal sequence number of the anchored item (drives local-first
   * bidirectional window loading when returning to a cold chat). */
  anchorSeq?: number;
  /** Expanded visible item limit (if user loaded earlier messages). */
  limit: number;
}

/** The most chats whose scroll/browsing state is kept by id. */
export const MAX_SAVED_SCROLLS = 200;

/** The browser storage's key (brand.ts adds the slug). */
const STORAGE_KEY = 'chatScroll';
const PERSIST_INTERVAL_MS = 250;

const savedScrolls = createViewHistory<SavedScrollState>(MAX_SAVED_SCROLLS, {
  schedule: 'throttle',
  delayMs: PERSIST_INTERVAL_MS,
  read() {
    const rows = storage.read(STORAGE_KEY);
    return Array.isArray(rows) ? rows.slice(-MAX_SAVED_SCROLLS) : [];
  },
  restore(value) {
    if (!value || typeof value !== 'object') return;
    const o = value as Record<string, unknown>;
    if (typeof o.atEnd !== 'boolean' || typeof o.scrollTop !== 'number' || typeof o.limit !== 'number') return;
    const st: SavedScrollState = {
      atEnd: o.atEnd,
      scrollTop: Number.isFinite(o.scrollTop) ? o.scrollTop : 0,
      limit: Number.isFinite(o.limit) && o.limit > 0 ? o.limit : 300,
    };
    if (typeof o.anchorItemId === 'string' && o.anchorItemId) st.anchorItemId = o.anchorItemId;
    if (typeof o.anchorOffset === 'number' && Number.isFinite(o.anchorOffset)) st.anchorOffset = o.anchorOffset;
    if (typeof o.anchorSeq === 'number' && Number.isSafeInteger(o.anchorSeq) && o.anchorSeq > 0) st.anchorSeq = o.anchorSeq;
    return st;
  },
  write: (entries) => storage.write(STORAGE_KEY, entries.length ? entries : undefined),
});

/** Cold attachment must not change the order of retained conversations. */
export function peekSavedScroll(id: string | undefined) {
  return id ? savedScrolls.peek(id) : undefined;
}

export function getSavedScroll(id: string | undefined) {
  return id ? savedScrolls.get(id) : undefined;
}

export function setSavedScroll(id: string | undefined, state: SavedScrollState, immediate = false): void {
  if (!id) return;
  savedScrolls.set(id, state);
  if (immediate) savedScrolls.flush();
}

export function deleteSavedScroll(id: string | undefined): void {
  if (!id || !savedScrolls.peek(id)) return;
  savedScrolls.delete(id);
  savedScrolls.flush();
}

onForgetClientScope((scope) => {
  const ids = savedScrolls.keys().filter((id) => inClientScope(id, scope));
  if (!ids.length) return;
  for (const id of ids) savedScrolls.delete(id);
  savedScrolls.flush();
});

export function clearSavedScrolls(): void {
  savedScrolls.clear();
  savedScrolls.dispose();
}
