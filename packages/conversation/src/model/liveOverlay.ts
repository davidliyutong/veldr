// Copy-on-write batch state, item indexing, streaming live overlay, and subagent work tracking.
import { toolItemId, withAt } from './decode';
import { DIRTY_ALL, itemDirtyMask } from './meta';
import {
  emptyConversation,
  type ChatEvent,
  type Conversation,
  type Item,
  type MessageItem,
  type NoticeItem,
  type ThoughtItem,
} from './types';

/** The length of the list an index (byId) serves. Its entries below that
 * length are a state's; a state of a shorter list that adds an item copies
 * the index rather than write into one a longer list uses (a state reduced
 * a second time). */
export const served = new WeakMap<object, number>();

/** A new index of a list. */
export function indexOfList(items: readonly Item[]): Record<string, number> {
  const byId: Record<string, number> = Object.create(null);
  for (let i = 0; i < items.length; i++) byId[items[i].id] = i;
  served.set(byId, items.length);
  return byId;
}

export function indexOf(c: Conversation, id: string): number | undefined {
  const i = Object.hasOwn(c.byId, id) ? c.byId[id] : undefined;
  return typeof i === 'number' && i < c.items.length && c.items[i]?.id === id ? i : undefined;
}

// Keep the journal anchor on each immutable item. A symbol excluded from
// enumeration keeps the public shape and JSON unchanged. Never stamp an
// object that another snapshot (or the live overlay) might already share.
const journalSeq = Symbol('journalSeq');

export function storedSeq(item: Item & { [journalSeq]?: number }): number | undefined {
  return item[journalSeq];
}

export function withSeq<T extends Item>(item: T, seq: number | undefined): T {
  if (seq === undefined || storedSeq(item) === seq) return item;
  return Object.defineProperty({ ...item }, journalSeq, { value: seq });
}

/** id, or id with a suffix when an item has it already. */
export function fresh(c: Conversation, id: string): string {
  let out = id;
  for (let k = 2; indexOf(c, out) !== undefined; k++) out = `${id}~${k}`;
  return out;
}

/** A state while it takes events: a copy of its members whose list is
 * copied at its first change, so that a batch of events copies it once and
 * each event costs only what it changes. */
export interface Work {
  c: Conversation;
  /** Only appends can extend the index borrowed from the input snapshot. */
  readonly borrowed: Conversation['byId'];
  /** c.items is the work's own copy. */
  own: boolean;
  /** c.live is the work's own copy. */
  ownLive: boolean;
  changed: boolean;
  /** Stored seq of the event currently being stepped, undefined for live/synthetic events. */
  curSeq?: number;
  /** Initial items array for delta tracking (cleared on reset). */
  fromItems?: readonly Item[];
  /** Lowest item index added or replaced in this batch (relative to `fromItems`). */
  firstChanged: number;
  /** Bitmask of structural derivation buckets invalidated in this batch. */
  dirty: number;
  /** The works of subagents' conversations this batch changed, by the
   * tool call that runs each: put into their calls once the batch is
   * taken (flush). */
  subs?: Map<string, Work>;
}

export const work = (state: Conversation): Work => ({
  c: { ...state },
  borrowed: state.byId,
  own: false,
  ownLive: false,
  changed: false,
  fromItems: state.items,
  firstChanged: Infinity,
  dirty: 0,
});

export function items(w: Work): Item[] {
  if (!w.own) {
    w.c.items = w.c.items.slice();
    w.own = true;
  }
  w.changed = true;
  return w.c.items;
}

export function put(w: Work, i: number, item: Item) {
  const c = w.c;
  const prev = c.items[i];
  if (prev.id !== item.id) {
    // A notice can take a live item's place. Never rewrite the index of
    // the shared prefix, even if this branch has the same length.
    if (c.byId === w.borrowed) c.byId = indexOfList(c.items);
    delete c.byId[prev.id];
    c.byId[item.id] = i;
  }
  const first = prev.id === item.id ? storedSeq(prev) : undefined;
  items(w)[i] = withSeq(item, first ?? w.curSeq);
  if (i < w.firstChanged) w.firstChanged = i;
  w.dirty |= itemDirtyMask(prev, item);
}

export function add(w: Work, item: Item) {
  const c = w.c;
  const n = c.items.length;
  if (served.get(c.byId) !== n) c.byId = indexOfList(c.items);
  items(w).push(withSeq(item, w.curSeq));
  c.byId[item.id] = n;
  served.set(c.byId, n + 1);
  if (n < w.firstChanged) w.firstChanged = n;
  w.dirty |= itemDirtyMask(undefined, item);
}

export function unknown(w: Work) {
  w.c.unknown += 1;
  w.changed = true;
}

export function liveMap(w: Work): Record<string, Item | null> {
  if (!w.ownLive) {
    w.c.live = Object.assign(Object.create(null), w.c.live) as Record<string, Item | null>;
    w.ownLive = true;
  }
  w.changed = true;
  return w.c.live!;
}

export const hasBase = (c: Conversation, id: string) => !!c.live && Object.hasOwn(c.live, id);

/** Keeps an item's stored state (none: undefined) before its first live
 * increment. */
export function remember(w: Work, id: string, stored: Item | undefined) {
  if (!hasBase(w.c, id)) liveMap(w)[id] = stored ?? null;
}

export function forget(w: Work, id: string) {
  if (hasBase(w.c, id)) delete liveMap(w)[id];
}

/** An item without its live mark. */
export function settledItem<T extends MessageItem | ThoughtItem>(it: T): T {
  if (!it.live) return it;
  const out = { ...it };
  delete out.live;
  return out;
}

export function noticeItem(w: Work, ev: ChatEvent, method: string, params: unknown): NoticeItem {
  const item: NoticeItem = { kind: 'notice', id: fresh(w.c, `notice:${ev.seq ?? w.c.items.length}`), method };
  return withAt(params === undefined ? item : { ...item, params }, ev.at);
}

/** A stored notice under an item (the host left the item's stored state
 * out: skipped) is that item's stored state: what arrived live for the
 * item goes. An item that only arrived live gives its place to the notice
 * (a subagent's call keeps its place, its conversation and what arrived
 * for it); one with a stored state goes back to it, the notice after it.
 * It reports whether the notice took an item's place. */
export function noticeForItem(w: Work, ev: ChatEvent, key: string, method: string): boolean {
  let placed = false;
  for (const id of [`message:agent:item:${key}`, `thought:agent:item:${key}`, `message:user:item:${key}`, toolItemId(key)]) {
    const i = indexOf(w.c, id);
    if (i === undefined || !hasBase(w.c, id)) continue;
    const it = w.c.items[i];
    const base = w.c.live![id];
    forget(w, id);
    if (base !== null) put(w, i, it.kind === 'tool' && base.kind === 'tool' && it.sub ? { ...base, sub: it.sub } : base);
    else if (!placed && !(it.kind === 'tool' && it.sub)) {
      put(w, i, noticeItem(w, ev, method, ev.params));
      placed = true;
    } else if (it.kind === 'message' || it.kind === 'thought') put(w, i, settledItem(it));
  }
  return placed;
}

/** Whether a conversation has the tool call's item (id: toolItemId), or a
 * subagent's in it does. */
function runs(c: Conversation, id: string): boolean {
  if (indexOf(c, id) !== undefined) return true;
  return c.items.some((it) => it.kind === 'tool' && !!it.sub && runs(it.sub, id));
}

/** The work of the subagent's conversation that a tool call runs (call:
 * the call's item id, toolItemId). */
export function subWork(w: Work, call: string): Work | undefined {
  const cached = w.subs?.get(call);
  if (cached) return cached;
  const c = w.c;
  let i = indexOf(c, call);
  if (i === undefined) {
    // A call of a subagent's own (deeper): its subagent's work takes it.
    for (const it of c.items) {
      if (it.kind !== 'tool' || !(it.sub || w.subs?.has(it.id))) continue;
      const sw = w.subs?.get(it.id);
      if (sw ? runs(sw.c, call) : runs(it.sub!, call)) return subWork(w, it.id);
    }
    // A call not seen yet: its item, to put the subagent's under.
    add(w, { kind: 'tool', id: call, title: '', toolKind: 'think', status: 'in_progress', content: [], locations: [] });
    i = c.items.length - 1;
  }
  const it = c.items[i];
  if (it.kind !== 'tool') return undefined;
  const sw = work(it.sub ?? emptyConversation());
  (w.subs ??= new Map()).set(call, sw);
  return sw;
}

/** Puts the subagents' conversations a batch changed into their calls. */
export function flush(w: Work) {
  if (!w.subs) return;
  for (const [call, sw] of w.subs) {
    flush(sw);
    if (!sw.changed) continue;
    const i = indexOf(w.c, call);
    const it = i === undefined ? undefined : w.c.items[i];
    if (i !== undefined && it?.kind === 'tool') put(w, i, { ...it, sub: sw.c });
  }
  delete w.subs;
}

/** Turn end keeps unfinished live output. Reattachment restores the last
 * stored state and drops live-only items. Publish subagent work first so
 * both operations see every increment from the current batch. */
export function finishLive(w: Work, mode: 'settle' | 'reattach') {
  flush(w);
  const prevItems = w.c.items;
  const next = resolveLive(w.c, mode);
  if (next === w.c) return;
  if (next.items !== prevItems) {
    w.own = true;
    if (mode === 'reattach' || next.items.length !== prevItems.length) {
      w.firstChanged = 0;
      w.dirty = DIRTY_ALL;
    } else {
      for (let k = 0; k < next.items.length; k++) {
        if (next.items[k] !== prevItems[k]) {
          if (k < w.firstChanged) w.firstChanged = k;
          w.dirty |= itemDirtyMask(prevItems[k], next.items[k]);
        }
      }
    }
  }
  w.c = next;
  w.ownLive = false;
  w.changed = true;
}

export function withoutLive(c: Conversation): Conversation {
  return resolveLive(c, 'reattach');
}

function resolveLive(c: Conversation, mode: 'settle' | 'reattach'): Conversation {
  const { live } = c;
  let list: Item[] | undefined;
  let turnStart = c.turnStart;
  let head = c.head;
  for (let k = 0; k < c.items.length; k++) {
    const original = c.items[k];
    let it = original;
    if (live && Object.hasOwn(live, it.id)) {
      const base = live[it.id];
      if (mode === 'settle') {
        if (it.kind === 'message' || it.kind === 'thought') it = settledItem(it);
      } else if (base === null) {
        list ??= c.items.slice(0, k);
        if (c.turnStart !== undefined && k < c.turnStart) turnStart = (turnStart ?? 0) - 1;
        if (c.head !== undefined && k < c.head) head = (head ?? 0) - 1;
        continue;
      } else {
        it = it.kind === 'tool' && base.kind === 'tool' && it.sub ? { ...base, sub: it.sub } : base;
      }
    }
    if (it.kind === 'tool' && it.sub) {
      const sub = resolveLive(it.sub, mode);
      if (sub !== it.sub) it = { ...it, sub };
    }
    if (it !== original) list ??= c.items.slice(0, k);
    list?.push(withSeq(it, storedSeq(original)));
  }
  if (!list && (!live || !Object.keys(live).length)) return c;
  const out: Conversation = { ...c, items: list ?? c.items };
  delete out.live;
  if (out.items.length !== c.items.length) {
    out.byId = indexOfList(out.items);
    if (turnStart !== undefined) out.turnStart = turnStart;
    if (head !== undefined) out.head = head;
    if (out.plan !== undefined && indexOf(out, out.plan) === undefined) delete out.plan;
  }
  return out;
}
