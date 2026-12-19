import { mainWindow } from '@workspace/ui/window';
// @state context-basket | Browser partition and client | local edit or storage event | reload valid references in order | remove on clear or handoff and evict oldest first | Local selection
// @state-input browser-preferences | Detached windows share the saved selection
// Selections can contain private text. Keep them local and resolve
// references only when handing them to an agent.
import { create } from 'zustand';
import { APP_SLUG, storage } from '@workspace/client-core/brand';
import { scopedKey } from '@workspace/client-core/clientScope';
import { refKey, toObjectRef, type ObjectRef } from '@workspace/ui/objects';
import { restoreRecord } from '@workspace/ui/persistentState';

export interface BasketItem {
  ref: ObjectRef;
  /** When it was added (ms; each item's after the one before it). */
  at: number;
}

/** The most items the basket holds. */
export const MAX_ITEMS = 100;
/** The most characters of selected text the basket holds together. */
export const MAX_TEXT = 256 * 1024;

/** The browser storage's key (brand.ts adds the slug, the client's scope
 * its own). */
const KEY = 'basket';

const textOf = (r: ObjectRef): number => (r.kind === 'textSelection' ? r.text.length : 0);

/** Items within the bounds: the newest MAX_ITEMS, then the newest whose
 * selections' text fits MAX_TEXT together. */
function bounded(items: readonly BasketItem[]): BasketItem[] {
  const out = items.slice(-MAX_ITEMS);
  let chars = out.reduce((n, i) => n + textOf(i.ref), 0);
  while (out.length && chars > MAX_TEXT) chars -= textOf(out.shift()!.ref);
  return out;
}

/** The items kept in this browser: valid references only, once each. */
function read(): BasketItem[] {
  const { v, items } = restoreRecord(storage.read(scopedKey(KEY)));
  if (v !== 1 || !Array.isArray(items)) return [];
  const seen = new Set<string>();
  const out: BasketItem[] = [];
  for (const item of items) {
    const { ref: raw, at } = restoreRecord(item);
    const ref = toObjectRef(raw);
    if (!ref || typeof at !== 'number' || !Number.isSafeInteger(at)) continue;
    const key = refKey(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ref, at });
  }
  return bounded(out);
}

interface BasketState {
  items: BasketItem[];
}

export const useBasket = create<BasketState>(() => ({ items: read() }));

const set = (items: BasketItem[]) => {
  storage.write(scopedKey(KEY), items.length ? { v: 1, items } : undefined);
  useBasket.setState({ items });
};

/** The references in the basket, in the order added. */
export const basketRefs = (): ObjectRef[] => useBasket.getState().items.map((i) => i.ref);

/** Whether the basket holds the object. */
export function inBasket(ref: ObjectRef): boolean {
  const k = refKey(ref);
  return useBasket.getState().items.some((i) => refKey(i.ref) === k);
}

/** What adding refs did: how many went in, how many were there already,
 * and how many older ones left to keep the bounds. */
export interface AddResult {
  added: number;
  already: number;
  dropped: number;
}

/** Adds references after those there, each once. */
export function addToBasket(refs: readonly ObjectRef[]): AddResult {
  const items = [...useBasket.getState().items];
  const keys = new Set(items.map((i) => refKey(i.ref)));
  // Each item's own time, after the last one's, so an Undo puts items
  // back in their order.
  let at = Math.max(Date.now(), ...items.map((i) => i.at + 1));
  let added = 0;
  let already = 0;
  for (const ref of refs) {
    const k = refKey(ref);
    if (keys.has(k)) {
      already++;
      continue;
    }
    keys.add(k);
    items.push({ ref, at: at++ });
    added++;
  }
  if (!added) return { added, already, dropped: 0 };
  const next = bounded(items);
  set(next);
  return { added, already, dropped: items.length - next.length };
}

/** Takes references out; resolves to the items taken, for an Undo. */
export function removeFromBasket(refs: readonly ObjectRef[]): BasketItem[] {
  const keys = new Set(refs.map(refKey));
  const items = useBasket.getState().items;
  const gone = items.filter((i) => keys.has(refKey(i.ref)));
  if (gone.length) set(items.filter((i) => !keys.has(refKey(i.ref))));
  return gone;
}

/** Empties the basket; answers what it held, for an Undo. */
export function clearBasket(): BasketItem[] {
  const items = useBasket.getState().items;
  if (items.length) set([]);
  return items;
}

/** Puts items taken out back where they were, by when they were added
 * (an Undo), beside what was added since. */
export function restoreToBasket(items: readonly BasketItem[]) {
  const now = useBasket.getState().items;
  const keys = new Set(now.map((i) => refKey(i.ref)));
  const merged = [...now, ...items.filter((i) => !keys.has(refKey(i.ref)))].sort((a, b) => a.at - b.at);
  set(bounded(merged));
}

/** Follows what another window of this browser writes. */
export function followOtherWindows(): () => void {
  if (typeof mainWindow() === 'undefined') return () => {};
  const name = `${APP_SLUG}.${scopedKey(KEY)}`;
  const onStorage = (e: StorageEvent) => {
    if (e.key === name || e.key === null) useBasket.setState({ items: read() });
  };
  mainWindow().addEventListener('storage', onStorage);
  return () => mainWindow().removeEventListener('storage', onStorage);
}

/** Reads the basket again from the browser's storage (tests). */
export function reloadBasket() {
  useBasket.setState({ items: read() });
}
