// Turn, prompt, steering, FIFO queuing, interrupt, compaction, rewind, and
// history-injection lifecycle for a Codex app-server session.
import { Notice } from '../../../../backend/shared/proto/agentproto/index.ts';
import * as chat from '../../../../backend/shared/proto/chatproto/index.ts';
import { ChatProtoError, Code, EventType, QueuedState, TurnState, type Event } from '../../../../backend/shared/proto/chatproto/index.ts';
import type { HandoffMessage, PromptParams, RewindParams, RewindResult } from '../adapter.ts';
import type { ClientRequests, ResponseItem, UserInput } from './appserver.gen.ts';
import { turnParams, type Settings } from './config.ts';
import { isObj, noticeEvent, toUserInput } from './mapping.ts';
import { AbortedError, METHOD_NOT_FOUND, RpcError } from './rpc.ts';
import {
  MAX_QUEUE,
  callError,
  errEnded,
  isCompact,
  newID,
  perr,
  queuedEvent,
  sleep,
  until,
  userEvent,
  wireBlocks,
  type AppServer,
  type Child,
  type CodexTiming,
  type Lock,
  type Message,
  type OpenItem,
  type Pending,
  type PlanAsk,
} from './protocol.ts';

/** Narrow session surface needed to drive turns, queues, compaction, rewind,
 * and history injection. */
export interface TurnHost {
  readonly ended: boolean;
  readonly closing: boolean;
  readonly thread: string;
  readonly cwd: string;
  readonly srv: AppServer | null;
  readonly st: Settings;
  readonly timing: CodexTiming;
  readonly signal: AbortSignal;
  readonly lock: Lock;
  readonly ask: PlanAsk | null;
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
  emit(...evs: Event[]): void;
  logf(line: string): void;
  commandRuns(): boolean;
  restart(): Promise<void>;
  supersedeAsyncAsk(): void;
  takePending(blockingOnly?: boolean): Pending[];
  markUsageStaleForCompact(): void;
  resetNotificationsForRewind(): void;
  clearTasksForRewind(): void;
}

/** Coordinates turn starts, mid-turn steering, FIFO queues, interrupts,
 * compaction, rewind, and direct handoff history injection. */
export class TurnController {
  private readonly host: TurnHost;

  constructor(host: TurnHost) {
    this.host = host;
  }

  /** Starts a turn; while one runs, p.delivery selects FIFO queuing (default,
   * withdrawable via cancelQueued), mid-turn steering (turn/steer), or
   * interrupting the active turn while preserving unrelated queued messages.
   * A prompt while a plan waits for its approval keeps planning with it. A
   * prompt that starts a turn is the host's to tell (its user event) when it
   * recorded it, else told here before the turn starts; one sent while a turn
   * runs or a permission waits is told here: queued, then taken once the
   * agent took it (the user's message from then on), or cancelled. */
  async prompt(p: PromptParams, signal: AbortSignal): Promise<void> {
    if (isCompact(p.content)) return this.compact(signal);
    const input = toUserInput(wireBlocks(p.content, p.handoffContext));
    const delivery = p.delivery ?? chat.Delivery.Queue;
    const msg: Message = {
      content: p.content,
      ...(p.handoffContext ? { handoffContext: p.handoffContext } : {}),
      message: p.message || newID(),
      clientId: p.clientId,
    };
    let doInterrupt = false;
    if (!(await this.host.lock.acquire(signal))) throw new ChatProtoError(callError(new AbortedError(signal.reason)));
    try {
      if (this.host.ended || this.host.closing) throw errEnded();
      this.host.supersedeAsyncAsk();
      const a = this.host.ask;
      if (a) {
        // The host saw a permission waiting: the message is told as queued
        // and taken.
        a.superseded = true;
        a.ac.abort();
        await until(a.done, signal);
        // The host stored the message's user event, and stores the turn's
        // error.
        if (p.recorded) return await this.startTurn(input, msg.message, signal);
        this.host.emit(queuedEvent(msg, QueuedState.Waiting, true), queuedEvent(msg, QueuedState.Taken, false));
        return await this.startTold(input, msg.message, signal);
      }
      if (!this.host.active && p.recorded) return await this.startTurn(input, msg.message, signal);
      if (!this.host.active) {
        // The host saw a turn run, which ended meanwhile: the message starts
        // the next, told here.
        this.host.emit(userEvent(msg));
        return await this.startTold(input, msg.message, signal);
      }
      if (this.host.queue.length + this.host.steers.length >= MAX_QUEUE) throw perr(Code.Busy, 'too many messages wait for the turn');
      if (delivery === chat.Delivery.Interrupt) {
        this.host.queue.unshift(msg);
        this.host.emit(queuedEvent(msg, QueuedState.Waiting, true));
        this.host.keepQueueOnInterrupt = true;
        this.host.drainOnInterrupt = true;
        doInterrupt = true;
      } else if (delivery === chat.Delivery.Steer && this.host.turn !== '' && !this.host.compacting) {
        return await this.steerMessage(msg, input, true, signal);
      } else {
        this.host.queue.push(msg);
        this.host.emit(queuedEvent(msg, QueuedState.Waiting, true));
        return;
      }
    } finally {
      this.host.lock.release();
    }
    if (doInterrupt) {
      for (const pend of this.host.takePending(true)) pend.ac.abort();
      await this.interruptActiveTurn(signal);
    }
  }

  /** Steers msg into the active turn via turn/steer; the lock is held. When
   * restoreAt is set (steerQueued), an active-turn RPC rejection puts msg
   * back into host.queue and throws; otherwise (prompt delivery: steer) it
   * falls back to waiting in host.queue. */
  async steerMessage(msg: Message, input: UserInput[], emitWaiting: boolean, signal: AbortSignal, restoreAt?: number): Promise<void> {
    const c = this.host.srv!;
    const params: ClientRequests['turn/steer']['params'] = {
      threadId: this.host.thread,
      expectedTurnId: this.host.turn,
      clientUserMessageId: msg.message,
      input,
    };
    if (emitWaiting) this.host.emit(queuedEvent(msg, QueuedState.Waiting, true));
    this.host.steers.push(msg);
    try {
      await c.conn.call('turn/steer', params, signal);
      return;
    } catch (err) {
      const taken = !this.host.steers.some((m) => m.message === msg.message);
      this.host.steers = this.host.steers.filter((m) => m.message !== msg.message);
      // The turn ended meanwhile and told it taken.
      if (taken) return;
      if (err instanceof RpcError && err.message.startsWith('no active turn')) {
        // The turn ended before the message reached it: it starts the
        // next, which this session told as its message.
        this.host.emit(queuedEvent(msg, QueuedState.Taken, false));
        return await this.startTold(input, msg.message, signal);
      }
      if (err instanceof RpcError && this.host.active) {
        if (restoreAt !== undefined) {
          this.host.queue.splice(Math.min(restoreAt, this.host.queue.length), 0, msg);
          throw new ChatProtoError(callError(err));
        }
        // The turn takes no steering: the message waits for its end.
        this.host.queue.push(msg);
        return;
      }
      this.host.emit(queuedEvent(msg, QueuedState.Cancelled, false));
      throw new ChatProtoError(callError(err));
    }
  }

  /** Sends turn/start; the lock is held. */
  async startTurn(input: UserInput[], clientMessage: string, signal: AbortSignal): Promise<void> {
    if (this.host.ended || this.host.closing) throw errEnded();
    const params = turnParams(this.host.thread, this.host.cwd, clientMessage, input, this.host.st);
    this.host.active = true;
    this.host.turn = '';
    this.host.turnMode = this.host.st.mode;
    this.host.compacting = false;
    this.host.promptId = clientMessage;
    this.host.skipUser = true;
    const c = this.host.srv!;
    let res: ClientRequests['turn/start']['result'];
    try {
      res = await c.conn.call('turn/start', params, signal);
    } catch (err) {
      this.host.active = false;
      this.host.turnMode = '';
      this.host.promptId = '';
      this.host.skipUser = false;
      throw new ChatProtoError(callError(err));
    }
    if (this.host.active && this.host.turn === '' && isObj(res) && isObj(res.turn) && typeof res.turn.id === 'string')
      this.host.turn = res.turn.id;
  }

  /** Starts a turn whose message this session told the host (its user
   * event, or queued taken): a turn that does not start ends in an error
   * the log keeps, as the host does for the messages it told. The lock is
   * held. */
  private async startTold(input: UserInput[], clientMessage: string, signal: AbortSignal): Promise<void> {
    try {
      await this.startTurn(input, clientMessage, signal);
    } catch (err) {
      this.host.emit({ t: EventType.Turn, state: TurnState.Error, error: callError(err) });
      throw err;
    }
  }

  /** Starts a turn with the messages that waited for the last one's end. */
  async sendQueued(queue: Message[]): Promise<void> {
    // Never sent once the session ends: its end told the queue it had then,
    // not these.
    const unsent = () => this.host.emit(...queue.map((m) => queuedEvent(m, QueuedState.Cancelled, false)));
    if (!(await this.host.lock.acquire(this.host.signal))) return unsent();
    try {
      if (this.host.ended || this.host.closing) return unsent();
      if (this.host.active) {
        this.host.queue = [...queue, ...this.host.queue];
        return;
      }
      const input: UserInput[] = [];
      const evs: Event[] = [];
      for (const m of queue) {
        try {
          input.push(...toUserInput(wireBlocks(m.content, m.handoffContext)));
          evs.push(queuedEvent(m, QueuedState.Taken, false));
        } catch {
          evs.push(queuedEvent(m, QueuedState.Cancelled, false));
        }
      }
      this.host.emit(...evs);
      if (input.length === 0) return;
      try {
        await this.startTurn(input, queue[0]!.message, this.host.signal);
      } catch (e) {
        const message = callError(e).message;
        this.host.logf(`sending the queued messages: ${message}`);
        this.host.emit(noticeEvent(Notice.Error, '', { message }));
      }
    } finally {
      this.host.lock.release();
    }
  }

  /** Interrupts the running turn; the permissions and questions that wait
   * go with it, and the queued messages too unless opts.keepQueue is true.
   * A command the turn started still runs after the interrupt: the app-server
   * is started again if one does interruptGrace later. */
  async cancel(signal: AbortSignal, opts?: { keepQueue?: boolean }): Promise<void> {
    if (this.host.ended) return;
    const keepQueue = opts?.keepQueue === true;
    const ask = this.host.ask;
    this.host.supersedeAsyncAsk();
    let queue: Message[] = [];
    if (!keepQueue) {
      queue = this.host.queue;
      this.host.queue = [];
      this.host.keepQueueOnInterrupt = false;
      this.host.drainOnInterrupt = false;
    } else {
      this.host.keepQueueOnInterrupt = true;
      this.host.drainOnInterrupt = false;
    }
    const pend = this.host.takePending(keepQueue);
    const active = this.host.active;
    if (queue.length > 0) this.host.emit(...queue.map((m) => queuedEvent(m, QueuedState.Cancelled, false)));
    for (const p of pend) p.ac.abort();
    ask?.ac.abort();
    if (!active) return;
    await this.interruptActiveTurn(signal);
  }

  /** Sends turn/interrupt for the active turn and arms the interruptGrace
   * restart fallback if a shell command outlives the interrupt. */
  private async interruptActiveTurn(signal: AbortSignal): Promise<void> {
    // The turn's id comes with turn/start's answer (or turn/started, for a
    // compaction).
    while (this.host.turn === '' && this.host.active && !this.host.ended && !this.host.closing) await sleep(20, signal);
    const turn = this.host.turn;
    const c = this.host.srv;
    if (!this.host.active || turn === '' || !c) return;
    let err: unknown;
    try {
      await c.conn.call('turn/interrupt', { threadId: this.host.thread, turnId: turn }, signal);
    } catch (e) {
      err = e;
    }
    const timer = setTimeout(() => {
      if (!this.host.ended && !this.host.closing && !this.host.active && this.host.commandRuns()) void this.host.restart();
    }, this.host.timing.interruptGrace);
    timer.unref?.();
    if (err !== undefined) throw new ChatProtoError(callError(err));
  }

  /** Withdraws a message that waits for the turn's end; one steered into
   * the turn reached the agent already. */
  async cancelQueued(message: string): Promise<void> {
    const i = this.host.queue.findIndex((m) => m.message === message);
    if (i < 0) throw perr(Code.NotFound, 'no such queued message');
    const [m] = this.host.queue.splice(i, 1);
    this.host.emit(queuedEvent(m!, QueuedState.Cancelled, false));
  }

  /** Promotes an already-queued message to steer into the active turn or
   * interrupt the active turn and run next while keeping other queued
   * messages in order. */
  async steerQueued(message: string, delivery: 'steer' | 'interrupt', signal: AbortSignal): Promise<void> {
    let doInterrupt = false;
    if (!(await this.host.lock.acquire(signal))) throw new ChatProtoError(callError(new AbortedError(signal.reason)));
    try {
      if (this.host.ended || this.host.closing) throw errEnded();
      const i = this.host.queue.findIndex((m) => m.message === message);
      if (i < 0) throw perr(Code.NotFound, 'no such queued message');
      const [msg] = this.host.queue.splice(i, 1);
      const input = toUserInput(wireBlocks(msg!.content, msg!.handoffContext));
      if (!this.host.active) {
        this.host.emit(queuedEvent(msg!, QueuedState.Taken, false));
        return await this.startTold(input, msg!.message, signal);
      }
      if (delivery === chat.Delivery.Interrupt) {
        this.host.queue.unshift(msg!);
        this.host.keepQueueOnInterrupt = true;
        this.host.drainOnInterrupt = true;
        doInterrupt = true;
      } else {
        if (this.host.turn === '' || this.host.compacting) {
          this.host.queue.splice(i, 0, msg!);
          throw perr(Code.Busy, 'the active turn cannot be steered right now');
        }
        return await this.steerMessage(msg!, input, false, signal, i);
      }
    } finally {
      this.host.lock.release();
    }
    if (doInterrupt) {
      for (const pend of this.host.takePending(true)) pend.ac.abort();
      await this.interruptActiveTurn(signal);
    }
  }

  /** Appends structured handoff messages directly into this thread's model-visible
   * history via `thread/inject_items` without starting a user turn. Throws
   * Code.Unsupported when the running Codex version does not implement the method. */
  async injectHistory(messages: readonly HandoffMessage[], signal: AbortSignal): Promise<void> {
    if (messages.length === 0) return;
    if (!(await this.host.lock.acquire(signal))) throw new ChatProtoError(callError(new AbortedError(signal.reason)));
    try {
      if (this.host.ended || this.host.closing) throw errEnded();
      if (this.host.active || this.host.ask) throw perr(Code.Busy, 'a turn runs');
      const c = this.host.srv;
      if (!c || this.host.thread === '') throw errEnded();
      const items: ResponseItem[] = messages.map((m) =>
        m.role === 'assistant'
          ? { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: m.text }] }
          : { type: 'message', role: 'user', content: [{ type: 'input_text', text: m.text }] },
      );
      try {
        await c.conn.call('thread/inject_items', { threadId: this.host.thread, items }, signal);
      } catch (e) {
        if (e instanceof RpcError && (e.code === METHOD_NOT_FOUND || /method not found|unknown variant|unsupported/i.test(e.message))) {
          throw perr(Code.Unsupported, 'codex: thread/inject_items is not supported by this version');
        }
        throw new ChatProtoError(callError(e));
      }
    } finally {
      this.host.lock.release();
    }
  }

  /** Rewinds an idle thread to just before p.beforeTurnId via thread/revert. */
  async rewind(p: RewindParams, signal: AbortSignal): Promise<RewindResult> {
    if (!(await this.host.lock.acquire(signal))) throw new ChatProtoError(callError(new AbortedError(signal.reason)));
    try {
      if (this.host.ended || this.host.closing) throw errEnded();
      if (this.host.active || this.host.ask) throw perr(Code.Busy, 'a turn runs');
      if (!p.beforeTurnId) throw perr(Code.BadRequest, 'codex: beforeTurnId is required for rewind');
      const c = this.host.srv!;
      try {
        await c.conn.call('thread/revert', { threadId: this.host.thread, beforeTurnId: p.beforeTurnId }, signal);
      } catch (e) {
        throw new ChatProtoError(callError(e));
      }
      this.host.resetNotificationsForRewind();
      this.host.supersedeAsyncAsk();
      for (const pend of this.host.takePending()) pend.ac.abort();
      this.host.items.clear();
      this.host.children.clear();
      this.host.clearTasksForRewind();
      return { sessionId: this.host.thread };
    } finally {
      this.host.lock.release();
    }
  }

  /** Compacts the thread's context: Codex does it in a turn of its own. */
  async compact(signal: AbortSignal): Promise<void> {
    if (!(await this.host.lock.acquire(signal))) throw new ChatProtoError(callError(new AbortedError(signal.reason)));
    try {
      if (this.host.ended || this.host.closing) throw errEnded();
      if (this.host.active || this.host.ask) throw perr(Code.Busy, 'a turn runs');
      this.host.active = true;
      this.host.turn = '';
      this.host.compacting = true;
      this.host.markUsageStaleForCompact();
      this.host.promptId = '';
      this.host.skipUser = false;
      const c = this.host.srv!;
      try {
        await c.conn.call('thread/compact/start', { threadId: this.host.thread }, signal);
      } catch (err) {
        if (this.host.turn === '') {
          this.host.active = false;
          this.host.compacting = false;
        }
        throw new ChatProtoError(callError(err));
      }
    } finally {
      this.host.lock.release();
    }
  }
}
