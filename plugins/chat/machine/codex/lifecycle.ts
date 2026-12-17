// Single-turn discriminated-union lifecycle for a Codex app-server session.
// Models idle, prompt, and compact turns together with their per-turn echo,
// mid-turn steers, and interrupt queue policy so illegal flag combinations
// (e.g. compacting while idle, steers while compacting, or drain-without-keep)
// cannot be constructed.
import type { Message } from './protocol.ts';

/** How queued prompts behave if the active turn completes as interrupted:
 * - 'cancel': withdraw all queued prompts (default interrupt)
 * - 'keep': keep queued prompts without draining immediately (cancel with keepQueue)
 * - 'drain': keep queued prompts and immediately drain the front message (Delivery.Interrupt) */
export type InterruptQueuePolicy = 'cancel' | 'keep' | 'drain';

/** Delivery state of a mid-turn turn/steer request on an active prompt turn:
 * - 'sending': turn/steer sent, RPC reply not yet read;
 * - 'accepted': server accepted the steer, userMessage echo not yet seen. */
export type Steer = { readonly msg: Message; readonly state: 'sending' | 'accepted' };

/** Mutually exclusive single-turn states of a Codex session. */
export type CodexTurn =
  | { readonly kind: 'idle' }
  | {
      readonly kind: 'prompt';
      /** Stable monotonic identity of this turn from start through completion. */
      readonly seq: number;
      /** Empty until turn/started notification or turn/start reply supplies the id. */
      readonly turnId: string;
      /** Permission mode active when the turn started (for mid-turn mode upgrades). */
      readonly mode: string;
      /** Expected echo of the prompt that started this turn; null once consumed or unsolicited. */
      readonly promptEcho: { readonly clientId: string } | null;
      /** Messages steered into this turn via turn/steer. */
      readonly steers: readonly Steer[];
      /** Policy for queued messages if this turn ends as interrupted. */
      readonly interruptPolicy: InterruptQueuePolicy;
    }
  | {
      readonly kind: 'compact';
      /** Stable monotonic identity of this turn from start through completion. */
      readonly seq: number;
      /** Empty until turn/started delivers the compaction turn id. */
      readonly turnId: string;
      /** Policy for queued messages if this turn ends as interrupted. */
      readonly interruptPolicy: InterruptQueuePolicy;
    };

export type UserMessageMatch =
  | { readonly next: CodexTurn; readonly action: 'skip' }
  | { readonly next: CodexTurn; readonly action: 'steer'; readonly message: Message }
  | { readonly next: CodexTurn; readonly action: 'user' };

export interface CompletedCodexTurn {
  readonly next: Extract<CodexTurn, { kind: 'idle' }>;
  readonly wasActive: boolean;
  readonly turnId: string;
  /** Accepted steers whose echo was not seen before turn completion (to be told Taken). */
  readonly taken: readonly Message[];
  /** Steers whose turn/steer RPC reply has not arrived yet (settled by their own RPC). */
  readonly unanswered: readonly Message[];
  readonly interruptPolicy: InterruptQueuePolicy;
}

const IDLE_CODEX_TURN: Extract<CodexTurn, { kind: 'idle' }> = { kind: 'idle' };

/** Initial idle turn state. */
export function createCodexTurn(): CodexTurn {
  return IDLE_CODEX_TURN;
}

/** Transitions into a prompt turn before turn/start resolves. */
export function beginPromptTurn(mode: string, promptClientId: string, seq: number): Extract<CodexTurn, { kind: 'prompt' }> {
  return {
    kind: 'prompt',
    seq,
    turnId: '',
    mode,
    promptEcho: { clientId: promptClientId },
    steers: [],
    interruptPolicy: 'cancel',
  };
}

/** Transitions into a compaction turn before thread/compact/start resolves. */
export function beginCompactTurn(seq: number): Extract<CodexTurn, { kind: 'compact' }> {
  return { kind: 'compact', seq, turnId: '', interruptPolicy: 'cancel' };
}

/** Attaches a turn id from a turn/started notification (entering an unsolicited
 * prompt turn when idle) or from a turn/start reply (only while active and
 * still unidentified). */
export function attachCodexTurnId(turn: CodexTurn, turnId: string, source: 'notification' | 'reply', seq: number): CodexTurn {
  if (turnId === '') return turn;
  if (source === 'notification') {
    if (turn.kind === 'idle') {
      return { kind: 'prompt', seq, turnId, mode: '', promptEcho: null, steers: [], interruptPolicy: 'cancel' };
    }
    return { ...turn, turnId };
  }
  if (turn.kind !== 'idle' && turn.turnId === '') {
    return { ...turn, turnId };
  }
  return turn;
}

/** Rolls back a failed turn start. When onlyIfUnidentified is true (compact),
 * leaves the turn intact if turn/started already delivered a turn id. */
export function rollbackCodexTurnStart(turn: CodexTurn, onlyIfUnidentified: boolean): CodexTurn {
  if (turn.kind === 'idle') return turn;
  if (onlyIfUnidentified && turn.turnId !== '') return turn;
  return IDLE_CODEX_TURN;
}

/** Updates the active turn's interrupt queue policy; no-op when idle so policy
 * never leaks into a future turn. */
export function setCodexTurnInterruptPolicy(turn: CodexTurn, policy: InterruptQueuePolicy): CodexTurn {
  if (turn.kind === 'idle') return turn;
  return { ...turn, interruptPolicy: policy };
}

/** Appends a mid-turn steered message in 'sending' state onto an active prompt turn. */
export function recordCodexTurnSteer(turn: CodexTurn, msg: Message): CodexTurn {
  if (turn.kind !== 'prompt') return turn;
  return { ...turn, steers: [...turn.steers, { msg, state: 'sending' }] };
}

/** Transitions a steered message on an active prompt turn to 'accepted'.
 * Returns matched=false if the turn ended or an echo already consumed it. */
export function acceptCodexTurnSteer(turn: CodexTurn, messageId: string): { readonly next: CodexTurn; readonly matched: boolean } {
  if (turn.kind !== 'prompt') return { next: turn, matched: false };
  const idx = turn.steers.findIndex((s) => s.msg.message === messageId);
  if (idx < 0) return { next: turn, matched: false };
  const entry = turn.steers[idx]!;
  if (entry.state === 'accepted') return { next: turn, matched: true };
  const steers = [...turn.steers.slice(0, idx), { msg: entry.msg, state: 'accepted' as const }, ...turn.steers.slice(idx + 1)];
  return { next: { ...turn, steers }, matched: true };
}

/** Removes a steered message by id from an active prompt turn when turn/steer fails.
 * Returns removed=false if the turn already ended or an echo already consumed it. */
export function rejectCodexTurnSteer(turn: CodexTurn, messageId: string): { readonly next: CodexTurn; readonly removed: boolean } {
  if (turn.kind !== 'prompt') return { next: turn, removed: false };
  const idx = turn.steers.findIndex((s) => s.msg.message === messageId);
  if (idx < 0) return { next: turn, removed: false };
  const steers = [...turn.steers.slice(0, idx), ...turn.steers.slice(idx + 1)];
  return { next: { ...turn, steers }, removed: true };
}

/** Matches an incoming main-thread userMessage item against the turn's expected
 * prompt echo or steered messages (both 'sending' and 'accepted': an echo proves
 * acceptance). */
export function matchCodexTurnUserMessage(turn: CodexTurn, clientId: string): UserMessageMatch {
  if (turn.kind !== 'prompt') return { next: turn, action: 'user' };
  if (turn.promptEcho !== null && ((clientId !== '' && clientId === turn.promptEcho.clientId) || clientId === '')) {
    return { next: { ...turn, promptEcho: null }, action: 'skip' };
  }
  if (clientId !== '') {
    const idx = turn.steers.findIndex((s) => s.msg.message === clientId);
    if (idx >= 0) {
      const message = turn.steers[idx]!.msg;
      const steers = [...turn.steers.slice(0, idx), ...turn.steers.slice(idx + 1)];
      return { next: { ...turn, steers }, action: 'steer', message };
    }
  }
  if (turn.promptEcho !== null) {
    // Codex gave the prompt another client id.
    return { next: { ...turn, promptEcho: null }, action: 'skip' };
  }
  if (turn.steers.length > 0) {
    const [first, ...rest] = turn.steers;
    return { next: { ...turn, steers: rest }, action: 'steer', message: first!.msg };
  }
  return { next: turn, action: 'user' };
}

/** Ends the active turn atomically, returning its id, accepted-but-unechoed steers
 * (taken), still-unanswered steers, and interrupt queue policy while resetting to idle. */
export function completeCodexTurn(turn: CodexTurn): CompletedCodexTurn {
  if (turn.kind === 'idle') {
    return { next: IDLE_CODEX_TURN, wasActive: false, turnId: '', taken: [], unanswered: [], interruptPolicy: 'cancel' };
  }
  const taken: Message[] = [];
  const unanswered: Message[] = [];
  if (turn.kind === 'prompt') {
    for (const s of turn.steers) {
      if (s.state === 'accepted') taken.push(s.msg);
      else unanswered.push(s.msg);
    }
  }
  return {
    next: IDLE_CODEX_TURN,
    wasActive: true,
    turnId: turn.turnId,
    taken,
    unanswered,
    interruptPolicy: turn.interruptPolicy,
  };
}

/** Whether a turn (prompt or compaction) is currently active. */
export function isCodexTurnActive(turn: CodexTurn): boolean {
  return turn.kind !== 'idle';
}

/** Active turn sequence number, or 0 when idle. */
export function codexTurnSeq(turn: CodexTurn): number {
  return turn.kind === 'idle' ? 0 : turn.seq;
}

/** Active turn id, or empty string when idle or not yet assigned. */
export function codexTurnId(turn: CodexTurn): string {
  return turn.kind === 'idle' ? '' : turn.turnId;
}

/** Permission mode that started the active prompt turn, or empty string otherwise. */
export function codexTurnMode(turn: CodexTurn): string {
  return turn.kind === 'prompt' ? turn.mode : '';
}

/** Non-empty turn id when the active turn can accept turn/steer (identified prompt turn), else null. */
export function codexSteerableTurnId(turn: CodexTurn): string | null {
  return turn.kind === 'prompt' && turn.turnId !== '' ? turn.turnId : null;
}

/** Number of in-flight steered messages on the active turn. */
export function codexSteerCount(turn: CodexTurn): number {
  return turn.kind === 'prompt' ? turn.steers.length : 0;
}

/** Read-only view of a Codex session's turn lifecycle for sub-modules. */
export interface ReadonlyCodexTurnLifecycle {
  readonly state: CodexTurn;
  readonly isActive: boolean;
  readonly seq: number;
  readonly turnId: string;
  readonly mode: string;
  readonly steerableTurnId: string | null;
  readonly steerCount: number;
}

/** Authoritative stateful owner of a Codex session's single-turn lifecycle. */
export class CodexTurnLifecycle implements ReadonlyCodexTurnLifecycle {
  private _state: CodexTurn = createCodexTurn();
  private _nextSeq = 0;
  /** Steers whose turn/steer RPC reply has not yet arrived after their turn
   * ended, keyed by message id. A turn/steer RPC may outlive its turn, so
   * this stays outside the single-turn discriminated union. */
  private readonly unanswered = new Map<string, Message>();

  get state(): CodexTurn {
    return this._state;
  }

  get isActive(): boolean {
    return isCodexTurnActive(this._state);
  }

  get seq(): number {
    return codexTurnSeq(this._state);
  }

  get turnId(): string {
    return codexTurnId(this._state);
  }

  get mode(): string {
    return codexTurnMode(this._state);
  }

  get steerableTurnId(): string | null {
    return codexSteerableTurnId(this._state);
  }

  get steerCount(): number {
    return codexSteerCount(this._state);
  }

  beginPrompt(mode: string, promptClientId: string): void {
    this._state = beginPromptTurn(mode, promptClientId, ++this._nextSeq);
  }

  beginCompact(): void {
    this._state = beginCompactTurn(++this._nextSeq);
  }

  attachTurnId(turnId: string, source: 'notification' | 'reply'): void {
    this._state = attachCodexTurnId(this._state, turnId, source, ++this._nextSeq);
  }

  rollbackStart(onlyIfUnidentified = false): void {
    this._state = rollbackCodexTurnStart(this._state, onlyIfUnidentified);
  }

  setInterruptPolicy(policy: InterruptQueuePolicy): void {
    this._state = setCodexTurnInterruptPolicy(this._state, policy);
  }

  recordSteer(msg: Message): void {
    this._state = recordCodexTurnSteer(this._state, msg);
  }

  /** Settles a successful turn/steer RPC reply:
   * - 'in-turn': transitioned to 'accepted' on the active turn (echo or completion will tell Taken);
   * - 'turn-ended': turn already ended while awaiting reply; caller emits Taken;
   * - 'told': echo already arrived and emitted Taken. */
  acceptSteer(messageId: string): 'in-turn' | 'turn-ended' | 'told' {
    const res = acceptCodexTurnSteer(this._state, messageId);
    if (res.matched) {
      this._state = res.next;
      return 'in-turn';
    }
    if (this.unanswered.delete(messageId)) return 'turn-ended';
    return 'told';
  }

  /** Settles a failed turn/steer RPC reply. Returns true if removed from the
   * active turn or unanswered map; false if an echo already told it Taken. */
  rejectSteer(messageId: string): boolean {
    const res = rejectCodexTurnSteer(this._state, messageId);
    if (res.removed) {
      this._state = res.next;
      return true;
    }
    return this.unanswered.delete(messageId);
  }

  matchUserMessage(
    clientId: string,
  ): { readonly action: 'skip' } | { readonly action: 'steer'; readonly message: Message } | { readonly action: 'user' } {
    const res = matchCodexTurnUserMessage(this._state, clientId);
    this._state = res.next;
    return res.action === 'steer' ? { action: 'steer', message: res.message } : { action: res.action };
  }

  complete(): Omit<CompletedCodexTurn, 'next' | 'unanswered'> {
    const res = completeCodexTurn(this._state);
    this._state = res.next;
    for (const m of res.unanswered) this.unanswered.set(m.message, m);
    return { wasActive: res.wasActive, turnId: res.turnId, taken: res.taken, interruptPolicy: res.interruptPolicy };
  }
}
