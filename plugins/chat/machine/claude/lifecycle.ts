// Single-turn discriminated-union lifecycle for a Claude Code session.
// Models idle, starting (awaiting program confirmation), and running (confirmed
// by the program) so `!inTurn && turnSeen` cannot be constructed, alongside the
// orthogonal cross-turn interrupt-and-replace guard.

/** Mutually exclusive single-turn phases of a Claude session. */
export type ClaudeTurn = { readonly kind: 'idle' } | { readonly kind: 'starting' } | { readonly kind: 'running' };

const IDLE_CLAUDE_TURN: Extract<ClaudeTurn, { kind: 'idle' }> = { kind: 'idle' };
const STARTING_CLAUDE_TURN: Extract<ClaudeTurn, { kind: 'starting' }> = { kind: 'starting' };
const RUNNING_CLAUDE_TURN: Extract<ClaudeTurn, { kind: 'running' }> = { kind: 'running' };

/** Initial idle turn state. */
export function createClaudeTurn(): ClaudeTurn {
  return IDLE_CLAUDE_TURN;
}

/** Transitions into a newly started turn awaiting program confirmation. */
export function beginClaudeTurn(): Extract<ClaudeTurn, { kind: 'starting' }> {
  return STARTING_CLAUDE_TURN;
}

/** Confirms that the program entered the turn (`idle|starting -> running`).
 * Returns `started: true` when transitioning from `idle`. */
export function confirmClaudeTurn(turn: ClaudeTurn): {
  readonly next: Extract<ClaudeTurn, { kind: 'running' }>;
  readonly started: boolean;
} {
  return { next: RUNNING_CLAUDE_TURN, started: turn.kind === 'idle' };
}

/** Ends the active turn (`starting|running -> idle`). Returns `ended: false`
 * when already idle. */
export function endClaudeTurn(turn: ClaudeTurn): { readonly next: Extract<ClaudeTurn, { kind: 'idle' }>; readonly ended: boolean } {
  if (turn.kind === 'idle') return { next: IDLE_CLAUDE_TURN, ended: false };
  return { next: IDLE_CLAUDE_TURN, ended: true };
}

/** Whether a turn is currently starting or running. */
export function isClaudeTurnActive(turn: ClaudeTurn): boolean {
  return turn.kind !== 'idle';
}

/** Whether the program has confirmed entering the current turn (so
 * session_state_changed: idle belongs to this turn, not the previous one). */
export function isClaudeTurnConfirmed(turn: ClaudeTurn): boolean {
  return turn.kind === 'running';
}

/** Read-only view of a Claude session's turn lifecycle for sub-modules. */
export interface ReadonlyClaudeTurnLifecycle {
  readonly state: ClaudeTurn;
  readonly isActive: boolean;
  readonly isConfirmed: boolean;
  readonly isInterrupting: boolean;
  readonly isBusy: boolean;
}

/** Authoritative stateful owner of a Claude session's turn lifecycle and
 * cross-turn Delivery.Interrupt handoff guard. */
export class ClaudeTurnLifecycle implements ReadonlyClaudeTurnLifecycle {
  private _state: ClaudeTurn = createClaudeTurn();
  /** Independent cross-turn guard: suppresses FIFO queue drain and concurrent
   * restarts/rewinds/interrupts from Delivery.Interrupt start through the
   * replacement turn launch. */
  private _interrupting = false;

  get state(): ClaudeTurn {
    return this._state;
  }

  get isActive(): boolean {
    return isClaudeTurnActive(this._state);
  }

  get isConfirmed(): boolean {
    return isClaudeTurnConfirmed(this._state);
  }

  get isInterrupting(): boolean {
    return this._interrupting;
  }

  get isBusy(): boolean {
    return this.isActive || this._interrupting;
  }

  begin(): void {
    this._state = beginClaudeTurn();
  }

  confirm(): boolean {
    const res = confirmClaudeTurn(this._state);
    this._state = res.next;
    return res.started;
  }

  end(): boolean {
    const res = endClaudeTurn(this._state);
    this._state = res.next;
    return res.ended;
  }

  beginInterrupt(): boolean {
    if (this._interrupting) return false;
    this._interrupting = true;
    return true;
  }

  endInterrupt(): void {
    this._interrupting = false;
  }
}
