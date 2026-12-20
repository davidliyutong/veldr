// Concurrency lanes, timeouts, output token caps and linked abort signals for
// Hub AI Assistant tasks. Every limit is injected with safe defaults so tests
// can override timings without module-level mutable state.
import { Fail } from '../../../backend/plugin-api/errors.ts';
import type { AiTaskKind } from '../protocol.ts';

export interface AiLimits {
  maxCloudConcurrent: number;
  maxSubscriptionConcurrent: number;
  maxSpeechConcurrent: number;
  timeoutMs: Record<Exclude<AiTaskKind, 'speech'>, number>;
  maxOutputTokens: Record<Exclude<AiTaskKind, 'speech'>, number>;
}

export const DEFAULT_AI_LIMITS: AiLimits = {
  maxCloudConcurrent: 4,
  maxSubscriptionConcurrent: 2,
  maxSpeechConcurrent: 2,
  timeoutMs: {
    commit: 45_000,
    review: 60_000,
    explain: 30_000,
    translate: 30_000,
    polish: 25_000,
    complete: 5_000,
  },
  maxOutputTokens: {
    commit: 512,
    review: 2048,
    explain: 1024,
    translate: 2048,
    polish: 1024,
    complete: 128,
  },
};

/** Non-blocking bounded concurrency lane: fails fast with 429 busy when full. */
export class ConcurrencyLane {
  private active = 0;
  readonly max: number;

  constructor(max: number) {
    this.max = Math.max(1, max);
  }

  get inFlight(): number {
    return this.active;
  }

  acquire(): () => void {
    if (this.active >= this.max) throw new Fail('busy', 429, 'too many concurrent AI requests');
    this.active++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
    };
  }
}

export type AbortCause = 'client' | 'timeout' | 'shutdown';

export interface TaskSignal {
  readonly signal: AbortSignal;
  readonly cause: () => AbortCause | undefined;
  dispose(): void;
}

function makeAbortError(cause: AbortCause): Error {
  const err = new Error(`AI task aborted (${cause})`);
  err.name = 'AbortError';
  return err;
}

/** Links client disconnect, hub shutdown, and per-task execution timeout into
 * one AbortSignal while recording which source fired first. */
export function linkTaskSignal(reqSignal: AbortSignal | undefined, hubSignal: AbortSignal | undefined, timeoutMs: number): TaskSignal {
  const ac = new AbortController();
  let why: AbortCause | undefined;
  const trigger = (c: AbortCause) => {
    if (why !== undefined) return;
    why = c;
    ac.abort(makeAbortError(c));
  };
  const onReq = () => trigger('client');
  const onHub = () => trigger('shutdown');
  if (reqSignal?.aborted) trigger('client');
  else if (hubSignal?.aborted) trigger('shutdown');
  else {
    reqSignal?.addEventListener('abort', onReq, { once: true });
    hubSignal?.addEventListener('abort', onHub, { once: true });
  }
  const timer =
    why === undefined && timeoutMs > 0
      ? setTimeout(() => {
          trigger('timeout');
        }, timeoutMs)
      : undefined;
  timer?.unref?.();

  return {
    signal: ac.signal,
    cause: () => why,
    dispose() {
      if (timer !== undefined) clearTimeout(timer);
      reqSignal?.removeEventListener('abort', onReq);
      hubSignal?.removeEventListener('abort', onHub);
    },
  };
}

/** Converts an AbortError or task signal abort into the canonical Fail code. */
export function failForAbort(ts: TaskSignal): Fail {
  switch (ts.cause()) {
    case 'timeout':
      return new Fail('timeout', 504, 'AI task timed out');
    case 'shutdown':
      return new Fail('service_unavailable', 503, 'hub is shutting down');
    default:
      return new Fail('cancelled', 499, 'request was cancelled');
  }
}
