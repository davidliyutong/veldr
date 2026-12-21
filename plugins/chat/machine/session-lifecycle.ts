// Shared discriminated-union session lifecycle state machine for chat adapters
// (Codex, Claude, Pi). Models the mutually exclusive process-session phases:
// live, restarting (with optional pending close + abort signal), closing, and
// terminal ended (carrying the optional ChatError).
import type { ChatError } from '../../../backend/shared/proto/chatproto/index.ts';

/** Mutually exclusive lifecycle phases of an adapter Session. */
export type SessionPhase =
  | { readonly kind: 'live' }
  | { readonly kind: 'restarting'; readonly closing: boolean; readonly abort: AbortController }
  | { readonly kind: 'closing' }
  | { readonly kind: 'ended'; readonly error: ChatError | undefined };

export type BeginRestartResult =
  | { readonly ok: true; readonly next: Extract<SessionPhase, { kind: 'restarting' }> }
  | { readonly ok: false; readonly reason: 'restarting' | 'stopping' };

export interface FinishSessionResult {
  readonly changed: boolean;
  readonly next: Extract<SessionPhase, { kind: 'ended' }>;
}

const LIVE_PHASE: Extract<SessionPhase, { kind: 'live' }> = { kind: 'live' };
const CLOSING_PHASE: Extract<SessionPhase, { kind: 'closing' }> = { kind: 'closing' };

/** Initial lifecycle phase of a newly created adapter session. */
export function createSessionPhase(): SessionPhase {
  return LIVE_PHASE;
}

/** Transitions `live -> restarting`. Refuses when already restarting or stopping. */
export function beginSessionRestart(phase: SessionPhase): BeginRestartResult {
  if (phase.kind === 'live') {
    return { ok: true, next: { kind: 'restarting', closing: false, abort: new AbortController() } };
  }
  return { ok: false, reason: phase.kind === 'restarting' ? 'restarting' : 'stopping' };
}

/** Exits `restarting`: enters `closing` when a close arrived mid-restart, else
 * returns to `live`. Leaves non-restarting phases unchanged. */
export function completeSessionRestart(phase: SessionPhase): SessionPhase {
  if (phase.kind !== 'restarting') return phase;
  return phase.closing ? CLOSING_PHASE : LIVE_PHASE;
}

/** Marks the session as closing: `live -> closing`, or records `closing: true`
 * and aborts the in-flight restart when `restarting`. Terminal phases stay put. */
export function beginSessionClose(phase: SessionPhase): SessionPhase {
  switch (phase.kind) {
    case 'live':
      return CLOSING_PHASE;
    case 'restarting':
      if (!phase.abort.signal.aborted) phase.abort.abort();
      return phase.closing ? phase : { kind: 'restarting', closing: true, abort: phase.abort };
    case 'closing':
    case 'ended':
      return phase;
  }
}

/** Transitions any non-ended phase into terminal `ended`. A close already in
 * progress suppresses the exit error (`error: undefined`). */
export function finishSession(phase: SessionPhase, err: ChatError | undefined): FinishSessionResult {
  if (phase.kind === 'ended') return { changed: false, next: phase };
  const error = isSessionClosing(phase) ? undefined : err;
  return { changed: true, next: { kind: 'ended', error } };
}

/** Whether the session is open and neither restarting, closing, nor ended. */
export function isSessionLive(phase: SessionPhase): boolean {
  return phase.kind === 'live';
}

/** Whether the session is currently replacing its underlying process. */
export function isSessionRestarting(phase: SessionPhase): boolean {
  return phase.kind === 'restarting';
}

/** Whether graceful close was requested (either directly or during a restart). */
export function isSessionClosing(phase: SessionPhase): boolean {
  return phase.kind === 'closing' || (phase.kind === 'restarting' && phase.closing);
}

/** Whether the session has reached its terminal ended phase. */
export function isSessionEnded(phase: SessionPhase): boolean {
  return phase.kind === 'ended';
}

/** Whether the session is closing or has already ended (refuses new work). */
export function isSessionStopping(phase: SessionPhase): boolean {
  return phase.kind === 'ended' || isSessionClosing(phase);
}

/** Terminal error of the session, or undefined while still open or after close(). */
export function sessionError(phase: SessionPhase): ChatError | undefined {
  return phase.kind === 'ended' ? phase.error : undefined;
}

/** Read-only view of an adapter session's lifecycle phase for sub-modules. */
export interface ReadonlySessionLifecycle {
  readonly phase: SessionPhase;
  readonly isLive: boolean;
  readonly isRestarting: boolean;
  readonly isClosing: boolean;
  readonly isEnded: boolean;
  readonly isStopping: boolean;
  readonly error: ChatError | undefined;
}

/** Authoritative stateful owner of an adapter session's `SessionPhase`. */
export class SessionLifecycle implements ReadonlySessionLifecycle {
  private _phase: SessionPhase = createSessionPhase();

  get phase(): SessionPhase {
    return this._phase;
  }

  get isLive(): boolean {
    return isSessionLive(this._phase);
  }

  get isRestarting(): boolean {
    return isSessionRestarting(this._phase);
  }

  get isClosing(): boolean {
    return isSessionClosing(this._phase);
  }

  get isEnded(): boolean {
    return isSessionEnded(this._phase);
  }

  get isStopping(): boolean {
    return isSessionStopping(this._phase);
  }

  get error(): ChatError | undefined {
    return sessionError(this._phase);
  }

  beginRestart():
    { readonly ok: true; readonly abort: AbortController } | { readonly ok: false; readonly reason: 'restarting' | 'stopping' } {
    const res = beginSessionRestart(this._phase);
    if (!res.ok) return res;
    this._phase = res.next;
    return { ok: true, abort: res.next.abort };
  }

  completeRestart(): void {
    this._phase = completeSessionRestart(this._phase);
  }

  beginClose(): void {
    this._phase = beginSessionClose(this._phase);
  }

  finish(err: ChatError | undefined): { readonly changed: boolean; readonly error: ChatError | undefined } {
    const res = finishSession(this._phase, err);
    this._phase = res.next;
    return { changed: res.changed, error: res.next.error };
  }
}
