// ChatSource adapter that tails an unambiguous CLI agent session transcript
// through GET /api/m/:id/p/agents/tail (the client's, host.ts tail, else
// its own origin's) and feeds Conversation.tsx directly.
// Read-only: all mutating ChatSource methods reject with 'view_only'.
import type { SourceEvent } from '../../conversation/model';
import type { ChatSource, WindowState } from '../../conversation/source';
import { scopedKey } from '../../lib/clientScope';
import { isPageVisible, onVisibilityChange } from '../../lib/scheduler';
import { terminalPreviewHost } from './host';

interface TailWireEvent {
  seq?: number;
  t: string;
  at?: string;
  update?: unknown;
  content?: unknown[];
  state?: string;
  stopReason?: string;
  method?: string;
  params?: unknown;
  /** queue: an entry's key (agentproto TranscriptEvent.key). */
  key?: string;
}

interface TranscriptTailWire {
  kind: string;
  session: string;
  file?: string;
  first: number;
  next: number;
  more?: boolean;
  unknown?: number;
  title?: string;
  code?: string;
  events: TailWireEvent[];
}

/** The tail route's answer: a page of each transcript asked for. */
export interface TailResponse {
  tails: TranscriptTailWire[];
}

export interface TranscriptSource extends ChatSource {
  readonly kind: string;
  readonly session: string;
  getError(): string | undefined;
  subscribeError(fn: (code: string | undefined) => void): () => void;
  dispose(): void;
}

export interface TranscriptSourceOptions {
  /** Long-poll wait duration in ms (default 10_000). */
  waitMs?: number;
  /** Optional fetch override for unit tests. */
  fetchTail?: (url: string, signal: AbortSignal) => Promise<TailResponse>;
}

const DEFAULT_WAIT_MS = 10_000;
const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 10_000;
/** The codes of a tail that has no events
 * (backend/shared/proto/agentproto/transcript.ts TranscriptCode). */
export const TranscriptCode = {
  /** No transcript of the session (yet). */
  NotFound: 'not_found',
  /** A transcript the machine does not read (compressed). */
  Compressed: 'compressed',
  TooLarge: 'too_large',
  BadRequest: 'bad_request',
} as const;

/** Error codes that are permanent for this session/request and must stop polling. */
const TERMINAL_ERROR_CODES: ReadonlySet<string> = new Set([TranscriptCode.Compressed, TranscriptCode.BadRequest, TranscriptCode.TooLarge]);

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      window.clearTimeout(timer);
      resolve();
    };
    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function viewOnlyReject(): Promise<never> {
  const err = new Error('view_only') as Error & { code: string };
  err.code = 'view_only';
  return Promise.reject(err);
}

/** A page from the client's own origin (a client without host.ts tail). */
async function fetchTailHere(url: string, signal: AbortSignal): Promise<TailResponse> {
  const res = await fetch(url, { cache: 'no-store', signal });
  if (!res.ok) throw new Error(`tail_http_${res.status}`);
  return (await res.json()) as TailResponse;
}

function toSourceEvent(ev: TailWireEvent, fallbackSeq: number, live: boolean): SourceEvent {
  return {
    seq: typeof ev.seq === 'number' ? ev.seq : fallbackSeq,
    t: ev.t,
    ...(ev.at !== undefined ? { at: ev.at } : {}),
    ...(ev.update !== undefined ? { update: ev.update } : {}),
    ...(ev.content !== undefined ? { content: ev.content } : {}),
    ...(ev.state !== undefined ? { state: ev.state } : {}),
    ...(ev.stopReason !== undefined ? { stopReason: ev.stopReason } : {}),
    ...(ev.method !== undefined ? { method: ev.method } : {}),
    ...(ev.params !== undefined ? { params: ev.params } : {}),
    ...(typeof ev.key === 'string' ? { key: ev.key } : {}),
    ...(live ? { live: true } : {}),
  } as SourceEvent;
}

/** Creates a read-only ChatSource that loads the latest page of a confirmed
 * CLI session transcript and streams new events via long-polling. */
export function createTranscriptSource(m: string, kind: string, session: string, opts: TranscriptSourceOptions = {}): TranscriptSource {
  const waitMs = opts.waitMs ?? DEFAULT_WAIT_MS;
  const listeners = new Set<(ev: SourceEvent) => void>();
  const winListeners = new Set<(w: WindowState) => void>();
  const errListeners = new Set<(code: string | undefined) => void>();

  let disposed = false;
  let terminalError = false;
  let pollController: AbortController | null = null;
  let earlierController: AbortController | null = null;
  let unsubVis: (() => void) | null = null;
  let running = false;
  let loopGen = 0;
  let initialized = false;
  let fileId: string | undefined;
  let firstCursor = 0;
  let nextCursor = 0;
  let hasEarlier = false;
  let errorCode: string | undefined;
  let history: SourceEvent[] = [];
  let seenSeqs = new Set<number>();
  let synthSeq = 1;
  let winState: WindowState = { loading: true, hasEarlier: false, hasLater: false };

  const emit = (ev: SourceEvent) => {
    for (const fn of listeners) fn(ev);
  };

  const setWin = (next: WindowState) => {
    if (winState.loading === next.loading && winState.hasEarlier === next.hasEarlier && winState.hasLater === next.hasLater) return;
    winState = next;
    for (const fn of winListeners) fn(winState);
  };

  const setErr = (code: string | undefined) => {
    if (errorCode === code) return;
    errorCode = code;
    for (const fn of errListeners) fn(code);
  };

  /** Reads the page from `from` (back: the one before it), waiting up to
   * wait ms for one that is not there yet. */
  const fetchTail = (from: number, back: boolean, wait: number, signal: AbortSignal): Promise<TailResponse> => {
    const ref = `${encodeURIComponent(kind)}~${encodeURIComponent(session)}~${from}${back ? '~b' : ''}`;
    const w = wait > 0 && !back ? wait : 0;
    const url = `/api/m/${encodeURIComponent(m)}/p/agents/tail?s=${ref}${w ? `&wait=${w}` : ''}`;
    if (opts.fetchTail) return opts.fetchTail(url, signal);
    const host = terminalPreviewHost.tail;
    return host ? host(m, ref, w, signal) : fetchTailHere(url, signal);
  };

  const resetHistory = () => {
    history = [];
    seenSeqs = new Set();
    fileId = undefined;
    firstCursor = 0;
    nextCursor = 0;
    hasEarlier = false;
    initialized = false;
    emit({ t: 'reset' });
  };

  const ingest = (tail: TranscriptTailWire, mode: 'initial' | 'live' | 'earlier') => {
    if (tail.code) {
      setErr(tail.code);
      setWin({ loading: false, hasEarlier, hasLater: false });
      return;
    }
    setErr(undefined);

    if (tail.file && fileId && tail.file !== fileId) {
      resetHistory();
    }
    if (tail.file) fileId = tail.file;

    const mapped: SourceEvent[] = [];
    for (const raw of tail.events) {
      const ev = toSourceEvent(raw, synthSeq++, mode === 'live');
      const seq = 'seq' in ev && typeof ev.seq === 'number' ? ev.seq : -1;
      if (seq >= 0 && seenSeqs.has(seq)) continue;
      if (seq >= 0) seenSeqs.add(seq);
      mapped.push(ev);
    }

    if (mode === 'initial') {
      firstCursor = tail.first;
      nextCursor = tail.next;
      hasEarlier = Boolean(tail.more);
      initialized = true;
      history = mapped;
      for (const ev of mapped) emit(ev);
    } else if (mode === 'earlier') {
      firstCursor = tail.first;
      hasEarlier = Boolean(tail.more);
      if (mapped.length > 0) {
        history = [...mapped, ...history];
        for (const ev of mapped) emit(ev);
      }
    } else {
      if (tail.next < nextCursor) {
        // Underlying transcript shrank / rotated.
        resetHistory();
        firstCursor = tail.first;
        nextCursor = tail.next;
        history = mapped;
        initialized = true;
        for (const ev of mapped) emit(ev);
      } else {
        nextCursor = tail.next;
        if (mapped.length > 0) {
          history = [...history, ...mapped];
          for (const ev of mapped) emit(ev);
        }
      }
    }
    setWin({ loading: false, hasEarlier, hasLater: false });
  };

  const pauseLoop = () => {
    loopGen++;
    running = false;
    pollController?.abort();
    pollController = null;
  };

  const stopLoop = () => {
    pauseLoop();
    unsubVis?.();
    unsubVis = null;
    earlierController?.abort();
    earlierController = null;
  };

  const ensureVisWatch = () => {
    if (unsubVis || disposed) return;
    unsubVis = onVisibilityChange((vis) => {
      if (!vis) {
        pauseLoop();
      } else if (!disposed && !terminalError && listeners.size > 0) {
        void runLoop();
      }
    });
  };

  const runLoop = async () => {
    if (running || disposed || terminalError || listeners.size === 0 || !isPageVisible()) return;
    const gen = ++loopGen;
    running = true;
    let retryMs = RETRY_BASE_MS;

    const backoff = async (signal: AbortSignal) => {
      const wait = retryMs;
      retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
      await sleepWithAbort(wait, signal);
    };

    try {
      while (gen === loopGen && !disposed && !terminalError && listeners.size > 0 && isPageVisible()) {
        const ac = new AbortController();
        pollController = ac;
        try {
          if (!initialized) {
            setWin({ loading: true, hasEarlier: false, hasLater: false });
            const res = await fetchTail(0, true, 0, ac.signal);
            if (ac.signal.aborted || gen !== loopGen || disposed) break;
            const tail = res.tails?.[0];
            if (!tail) {
              setWin({ loading: false, hasEarlier, hasLater: false });
              await backoff(ac.signal);
              continue;
            }
            ingest(tail, 'initial');
            if (tail.code) {
              if (TERMINAL_ERROR_CODES.has(tail.code)) {
                terminalError = true;
                break;
              }
              await backoff(ac.signal);
              continue;
            }
            retryMs = RETRY_BASE_MS;
            continue;
          }

          const res = await fetchTail(nextCursor, false, waitMs, ac.signal);
          if (ac.signal.aborted || gen !== loopGen || disposed) break;
          const tail = res.tails?.[0];
          if (!tail) {
            await backoff(ac.signal);
            continue;
          }
          ingest(tail, 'live');
          if (tail.code) {
            if (TERMINAL_ERROR_CODES.has(tail.code)) {
              terminalError = true;
              break;
            }
            await backoff(ac.signal);
            continue;
          }
          retryMs = RETRY_BASE_MS;
        } catch {
          if (ac.signal.aborted || gen !== loopGen || disposed) break;
          setWin({ loading: false, hasEarlier, hasLater: false });
          await backoff(ac.signal);
        } finally {
          if (pollController === ac) pollController = null;
        }
      }
    } finally {
      if (gen === loopGen) running = false;
    }
  };

  return {
    id: scopedKey(`preview:${m}:${kind}:${session}`),
    kind,
    session,
    viewOnly: true,

    subscribe(fn) {
      listeners.add(fn);
      // Replay already-loaded events to the new subscriber.
      for (const ev of history) fn(ev);
      ensureVisWatch();
      void runLoop();
      return () => {
        listeners.delete(fn);
        if (listeners.size === 0) stopLoop();
      };
    },

    subscribeWindow(fn) {
      winListeners.add(fn);
      fn(winState);
      return () => winListeners.delete(fn);
    },

    async loadEarlier() {
      if (disposed || !initialized || !hasEarlier || firstCursor <= 0) return false;
      earlierController?.abort();
      const ac = new AbortController();
      earlierController = ac;
      try {
        const res = await fetchTail(firstCursor, true, 0, ac.signal);
        if (disposed || ac.signal.aborted) return false;
        const tail = res.tails?.[0];
        if (tail) ingest(tail, 'earlier');
        return hasEarlier;
      } catch {
        return hasEarlier;
      } finally {
        if (earlierController === ac) earlierController = null;
      }
    },

    getError: () => errorCode,

    subscribeError(fn) {
      errListeners.add(fn);
      fn(errorCode);
      return () => errListeners.delete(fn);
    },

    dispose() {
      disposed = true;
      stopLoop();
      listeners.clear();
      winListeners.clear();
      errListeners.clear();
    },

    send: viewOnlyReject,
    cancel: viewOnlyReject,
    respond: viewOnlyReject,
    answer: viewOnlyReject,
    setConfig: viewOnlyReject,
    cancelQueued: viewOnlyReject,
    compact: viewOnlyReject,
  };
}
