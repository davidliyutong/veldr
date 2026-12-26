// Internal WeakMap-backed delta tracking and structural derivation buckets for
// immutable Conversation snapshots. Keeps Conversation's public/JSON shape
// unchanged while allowing O(1) incremental virtual layout updates and zero
// O(N) timeline scans on live streaming text/thought increments.
import { blocksText } from './decode';
import type { Conversation, Item, ToolItem } from './types';

export const CLIENT_ITEM_PREFIX = 'message:user:c:';

export const EMPTY_STRINGS: readonly string[] = Object.freeze([]);
export const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
export const EMPTY_TOOLS: readonly ToolItem[] = Object.freeze([]);

export interface ItemsChain {
  /** Shared token for all arrays in the same length epoch whose prefix `[0..prefixLen - 1]` is identical by reference. */
  readonly prefixToken: object;
  readonly prefixLen: number;
  readonly from?: readonly Item[];
  readonly firstChanged: number;
}

const itemsDeltas = new WeakMap<readonly Item[], ItemsChain>();

/** Records that `next` was derived from `from` with all indices `< firstChanged` identical by reference. */
export function recordItemsDelta(next: readonly Item[], from: readonly Item[], firstChanged: number): void {
  if (next === from || firstChanged <= 0) return;
  let fromChain = itemsDeltas.get(from);
  if (!fromChain) {
    fromChain = { prefixToken: {}, prefixLen: Math.min(firstChanged, from.length), firstChanged: 0 };
    itemsDeltas.set(from, fromChain);
  }
  if (next.length !== from.length) {
    // Length changed (append at tail): start a fresh prefix epoch for the new length
    // while keeping `from` + `firstChanged` so direct transition hops stay exact.
    itemsDeltas.set(next, { prefixToken: {}, prefixLen: next.length, from, firstChanged });
    return;
  }
  const sharedLen = Math.min(fromChain.prefixLen, firstChanged);
  itemsDeltas.set(next, {
    prefixToken: sharedLen > 0 ? fromChain.prefixToken : {},
    prefixLen: sharedLen > 0 ? sharedLen : firstChanged,
    from,
    firstChanged,
  });
}

/** Returns the lowest index at which `next` may differ from `prev` (or `next.length`
 * if identical, or `0` if unrelated or modified from the start). Walks up to 8
 * reducer steps and falls back to O(1) prefix-epoch token matching across arbitrarily
 * long streaming sequences without scanning the item list. */
export function itemsChangeIndex(prev: readonly Item[], next: readonly Item[]): number {
  if (prev === next) return next.length;
  let cur: readonly Item[] | undefined = next;
  let min = Infinity;
  for (let hops = 0; hops < 8 && cur; hops++) {
    const d = itemsDeltas.get(cur);
    if (!d) break;
    if (d.from === undefined) break;
    if (d.firstChanged < min) min = d.firstChanged;
    if (d.from === prev) return min === Infinity ? next.length : min;
    cur = d.from;
  }
  const prevChain = itemsDeltas.get(prev);
  const nextChain = itemsDeltas.get(next);
  if (prevChain && nextChain && prevChain.prefixToken === nextChain.prefixToken) {
    return Math.min(prevChain.prefixLen, nextChain.prefixLen);
  }
  return 0;
}

export interface WaitingBucket {
  blocking?: readonly string[];
  blockingSet?: ReadonlySet<string>;
  waiting?: readonly string[];
  waitingSet?: ReadonlySet<string>;
  questionSources?: ReadonlySet<string>;
}

export interface UsersBucket {
  prompts?: readonly string[];
  lastUserSeq?: number | null;
}

export interface DeliveredBucket {
  ids?: ReadonlySet<string>;
}

export interface RepliesBucket {
  hasReply?: boolean;
}

export interface ToolsBucket {
  inProgress?: readonly ToolItem[];
}

export interface ConvBuckets {
  readonly waiting: WaitingBucket;
  readonly users: UsersBucket;
  readonly delivered: DeliveredBucket;
  readonly replies: RepliesBucket;
  readonly tools: ToolsBucket;
}

/** Bitmask of structural buckets invalidated during a reducer batch. */
export const DIRTY_WAITING = 1 << 0;
export const DIRTY_USERS = 1 << 1;
export const DIRTY_DELIVERED = 1 << 2;
export const DIRTY_REPLIES = 1 << 3;
export const DIRTY_TOOLS = 1 << 4;
export const DIRTY_ALL = DIRTY_WAITING | DIRTY_USERS | DIRTY_DELIVERED | DIRTY_REPLIES | DIRTY_TOOLS;

const convBuckets = new WeakMap<Conversation, ConvBuckets>();

export function freshBuckets(): ConvBuckets {
  return { waiting: {}, users: {}, delivered: {}, replies: {}, tools: {} };
}

export function bucketsOf(c: Conversation): ConvBuckets {
  let b = convBuckets.get(c);
  if (!b) {
    b = freshBuckets();
    convBuckets.set(c, b);
  }
  return b;
}

/** Inherits unchanged buckets from `prev` onto `next` according to the dirty bitmask.
 * When `dirty === 0` (the 60fps streaming agent text/thought / usage path), `next`
 * shares `prev`'s exact `ConvBuckets` object with zero allocations. */
export function commitBuckets(prev: Conversation, next: Conversation, dirty: number): void {
  if (prev === next) return;
  if (dirty === DIRTY_ALL) {
    convBuckets.set(next, freshBuckets());
    return;
  }
  const pb = bucketsOf(prev);
  if (dirty === 0) {
    convBuckets.set(next, pb);
    return;
  }
  convBuckets.set(next, {
    waiting: dirty & DIRTY_WAITING ? {} : pb.waiting,
    users: dirty & DIRTY_USERS ? {} : pb.users,
    delivered: dirty & DIRTY_DELIVERED ? {} : pb.delivered,
    replies: dirty & DIRTY_REPLIES ? {} : pb.replies,
    tools: dirty & DIRTY_TOOLS ? {} : pb.tools,
  });
}

const isUserMsg = (it: Item | undefined): boolean => !!it && it.kind === 'message' && it.role === 'user';
const isAgentMsg = (it: Item | undefined): boolean => !!it && it.kind === 'message' && it.role === 'agent';
const isWaitCard = (it: Item | undefined): boolean => !!it && (it.kind === 'permission' || it.kind === 'question');
const isClientMsg = (it: Item | undefined): boolean => !!it && it.id.startsWith(CLIENT_ITEM_PREFIX);
const isTool = (it: Item | undefined): boolean => !!it && it.kind === 'tool';

/** Computes which structural buckets an item addition or in-place replacement invalidates. */
export function itemDirtyMask(prev: Item | undefined, next: Item | undefined): number {
  let mask = 0;
  if (isWaitCard(prev) || isWaitCard(next)) mask |= DIRTY_WAITING;
  if (isUserMsg(prev) || isUserMsg(next)) mask |= DIRTY_USERS;
  if (isClientMsg(prev) || isClientMsg(next)) mask |= DIRTY_DELIVERED;
  // Adding/removing an agent message or swapping kind/role with one can flip hasAgentReply;
  // updating text/live on an existing agent message cannot.
  if (prev === undefined ? isAgentMsg(next) : isAgentMsg(prev) !== isAgentMsg(next)) mask |= DIRTY_REPLIES;
  if (isTool(prev) || isTool(next)) mask |= DIRTY_TOOLS;
  return mask;
}

/** O(1) cached list of the user's non-empty prompts in `c`, oldest first. */
export function conversationUserPrompts(c: Conversation): readonly string[] {
  const b = bucketsOf(c).users;
  if (b.prompts !== undefined) return b.prompts;
  const out: string[] = [];
  for (const it of c.items) {
    if (it.kind !== 'message' || it.role !== 'user') continue;
    const text = blocksText(it.content);
    if (text.trim()) out.push(text);
  }
  b.prompts = out.length ? out : EMPTY_STRINGS;
  return b.prompts;
}

/** O(1) cached seq of the newest stored user message in `c`, or undefined. */
export function lastUserSeqOf(c: Conversation): number | undefined {
  const b = bucketsOf(c).users;
  if (b.lastUserSeq !== undefined) return b.lastUserSeq === null ? undefined : b.lastUserSeq;
  let seq: number | undefined;
  for (let i = c.items.length - 1; i >= 0; i--) {
    const it = c.items[i];
    if (it.kind === 'message' && it.role === 'user' && it.seq !== undefined) {
      seq = it.seq;
      break;
    }
  }
  b.lastUserSeq = seq ?? null;
  return seq;
}

/** O(1) cached set of agent message item IDs correlated to an interactive QuestionCard. */
export function questionSourceItemsOf(c: Conversation): ReadonlySet<string> {
  const b = bucketsOf(c).waiting;
  if (b.questionSources !== undefined) return b.questionSources;
  let set: Set<string> | undefined;
  for (const it of c.items) {
    if (it.kind === 'question' && it.sourceItem) {
      set ??= new Set();
      set.add(`message:agent:item:${it.sourceItem}`);
    }
  }
  b.questionSources = set ?? EMPTY_STRING_SET;
  return b.questionSources;
}

/** O(1) cached set of clientIds delivered into the timeline or waiting in the queue. */
export function deliveredClientIds(c: Conversation): ReadonlySet<string> {
  const b = bucketsOf(c).delivered;
  if (b.ids !== undefined) return b.ids;
  let set: Set<string> | undefined;
  for (const it of c.items) {
    if (it.id.startsWith(CLIENT_ITEM_PREFIX)) {
      set ??= new Set();
      set.add(it.id.slice(CLIENT_ITEM_PREFIX.length));
    }
  }
  if (c.queued) {
    for (const q of c.queued) {
      if (q.clientId) {
        set ??= new Set();
        set.add(q.clientId);
      }
    }
  }
  b.ids = set ?? EMPTY_STRING_SET;
  return b.ids;
}

/** O(1) cached check for whether `c` contains any agent message item. */
export function hasAgentReply(c: Conversation): boolean {
  const b = bucketsOf(c).replies;
  if (b.hasReply !== undefined) return b.hasReply;
  b.hasReply = c.items.some((it) => it.kind === 'message' && it.role === 'agent');
  return b.hasReply;
}

/** O(1) cached list of `in_progress` tool items in `c`. */
export function inProgressToolItems(c: Conversation): readonly ToolItem[] {
  const b = bucketsOf(c).tools;
  if (b.inProgress !== undefined) return b.inProgress;
  let list: ToolItem[] | undefined;
  for (const it of c.items) {
    if (it.kind === 'tool' && it.status === 'in_progress') {
      list ??= [];
      list.push(it);
    }
  }
  b.inProgress = list ?? EMPTY_TOOLS;
  return b.inProgress;
}

/** O(1) reference-stable identity token for the tool/task slice of `c`.
 * Changes identity only when a tool item or `c.chat` changes. */
export function toolsStateToken(c: Conversation): object {
  return bucketsOf(c).tools;
}
