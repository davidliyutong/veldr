import { mainWindow } from '@workspace/ui/window';
// @state context-basket | Browser partition and client | local edit or storage event | reload valid references in order | remove on clear or handoff and evict oldest first | Local selection
// @state-input browser-preferences | Detached windows share the saved selection
// Selections can contain private text. Keep them local and resolve
// references only when handing them to an agent.
import { basketExtension } from './extension';
import { bounded, type BasketRow, type Edit, type Delta } from '../shared/contract.ts';
export { MAX_TEXT, MAX_ITEMS } from '../shared/contract.ts';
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

/** The browser storage's key (brand.ts adds the slug, the client's scope
 * its own). */
const KEY = 'basket';

const textOf = (r: ObjectRef): number => (r.kind === 'textSelection' ? r.text.length : 0);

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
  return bounded(out, (i) => textOf(i.ref));
}

interface BasketState {
  items: BasketItem[];
}

export const useBasket = create<BasketState>(() => ({ items: read() }));

let revision = 0;
let synced: Awaited<ReturnType<typeof basketExtension.connect>> | undefined;
let tail = Promise.resolve();
const row = ({ ref, at }: BasketItem): BasketRow => ({ key: refKey(ref), at, chars: textOf(ref) });

/** Edits are ordered, but a storage event or a workspace switch invalidates
 * the outstanding result. Preserve the object identity of surviving items
 * for handoffs that are still waiting for a recipient. */
function apply(change: Edit | ((items: BasketItem[]) => Edit), input: readonly BasketItem[] = []) {
  const key = scopedKey(KEY);
  const { signal } = basketExtension;
  const task = tail.then(async () => {
    signal.throwIfAborted();
    const peer = await basketExtension.connect();
    signal.throwIfAborted();
    const items = useBasket.getState().items;
    const edit = typeof change === 'function' ? change(items) : change;
    if (key !== scopedKey(KEY)) throw Error('basket scope changed');
    if (synced !== peer) peer.notify({ revision, rows: items.map(row) });
    synced = undefined;
    const { value: delta } = await peer.call('edit', { revision, edit });
    signal.throwIfAborted();
    if (key !== scopedKey(KEY) || items !== useBasket.getState().items) throw Error('basket changed');
    synced = peer;
    revision++;
    const gone = delta.removed.map((index) => items[index]);
    if (gone.length || delta.inserted.length) {
      const remove = new Set(gone);
      const next = items.filter((item) => !remove.has(item));
      for (const { index, at } of delta.inserted) next.push({ ref: input[index].ref, at });
      if (edit.kind === 'restore') next.sort((a, b) => a.at - b.at);
      storage.write(key, next.length ? { v: 1, items: next } : undefined);
      useBasket.setState({ items: next });
    }
    return { gone, delta };
  });
  tail = task.then(
    () => {},
    () => {},
  );
  return task;
}

/** The references in the basket, in the order added. */
export const basketRefs = (): ObjectRef[] => useBasket.getState().items.map((i) => i.ref);

/** Whether the basket holds the object. */
export function inBasket(ref: ObjectRef): boolean {
  const k = refKey(ref);
  return useBasket.getState().items.some((i) => refKey(i.ref) === k);
}

/** What adding refs did: how many went in, how many were there already,
 * and how many older ones left to keep the bounds. */
export type AddResult = Pick<Delta, 'added' | 'already' | 'dropped'>;

export async function addToBasket(refs: readonly ObjectRef[]): Promise<AddResult> {
  const items = refs.map((ref) => ({ ref, at: 0 }));
  const {
    delta: { added, already, dropped },
  } = await apply({ kind: 'add', rows: items.map(row) }, items);
  return { added, already, dropped };
}

export async function removeFromBasket(refs: readonly ObjectRef[]): Promise<BasketItem[]> {
  return (await apply({ kind: 'remove', keys: refs.map(refKey) })).gone;
}

// Compare identities at the head of the queue. A later addition of the
// same path belongs to the next handoff, even if its edit is still pending.
export async function removeHandedRefs(refs: readonly ObjectRef[]) {
  const handed = new Set(refs);
  return (await apply((items) => ({ kind: 'remove', keys: items.filter(({ ref }) => handed.has(ref)).map(({ ref }) => refKey(ref)) })))
    .gone;
}

export async function clearBasket(): Promise<BasketItem[]> {
  return (await apply({ kind: 'clear' })).gone;
}

export async function restoreToBasket(items: readonly BasketItem[]) {
  await apply({ kind: 'restore', rows: items.map(row) }, items);
}

/** Follows what another window of this browser writes. */
export function followOtherWindows(): () => void {
  if (typeof mainWindow() === 'undefined') return () => {};
  const name = `${APP_SLUG}.${scopedKey(KEY)}`;
  const onStorage = (e: StorageEvent) => {
    if (e.key === name || e.key === null) reloadBasket();
  };
  mainWindow().addEventListener('storage', onStorage);
  return () => mainWindow().removeEventListener('storage', onStorage);
}

/** A different writer supersedes any outstanding mirror. */
export function reloadBasket() {
  synced = undefined;
  useBasket.setState({ items: read() });
}
