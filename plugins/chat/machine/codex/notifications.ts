// Routes Codex app-server notifications into chatproto events and tracks
// turn completion, subagents, streamed deltas, token usage, and rate limits.
import { Notice } from '../../../../backend/shared/proto/agentproto/index.ts';
import * as chat from '../../../../backend/shared/proto/chatproto/index.ts';
import { EventType, Mode, QueuedState, TurnState, type Event, type Usage } from '../../../../backend/shared/proto/chatproto/index.ts';
import type { Sink } from '../adapter.ts';
import { markUsageStale } from '../runtime.ts';
import type { ItemCompletedNotification, RateLimitSnapshot, ServerNotifications, ThreadItem, Turn, TurnError } from './appserver.gen.ts';
import type { Settings } from './config.ts';
import {
  AGENT_MESSAGE_CHUNK,
  AGENT_THOUGHT_CHUNK,
  ItemType,
  SubAgent,
  Tool,
  asyncQuestions,
  callWithStatus,
  cancelledCall,
  chunk,
  collabCall,
  cutText,
  isObj,
  isTool,
  itemTime,
  noticeEvent,
  setMeta,
  strOf,
  subAgentCall,
  textBlock,
  timeOf,
  toolStatus,
  turnEnd,
  updateEvent,
  userContent,
  type AsyncQuestion,
  type Mapper,
  type Obj,
} from './mapping.ts';
import { QUIET, queuedEvent, setBounded, type AppServer, type Child, type CodexTiming, type Message, type OpenItem } from './protocol.ts';

/** Narrow session surface needed to handle app-server notifications. */
export interface NotificationHost {
  readonly closing: boolean;
  readonly thread: string;
  readonly st: Settings;
  readonly timing: CodexTiming;
  readonly mapper: Mapper;
  readonly sink: Sink;
  readonly items: Map<string, OpenItem>;
  readonly children: Map<string, Child>;
  turn: string;
  turnMode: string;
  active: boolean;
  compacting: boolean;
  promptId: string;
  skipUser: boolean;
  steers: Message[];
  queue: Message[];
  keepQueueOnInterrupt: boolean;
  drainOnInterrupt: boolean;
  current(srv: AppServer): boolean;
  parentOf(thread: unknown): { parent: string; main: boolean };
  emit(...evs: Event[]): void;
  sendQueued(queue: Message[]): Promise<void>;
  startPlanAsk(planId: string, text: string): () => void;
  startAsyncAsk(qs: AsyncQuestion[], itemId: string, parent: string): void;
  resolvePending(srv: AppServer, requestId: unknown): void;
  publishTasks(): void;
  noteProcessIds(): void;
  syncBgIfActive(): void;
  syncBgAfterTurn(): void;
}

/** Handles incoming Codex app-server notifications synchronously in wire order. */
export class NotificationRouter {
  private readonly host: NotificationHost;
  private plan = { id: '', text: '' };
  private usage: Usage = { used: 0, size: 0 };
  private readonly limits = new Map<string, chat.Limit[]>();
  private dirty = false;
  private flushed = 0;
  private lastErr: TurnError | null = null;

  constructor(host: NotificationHost) {
    this.host = host;
  }

  /** Marks cached token usage stale before a compaction turn starts. */
  markUsageStaleForCompact(): void {
    this.usage = markUsageStale(this.usage) ?? { used: 0, size: 0 };
  }

  /** Clears buffered plan state and marks usage stale immediately after rewind. */
  resetForRewind(): void {
    this.plan = { id: '', text: '' };
    this.usage = markUsageStale(this.usage) ?? { used: 0, size: 0 };
    this.dirty = true;
    this.flushUsage(true)?.();
  }

  /** Dispatches a single notification from srv. */
  notification(srv: AppServer, method: string, params: unknown, at: number): void {
    if (!this.host.current(srv)) return;
    if (!isObj(params)) {
      srv.conn.passedOver(method);
      return;
    }
    const evs: Event[] = [];
    const afters: Array<() => void> = [];
    switch (method) {
      case 'turn/started': {
        const n = params as ServerNotifications['turn/started'];
        if (this.host.parentOf(n.threadId).main && isObj(n.turn) && typeof n.turn.id === 'string' && n.turn.id !== '') {
          this.host.active = true;
          this.host.turn = n.turn.id;
          evs.push({ t: EventType.Turn, ...(timeOf(at) ? { at: timeOf(at) } : {}), item: n.turn.id, state: TurnState.Start });
        } else if (typeof n.threadId === 'string' && isObj(n.turn) && typeof n.turn.id === 'string' && n.turn.id !== '') {
          const ch = this.host.children.get(n.threadId);
          if (ch && ch.turnId !== n.turn.id) {
            evs.push(...this.startChildTurn(ch, n.turn.id, at));
            afters.push(() => this.host.publishTasks());
          }
        }
        break;
      }
      case 'turn/completed': {
        const n = params as ServerNotifications['turn/completed'];
        if (this.host.parentOf(n.threadId).main && isObj(n.turn)) {
          const r = this.turnCompleted(n.turn, at);
          evs.push(...r.evs);
          afters.push(r.after);
        } else if (typeof n.threadId === 'string' && isObj(n.turn)) {
          const ch = this.host.children.get(n.threadId);
          const status = toolStatus(n.turn.status);
          if (
            ch?.running &&
            typeof n.turn.id === 'string' &&
            n.turn.id !== '' &&
            (!ch.turnId || ch.turnId === n.turn.id) &&
            status !== Tool.InProgress
          ) {
            ch.turnId = n.turn.id;
            evs.push(this.finishChild(ch, status, at));
            afters.push(() => this.host.publishTasks());
          }
        }
        break;
      }
      case 'item/started':
      case 'item/completed':
        evs.push(...this.itemEvent(srv, params as ItemCompletedNotification, method === 'item/completed', at, afters));
        break;
      case 'item/agentMessage/delta':
      case 'item/plan/delta':
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/summaryPartAdded':
      case 'item/commandExecution/outputDelta':
        evs.push(...this.delta(method, params, at));
        break;
      case 'item/commandExecution/terminalInteraction':
        afters.push(() => this.host.noteProcessIds());
        break;
      case 'process/exited':
        afters.push(() => this.host.syncBgIfActive());
        break;
      case 'thread/reverted':
        break;
      case 'thread/tokenUsage/updated': {
        const n = params as ServerNotifications['thread/tokenUsage/updated'];
        if (this.host.parentOf(n.threadId).main && isObj(n.tokenUsage)) {
          const used = n.tokenUsage.last?.totalTokens;
          const w = n.tokenUsage.modelContextWindow;
          this.usage.used = typeof used === 'number' ? used : 0;
          if (typeof w === 'number' && w > 0) this.usage.size = w;
          delete this.usage.percentage;
          delete this.usage.stale;
          if (this.usage.size > 0) this.usage.percentage = (this.usage.used * 100) / this.usage.size;
          this.dirty = true;
          const flush = this.flushUsage(false);
          if (flush) afters.push(flush);
        }
        break;
      }
      case 'account/rateLimits/updated': {
        const n = params as ServerNotifications['account/rateLimits/updated'];
        if (isObj(n.rateLimits)) {
          this.rateLimits(n.rateLimits);
          const flush = this.flushUsage(false);
          if (flush) afters.push(flush);
        }
        break;
      }
      case 'thread/name/updated': {
        const n = params as ServerNotifications['thread/name/updated'];
        if (n.threadId === this.host.thread && typeof n.threadName === 'string') {
          const name = cutText(n.threadName, 512);
          evs.push(updateEvent('', '', false, { sessionUpdate: 'session_info_update', title: name }, at));
          afters.push(() => this.host.sink.update((c) => void (c.title = name)));
        }
        break;
      }
      case 'error': {
        const n = params as ServerNotifications['error'];
        if (!isObj(n.error)) break;
        const { parent, main } = this.host.parentOf(n.threadId);
        const message = typeof n.error.message === 'string' ? n.error.message : '';
        if (n.willRetry) evs.push(noticeEvent(Notice.Error, parent, { message, willRetry: true }, at));
        else if (main) this.lastErr = n.error;
        else evs.push(noticeEvent(Notice.Error, parent, { message }, at));
        break;
      }
      case 'serverRequest/resolved': {
        const n = params as ServerNotifications['serverRequest/resolved'];
        this.host.resolvePending(srv, n.requestId);
        break;
      }
      default:
        if (!QUIET.has(method)) srv.conn.passedOver(method);
    }
    this.host.emit(...evs);
    for (const fn of afters) fn();
  }

  /** Marks a subagent child settled and returns its tool_call_update event. */
  finishChild(ch: Child, status: string, at?: number): Event {
    // Keep the turn ID so a late item from the same turn cannot reactivate it.
    ch.running = false;
    return updateEvent(ch.call, ch.parent, false, callWithStatus(ch.state, status), at);
  }

  /** The stored state of a tool call that will not complete. */
  cancelledEvent(id: string, oi: OpenItem): Event {
    oi.shown = false;
    return updateEvent(id, oi.parent, false, cancelledCall(isObj(oi.last) ? oi.last : { toolCallId: id }));
  }

  /** The events of an item/started or item/completed. */
  private itemEvent(srv: AppServer, n: ItemCompletedNotification, completed: boolean, at: number, afters: Array<() => void>): Event[] {
    const it = n.item as ThreadItem | undefined;
    if (!isObj(it) || typeof it.id !== 'string' || it.id === '') {
      const type = isObj(it) && typeof it.type === 'string' ? it.type : '';
      srv.conn.passedOver('item ' + cutText(type, 64));
      return [];
    }
    const { parent, main } = this.host.parentOf(n.threadId);
    const related: Event[] = [];
    if (!main && typeof n.threadId === 'string' && typeof n.turnId === 'string' && n.turnId !== '') {
      const ch = this.host.children.get(n.threadId);
      if (ch && ch.turnId !== n.turnId) {
        related.push(...this.startChildTurn(ch, n.turnId, at));
        afters.push(() => this.host.publishTasks());
      }
    }
    switch (it.type) {
      case ItemType.UserMessage:
        return completed ? related.concat(this.userMessage(it, parent, main, at)) : related;
      case ItemType.SubAgent:
        return related.concat(this.subAgent(it, parent, completed, at, afters));
      case ItemType.CollabTool:
        if (it.tool === 'spawnAgent') {
          let changed = false;
          for (const t of Array.isArray(it.receiverThreadIds) ? it.receiverThreadIds : []) {
            if (typeof t === 'string' && t !== '' && !this.host.children.has(t)) {
              const state = it.agentsStates?.[t]?.status;
              setBounded(this.host.children, t, {
                call: it.id,
                parent,
                state: collabCall(it),
                agentPath: strOf(it.prompt) || 'subagent',
                turnId: '',
                running: it.status === 'inProgress' || state === 'running' || state === 'pendingInit',
                startedAt: timeOf(itemTime(it, at)),
              });
              changed = true;
            }
          }
          if (changed) afters.push(() => this.host.publishTasks());
        }
        if (completed && isObj(it.agentsStates)) {
          for (const [threadId, state] of Object.entries(it.agentsStates)) {
            const ch = this.host.children.get(threadId);
            if (!ch?.running || !isObj(state)) continue;
            switch (state.status) {
              case 'completed':
                related.push(this.finishChild(ch, Tool.Completed, at));
                break;
              case 'errored':
                related.push(this.finishChild(ch, Tool.Failed, at));
                break;
              case 'interrupted':
              case 'shutdown':
              case 'notFound':
                related.push(this.finishChild(ch, Tool.Cancelled, at));
                break;
            }
          }
          if (related.length) afters.push(() => this.host.publishTasks());
        }
        break;
      case ItemType.Plan:
        if (completed && main) this.plan = { id: it.id, text: strOf(it.text) };
        break;
      case ItemType.AgentMessage:
        if (completed && !this.host.closing) {
          const qs = asyncQuestions(it.questions);
          if (qs.length > 0) afters.push(() => this.host.startAsyncAsk(qs, it.id, parent));
        }
        break;
      case ItemType.Command:
        if (strOf(it.processId) !== '') {
          afters.push(() => this.host.noteProcessIds());
        }
        break;
    }
    const evs = this.host.mapper.itemEvents(it, completed, parent, at);
    if (evs === null) {
      srv.conn.passedOver('item ' + cutText(String(it.type), 64));
      return related;
    }
    if (isTool(it.type) && evs.length === 1) {
      if (completed) this.host.items.delete(it.id);
      else setBounded(this.host.items, it.id, { type: it.type, item: it, parent, last: evs[0]!.update as Obj, shown: true });
    }
    return related.length ? related.concat(evs) : evs;
  }

  /** A user message of the thread: the prompt of a turn the host started
   * (the host told it), a message steered into the turn (taken), or one the
   * session did not send (told as the user's). */
  private userMessage(it: Extract<ThreadItem, { type: 'userMessage' }>, parent: string, main: boolean, fallback: number): Event[] {
    const at = timeOf(itemTime(it, fallback));
    const time = at ? { at } : {};
    if (!main) return [{ t: EventType.User, ...time, item: it.id, ...(parent ? { parent } : {}), content: userContent(it.content) }];
    const cid = typeof it.clientId === 'string' ? it.clientId : '';
    // A steered message taken is the user's message from then on (the UIs
    // make it one of its queued event).
    const take = (i: number): Event[] => {
      const [m] = this.host.steers.splice(i, 1);
      return [{ ...queuedEvent(m!, QueuedState.Taken, false), ...time }];
    };
    if ((cid !== '' && cid === this.host.promptId) || (cid === '' && this.host.skipUser)) {
      this.host.promptId = '';
      this.host.skipUser = false;
      return [];
    }
    if (cid !== '') {
      const i = this.host.steers.findIndex((m) => m.message === cid);
      if (i >= 0) return take(i);
    }
    if (this.host.skipUser) {
      // Codex gave the prompt another client id.
      this.host.promptId = '';
      this.host.skipUser = false;
      return [];
    }
    if (this.host.steers.length > 0) return take(0);
    return [{ t: EventType.User, ...time, item: it.id, content: userContent(it.content) }];
  }

  /** A subagent's activity: its start is a tool call its thread's events
   * belong to, which its end completes. */
  private subAgent(
    it: Extract<ThreadItem, { type: 'subAgentActivity' }>,
    parent: string,
    completed: boolean,
    fallback: number,
    afters: Array<() => void>,
  ): Event[] {
    const at = itemTime(it, fallback);
    switch (it.kind) {
      case SubAgent.Started: {
        if (this.host.children.get(it.agentThreadId)?.call === it.id) return [];
        const u = subAgentCall(it, Tool.InProgress);
        if (it.agentThreadId) {
          const existing = this.host.children.get(it.agentThreadId);
          setBounded(this.host.children, it.agentThreadId, {
            call: it.id,
            parent,
            state: u,
            agentPath: strOf(it.agentPath),
            turnId: existing?.turnId ?? '',
            running: true,
            startedAt: existing?.startedAt ?? timeOf(at),
          });
          afters.push(() => this.host.publishTasks());
        }
        return [updateEvent(it.id, parent, false, u, at)];
      }
      case SubAgent.Completed:
      case SubAgent.Stopped: {
        const ch = this.host.children.get(it.agentThreadId);
        if (!completed || !ch?.running) return [];
        afters.push(() => this.host.publishTasks());
        return [this.finishChild(ch, it.kind === SubAgent.Stopped ? Tool.Cancelled : Tool.Completed, at)];
      }
    }
    return [];
  }

  private startChildTurn(ch: Child, turnId: string, at: number): Event[] {
    ch.turnId = turnId;
    if (ch.running) return [];
    ch.running = true;
    const update = callWithStatus(ch.state, Tool.InProgress);
    update.sessionUpdate = 'tool_call_update';
    return [updateEvent(ch.call, ch.parent, false, update, at)];
  }

  /** A streamed increment as a live event. */
  private delta(method: string, params: Obj, at: number): Event[] {
    const itemId = typeof params.itemId === 'string' ? params.itemId : '';
    const delta = typeof params.delta === 'string' ? params.delta : '';
    if (itemId === '') return [];
    const { parent } = this.host.parentOf(params.threadId);
    let u: Obj;
    switch (method) {
      case 'item/agentMessage/delta':
        u = chunk(AGENT_MESSAGE_CHUNK, delta, itemId);
        break;
      case 'item/plan/delta':
        u = chunk(AGENT_MESSAGE_CHUNK, delta, itemId);
        setMeta(u, 'plan', true);
        break;
      case 'item/reasoning/summaryTextDelta':
        u = chunk(AGENT_THOUGHT_CHUNK, delta, itemId);
        break;
      case 'item/reasoning/summaryPartAdded':
        if (!params.summaryIndex) return [];
        u = chunk(AGENT_THOUGHT_CHUNK, '\n\n', itemId);
        break;
      default: {
        const oi = this.host.items.get(itemId);
        if (!oi?.shown) return [];
        u = { sessionUpdate: 'tool_call_update', toolCallId: itemId, content: [{ type: 'content', content: textBlock(delta) }] };
      }
    }
    if (delta === '' && method !== 'item/reasoning/summaryPartAdded') return [];
    return [updateEvent(itemId, parent, true, u, at)];
  }

  /** Ends the session's turn. A turn that made a plan in plan mode ends once
   * the plan's approval is answered. */
  private turnCompleted(t: Turn, at: number): { evs: Event[]; after: () => void } {
    // Steered into the turn, never shown as an item.
    const evs: Event[] = this.host.steers.map((m) => queuedEvent(m, QueuedState.Taken, false));
    this.host.steers = [];
    if (t.status !== 'completed') {
      for (const id of [...this.host.items.keys()].sort()) {
        const oi = this.host.items.get(id)!;
        if (oi.shown) evs.push(this.cancelledEvent(id, oi));
      }
    }
    const plan = this.plan;
    this.plan = { id: '', text: '' };
    const keep = this.host.keepQueueOnInterrupt;
    const drain = this.host.drainOnInterrupt;
    this.host.keepQueueOnInterrupt = false;
    this.host.drainOnInterrupt = false;
    let cancelledQueue: Message[] = [];
    let next: Message | undefined;
    if (t.status === 'interrupted') {
      if (!keep) {
        cancelledQueue = this.host.queue;
        this.host.queue = [];
      } else if (drain) {
        next = this.host.queue.shift();
      }
    } else {
      next = this.host.queue.shift();
    }
    const lastErr = this.lastErr;
    this.host.active = false;
    this.host.turn = '';
    this.host.turnMode = '';
    this.host.compacting = false;
    this.host.promptId = '';
    this.host.skipUser = false;
    this.lastErr = null;
    const flush = this.flushUsage(true)!;
    evs.push(turnEnd(t, lastErr, at));
    if (
      t.status === 'completed' &&
      plan.text !== '' &&
      this.host.st.mode === Mode.Plan &&
      !next &&
      this.host.queue.length === 0 &&
      !this.host.closing
    ) {
      // The turn ends first: its end cancels what was asked in it.
      const launchPlan = this.host.startPlanAsk(plan.id, plan.text);
      return {
        evs,
        after: () => {
          flush();
          this.host.syncBgAfterTurn();
          launchPlan();
        },
      };
    }
    return {
      evs,
      after: () => {
        flush();
        this.host.syncBgAfterTurn();
        if (cancelledQueue.length > 0) {
          this.host.emit(...cancelledQueue.map((m) => queuedEvent(m, QueuedState.Cancelled, false)));
          return;
        }
        if (next) void this.host.sendQueued([next]);
      },
    };
  }

  /** Takes a rolling update of the account's rate limits: a window it does
   * not state keeps its last value. */
  private rateLimits(r: RateLimitSnapshot): void {
    const id = typeof r.limitId === 'string' && r.limitId !== '' ? cutText(r.limitId, 64) : 'codex';
    if (!this.limits.has(id) && this.limits.size >= 16) return;
    const old = this.limits.get(id) ?? [];
    const label = typeof r.limitName === 'string' ? cutText(r.limitName, 128) : '';
    const out: chat.Limit[] = [];
    for (const [w, suffix] of [
      [r.primary, '.primary'],
      [r.secondary, '.secondary'],
    ] as const) {
      const lid = id + suffix;
      if (!isObj(w)) {
        const kept = old.find((l) => l.id === lid);
        if (kept) out.push(kept);
        continue;
      }
      const l: chat.Limit = { id: lid, ...(label ? { label } : {}), usedPercent: typeof w.usedPercent === 'number' ? w.usedPercent : 0 };
      if (typeof w.resetsAt === 'number' && w.resetsAt !== 0) l.resetsAt = w.resetsAt;
      if (typeof w.windowDurationMins === 'number' && w.windowDurationMins !== 0) l.windowMinutes = w.windowDurationMins;
      out.push(l);
    }
    this.limits.set(id, out);
    this.dirty = true;
  }

  /** What sends the usage to the host, when it changed and the last went
   * usageEvery ago or force; null for nothing. */
  private flushUsage(force: boolean): (() => void) | null {
    if (!this.dirty || (!force && Date.now() - this.flushed < this.host.timing.usageEvery)) return force ? () => {} : null;
    this.dirty = false;
    this.flushed = Date.now();
    const u: Usage = { ...this.usage };
    const limits = [...this.limits.keys()].sort().flatMap((id) => this.limits.get(id)!.map((l) => ({ ...l })));
    if (limits.length > 0) u.limits = limits;
    return () => this.host.sink.update((c) => void (c.usage = u));
  }
}
