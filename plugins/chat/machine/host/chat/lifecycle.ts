// Explicit discriminated-union ChatPhase state machine governing a Chat's
// runtime lifecycle: idle, starting, active, rewinding, closing, and stopped.
import * as chat from '../../../../../backend/shared/proto/chatproto/index.ts';
import type { Session } from '../../adapter.ts';

/** The six lifecycle phases of a Chat. */
export type ChatPhaseKind = 'idle' | 'starting' | 'active' | 'rewinding' | 'closing' | 'stopped';

/** A start of a chat's agent. */
export interface Start {
  gen: number;
  abort: AbortController;
  done: Promise<void>;
  resolve: () => void;
  err?: chat.ChatError;
}

/** Discriminated union describing the chat's exact lifecycle phase and its
 * phase-specific invariants. */
export type ChatPhase =
  | { readonly kind: 'idle'; rest: string }
  | {
      readonly kind: 'starting';
      readonly start: Start;
      readonly returnToRewind: boolean;
      pendingTurn: boolean;
      rest: string;
    }
  | {
      readonly kind: 'active';
      readonly sess: Session;
      turn: boolean;
      turnStarting: boolean;
      next: boolean;
      nextTaken: boolean;
      rest: string;
    }
  | {
      readonly kind: 'rewinding';
      sess: Session | null;
      rest: string;
    }
  | {
      readonly kind: 'closing';
      rest: string;
    }
  | {
      readonly kind: 'stopped';
      deleted: boolean;
      hostStopped: boolean;
      rest: string;
    };

/** Allowed phase transitions. `'stopped'` is strictly terminal. */
export const CHAT_TRANSITIONS: Readonly<Record<ChatPhaseKind, readonly ChatPhaseKind[]>> = {
  idle: ['starting', 'rewinding', 'closing', 'stopped'],
  starting: ['active', 'idle', 'rewinding', 'closing', 'stopped'],
  active: ['active', 'idle', 'rewinding', 'closing', 'stopped'],
  rewinding: ['starting', 'active', 'idle', 'closing', 'stopped'],
  closing: ['idle', 'stopped'],
  stopped: [],
};

/** Thrown when a caller attempts a lifecycle transition forbidden by
 * CHAT_TRANSITIONS or phase guards. */
export class InvalidChatTransitionError extends Error {
  readonly from: ChatPhaseKind;
  readonly to: ChatPhaseKind;
  readonly reason?: string;

  constructor(from: ChatPhaseKind, to: ChatPhaseKind, reason?: string) {
    super(`invalid chat phase transition: ${from} -> ${to}${reason ? ` (${reason})` : ''}`);
    this.name = 'InvalidChatTransitionError';
    this.from = from;
    this.to = to;
    this.reason = reason;
  }
}

/** Whether transitioning from `from` to `to` is permitted by CHAT_TRANSITIONS. */
export function canTransition(from: ChatPhaseKind, to: ChatPhaseKind): boolean {
  return CHAT_TRANSITIONS[from].includes(to);
}

/** Asserts that `from -> to` is permitted, throwing InvalidChatTransitionError otherwise. */
export function assertTransition(from: ChatPhaseKind, to: ChatPhaseKind, reason?: string): void {
  if (!canTransition(from, to)) throw new InvalidChatTransitionError(from, to, reason);
}

/** Pure derivation of the external protocol `chat.State` from the current
 * `ChatPhase` and whether any blocking permission/question waits. */
export function deriveChatState(phase: ChatPhase, hasBlockingPending: boolean): string {
  switch (phase.kind) {
    case 'starting':
      return chat.State.Starting;
    case 'active':
      if (hasBlockingPending) return chat.State.Waiting;
      if (phase.turn || phase.next) return chat.State.Working;
      return chat.State.Idle;
    case 'rewinding':
      if (phase.sess) return hasBlockingPending ? chat.State.Waiting : chat.State.Idle;
      return phase.rest || chat.State.Sleeping;
    case 'closing':
      return phase.rest || chat.State.Closed;
    case 'idle':
    case 'stopped':
      return phase.rest || chat.State.Sleeping;
  }
}

/** Result of detaching a running or starting agent from the lifecycle. */
export interface DetachedAgent {
  sess: Session | null;
  start: Start | null;
  wasTurn: boolean;
}

/** Stateful wrapper enforcing `CHAT_TRANSITIONS` and generation monotonicity
 * for a single `Chat`. */
export class ChatLifecycle {
  private _phase: ChatPhase;
  private _gen = 0;

  constructor(initialRest = '') {
    this._phase = { kind: 'idle', rest: initialRest };
  }

  get phase(): ChatPhase {
    return this._phase;
  }

  /** Monotonic agent generation number; callbacks from older generations are ignored. */
  get gen(): number {
    return this._gen;
  }

  get sess(): Session | null {
    if (this._phase.kind === 'active' || this._phase.kind === 'rewinding') return this._phase.sess;
    return null;
  }

  get starting(): boolean {
    return this._phase.kind === 'starting';
  }

  get start(): Start | null {
    return this._phase.kind === 'starting' ? this._phase.start : null;
  }

  get turn(): boolean {
    if (this._phase.kind === 'active') return this._phase.turn;
    if (this._phase.kind === 'starting') return this._phase.pendingTurn;
    return false;
  }

  get turnStarting(): boolean {
    return this._phase.kind === 'active' && this._phase.turnStarting;
  }

  get next(): boolean {
    return this._phase.kind === 'active' && this._phase.next;
  }

  get nextTaken(): boolean {
    return this._phase.kind === 'active' && this._phase.nextTaken;
  }

  get rewinding(): boolean {
    return this._phase.kind === 'rewinding' || (this._phase.kind === 'starting' && this._phase.returnToRewind);
  }

  get closing(): boolean {
    return this._phase.kind === 'closing';
  }

  get deleted(): boolean {
    return this._phase.kind === 'stopped' && this._phase.deleted;
  }

  get stopped(): boolean {
    return this._phase.kind === 'stopped' && this._phase.hostStopped;
  }

  get rest(): string {
    return this._phase.rest;
  }

  setRest(rest: string): void {
    this._phase.rest = rest;
  }

  /** Whether a turn runs, is starting, awaits queued follow-up, or waits on blocking UI. */
  isBusy(hasBlockingPending: boolean): boolean {
    return this.turn || this.turnStarting || this.next || hasBlockingPending;
  }

  /** Current external protocol `chat.State` derived from phase + pending state. */
  deriveState(hasBlockingPending: boolean): string {
    return deriveChatState(this._phase, hasBlockingPending);
  }

  private transition(next: ChatPhase, reason?: string): void {
    assertTransition(this._phase.kind, next.kind, reason);
    this._phase = next;
  }

  /** Transitions `idle | rewinding -> starting`, bumping `gen` and returning the Start token. */
  beginStart(): Start {
    const returnToRewind = this._phase.kind === 'rewinding';
    const rest = this._phase.rest;
    assertTransition(this._phase.kind, 'starting', 'beginStart');
    this._gen++;
    const { promise: done, resolve } = Promise.withResolvers<void>();
    const st: Start = { gen: this._gen, abort: new AbortController(), done, resolve };
    this._phase = { kind: 'starting', start: st, returnToRewind, pendingTurn: false, rest };
    return st;
  }

  /** Completes a matching start (`starting -> active`, or `starting -> rewinding`
   * when the start was initiated inside a rewind). Returns false if stale. */
  completeStart(gen: number, sess: Session): boolean {
    if (this._phase.kind !== 'starting' || this._gen !== gen || this._phase.start.gen !== gen) return false;
    const { start, returnToRewind, pendingTurn } = this._phase;
    start.abort.abort();
    if (returnToRewind) {
      this.transition({ kind: 'rewinding', sess, rest: chat.State.Sleeping }, 'completeStart(rewind)');
    } else {
      this.transition(
        {
          kind: 'active',
          sess,
          turn: pendingTurn,
          turnStarting: false,
          next: false,
          nextTaken: false,
          rest: chat.State.Sleeping,
        },
        'completeStart',
      );
    }
    return true;
  }

  /** Fails a matching start (`starting -> idle`, or `starting -> rewinding`
   * when initiated inside a rewind). Returns false if stale. */
  failStart(gen: number, rest: string = chat.State.Failed): boolean {
    if (this._phase.kind !== 'starting' || this._gen !== gen || this._phase.start.gen !== gen) return false;
    const { start, returnToRewind } = this._phase;
    start.abort.abort();
    if (returnToRewind) {
      this.transition({ kind: 'rewinding', sess: null, rest }, 'failStart(rewind)');
    } else {
      this.transition({ kind: 'idle', rest }, 'failStart');
    }
    return true;
  }

  /** Marks synchronous turn-start guard while awaiting prompt handoff preparation. */
  beginTurnStarting(): void {
    if (this._phase.kind !== 'active')
      throw new InvalidChatTransitionError(this._phase.kind, 'active', 'beginTurnStarting requires active');
    this._phase.turnStarting = true;
  }

  endTurnStarting(): void {
    if (this._phase.kind === 'active') this._phase.turnStarting = false;
  }

  /** Marks a turn as running (on active, or queued for completion on starting). */
  enterTurn(): void {
    if (this._phase.kind === 'active') {
      this._phase.turn = true;
      this._phase.next = false;
      this._phase.nextTaken = false;
    } else if (this._phase.kind === 'starting') {
      this._phase.pendingTurn = true;
    } else {
      throw new InvalidChatTransitionError(this._phase.kind, 'active', 'enterTurn requires active or starting');
    }
  }

  /** Marks the active turn as ended. */
  exitTurn(): void {
    if (this._phase.kind === 'active') this._phase.turn = false;
    else if (this._phase.kind === 'starting') this._phase.pendingTurn = false;
  }

  /** Transitions active session into awaiting-next-turn window for queued messages. */
  beginAwaitNext(): boolean {
    if (this._phase.kind !== 'active') return false;
    this._phase.next = true;
    this._phase.nextTaken = false;
    return true;
  }

  markNextTaken(): void {
    if (this._phase.kind === 'active' && this._phase.next) this._phase.nextTaken = true;
  }

  endAwaitNext(): void {
    if (this._phase.kind === 'active') {
      this._phase.next = false;
      this._phase.nextTaken = false;
    }
  }

  /** Enters `'rewinding'` from `'idle'` or an idle `'active'` session. */
  beginRewind(hasBlockingPending: boolean): void {
    if (this._phase.kind === 'active' && this.isBusy(hasBlockingPending)) {
      throw new InvalidChatTransitionError('active', 'rewinding', 'cannot rewind while busy');
    }
    const sess = this._phase.kind === 'active' ? this._phase.sess : null;
    const rest = this._phase.rest;
    this.transition({ kind: 'rewinding', sess, rest }, 'beginRewind');
  }

  /** Exits `'rewinding'` back into `'active'` (if a session is live) or `'idle'`.
   * Safe no-op if the chat already transitioned to `'stopped'` during rewind. */
  endRewind(): void {
    if (this._phase.kind === 'stopped') return;
    if (this._phase.kind !== 'rewinding') throw new InvalidChatTransitionError(this._phase.kind, 'idle', 'endRewind requires rewinding');
    const { sess, rest } = this._phase;
    if (sess) {
      this.transition({ kind: 'active', sess, turn: false, turnStarting: false, next: false, nextTaken: false, rest }, 'endRewind(active)');
    } else {
      this.transition({ kind: 'idle', rest }, 'endRewind(idle)');
    }
  }

  /** Begins agent teardown: bumps `gen`, aborts any in-flight start, extracts
   * the session and turn flag, and enters `'closing'` (unless already `'stopped'`
   * or `'rewinding'`, where `'rewinding'` keeps the rewind phase with `sess = null`). */
  beginDetach(rest: string): DetachedAgent {
    this._gen++;
    if (this._phase.kind === 'stopped') {
      return { sess: null, start: null, wasTurn: false };
    }
    if (this._phase.kind === 'rewinding') {
      const sess = this._phase.sess;
      this._phase.sess = null;
      this._phase.rest = rest;
      return { sess, start: null, wasTurn: false };
    }
    let sess: Session | null = null;
    let start: Start | null = null;
    let wasTurn = false;
    if (this._phase.kind === 'starting') {
      start = this._phase.start;
      start.abort.abort();
      wasTurn = this._phase.pendingTurn;
    } else if (this._phase.kind === 'active') {
      sess = this._phase.sess;
      wasTurn = this._phase.turn;
    }
    if (this._phase.kind !== 'closing') {
      this.transition({ kind: 'closing', rest }, 'beginDetach');
    } else {
      this._phase.rest = rest;
    }
    return { sess, start, wasTurn };
  }

  /** Completes teardown from `'closing' -> 'idle'` with resting state `rest`.
   * No-op when in `'rewinding'` or `'stopped'`. */
  finishDetach(rest: string): void {
    if (this._phase.kind === 'closing') {
      this.transition({ kind: 'idle', rest }, 'finishDetach');
    }
  }

  /** Transitions to terminal `'stopped'` marked as deleted. Idempotent once stopped. */
  markDeleted(): void {
    if (this._phase.kind === 'stopped') {
      this._phase.deleted = true;
      return;
    }
    const rest = this._phase.rest;
    this.transition({ kind: 'stopped', deleted: true, hostStopped: false, rest }, 'markDeleted');
  }

  /** Transitions to terminal `'stopped'` marked as host-stopped. Idempotent once stopped. */
  markHostStopped(): void {
    if (this._phase.kind === 'stopped') {
      this._phase.hostStopped = true;
      return;
    }
    const rest = this._phase.rest;
    this.transition({ kind: 'stopped', deleted: false, hostStopped: true, rest }, 'markHostStopped');
  }
}
