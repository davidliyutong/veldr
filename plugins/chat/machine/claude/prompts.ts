// Prompt dispatch, adapter-side FIFO queue, mid-turn steering, interruption,
// withdrawal (cancelQueued / cancel), and manual compaction (/compact) for a
// Claude session.
import { randomUUID } from 'node:crypto';
import type { Query, SDKUserMessage } from '../../../../backend/machine/claudeTypes.ts';
import { Notice } from '../../../../backend/shared/proto/agentproto/index.ts';
import * as chat from '../../../../backend/shared/proto/chatproto/index.ts';
import { Code, EventType, QueuedState, TurnState, type Event } from '../../../../backend/shared/proto/chatproto/index.ts';
import type { PromptParams } from '../adapter.ts';
import { claudeContent, textBlock } from './content.ts';
import { MAX_PENDING_PROMPTS, asError, busy, orAbort, perr, type Run } from './run.ts';
import { cancelAsyncMessage } from './sdk.ts';

/** A message of the user's sent to the program. */
export interface Sent {
  uuid: string;
  message: string;
  clientId: string;
  content: unknown[];
  /** It was sent while a turn ran; the program took it. */
  queued: boolean;
  taken: boolean;
}

/** A message held in the adapter's FIFO queue while a turn runs (default
 * Delivery.Queue), withdrawn cleanly via cancelQueued or promoted via
 * steerQueued before ever reaching Claude Code's stdin. */
export interface QueuedPrompt {
  uuid: string;
  message: string;
  clientId: string;
  content: unknown[];
  sdkContent: unknown[];
}

/** Narrow session seam needed by PromptManager. */
export interface PromptHost {
  readonly cwd: string;
  sessionId(): string;
  inTurn(): boolean;
  canDrain(): boolean;
  isClosed(): boolean;
  activeRun(): Run | null;
  current(): Run;
  call<T>(run: Run, what: string, f: (q: Query) => Promise<T>, signal?: AbortSignal): Promise<T>;
  emit(ev: Event): void;
  notice(name: string, params?: unknown, entryUuid?: string): void;
  startTurn(): void;
  ensureTurn(): void;
  endTurn(ev: Event): void;
  waitTurnEnd(signal: AbortSignal): Promise<void>;
  markUsageStale(): void;
}

/** Builds a chatproto Queued event from a sent or pending user message. */
export function queuedEvent(
  state: string,
  m: Pick<Sent, 'uuid' | 'message' | 'clientId' | 'content'>,
  content: boolean,
  steered = false,
): Event {
  const ev: Event = { t: EventType.Queued, state };
  if (m.message) ev.message = m.message;
  if (steered) ev.steered = true;
  if (content) ev.content = m.content;
  if (m.clientId) ev.clientId = m.clientId;
  if (state === QueuedState.Taken && m.uuid) {
    ev.item = m.uuid;
    ev.entryUuid = m.uuid;
  }
  return ev;
}

/** A message of the user's as the program takes it. */
export function userLine(sessionId: string, uuid: string, content: unknown[]): SDKUserMessage {
  return {
    type: 'user',
    message: { role: 'user', content },
    parent_tool_use_id: null,
    session_id: sessionId,
    uuid,
    // A message the user typed: Claude Code treats one of no origin as
    // unattributed.
    origin: { kind: 'human' },
  } as unknown as SDKUserMessage;
}

/** Manages sent user messages, the adapter-side FIFO pendingQueue, and all
 * prompt/cancel/steer/interrupt/compact operations for a Claude session. */
export class PromptManager {
  private readonly host: PromptHost;
  /** The user's messages the program has not completed, by the uuid they
   * were sent with; byMessage maps the host's message ids to them. */
  private sent = new Map<string, Sent>();
  private byMessage = new Map<string, string>();
  /** Adapter-side FIFO queue of messages waiting for the current turn to end. */
  private pendingQueue: QueuedPrompt[] = [];
  /** Suppresses automatic pendingQueue drain during Delivery.Interrupt. */
  private interrupting = false;

  constructor(host: PromptHost) {
    this.host = host;
  }

  get isInterrupting(): boolean {
    return this.interrupting;
  }

  forget(m: Sent): void {
    this.sent.delete(m.uuid);
    if (this.byMessage.get(m.message) === m.uuid) this.byMessage.delete(m.message);
  }

  /** Marks a queued message (sent mid-turn via steer) as taken by the program. */
  taken(uuid: string): void {
    const m = this.sent.get(uuid);
    if (!m?.queued || m.taken) return;
    this.host.ensureTurn();
    m.taken = true;
    this.host.emit(queuedEvent(QueuedState.Taken, m, true));
    m.content = [];
  }

  /** Tells that the queued message uuid will not run. */
  withdrawn(uuid: string): void {
    const m = this.sent.get(uuid);
    if (!m || !m.queued || m.taken) return;
    this.forget(m);
    this.host.emit(queuedEvent(QueuedState.Cancelled, m, false));
  }

  /** Removes a completed message reported by command_lifecycle. */
  complete(uuid: string): void {
    const m = this.sent.get(uuid);
    if (m) this.forget(m);
  }

  /** Withdraws and forgets a message cancelled by command_lifecycle. */
  cancelByUuid(uuid: string): void {
    const m = this.sent.get(uuid);
    this.withdrawn(uuid);
    if (m) this.forget(m);
  }

  /** Releases non-queued or already-taken sent messages when a turn finishes. */
  clearCompletedOnTurnEnd(): void {
    for (const m of this.sent.values()) if (!m.queued || m.taken) this.forget(m);
  }

  /** Schedules FIFO draining of the next queued prompt after a turn ends. */
  scheduleDrain(): void {
    if (this.host.canDrain() && !this.interrupting && this.pendingQueue.length > 0) queueMicrotask(() => void this.drainNext());
  }

  /** Withdraws all pending and queued messages when the session finishes. */
  cancelAllOnFinish(): void {
    for (const u of [...this.sent.keys()].sort()) this.withdrawn(u);
    this.sent.clear();
    this.byMessage.clear();
    for (const q of this.pendingQueue.splice(0)) this.host.emit(queuedEvent(QueuedState.Cancelled, q, false));
  }

  /** Clears all tracked prompts and queued entries on process restart. */
  reset(): void {
    this.sent.clear();
    this.byMessage.clear();
    this.pendingQueue.length = 0;
  }

  /** Pops one message FIFO from pendingQueue and starts the next turn with it. */
  async drainNext(): Promise<void> {
    if (!this.host.canDrain() || this.interrupting || this.host.inTurn()) return;
    const run = this.host.activeRun();
    if (!run || run.silent) return;
    const q = this.pendingQueue.shift();
    if (!q) return;
    const m: Sent = { uuid: q.uuid, message: q.message, clientId: q.clientId, content: [], queued: false, taken: true };
    this.sent.set(m.uuid, m);
    if (m.message) this.byMessage.set(m.message, m.uuid);
    this.host.emit(queuedEvent(QueuedState.Taken, q, true));
    this.host.startTurn();
    try {
      await run.prompts.send(userLine(this.host.sessionId(), m.uuid, q.sdkContent));
    } catch (e) {
      if (this.sent.get(m.uuid) === m) {
        this.forget(m);
        if (this.host.inTurn()) this.host.endTurn({ t: EventType.Turn, state: TurnState.Error, error: asError(e, Code.Ended) });
      }
    }
  }

  /** Sends the user's message: a turn (its start event; the prompt's user
   * event is the host's when it recorded it, else told here first), or
   * while one runs:
   * - Delivery.Queue (default): held in the adapter's FIFO pendingQueue so
   *   cancelQueued is 100% reliable before Claude folds it mid-turn, popped
   *   one message per turn when the active turn ends;
   * - Delivery.Steer: written immediately to run.prompts so Claude folds it
   *   into the running turn;
   * - Delivery.Interrupt: cancels only the active turn (preserving unrelated
   *   pendingQueue messages) and starts this prompt immediately. */
  async prompt(p: PromptParams, signal: AbortSignal): Promise<void> {
    const run = this.host.current();
    signal.throwIfAborted();
    if (this.sent.size + this.pendingQueue.length >= MAX_PENDING_PROMPTS) throw busy();
    const wireBlocks = p.handoffContext ? [textBlock(p.handoffContext), ...p.content] : p.content;
    const content = claudeContent(wireBlocks, this.host.cwd);
    const uuid = p.uuid || randomUUID();
    const delivery = p.delivery ?? chat.Delivery.Queue;

    if (this.host.inTurn()) {
      if (delivery === chat.Delivery.Queue) {
        const q: QueuedPrompt = { uuid, message: p.message, clientId: p.clientId, content: p.content, sdkContent: content };
        this.pendingQueue.push(q);
        this.host.emit(queuedEvent(QueuedState.Waiting, q, true));
        return;
      }
      if (delivery === chat.Delivery.Interrupt) {
        if (this.interrupting) throw busy();
        this.interrupting = true;
        try {
          await this.cancel(signal, { keepQueue: true });
          await this.host.waitTurnEnd(signal);
          const runNow = this.host.current();
          await this.sendFreshTurn(
            runNow,
            { uuid, message: p.message, clientId: p.clientId, content: p.content, sdkContent: content },
            p.recorded,
            signal,
          );
          return;
        } finally {
          this.interrupting = false;
          if (!this.host.inTurn()) this.scheduleDrain();
        }
      }
      // Delivery.Steer: write directly to run.prompts mid-turn.
      const m: Sent = { uuid, message: p.message, clientId: p.clientId, content: p.content, queued: true, taken: false };
      this.sent.set(m.uuid, m);
      if (p.message) this.byMessage.set(p.message, m.uuid);
      this.host.emit(queuedEvent(QueuedState.Waiting, m, true, true));
      await this.sendSteered(run, m, content, signal);
      return;
    }

    await this.sendFreshTurn(
      run,
      { uuid, message: p.message, clientId: p.clientId, content: p.content, sdkContent: content },
      p.recorded,
      signal,
    );
  }

  /** Interrupts the running turn, withdrawing queued messages unless
   * opts.keepQueue is true; the program cancels the permissions it waits for. */
  async cancel(signal: AbortSignal, opts?: { keepQueue?: boolean }): Promise<void> {
    const run = this.host.current();
    if (!opts?.keepQueue && this.pendingQueue.length > 0) {
      for (const q of this.pendingQueue.splice(0)) this.host.emit(queuedEvent(QueuedState.Cancelled, q, false));
    }
    if (!this.host.inTurn()) return;
    const queued = [...this.sent.values()]
      .filter((m) => m.queued && !m.taken)
      .map((m) => m.uuid)
      .sort();
    for (const u of queued) await this.withdraw(run, u, signal).catch(() => false);
    const r = await this.host.call(run, 'interrupt', (q) => q.interrupt(), signal);
    for (const u of r?.still_queued ?? []) {
      const m = this.sent.get(u);
      if (m && m.queued && !m.taken) await this.withdraw(run, u, signal).catch(() => false);
    }
  }

  /** Withdraws the queued message uuid; false when the program had taken
   * it. */
  async withdraw(run: Run, uuid: string, signal: AbortSignal): Promise<boolean> {
    const ok = await this.host.call(run, 'cancel_async_message', (q) => cancelAsyncMessage(q, uuid), signal);
    if (ok) this.withdrawn(uuid);
    return ok;
  }

  /** Withdraws a queued message before the program takes it. */
  async cancelQueued(message: string, signal: AbortSignal): Promise<void> {
    const run = this.host.current();
    const idx = this.pendingQueue.findIndex((q) => q.message === message);
    if (idx >= 0) {
      const [q] = this.pendingQueue.splice(idx, 1);
      this.host.emit(queuedEvent(QueuedState.Cancelled, q!, false));
      return;
    }
    const uuid = this.byMessage.get(message) ?? '';
    const m = this.sent.get(uuid);
    const notFound = perr(Code.NotFound, 'claude: no such queued message');
    if (!m || !m.queued || m.taken) throw notFound;
    if (!(await this.withdraw(run, uuid, signal))) throw notFound;
  }

  /** Promotes an already-queued message from pendingQueue to steer into the
   * active turn or interrupt the active turn and run immediately. Steering a
   * message already steered (Claude Code holds it until the turn's next
   * step: Event.steered) does nothing. */
  async steerQueued(message: string, delivery: 'steer' | 'interrupt', signal: AbortSignal): Promise<void> {
    const run = this.host.current();
    signal.throwIfAborted();
    const idx = this.pendingQueue.findIndex((q) => q.message === message);
    if (idx < 0) {
      const m = this.sent.get(this.byMessage.get(message) ?? '');
      if (delivery === 'steer' && m?.queued && !m.taken) return;
      throw perr(Code.NotFound, 'claude: no such queued message');
    }
    if (delivery === 'interrupt' && this.interrupting) throw busy();
    const [q] = this.pendingQueue.splice(idx, 1);
    const item = q!;

    if (!this.host.inTurn()) {
      await this.sendTakenTurn(run, item, signal);
      return;
    }

    if (delivery === 'steer') {
      const m: Sent = {
        uuid: item.uuid,
        message: item.message,
        clientId: item.clientId,
        content: item.content,
        queued: true,
        taken: false,
      };
      this.sent.set(m.uuid, m);
      if (m.message) this.byMessage.set(m.message, m.uuid);
      // Still waiting, now in Claude Code's hands: the page offers no second steer.
      this.host.emit(queuedEvent(QueuedState.Waiting, m, false, true));
      await this.sendSteered(run, m, item.sdkContent, signal);
      return;
    }

    // delivery === 'interrupt'
    this.interrupting = true;
    let started = false;
    try {
      await this.cancel(signal, { keepQueue: true });
      await this.host.waitTurnEnd(signal);
      const runNow = this.host.current();
      await this.sendTakenTurn(runNow, item, signal, () => {
        started = true;
      });
    } catch (e) {
      if (!started) {
        if (!this.host.isClosed()) this.pendingQueue.unshift(item);
        else this.host.emit(queuedEvent(QueuedState.Cancelled, item, false));
      }
      throw e;
    } finally {
      this.interrupting = false;
      if (!this.host.inTurn()) this.scheduleDrain();
    }
  }

  /** Compacts the conversation: the /compact command, a turn of its own.
   * Refused while a turn runs. */
  async compact(signal: AbortSignal, instructions?: string): Promise<void> {
    const run = this.host.current();
    signal.throwIfAborted();
    if (this.host.inTurn() || this.sent.size + this.pendingQueue.length >= MAX_PENDING_PROMPTS) throw busy();
    const extra = typeof instructions === 'string' ? instructions.trim() : '';
    const cmd = extra !== '' ? `/compact ${extra}` : '/compact';
    const m: Sent = { uuid: randomUUID(), message: '', clientId: '', content: [], queued: false, taken: false };
    this.sent.set(m.uuid, m);
    this.host.markUsageStale();
    this.host.startTurn();
    this.host.notice(Notice.Command, extra !== '' ? { name: '/compact', instructions: extra } : { name: '/compact' });
    try {
      await orAbort(run.prompts.send(userLine(this.host.sessionId(), m.uuid, [textBlock(cmd)])), signal);
    } catch (e) {
      if (signal.aborted) throw e;
      this.sent.delete(m.uuid);
      this.host.endTurn({ t: EventType.Turn, state: TurnState.Error, error: asError(e, Code.Ended) });
      throw e;
    }
  }

  private async sendFreshTurn(run: Run, item: QueuedPrompt, recorded: boolean, signal: AbortSignal): Promise<void> {
    const m: Sent = { uuid: item.uuid, message: item.message, clientId: item.clientId, content: [], queued: false, taken: false };
    this.sent.set(m.uuid, m);
    if (item.message) this.byMessage.set(item.message, m.uuid);
    if (!recorded) {
      const ev: Event = { t: EventType.User, content: item.content, item: item.uuid, entryUuid: item.uuid };
      if (item.clientId) ev.clientId = item.clientId;
      this.host.emit(ev);
    }
    this.host.startTurn();
    try {
      await orAbort(run.prompts.send(userLine(this.host.sessionId(), m.uuid, item.sdkContent)), signal);
    } catch (e) {
      if (signal.aborted) throw e;
      if (this.sent.get(m.uuid) === m) {
        this.forget(m);
        if (this.host.inTurn()) this.host.endTurn({ t: EventType.Turn, state: TurnState.Error, error: asError(e, Code.Ended) });
      }
      throw e;
    }
  }

  private async sendTakenTurn(run: Run, item: QueuedPrompt, signal: AbortSignal, onStarted?: () => void): Promise<void> {
    const m: Sent = { uuid: item.uuid, message: item.message, clientId: item.clientId, content: [], queued: false, taken: true };
    this.sent.set(m.uuid, m);
    if (m.message) this.byMessage.set(m.message, m.uuid);
    onStarted?.();
    this.host.emit(queuedEvent(QueuedState.Taken, item, true));
    this.host.startTurn();
    try {
      await orAbort(run.prompts.send(userLine(this.host.sessionId(), m.uuid, item.sdkContent)), signal);
    } catch (e) {
      if (signal.aborted) throw e;
      if (this.sent.get(m.uuid) === m) {
        this.forget(m);
        if (this.host.inTurn()) this.host.endTurn({ t: EventType.Turn, state: TurnState.Error, error: asError(e, Code.Ended) });
      }
      throw e;
    }
  }

  private async sendSteered(run: Run, m: Sent, sdkContent: unknown[], signal: AbortSignal): Promise<void> {
    try {
      await orAbort(run.prompts.send(userLine(this.host.sessionId(), m.uuid, sdkContent)), signal);
    } catch (e) {
      if (signal.aborted) throw e;
      if (this.sent.get(m.uuid) === m) {
        this.forget(m);
        this.host.emit(queuedEvent(QueuedState.Cancelled, m, false));
      }
      throw e;
    }
  }
}
