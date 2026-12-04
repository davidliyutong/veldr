// Transcript/live page reconciliation (join/prepend/take) and conversation selectors/queries.
import { clientItem, concat, isObject, isUserMessage, MAX_LIST, mergeMeta, sameText } from './decode';
import { indexOf, itemSeqs, served } from './liveOverlay';
import { reduceAll } from './reducer';
import {
  emptyConversation,
  type Conversation,
  type Item,
  type MessageItem,
  type SourceEvent,
  type ThoughtItem,
  type ToolItem,
} from './types';

/** Whether the conversation has the user's message a page named clientId
 * (Command.clientId): the agent took it, or it waits in the queue. */
export function hasClientMessage(state: Conversation, clientId: string): boolean {
  return !!clientId && (indexOf(state, clientItem(clientId)) !== undefined || !!state.queued?.some((q) => q.clientId === clientId));
}

/** Returns the stored sequence number associated with item `id` in `state`, or
 * falls back to the nearest stored sibling's sequence number when the item only
 * arrived via live increments. */
export function itemSeq(state: Conversation, id: string): number | undefined {
  const map = itemSeqs.get(state);
  const direct = map?.get(id);
  if (direct !== undefined) return direct;
  const idx = indexOf(state, id);
  if (idx === undefined) return undefined;
  const it = state.items[idx];
  if (it?.kind === 'message' && typeof it.seq === 'number') return it.seq;
  if (map) {
    for (let d = 1; d < state.items.length; d++) {
      const prev = idx - d >= 0 ? map.get(state.items[idx - d].id) : undefined;
      if (prev !== undefined) return prev;
      const next = idx + d < state.items.length ? map.get(state.items[idx + d].id) : undefined;
      if (next !== undefined) return next;
    }
  }
  return state.last;
}

/** The item of an id. */
export function itemById(state: Conversation, id: string): Item | undefined {
  const i = indexOf(state, id);
  return i === undefined ? undefined : state.items[i];
}

/** An item of a later page merged into the same item of an earlier one. */
function merge(a: Item, b: Item): Item {
  if (a.kind === 'tool' && b.kind === 'tool') {
    // Members b does not have stay a's: b was made by updates.
    const out: ToolItem = { ...a, ...b, title: b.title || a.title };
    if (!b.content.length) out.content = a.content;
    if (!b.locations.length) out.locations = a.locations;
    if (a.meta && b.meta) out.meta = mergeMeta(a.meta, b.meta);
    else if (a.meta || b.meta) out.meta = { ...(a.meta ?? b.meta) };
    if (a.sub && b.sub) out.sub = join(a.sub, b.sub);
    else if (a.sub) out.sub = a.sub;
    if (a.at) out.at = a.at;
    return out;
  }
  if (a.kind === 'message' && b.kind === 'message' && a.role === b.role) {
    return {
      ...a,
      content: concat(a.content, b.content),
      ...(a.seq === undefined && b.seq !== undefined ? { seq: b.seq } : {}),
      ...(b.delivery ? { delivery: b.delivery } : {}),
      ...(b.followUpQuestions ? { followUpQuestions: b.followUpQuestions } : {}),
    };
  }
  if (a.kind === 'thought' && b.kind === 'thought') return { ...a, content: concat(a.content, b.content) };
  return b;
}

const continues = (a: Item | undefined, b: Item): a is MessageItem | ThoughtItem =>
  !!a && ((a.kind === 'message' && b.kind === 'message' && a.role === b.role) || (a.kind === 'thought' && b.kind === 'thought'));

/** The items of an earlier conversation e followed by those of s, as if s's
 * events had followed e's: an item of an id e has goes into e's, the
 * chunk s began without a message id continues e's last message, and what
 * s has before its first turn's start (a plan, the prompt again) belongs to
 * e's last turn. What the chat states is s's, else e's; the messages
 * waiting are e's that s did not take or withdraw, then s's; an item s took
 * live has e's part in the stored state a reattach goes back to. */
function join(e: Conversation, s: Conversation): Conversation {
  const list = e.items.slice();
  const byId: Record<string, number> = Object.create(null);
  for (let i = 0; i < list.length; i++) byId[list[i].id] = i;
  const at = (id: string) => (Object.hasOwn(byId, id) ? byId[id] : undefined);
  const headEnd = s.head ?? s.items.length;
  let turnStart = s.turnStart === undefined ? e.turnStart : undefined;
  let head: number | undefined;
  for (let k = 0; k <= s.items.length; k++) {
    if (k === s.turnStart) turnStart = list.length;
    if (k === s.head) head = list.length;
    if (k === s.items.length) break;
    const it = s.items[k];
    const last = list[list.length - 1];
    const same = at(it.id);
    if (same !== undefined) {
      list[same] = merge(list[same], it);
      continue;
    }
    if (k === 0 && s.open && continues(last, it)) {
      list[list.length - 1] = merge(last, it);
      continue;
    }
    const p = e.plan === undefined ? undefined : at(e.plan);
    const plan = p === undefined ? undefined : list[p];
    if (k < headEnd && it.kind === 'plan' && p !== undefined && plan?.kind === 'plan') {
      list[p] = { ...plan, entries: it.entries };
      continue;
    }
    if (
      k === 0 &&
      headEnd > 0 &&
      isUserMessage(it) &&
      isUserMessage(last) &&
      list.length - 1 >= (e.turnStart ?? 0) &&
      sameText(last, it.content)
    )
      continue;
    byId[it.id] = list.length;
    list.push(it);
  }
  served.set(byId, list.length);
  const out: Conversation = { items: list, byId, turn: s.turnSeen ? s.turn : e.turn, unknown: e.unknown + s.unknown };
  const usage = s.usage ?? e.usage;
  if (usage) out.usage = usage;
  const title = s.title ?? e.title;
  if (title) out.title = title;
  const chat = s.chat ?? e.chat;
  if (chat) out.chat = chat;
  const st = s.state !== undefined ? s : e;
  if (st.state !== undefined) out.state = st.state;
  if (st.stateError) out.stateError = st.stateError;
  if (s.queued || e.queued) {
    // The earlier page's waiting messages that the later one did not take,
    // withdraw or have waiting itself come first.
    const gone = new Set([...(s.dequeued ?? []), ...(s.queued ?? []).map((q) => q.message)]);
    out.queued = [...(e.queued ?? []).filter((q) => !gone.has(q.message)), ...(s.queued ?? [])].slice(-MAX_LIST.queued);
  }
  if (e.dequeued || s.dequeued) out.dequeued = [...new Set([...(e.dequeued ?? []), ...(s.dequeued ?? [])])].slice(-MAX_LIST.queued);
  // The agent's queue as the later events left it: an earlier page's
  // operations came before them.
  if (s.agentQueue) out.agentQueue = s.agentQueue;
  const activity = s.turnSeen ? s.activity : (s.activity ?? e.activity);
  if (activity) out.activity = activity;
  if (s.live) {
    // An item the earlier page has too: what it gave the item belongs to
    // the item's stored state, which a reattach goes back to.
    const live: Record<string, Item | null> = Object.create(null);
    for (const id of Object.keys(s.live)) {
      const i = indexOf(e, id);
      const base = s.live[id];
      live[id] = i === undefined ? base : base === null ? e.items[i] : merge(e.items[i], base);
    }
    out.live = live;
  }
  const first = e.first ?? s.first;
  if (first !== undefined) out.first = first;
  const lastSeq = s.last ?? e.last;
  if (lastSeq !== undefined) out.last = lastSeq;
  if (turnStart !== undefined) out.turnStart = turnStart;
  const h = e.head ?? head;
  if (h !== undefined) out.head = h;
  if (e.turnSeen || s.turnSeen) out.turnSeen = true;
  const plan = s.head !== undefined || (s.plan !== undefined && at(s.plan) !== undefined) ? s.plan : e.plan;
  if (plan !== undefined) out.plan = plan;
  if (e.items.length ? e.open : s.open) out.open = true;
  const es = itemSeqs.get(e);
  const ss = itemSeqs.get(s);
  if (es?.size || ss?.size) {
    const merged = new Map<string, number>();
    if (ss) for (const [k, v] of ss) merged.set(k, v);
    if (es) for (const [k, v] of es) merged.set(k, v);
    itemSeqs.set(out, merged);
  }
  return out;
}

/** Whether an event is a stored one of an earlier page: not live, not a
 * source's own. */
const earlier = (ev: SourceEvent, first: number | undefined) =>
  isObject(ev) &&
  ev.t !== 'reset' &&
  ev.t !== 'reattach' &&
  ev.live !== true &&
  (first === undefined || typeof ev.seq !== 'number' || ev.seq < first);

/** The conversation with a page of earlier events (loadEarlier) before its
 * items, taken with the same rules as if they had come first; those not
 * below the lowest seq taken are passed over. */
export function prepend(state: Conversation, events: readonly SourceEvent[]): Conversation {
  const first = state.first;
  const older = events.filter((ev) => earlier(ev, first));
  if (!older.length) return state;
  const e = reduceAll(emptyConversation(), older);
  return !e.items.length && !e.unknown && e.first === undefined ? state : join(e, state);
}

/** The conversation after a batch of a source's events, as the view takes
 * them: stored events below the lowest seq taken (a page loadEarlier gave)
 * go before the items (prepend), the others after them (reduceAll). */
export function take(state: Conversation, events: readonly SourceEvent[]): Conversation {
  let c = state;
  let lowest = c.first;
  let run: SourceEvent[] = [];
  let older: SourceEvent[] = [];
  for (const ev of events) {
    if (!isObject(ev)) continue;
    if (ev.t === 'reset') {
      c = emptyConversation();
      lowest = undefined;
      run = [];
      older = [];
      continue;
    }
    const stored = ev.t !== 'reattach' && ev.live !== true && typeof ev.seq === 'number';
    if (stored && lowest !== undefined && ev.seq! < lowest) older.push(ev);
    else {
      if (stored) lowest ??= ev.seq;
      run.push(ev);
    }
  }
  if (run.length) c = reduceAll(c, run);
  if (older.length) c = prepend(c, older);
  return c;
}

/** The blocking permissions and questions of the current turn that wait for
 * the user (excludes non-blocking async questions). If the chat host states it
 * is waiting after a reconnect whose turnStart moved past an unresolved card,
 * recovers the latest unresolved blocking card. */
export function blockingWaitingItems(c: Conversation): string[] {
  const start = c.turnStart ?? 0;
  const out: string[] = [];
  for (let i = start; i < c.items.length; i++) {
    const it = c.items[i];
    if ((it.kind === 'permission' && !it.outcome) || (it.kind === 'question' && !it.done && !it.async)) out.push(it.id);
  }
  if (!out.length && c.state === 'waiting' && start > 0) {
    for (let i = start - 1; i >= 0; i--) {
      const it = c.items[i];
      if ((it.kind === 'permission' && !it.outcome) || (it.kind === 'question' && !it.done && !it.async)) {
        out.push(it.id);
        break;
      }
    }
  }
  return out;
}

/** Every unresolved card that can be answered: the current turn's blocking
 * permissions and questions, plus any unresolved non-blocking async questions
 * (which survive turn completion and reconnects). */
export function waitingItems(c: Conversation): string[] {
  const blocking = new Set(blockingWaitingItems(c));
  const out: string[] = [];
  for (const it of c.items) {
    if (blocking.has(it.id) || (it.kind === 'question' && !it.done && it.async === true)) out.push(it.id);
  }
  return out;
}
