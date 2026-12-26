// Pure immutable conversation state reducer and event fold.
import { APP_SLUG } from '@workspace/client-core/brand';
import {
  appendBlock,
  applyTool,
  asText,
  clientItem,
  count,
  estimatedTokens,
  isBlock,
  isCost,
  isObject,
  isUserMessage,
  marked,
  MAX_LIST,
  nonEmpty,
  NOTICE_METHODS,
  planEntries,
  queuedItem,
  readAnswers,
  readChat,
  readError,
  readFollowUpQuestions,
  readOption,
  readQuestion,
  sameText,
  toolItemId,
  withAt,
} from './decode';
import {
  add,
  finishLive,
  flush,
  forget,
  fresh,
  hasBase,
  indexOf,
  liveMap,
  noticeForItem,
  noticeItem,
  put,
  remember,
  settledItem,
  subWork,
  unknown,
  work,
  type Work,
} from './liveOverlay';
import { commitBuckets, DIRTY_ALL, DIRTY_DELIVERED, DIRTY_TOOLS, DIRTY_WAITING, recordItemsDelta } from './meta';
import {
  CHAT_NOTICES,
  emptyConversation,
  isUpdate,
  NOTABLE_STOPS,
  NOTICES,
  PERMISSION_KINDS,
  QUEUE_OPS,
  STOPPED,
  type AgentQueued,
  type ChatEvent,
  type ContentBlock,
  type Conversation,
  type Item,
  type MessageChunk,
  type MessageItem,
  type PermissionItem,
  type PermissionKind,
  type PermissionOutcome,
  type PlanUpdate,
  type QueuedMessage,
  type QuestionItem,
  type SourceEvent,
  type ThoughtItem,
  type ToolCall,
  type ToolCallUpdate,
  type ToolItem,
  type Usage,
  type UsageUpdate,
} from './types';

/** A chunk of a message or a thought. With an item id (the chat host's),
 * a live chunk adds to the item and a stored one gives the item whole;
 * without one, it is added to its message (by messageId), else to the
 * last item when that is the same kind of message, else as a new item. */
function chunk(w: Work, ev: ChatEvent, u: MessageChunk) {
  if (!isBlock(u.content)) return unknown(w);
  const c = w.c;
  const kind = u.sessionUpdate === 'agent_thought_chunk' ? 'thought' : 'message';
  const role = u.sessionUpdate === 'user_message_chunk' ? 'user' : 'agent';
  const same = (it: Item | undefined): it is MessageItem | ThoughtItem =>
    !!it && it.kind === kind && (it.kind === 'thought' || it.role === role);
  const meta = (u as { _meta?: unknown })._meta;
  const block = marked(u.content, meta);
  const live = ev.live === true;
  const own = isObject(meta) && isObject(meta[APP_SLUG]) ? (meta[APP_SLUG] as Record<string, unknown>) : undefined;
  const delivery = kind === 'message' && role === 'agent' ? nonEmpty(own?.delivery) : undefined;
  const followUp = kind === 'message' && role === 'agent' ? readFollowUpQuestions(own?.questions) : undefined;
  // A thought's estimate: the latest an increment gives, the one its
  // stored state gives.
  const estimate = kind === 'thought' ? estimatedTokens(meta) : undefined;
  const annotate = <T extends MessageItem | ThoughtItem>(it: T, whole: boolean): T => {
    if (it.kind === 'thought') {
      if (estimate === undefined && !(whole && it.estimatedTokens !== undefined)) return it;
      const out = { ...it };
      if (estimate === undefined) delete (out as ThoughtItem).estimatedTokens;
      else (out as ThoughtItem).estimatedTokens = estimate;
      return out;
    }
    if (delivery === undefined && followUp === undefined) return it;
    const out: MessageItem = { ...it };
    if (delivery !== undefined) out.delivery = delivery;
    if (followUp !== undefined) out.followUpQuestions = followUp;
    return out as T;
  };
  const make = (id: string): MessageItem | ThoughtItem => {
    const it: MessageItem | ThoughtItem = kind === 'thought' ? { kind, id, content: [block] } : { kind, id, role, content: [block] };
    if (live) it.live = true;
    return annotate(withAt(it, ev.at), true);
  };
  const key = nonEmpty(ev.item);
  if (key !== undefined) {
    const id = `${kind}:${role}:item:${key}`;
    const i = indexOf(c, id);
    const prev = i === undefined ? undefined : c.items[i];
    if (prev && !same(prev)) return unknown(w);
    if (live) {
      remember(w, id, prev);
      if (i !== undefined && prev) put(w, i, annotate({ ...prev, content: appendBlock(prev.content, block), live: true }, false));
      else add(w, make(id));
      return;
    }
    forget(w, id);
    if (i !== undefined && prev) put(w, i, annotate(settledItem({ ...prev, content: [block] }), true));
    else add(w, make(id));
    return;
  }
  const byMessage = typeof u.messageId === 'string' && u.messageId !== '';
  const last = c.items.length - 1;
  let i: number | undefined;
  let id: string;
  if (byMessage) {
    id = `${kind}:${role}:id:${u.messageId}`;
    i = indexOf(c, id);
    // A tool call's id may look like a message's.
    if (i !== undefined && !same(c.items[i])) return unknown(w);
  } else if (same(c.items[last])) {
    i = last;
    id = c.items[last].id;
  } else {
    id = fresh(c, `${kind}:${role}:${ev.seq ?? c.items.length}`);
  }
  const prev = i === undefined ? undefined : c.items[i];
  if (live) remember(w, id, prev);
  if (i !== undefined && same(prev)) {
    const next = annotate(withAt({ ...prev, content: appendBlock(prev.content, block) }, prev.at ?? ev.at), false);
    put(w, i, live ? { ...next, live: true } : next);
    return;
  }
  if (!c.items.length && !byMessage) c.open = true;
  add(w, make(id));
}

/** A tool call, or an update of one (applyTool); an update of a call not
 * seen yet makes its item. A live one keeps the call's stored state; a
 * stored one with an item id gives the call whole, on its stored state. */
function tool(w: Work, ev: ChatEvent, u: ToolCall | ToolCallUpdate) {
  if (typeof u.toolCallId !== 'string' || u.toolCallId === '') return unknown(w);
  const c = w.c;
  const id = toolItemId(u.toolCallId);
  const i = indexOf(c, id);
  const cur = i === undefined ? undefined : c.items[i];
  if (cur && cur.kind !== 'tool') return unknown(w);
  let next: ToolItem;
  if (ev.live === true) {
    remember(w, id, cur);
    next = applyTool(cur, id, u, true);
  } else if (hasBase(c, id)) {
    const base = (c.live![id] ?? undefined) as ToolItem | undefined;
    if (nonEmpty(ev.item) !== undefined) {
      forget(w, id);
      next = applyTool(base, id, u, false);
    } else {
      next = applyTool(cur, id, u, false);
      liveMap(w)[id] = applyTool(base, id, u, false);
    }
  } else next = applyTool(cur, id, u, false);
  // A subagent's conversation is the call's own, whatever state it goes
  // back to.
  if (cur?.sub) next.sub = cur.sub;
  else delete next.sub;
  if (cur?.at) next.at = cur.at;
  if (i !== undefined) put(w, i, next);
  else add(w, withAt(next, ev.at));
}

/** A plan: the current turn's plan item takes its entries, else it is the
 * turn's plan item. */
function plan(w: Work, ev: ChatEvent, u: PlanUpdate) {
  if (!Array.isArray(u.entries)) return unknown(w);
  const c = w.c;
  const entries = planEntries(u.entries);
  const i = c.plan === undefined ? undefined : indexOf(c, c.plan);
  const prev = i === undefined ? undefined : c.items[i];
  if (i !== undefined && prev?.kind === 'plan') return put(w, i, { ...prev, entries });
  const id = fresh(c, `plan:${ev.seq ?? c.items.length}`);
  add(w, withAt({ kind: 'plan', id, entries }, ev.at));
  c.plan = id;
}

/** An ACP usage update: the context's tokens and cost; the limits the
 * chat told of stay. */
function usage(w: Work, u: UsageUpdate) {
  if (typeof u.used !== 'number' || !Number.isFinite(u.used) || u.used < 0) return unknown(w);
  const c = w.c;
  const size = typeof u.size === 'number' && Number.isFinite(u.size) && u.size > 0 ? u.size : (c.usage?.size ?? 0);
  const cost = isCost(u.cost) ? u.cost : u.cost === null ? undefined : c.usage?.cost;
  const next: Usage = cost ? { used: u.used, size, cost } : { used: u.used, size };
  if (c.usage?.limits) next.limits = c.usage.limits;
  c.usage = next;
  w.changed = true;
}

function update(w: Work, ev: ChatEvent) {
  const u = ev.update;
  if (!isObject(u) || typeof u.sessionUpdate !== 'string') return unknown(w);
  if (isUpdate(u, 'agent_message_chunk') || isUpdate(u, 'agent_thought_chunk') || isUpdate(u, 'user_message_chunk')) return chunk(w, ev, u);
  if (isUpdate(u, 'tool_call') || isUpdate(u, 'tool_call_update')) return tool(w, ev, u);
  if (isUpdate(u, 'plan')) return plan(w, ev, u);
  if (isUpdate(u, 'usage_update')) return usage(w, u);
  if (isUpdate(u, 'session_info_update')) {
    if (u.title === undefined) return;
    if (typeof u.title === 'string' && u.title) w.c.title = u.title;
    else delete w.c.title;
    w.changed = true;
    return;
  }
  // Known kinds the view has nothing to show for (the chat's info gives
  // its commands, modes and options).
  if (isUpdate(u, 'available_commands_update') || isUpdate(u, 'current_mode_update') || isUpdate(u, 'config_option_update')) return;
  unknown(w);
}

/** A user's message the agent took: once, by the page's id of it. */
function userMessage(w: Work, id: string, content: ContentBlock[], at: unknown, seq?: number) {
  const i = indexOf(w.c, id);
  if (i === undefined) {
    const item: MessageItem = { kind: 'message', id, role: 'user', content };
    if (typeof seq === 'number') item.seq = seq;
    return add(w, withAt(item, at));
  }
  const prev = w.c.items[i];
  if (prev.kind === 'message') {
    const needContent = content.length && !sameText(prev, content);
    const needSeq = typeof seq === 'number' && prev.seq === undefined;
    if (needContent || needSeq) {
      put(w, i, { ...prev, ...(needContent ? { content } : {}), ...(needSeq ? { seq } : {}) });
    }
  }
}

/** A prompt of the user. One a page named (clientId) is taken once; one
 * without a name that repeats the text right before it in the same turn is
 * the same prompt. */
function user(w: Work, ev: ChatEvent) {
  const c = w.c;
  const content = (Array.isArray(ev.content) ? ev.content : []).filter(isBlock);
  const seq = typeof ev.seq === 'number' && ev.live !== true ? ev.seq : undefined;
  const client = nonEmpty(ev.clientId);
  if (client !== undefined) return userMessage(w, clientItem(client), content, ev.at, seq);
  const last = c.items.length - 1;
  const prev = c.items[last];
  if (isUserMessage(prev) && last >= (c.turnStart ?? 0) && sameText(prev, content)) {
    if (seq !== undefined && prev.seq === undefined) put(w, last, { ...prev, seq });
    return;
  }
  const item: MessageItem = { kind: 'message', id: fresh(c, `message:user:${ev.seq ?? c.items.length}`), role: 'user', content };
  if (seq !== undefined) item.seq = seq;
  add(w, withAt(item, ev.at));
}

/** An operation on the agent's own queue (its transcript's): enqueue adds
 * an entry at the end, dequeue takes the first (the next turn's prompt,
 * whose user event follows), remove the one of its key (taken into the
 * running turn, or dropped), clear every one. An operation on an entry it
 * does not have (added before what was read) changes nothing. */
function agentQueue(w: Work, ev: ChatEvent) {
  const op = ev.state;
  if (!(QUEUE_OPS as readonly (string | undefined)[]).includes(op)) return unknown(w);
  const c = w.c;
  const list = c.agentQueue ?? [];
  if (op !== 'enqueue' && list.length === 0) return;
  let next = list;
  if (op === 'enqueue') {
    const q: AgentQueued = {};
    const key = nonEmpty(ev.key);
    if (key) q.key = key;
    const content = Array.isArray(ev.content) ? ev.content.filter(isBlock) : [];
    if (content.length) q.content = content;
    if (typeof ev.at === 'string' && ev.at) q.at = ev.at;
    next = [...list, q].slice(-MAX_LIST.agentQueue);
  } else if (op === 'dequeue') {
    next = list.slice(1);
  } else if (op === 'remove') {
    const at = list.findIndex((q) => q.key !== undefined && q.key === ev.key);
    if (at >= 0) next = list.filter((_, k) => k !== at);
  } else {
    next = [];
  }
  if (next === list) return;
  c.agentQueue = next;
  w.changed = true;
}

/** A message sent while a turn ran: waiting in the queue, then taken (a
 * prompt of the user's from then on) or withdrawn. */
function queued(w: Work, ev: ChatEvent) {
  const message = nonEmpty(ev.message);
  if (message === undefined || (ev.state !== 'queued' && ev.state !== 'taken' && ev.state !== 'cancelled')) return unknown(w);
  const c = w.c;
  const list = c.queued ?? [];
  const at = list.findIndex((q) => q.message === message);
  const content = Array.isArray(ev.content) ? ev.content.filter(isBlock) : [];
  const client = nonEmpty(ev.clientId) ?? (at >= 0 ? list[at].clientId : undefined);
  w.changed = true;
  w.dirty |= DIRTY_DELIVERED;
  if (ev.state === 'queued') {
    const q: QueuedMessage = { message, content: content.length || at < 0 ? content : list[at].content };
    if (client) q.clientId = client;
    if (typeof ev.at === 'string' && ev.at) q.at = ev.at;
    if (ev.steered === true || (at >= 0 && list[at].steered)) q.steered = true;
    c.queued = at >= 0 ? list.map((x, k) => (k === at ? q : x)) : [...list, q].slice(-MAX_LIST.queued);
    return;
  }
  c.queued = at >= 0 ? list.filter((_, k) => k !== at) : list;
  if (at < 0 && !c.dequeued?.includes(message)) c.dequeued = [...(c.dequeued ?? []), message].slice(-MAX_LIST.queued);
  if (ev.state === 'cancelled') return;
  const blocks = content.length ? content : at >= 0 ? list[at].content : [];
  const seq = typeof ev.seq === 'number' && ev.live !== true ? ev.seq : undefined;
  userMessage(w, client ? clientItem(client) : queuedItem(message), blocks, ev.at, seq);
}

function notice(w: Work, ev: ChatEvent, method: string, params: unknown) {
  add(w, noticeItem(w, ev, method, params));
}

function turn(w: Work, ev: ChatEvent) {
  const c = w.c;
  if (ev.state === 'start') {
    c.turn = 'working';
    if (c.turnStart !== c.items.length) w.dirty |= DIRTY_WAITING;
    c.turnStart = c.items.length;
    c.head ??= c.items.length;
    c.turnSeen = true;
    delete c.plan;
    w.changed = true;
    return;
  }
  if (ev.state !== 'end' && ev.state !== 'error') return unknown(w);
  c.turn = 'idle';
  c.turnSeen = true;
  delete c.activity;
  w.changed = true;
  // What arrived live and no stored state followed (a turn cancelled while
  // it streamed) stays as it is.
  finishLive(w, 'settle');
  const message = isObject(ev.error) ? asText(ev.error.message) : undefined;
  if (ev.state === 'error') notice(w, ev, NOTICES.error, message ? { message } : undefined);
  else if ((NOTABLE_STOPS as readonly unknown[]).includes(ev.stopReason)) notice(w, ev, STOPPED, { stopReason: ev.stopReason });
}

/** A permission the agent asks for, at the place it asked; a subagent's
 * too (its parent named): the user answers it here. */
function permission(w: Work, ev: ChatEvent) {
  const request = nonEmpty(ev.id);
  if (request === undefined) return unknown(w);
  const id = `permission:${request}`;
  const raw: Record<string, unknown> = isObject(ev.toolCall) ? ev.toolCall : {};
  const callId = nonEmpty(raw.toolCallId) ?? request;
  const call = applyTool(
    undefined,
    toolItemId(callId),
    { ...(raw as object), toolCallId: callId, sessionUpdate: 'tool_call' } as ToolCall,
    false,
  );
  const kind = (PERMISSION_KINDS as readonly unknown[]).includes(ev.kind) ? (ev.kind as PermissionKind) : 'other';
  const options = Array.isArray(ev.options) ? ev.options.slice(0, MAX_LIST.options).flatMap((o) => readOption(o) ?? []) : [];
  const item: PermissionItem = { kind: 'permission', id, request, permission: kind, call, options };
  const parent = nonEmpty(ev.parent);
  if (parent) item.parent = parent;
  const i = indexOf(w.c, id);
  if (i === undefined) return add(w, withAt(item, ev.at));
  const prev = w.c.items[i];
  if (prev.kind !== 'permission') return unknown(w);
  put(w, i, { ...item, at: prev.at, ...(prev.outcome ? { outcome: prev.outcome, by: prev.by } : {}) });
}

function permissionDone(w: Work, ev: ChatEvent) {
  const request = nonEmpty(ev.id);
  if (request === undefined) return unknown(w);
  const i = indexOf(w.c, `permission:${request}`);
  // One asked before the events taken: nothing to show it on.
  if (i === undefined) return;
  const prev = w.c.items[i];
  if (prev.kind !== 'permission') return unknown(w);
  const o: Record<string, unknown> = isObject(ev.outcome) ? ev.outcome : {};
  const outcome: PermissionOutcome =
    o.outcome === 'selected' && nonEmpty(o.optionId) ? { outcome: 'selected', optionId: o.optionId as string } : { outcome: 'cancelled' };
  put(w, i, { ...prev, outcome, by: asText(ev.by) || 'user' });
}

function question(w: Work, ev: ChatEvent) {
  const request = nonEmpty(ev.id);
  const seen = new Set<string>();
  // Questions by id: one whose id an earlier one has is passed over.
  const questions = Array.isArray(ev.questions)
    ? ev.questions.slice(0, MAX_LIST.questions).flatMap((x) => {
        const q = readQuestion(x);
        if (!q || seen.has(q.id)) return [];
        seen.add(q.id);
        return [q];
      })
    : [];
  if (request === undefined || !questions.length) return unknown(w);
  const id = `question:${request}`;
  const item: QuestionItem = { kind: 'question', id, request, questions };
  const parent = nonEmpty(ev.parent);
  if (parent) item.parent = parent;
  if (ev.async === true) item.async = true;
  const autoMs = count(ev.autoResolutionMs);
  if (autoMs !== undefined && autoMs > 0) item.autoResolutionMs = autoMs;
  const srcItem = nonEmpty(ev.item);
  if (srcItem) item.sourceItem = srcItem;
  const i = indexOf(w.c, id);
  if (i === undefined) return add(w, withAt(item, ev.at));
  const prev = w.c.items[i];
  if (prev.kind !== 'question') return unknown(w);
  put(w, i, {
    ...prev,
    questions,
    ...(item.async ? { async: true } : {}),
    ...(item.autoResolutionMs ? { autoResolutionMs: item.autoResolutionMs } : {}),
    ...(item.sourceItem ? { sourceItem: item.sourceItem } : {}),
  });
}

function questionDone(w: Work, ev: ChatEvent) {
  const request = nonEmpty(ev.id);
  if (request === undefined) return unknown(w);
  const i = indexOf(w.c, `question:${request}`);
  if (i === undefined) return;
  const prev = w.c.items[i];
  if (prev.kind !== 'question') return unknown(w);
  const next: QuestionItem = { ...prev, done: true, by: asText(ev.by) || 'user' };
  const answers = readAnswers(ev.answers);
  if (answers) next.answers = answers;
  else delete next.answers;
  put(w, i, next);
}

/** The chat as it is now. */
function info(w: Work, ev: ChatEvent) {
  const chat = readChat(ev.chat);
  if (!chat) return unknown(w);
  const c = w.c;
  c.chat = chat;
  w.dirty |= DIRTY_TOOLS;
  if (chat.title) c.title = chat.title;
  if (chat.state) {
    if (c.state !== chat.state) w.dirty |= DIRTY_WAITING;
    c.state = chat.state;
    if (chat.error) c.stateError = chat.error;
    else delete c.stateError;
  }
  if (chat.usage) c.usage = chat.usage;
  w.changed = true;
}

/** The chat's state; a chat that failed tells why where it did. */
function state(w: Work, ev: ChatEvent) {
  const s = nonEmpty(ev.state);
  if (s === undefined) return unknown(w);
  const c = w.c;
  const error = readError(ev.error);
  const was = c.state;
  if (was !== s) w.dirty |= DIRTY_WAITING;
  c.state = s;
  if (error) c.stateError = error;
  else delete c.stateError;
  if (s !== 'working') delete c.activity;
  w.changed = true;
  if (s === 'failed' && was !== 'failed') notice(w, ev, NOTICES.error, error?.message ? { message: error.message } : undefined);
}

/** A notice: compacting is what the agent does, the others are items. */
function noticeEvent(w: Work, ev: ChatEvent) {
  if (ev.method === CHAT_NOTICES.compacting) {
    w.c.activity = 'compacting';
    w.changed = true;
    return;
  }
  if (typeof ev.method === 'string' && NOTICE_METHODS.includes(ev.method)) {
    if (ev.method === NOTICES.compacted) delete w.c.activity;
    const key = ev.live === true ? undefined : nonEmpty(ev.item);
    if (key !== undefined && noticeForItem(w, ev, key, ev.method)) return;
    return notice(w, ev, ev.method, ev.params);
  }
  unknown(w);
}

/** An event of a subagent (one with a parent): into the conversation of
 * the call that runs it; a deeper subagent's goes on down from there. */
function nested(w: Work, ev: ChatEvent, parent: string) {
  const call = toolItemId(parent);
  const sw = subWork(w, call);
  if (!sw) return unknown(w);
  // A deeper subagent's event keeps its parent; the subagent's own drops it.
  const own = indexOf(w.c, call) !== undefined;
  const inner: ChatEvent = { ...ev };
  if (own) delete inner.parent;
  step(sw, inner);
  if (sw.changed) w.changed = true;
}

/** The types of events whose items a subagent's conversation holds. */
const NESTED: ReadonlySet<string> = new Set(['update', 'user', 'turn', 'notice']);

function step(w: Work, ev: SourceEvent) {
  if (!isObject(ev)) return unknown(w);
  if (ev.t === 'reset') {
    w.curSeq = undefined;
    w.c = emptyConversation();
    delete w.subs;
    w.own = true;
    w.ownLive = false;
    w.changed = true;
    w.fromItems = undefined;
    w.firstChanged = 0;
    w.dirty = DIRTY_ALL;
    return;
  }
  if (ev.t === 'reattach') return finishLive(w, 'reattach');
  const c = w.c;
  if (typeof ev.seq === 'number' && ev.live !== true) {
    if (c.last !== undefined && ev.seq <= c.last) return;
    c.last = ev.seq;
    c.first ??= ev.seq;
    w.curSeq = ev.seq;
    w.changed = true;
  } else {
    w.curSeq = undefined;
  }
  const parent = nonEmpty(ev.parent);
  if (parent !== undefined && NESTED.has(ev.t)) return nested(w, ev, parent);
  switch (ev.t) {
    case 'update':
      return update(w, ev);
    case 'user':
      return user(w, ev);
    case 'turn':
      return turn(w, ev);
    case 'notice':
      return noticeEvent(w, ev);
    case 'permission':
      return permission(w, ev);
    case 'permission_done':
      return permissionDone(w, ev);
    case 'question':
      return question(w, ev);
    case 'question_done':
      return questionDone(w, ev);
    case 'queued':
      return queued(w, ev);
    case 'queue':
      return agentQueue(w, ev);
    case 'info':
      return info(w, ev);
    case 'state':
      return state(w, ev);
    case 'ack':
      // A command's answer: the source's to take.
      return;
    default:
      return unknown(w);
  }
}

/** The conversation after events, in their order. A stored event whose seq
 * is not above the highest one taken was taken already (a page fetched
 * again) and is passed over; a live one (live) adds to its item until a
 * stored one for the item gives it whole, or the turn ends. Shown are the user's prompts, the
 * agent's messages and thoughts (chunks of one message joined), tool calls
 * (by their id; a subagent's items in the conversation of the call that
 * runs it), the turn's plan, permissions and questions with their answers,
 * notices; kept are the context's usage, the session's title, the chat's
 * state and what it states, and the messages queued. Events and updates of
 * other kinds count as unknown. The list is copied once, and an event costs
 * only the item it changes. */
export function reduceAll(state: Conversation, events: readonly SourceEvent[]): Conversation {
  const w = work(state);
  for (const ev of events) step(w, ev);
  flush(w);
  if (!w.changed) return state;
  if (w.fromItems !== undefined && w.c.items !== w.fromItems) {
    recordItemsDelta(w.c.items, w.fromItems, w.firstChanged);
  }
  commitBuckets(state, w.c, w.dirty);
  return w.c;
}

/** The conversation after an event (reduceAll). */
export function reduce(state: Conversation, ev: SourceEvent): Conversation {
  return reduceAll(state, [ev]);
}
