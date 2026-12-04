// Copy-on-write batch state, item indexing, streaming live overlay, and subagent work tracking.
import { toolItemId, withAt } from './decode';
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

/** A copy of an index with the entries below n, for a list of n items. */
export function indexFor(byId: Record<string, number>, n: number): Record<string, number> {
  const out: Record<string, number> = Object.create(null);
  for (const id of Object.keys(byId)) {
    const i = byId[id];
    if (typeof i === 'number' && i < n) out[id] = i;
  }
  return out;
}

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

/** Maps each Conversation snapshot to the earliest stored seq associated with
 * each rendered item id (side table so Item/Conversation shapes stay unchanged). */
export const itemSeqs = new WeakMap<Conversation, ReadonlyMap<string, number>>();
export const EMPTY_SEQS: ReadonlyMap<string, number> = new Map();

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
  /** Base conversation before this batch (source of copy-on-write itemSeqs). */
  base: Conversation;
  c: Conversation;
  /** c.items is the work's own copy. */
  own: boolean;
  /** c.live is the work's own copy. */
  ownLive: boolean;
  changed: boolean;
  /** Stored seq of the event currently being stepped, undefined for live/synthetic events. */
  curSeq?: number;
  /** Copy-on-write map of item id -> first stored seq. */
  seqs?: Map<string, number>;
  /** The works of subagents' conversations this batch changed, by the
   * tool call that runs each: put into their calls once the batch is
   * taken (flush). */
  subs?: Map<string, Work>;
}

export const work = (state: Conversation): Work => ({ base: state, c: { ...state }, own: false, ownLive: false, changed: false });

export function noteSeq(w: Work, id: string) {
  if (w.curSeq === undefined) return;
  const existing = w.seqs ? w.seqs.get(id) : itemSeqs.get(w.base)?.get(id);
  if (existing !== undefined) return;
  (w.seqs ??= new Map(itemSeqs.get(w.base))).set(id, w.curSeq);
}

export function items(w: Work): Item[] {
  if (!w.own) {
    w.c.items = w.c.items.slice();
    w.own = true;
  }
  w.changed = true;
  return w.c.items;
}

export function put(w: Work, i: number, item: Item) {
  items(w)[i] = item;
  noteSeq(w, item.id);
}

export function add(w: Work, item: Item) {
  const c = w.c;
  const n = c.items.length;
  items(w).push(item);
  if (served.get(c.byId) !== n) c.byId = indexFor(c.byId, n);
  c.byId[item.id] = n;
  served.set(c.byId, n + 1);
  noteSeq(w, item.id);
}

/** Puts an item of another id at index i. */
export function replaceAt(w: Work, i: number, item: Item) {
  put(w, i, item);
  const c = w.c;
  const n = c.items.length;
  if (served.get(c.byId) !== n) c.byId = indexFor(c.byId, n);
  c.byId[item.id] = i;
  served.set(c.byId, n);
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
      replaceAt(w, i, noticeItem(w, ev, method, ev.params));
      placed = true;
    } else if (it.kind === 'message' || it.kind === 'thought') put(w, i, settledItem(it));
  }
  return placed;
}

/** Whether a conversation, or a subagent's in it, has items that took live
 * increments. */
export function hasLive(c: Conversation): boolean {
  if (c.live && Object.keys(c.live).length) return true;
  return c.items.some((it) => it.kind === 'tool' && !!it.sub && hasLive(it.sub));
}

/** The conversation with what arrived live kept as it is: no item waits
 * for a stored state any more (its subagents' neither), which a turn that
 * ended without one leaves (cancelled while it streamed). */
function settleLive(c: Conversation): Conversation {
  if (!hasLive(c)) return c;
  const live = c.live ?? {};
  let list: Item[] | undefined;
  for (let k = 0; k < c.items.length; k++) {
    const it = c.items[k];
    let next = it;
    if (Object.hasOwn(live, it.id) && (next.kind === 'message' || next.kind === 'thought')) next = settledItem(next);
    if (next.kind === 'tool' && next.sub && hasLive(next.sub)) next = { ...next, sub: settleLive(next.sub) };
    if (next !== it) (list ??= c.items.slice())[k] = next;
  }
  const out: Conversation = { ...c };
  // The same ids at the same places: the index holds.
  if (list) out.items = list;
  delete out.live;
  return out;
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

/** Settles what arrived live (settleLive) in the work. */
export function settle(w: Work) {
  if (!hasLive(w.c)) return;
  flush(w);
  const itemsList = w.c.items;
  w.c = settleLive(w.c);
  if (w.c.items !== itemsList) w.own = true;
  w.ownLive = false;
  w.changed = true;
}

/** The conversation without what only arrived live: an item with no stored
 * state goes, one with a stored state goes back to it (its subagent's
 * conversation without what arrived live there). */
export function withoutLive(c: Conversation): Conversation {
  if (!hasLive(c)) return c;
  const live = c.live ?? {};
  const list: Item[] = [];
  let turnStart = c.turnStart;
  let head = c.head;
  for (let k = 0; k < c.items.length; k++) {
    let it = c.items[k];
    if (Object.hasOwn(live, it.id)) {
      const base = live[it.id];
      if (base === null) {
        if (c.turnStart !== undefined && k < c.turnStart) turnStart = (turnStart ?? 0) - 1;
        if (c.head !== undefined && k < c.head) head = (head ?? 0) - 1;
        continue;
      }
      it = it.kind === 'tool' && base.kind === 'tool' && it.sub ? { ...base, sub: it.sub } : base;
    }
    if (it.kind === 'tool' && it.sub && hasLive(it.sub)) it = { ...it, sub: withoutLive(it.sub) };
    list.push(it);
  }
  const out: Conversation = { ...c, items: list, byId: indexOfList(list) };
  delete out.live;
  if (turnStart !== undefined) out.turnStart = turnStart;
  if (head !== undefined) out.head = head;
  if (out.plan !== undefined && indexOf(out, out.plan) === undefined) delete out.plan;
  return out;
}
