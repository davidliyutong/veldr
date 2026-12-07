// Per-session reading position memory for chats (in-memory LRU mirrored to
// sessionStorage). Survives tab switches, LRU pane eviction and page reloads
// within the current session, and clears automatically when the session ends.
import { APP_SLUG } from '../brand';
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

const STORAGE_KEY = `${APP_SLUG}.chatScroll`;
const PERSIST_DEBOUNCE_MS = 250;

const savedScrolls = new Map<string, SavedScrollState>();
let loaded = false;
let persistTimer: ReturnType<typeof setTimeout> | undefined;

function readSessionStorage(): void {
  if (loaded) return;
  loaded = true;
  try {
    if (typeof sessionStorage === 'undefined') return;
    const raw = sessionStorage.getItem(STORAGE_KEY);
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
    // sessionStorage unavailable or malformed; stay in-memory only.
  }
}

function flushSessionStorage(): void {
  if (persistTimer !== undefined) {
    clearTimeout(persistTimer);
    persistTimer = undefined;
  }
  try {
    if (typeof sessionStorage === 'undefined') return;
    if (savedScrolls.size === 0) {
      sessionStorage.removeItem(STORAGE_KEY);
      return;
    }
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify([...savedScrolls.entries()]));
  } catch {
    // Quota exceeded or storage unavailable.
  }
}

function schedulePersist(immediate = false): void {
  if (immediate) {
    flushSessionStorage();
    return;
  }
  if (persistTimer !== undefined) return;
  persistTimer = setTimeout(flushSessionStorage, PERSIST_DEBOUNCE_MS);
}

/** Non-mutating read of a chat's saved reading state (used by ChatSourceImpl
 * to pick tail vs around window on cold attach). */
export function peekSavedScroll(id: string | undefined): SavedScrollState | undefined {
  if (!id) return undefined;
  readSessionStorage();
  return savedScrolls.get(id);
}

/** Reads and refreshes LRU position of a chat's saved reading state. */
export function getSavedScroll(id: string | undefined): SavedScrollState | undefined {
  if (!id) return undefined;
  readSessionStorage();
  const s = savedScrolls.get(id);
  if (!s) return undefined;
  savedScrolls.delete(id);
  savedScrolls.set(id, s);
  return s;
}

/** Records a chat's reading state in memory and schedules sessionStorage sync. */
export function setSavedScroll(id: string | undefined, state: SavedScrollState, immediate = false): void {
  if (!id) return;
  readSessionStorage();
  savedScrolls.delete(id);
  savedScrolls.set(id, state);
  if (savedScrolls.size > MAX_SAVED_SCROLLS) savedScrolls.delete(savedScrolls.keys().next().value!);
  schedulePersist(immediate);
}

/** Drops a chat's saved reading state (e.g. after rewind / reset). */
export function deleteSavedScroll(id: string | undefined): void {
  if (!id) return;
  readSessionStorage();
  if (!savedScrolls.delete(id)) return;
  schedulePersist(true);
}

// The reading positions of a scope's chats and transcripts (keyed by their
// sources' ids, in the client's scope) go with it.
onForgetClientScope((scope) => {
  readSessionStorage();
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
  try {
    if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // ignore
  }
}
