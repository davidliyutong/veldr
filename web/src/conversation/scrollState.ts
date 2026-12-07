// Reading position memory for chats (an in-memory LRU mirrored to the
// browser's storage). Survives tab switches, LRU pane eviction, page reloads,
// restarts and a phone that put the app away; bounded to the
// MAX_SAVED_SCROLLS chats read last, and forgotten with the client's scope.
import { storage } from '../brand';
import { inClientScope, onForgetClientScope } from '../lib/clientScope';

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
const PERSIST_DEBOUNCE_MS = 250;

const savedScrolls = new Map<string, SavedScrollState>();
let loaded = false;
let persistTimer: ReturnType<typeof setTimeout> | undefined;

function readStored(): void {
  if (loaded) return;
  loaded = true;
  try {
    const raw = storage.get(STORAGE_KEY);
    if (!raw) return;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return;
    for (const entry of parsed.slice(-MAX_SAVED_SCROLLS)) {
      if (!Array.isArray(entry) || entry.length !== 2) continue;
      const [id, v] = entry;
      if (typeof id !== 'string' || !id || typeof v !== 'object' || v === null) continue;
      const o = v as Record<string, unknown>;
      if (typeof o.atEnd !== 'boolean' || typeof o.scrollTop !== 'number' || typeof o.limit !== 'number') continue;
      const st: SavedScrollState = {
        atEnd: o.atEnd,
        scrollTop: Number.isFinite(o.scrollTop) ? o.scrollTop : 0,
        limit: Number.isFinite(o.limit) && o.limit > 0 ? o.limit : 300,
      };
      if (typeof o.anchorItemId === 'string' && o.anchorItemId) st.anchorItemId = o.anchorItemId;
      if (typeof o.anchorOffset === 'number' && Number.isFinite(o.anchorOffset)) st.anchorOffset = o.anchorOffset;
      if (typeof o.anchorSeq === 'number' && Number.isSafeInteger(o.anchorSeq) && o.anchorSeq > 0) st.anchorSeq = o.anchorSeq;
      savedScrolls.set(id, st);
    }
  } catch {
    // Storage unavailable or malformed; stay in-memory only.
  }
}

function flushStored(): void {
  if (persistTimer !== undefined) {
    clearTimeout(persistTimer);
    persistTimer = undefined;
  }
  if (savedScrolls.size === 0) storage.remove(STORAGE_KEY);
  else storage.set(STORAGE_KEY, JSON.stringify([...savedScrolls.entries()]));
}

function schedulePersist(immediate = false): void {
  if (immediate) {
    flushStored();
    return;
  }
  if (persistTimer !== undefined) return;
  persistTimer = setTimeout(flushStored, PERSIST_DEBOUNCE_MS);
}

/** Non-mutating read of a chat's saved reading state (used by ChatSourceImpl
 * to pick tail vs around window on cold attach). */
export function peekSavedScroll(id: string | undefined): SavedScrollState | undefined {
  if (!id) return undefined;
  readStored();
  return savedScrolls.get(id);
}

/** Reads and refreshes LRU position of a chat's saved reading state. */
export function getSavedScroll(id: string | undefined): SavedScrollState | undefined {
  if (!id) return undefined;
  readStored();
  const s = savedScrolls.get(id);
  if (!s) return undefined;
  savedScrolls.delete(id);
  savedScrolls.set(id, s);
  return s;
}

/** Records a chat's reading state in memory and schedules its write to the
 * browser's storage. */
export function setSavedScroll(id: string | undefined, state: SavedScrollState, immediate = false): void {
  if (!id) return;
  readStored();
  savedScrolls.delete(id);
  savedScrolls.set(id, state);
  if (savedScrolls.size > MAX_SAVED_SCROLLS) savedScrolls.delete(savedScrolls.keys().next().value!);
  schedulePersist(immediate);
}

/** Drops a chat's saved reading state (e.g. after rewind / reset). */
export function deleteSavedScroll(id: string | undefined): void {
  if (!id) return;
  readStored();
  if (!savedScrolls.delete(id)) return;
  schedulePersist(true);
}

// The reading positions of a scope's chats and transcripts (keyed by their
// sources' ids, in the client's scope) go with it.
onForgetClientScope((scope) => {
  readStored();
  let changed = false;
  for (const id of [...savedScrolls.keys()]) if (inClientScope(id, scope)) changed = savedScrolls.delete(id) || changed;
  if (changed) schedulePersist(true);
});

/** Clears all saved reading states (tests). */
export function clearSavedScrolls(): void {
  if (persistTimer !== undefined) {
    clearTimeout(persistTimer);
    persistTimer = undefined;
  }
  savedScrolls.clear();
  loaded = false;
  storage.remove(STORAGE_KEY);
}
