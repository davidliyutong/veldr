// The context basket (docs/features/07-agent-native-workflow.md): objects
// collected from any panel, to be handed to an agent together or acted on
// in bulk. It holds references (objects.ts), never the objects: what they
// give an agent is read when they are handed (context.ts).
//
// It is this browser's, in its storage, in the client's scope
// (lib/clientScope.ts), shared by its windows (a detached tab's window adds
// to the basket the main window's panel shows) through the storage event,
// and outlives a reload; never the hub's, which keeps what other clients,
// devices and users need: a basket is one person's pending gesture at one
// screen, and a selection it holds may be a secret. Bounded: MAX_ITEMS
// references, the oldest leaving first, and MAX_TEXT characters of selected
// text together.
import { create } from 'zustand';
import { APP_SLUG, storage } from '../../brand';
import { scopedKey } from '../../lib/clientScope';
import { refKey, toObjectRef, type ObjectRef } from '../../objects';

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
  const raw = storage.get(scopedKey(KEY));
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    const list = (parsed as { v?: unknown; items?: unknown })?.items;
    if ((parsed as { v?: unknown })?.v !== 1 || !Array.isArray(list)) return [];
    const seen = new Set<string>();
    const out: BasketItem[] = [];
    for (const x of list) {
      const ref = toObjectRef((x as { ref?: unknown })?.ref);
      const at = (x as { at?: unknown })?.at;
      if (!ref || typeof at !== 'number' || seen.has(refKey(ref))) continue;
      seen.add(refKey(ref));
      out.push({ ref, at });
    }
    return bounded(out);
  } catch {
    return [];
  }
}

function write(items: readonly BasketItem[]) {
  if (!items.length) storage.remove(scopedKey(KEY));
  else storage.set(scopedKey(KEY), JSON.stringify({ v: 1, items }));
}

interface BasketState {
  items: BasketItem[];
}

export const useBasket = create<BasketState>(() => ({ items: read() }));

const set = (items: BasketItem[]) => {
  useBasket.setState({ items });
  write(items);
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
  if (typeof window === 'undefined') return () => {};
  const name = `${APP_SLUG}.${scopedKey(KEY)}`;
  const onStorage = (e: StorageEvent) => {
    if (e.key === name || e.key === null) useBasket.setState({ items: read() });
  };
  window.addEventListener('storage', onStorage);
  return () => window.removeEventListener('storage', onStorage);
}

/** Reads the basket again from the browser's storage (tests). */
export function reloadBasket() {
  useBasket.setState({ items: read() });
}
