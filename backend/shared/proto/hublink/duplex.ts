// Authoritative bidirectional half-close and completion state tracker shared
// by hublink forward bridges (hub server and desktop loopback).
//
// Depends ONLY on `./frame` (zero Node APIs) so browser, desktop, and hub
// layers share one implementation.
import { CancelCode, type CancelCodeValue } from './frame';

/** Mutually exclusive lifecycle states of a bidirectional stream bridge with
 * independent local/remote half-close. Changed only through the explicit
 * transition functions below:
 * - `open`: both local->remote and remote->local directions are active.
 * - `local_ended`: local send side hit EOF (half-closed); remote->local still open.
 * - `remote_ended`: remote recv side hit EOF (half-closed); local->remote still open.
 * - `closed`: both directions reached EOF cleanly (no cancel needed).
 * - `cancelled`: terminated abnormally or explicitly before both sides ended.
 */
export type DuplexEndState =
  | { readonly phase: 'open' }
  | { readonly phase: 'local_ended' }
  | { readonly phase: 'remote_ended' }
  | { readonly phase: 'closed' }
  | { readonly phase: 'cancelled'; readonly code: CancelCodeValue; readonly reason: string; readonly cancelStream: boolean };

export type DuplexEndOutcome =
  | { readonly kind: 'closed' }
  | { readonly kind: 'cancelled'; readonly code: CancelCodeValue; readonly reason: string; readonly cancelStream: boolean };

export interface DuplexHalfCloseResult {
  readonly state: DuplexEndState;
  /** True when this direction transitioned from open to ended for the first time. */
  readonly halfClosed: boolean;
  /** True when this transition completed both directions cleanly (`-> closed`). */
  readonly completed: boolean;
}

export interface DuplexCancelOptions {
  /** Whether the local bridge must cancel the underlying hublink MuxStream. */
  readonly cancelStream: boolean;
  readonly code?: CancelCodeValue;
  readonly reason?: string;
}

export interface DuplexCancelResult {
  readonly state: DuplexEndState;
  /** True when the bridge transitioned from an active state to `cancelled`. */
  readonly cancelled: boolean;
}

export function createDuplexEndState(): DuplexEndState {
  return { phase: 'open' };
}

export function isDuplexFinished(state: DuplexEndState): boolean {
  return state.phase === 'closed' || state.phase === 'cancelled';
}

export function isDuplexLocalEnded(state: DuplexEndState): boolean {
  return state.phase === 'local_ended' || state.phase === 'closed';
}

export function isDuplexRemoteEnded(state: DuplexEndState): boolean {
  return state.phase === 'remote_ended' || state.phase === 'closed';
}

/** Transitions the local->remote direction to EOF, completing the bridge if
 * the remote->local direction had already ended cleanly. */
export function endDuplexLocal(state: DuplexEndState): DuplexHalfCloseResult {
  if (state.phase === 'open') {
    return { state: { phase: 'local_ended' }, halfClosed: true, completed: false };
  }
  if (state.phase === 'remote_ended') {
    return { state: { phase: 'closed' }, halfClosed: true, completed: true };
  }
  return { state, halfClosed: false, completed: false };
}

/** Transitions the remote->local direction to EOF, completing the bridge if
 * the local->remote direction had already ended cleanly. */
export function endDuplexRemote(state: DuplexEndState): DuplexHalfCloseResult {
  if (state.phase === 'open') {
    return { state: { phase: 'remote_ended' }, halfClosed: true, completed: false };
  }
  if (state.phase === 'local_ended') {
    return { state: { phase: 'closed' }, halfClosed: true, completed: true };
  }
  return { state, halfClosed: false, completed: false };
}

/** Transitions any active state (`open`, `local_ended`, `remote_ended`) to
 * `cancelled` once. A bridge that already closed or cancelled is unchanged. */
export function cancelDuplex(state: DuplexEndState, opts: DuplexCancelOptions): DuplexCancelResult {
  if (isDuplexFinished(state)) return { state, cancelled: false };
  return {
    state: {
      phase: 'cancelled',
      code: opts.code ?? CancelCode.CANCELLED,
      reason: opts.reason ?? '',
      cancelStream: opts.cancelStream,
    },
    cancelled: true,
  };
}

/** Stateful coordinator over `DuplexEndState` that runs each side's half-close
 * hook at most once and invokes `onFinish` exactly once on clean bidirectional
 * completion or cancellation. */
export class DuplexEndTracker {
  private _state: DuplexEndState = createDuplexEndState();
  private readonly onFinish: (outcome: DuplexEndOutcome) => void;

  constructor(onFinish: (outcome: DuplexEndOutcome) => void) {
    this.onFinish = onFinish;
  }

  get state(): DuplexEndState {
    return this._state;
  }

  get finished(): boolean {
    return isDuplexFinished(this._state);
  }

  get localEnded(): boolean {
    return isDuplexLocalEnded(this._state);
  }

  get remoteEnded(): boolean {
    return isDuplexRemoteEnded(this._state);
  }

  /** Marks local EOF, runs `onHalfClose` once, and finishes cleanly if remote already ended. */
  endLocal(onHalfClose?: () => void): boolean {
    const res = endDuplexLocal(this._state);
    if (!res.halfClosed) return false;
    this._state = res.state;
    try {
      onHalfClose?.();
    } finally {
      if (res.completed) this.onFinish({ kind: 'closed' });
    }
    return true;
  }

  /** Marks remote EOF, runs `onHalfClose` once, and finishes cleanly if local already ended. */
  endRemote(onHalfClose?: () => void): boolean {
    const res = endDuplexRemote(this._state);
    if (!res.halfClosed) return false;
    this._state = res.state;
    try {
      onHalfClose?.();
    } finally {
      if (res.completed) this.onFinish({ kind: 'closed' });
    }
    return true;
  }

  /** Cancels the bridge once if still active, then invokes `onFinish`. */
  cancel(opts: DuplexCancelOptions): boolean {
    const res = cancelDuplex(this._state, opts);
    if (!res.cancelled) return false;
    this._state = res.state;
    if (res.state.phase === 'cancelled') {
      this.onFinish({
        kind: 'cancelled',
        code: res.state.code,
        reason: res.state.reason,
        cancelStream: res.state.cancelStream,
      });
    }
    return true;
  }
}
