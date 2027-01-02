// @state transcript-preview | Client, machine and session | Visibility, file replacement or truncation | Resume from the accepted cursor or reload the latest page | Abort both readers when the last observer leaves | Machine transcript
// @state-input client-scope | Scope the preview identity to the active client
import { waitForDelay } from '@workspace/client-core/retry';
import type { SourceEvent } from '@workspace/conversation/model';
import type { ChatSource, WindowState } from '@workspace/conversation/source';
import { scopedKey } from '@workspace/client-core/clientScope';
import { isPageVisible, onVisibilityChange } from '@workspace/ui/scheduler';
import { terminalPreviewHost, type PreviewRoutes } from './host';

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
  /** Updates whether the terminal's agent is active (`working` / `blocked`) vs quiet (`idle` / `done` / absent). */
  setActive(active: boolean): void;
  /** Wakes a suspended quiet source for an immediate incremental catch-up check. */
  wake(): void;
  dispose(): void;
}

export interface TranscriptSourceOptions {
  /** Long-poll wait duration in ms (default 10_000). */
  waitMs?: number;
  /** Whether the terminal's agent is currently active (`working` / `blocked`).
   * Defaults to `true` when omitted; when `false`, suspends continuous
   * long-polling once initial/incremental catch-up reaches EOF and no turn is running. */
  active?: boolean;
  tail?: PreviewRoutes['tail'];
  /** Optional fetch override for unit tests. */
  fetchTail?: (url: string, signal: AbortSignal) => Promise<TailResponse>;
}

/** Whether a terminal record's agent status indicates active work (`working` / `blocked`) vs quiet (`idle` / `done` / absent). */
export function isAgentStatusActive(status: string | undefined): boolean {
  return status === 'working' || status === 'blocked';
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

function toSourceEvent(ev: TailWireEvent, seq: number, live: boolean): SourceEvent {
  return {
    seq,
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

// The two ends advance independently. A history request belongs to the
// file whose first cursor it used, even when a replacement reuses that cursor.
interface Transcript {
  file?: string;
  before: number;
  next: number;
  history: SourceEvent[];
  seen: Set<number>;
  earlier?: AbortController;
}

type Poll = { kind: 'idle' | 'quiet' | 'stopped' | 'disposed' } | { kind: 'reading' | 'waiting'; controller: AbortController };

function changed(current: Transcript, from: number, page: TranscriptTailWire) {
  return page.next < from || (current.file && page.file && current.file !== page.file);
}

function hasActivity(history: SourceEvent[]) {
  let turnOpen = false;
  const queued: Array<{ key?: string; user: boolean }> = [];
  for (const ev of history) {
    if (ev.t === 'turn') {
      turnOpen = (ev.state === 'start' || ev.state === 'working' || ev.state === 'running') && ev.stopReason === undefined;
    } else if (ev.t === 'queue') {
      if (ev.state === 'enqueue') queued.push({ key: ev.key, user: Array.isArray(ev.content) && ev.content.length > 0 });
      else if (ev.state === 'clear') queued.length = 0;
      else if (ev.state === 'remove' || ev.state === 'dequeue') {
        const index = ev.key ? queued.findIndex((q) => q.key === ev.key) : 0;
        if (index >= 0) queued.splice(index, 1);
      }
    }
  }
  return turnOpen || queued.some((q) => q.user);
}

/** Creates a read-only ChatSource that follows the confirmed CLI session. */
export function createTranscriptSource(m: string, kind: string, session: string, opts: TranscriptSourceOptions = {}): TranscriptSource {
  const waitMs = Math.max(0, opts.waitMs ?? DEFAULT_WAIT_MS);
  const listeners = new Set<(ev: SourceEvent) => void>();
  const winListeners = new Set<(w: WindowState) => void>();
  const errListeners = new Set<(code: string | undefined) => void>();
  let poll: Poll = { kind: 'idle' };
  let transcript: Transcript | undefined;
  let agentActive = opts.active ?? true;
  let unsubVis: (() => void) | undefined;
  let errorCode: string | undefined;
  let synthSeq = 1;
  let winState: WindowState = { loading: true, hasEarlier: false, hasLater: false };

  const active = () => agentActive || (transcript && hasActivity(transcript.history));
  const hasEarlier = () => !!transcript?.before;

  function setWindow(loading: boolean) {
    if (winState.loading === loading && winState.hasEarlier === hasEarlier()) return;
    winState = { loading, hasEarlier: hasEarlier(), hasLater: false };
    for (const fn of winListeners) fn(winState);
  }

  function setError(code?: string) {
    if (errorCode === code) return;
    errorCode = code;
    for (const fn of errListeners) fn(code);
  }

  const ref = `${encodeURIComponent(kind)}~${encodeURIComponent(session)}~`;
  async function page(from: number, back: boolean, wait: number, signal: AbortSignal) {
    const key = ref + from + (back ? '~b' : '');
    const host = opts.tail ?? terminalPreviewHost.tail;
    const response =
      host && !opts.fetchTail
        ? await host(m, key, wait, signal)
        : await (opts.fetchTail ?? fetchTailHere)(
            `/api/m/${encodeURIComponent(m)}/p/agents/tail?s=${key}${wait ? `&wait=${wait}` : ''}`,
            signal,
          );
    const tail = response.tails?.[0];
    if (tail?.kind !== kind || tail.session !== session) return;
    if (tail.code) return tail;
    if (!Number.isSafeInteger(tail.first) || tail.first < 0 || !Number.isSafeInteger(tail.next) || tail.next < tail.first) return;
    if (Array.isArray(tail.events) && tail.events.every((ev) => typeof ev?.t === 'string')) return tail;
  }

  function pause(next: 'idle' | 'stopped' | 'disposed') {
    const prior = poll;
    poll = { kind: next };
    if ('controller' in prior) prior.controller.abort();
  }

  function stop(next: 'idle' | 'stopped' | 'disposed') {
    unsubVis?.();
    unsubVis = undefined;
    pause(next);
    transcript?.earlier?.abort();
  }

  // A cursor from another file cannot identify either end of this window.
  function restart() {
    const old = transcript;
    transcript = undefined;
    pause('idle');
    old?.earlier?.abort();
    for (const fn of listeners) fn({ t: 'reset' });
    void run();
  }

  function ingest(tail: TranscriptTailWire, mode: 'initial' | 'live' | 'earlier') {
    const current: Transcript = (transcript ??= { before: 0, next: 0, seen: new Set(), history: [] });
    if (tail.file) current.file = tail.file;
    if (mode !== 'live') current.before = tail.more ? tail.first : 0;
    if (mode !== 'earlier') current.next = tail.next;

    const added: SourceEvent[] = [];
    for (const raw of tail.events) {
      const seq = typeof raw.seq === 'number' ? raw.seq : synthSeq;
      synthSeq++;
      if (current.seen.has(seq)) continue;
      current.seen.add(seq);
      added.push(toSourceEvent(raw, seq, mode === 'live'));
    }
    if (mode === 'earlier') current.history = [...added, ...current.history];
    else current.history.push(...added);
    for (const ev of added) for (const fn of listeners) fn(ev);
    setWindow(false);
  }

  async function run() {
    if (poll.kind !== 'idle' || !listeners.size || !isPageVisible()) return;
    let retryMs = RETRY_BASE_MS;
    for (;;) {
      const prior = transcript;
      const from = prior?.next ?? 0;
      const wait = prior && active() ? waitMs : 0;
      const controller = new AbortController();
      const request: Poll = { kind: wait > 0 ? 'waiting' : 'reading', controller };
      poll = request;
      if (!prior) setWindow(true);
      if (poll !== request) return;
      const tail = await page(from, !prior, wait, controller.signal).catch(() => undefined);
      if (poll !== request) return;

      if (tail?.code && TERMINAL_ERROR_CODES.has(tail.code)) {
        stop('stopped');
        setError(tail.code);
        setWindow(false);
        return;
      }
      if (tail) setError(tail.code);
      if (poll !== request) return;
      if (!tail || tail.code) {
        setWindow(false);
        if (poll !== request) return;
        if (tail?.code && !active()) {
          poll = { kind: 'quiet' };
          return;
        }
      } else {
        if (prior && changed(prior, from, tail)) return restart();
        ingest(tail, prior ? 'live' : 'initial');
        if (poll !== request) return;
        // The first page runs backwards from EOF. A turn ending in a long
        // poll still needs a final non-waiting read for the last events.
        const stalled = tail.next === from && !tail.events.length;
        if (!active() && (!prior || (!tail.more && (!wait || stalled)))) {
          poll = { kind: 'quiet' };
          return;
        }
        // A partial last line can report more bytes without advancing.
        if (!prior || !stalled || (wait > 0 && !tail.more)) {
          retryMs = RETRY_BASE_MS;
          continue;
        }
      }
      if (!(await waitForDelay(retryMs, controller.signal)) || poll !== request) return;
      retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
    }
  }

  function wake() {
    if (poll.kind === 'quiet') poll = { kind: 'idle' };
    void run();
  }

  return {
    id: scopedKey(`preview:${m}:${kind}:${session}`),
    kind,
    session,
    viewOnly: true,

    subscribe(fn) {
      if (poll.kind === 'disposed') return () => {};
      listeners.add(fn);
      for (const ev of transcript?.history ?? []) fn(ev);
      if (listeners.size && poll.kind !== 'stopped') {
        unsubVis ??= onVisibilityChange((visible) => {
          if (visible) wake();
          else if ('controller' in poll) pause('idle');
        });
        void run();
      }
      return () => {
        listeners.delete(fn);
        if (!listeners.size && poll.kind !== 'disposed' && poll.kind !== 'stopped') stop('idle');
      };
    },

    resync(fn) {
      for (const ev of transcript?.history ?? []) fn(ev);
    },

    subscribeWindow(fn) {
      winListeners.add(fn);
      fn(winState);
      return () => winListeners.delete(fn);
    },

    async loadEarlier() {
      const current = transcript;
      if (!current?.before || !listeners.size || poll.kind === 'stopped' || poll.kind === 'disposed') return false;
      const previous = current.earlier;
      const request = (current.earlier = new AbortController());
      previous?.abort();
      try {
        const tail = await page(current.before, true, 0, request.signal);
        if (request.signal.aborted || current !== transcript) return false;
        if (tail && !tail.code) {
          if (changed(current, current.before, tail)) {
            restart();
            return false;
          }
          ingest(tail, 'earlier');
        }
      } catch {
        // The current page remains usable after a failed history read.
      } finally {
        if (current.earlier === request) current.earlier = undefined;
      }
      return !request.signal.aborted && current === transcript && hasEarlier();
    },

    getError: () => errorCode,

    subscribeError(fn) {
      errListeners.add(fn);
      fn(errorCode);
      return () => errListeners.delete(fn);
    },

    setActive(next: boolean) {
      if (agentActive === next) return;
      agentActive = next;
      if (!next && poll.kind === 'waiting') pause('idle');
      wake();
    },
    wake,

    dispose() {
      stop('disposed');
      listeners.clear();
      winListeners.clear();
      errListeners.clear();
      transcript = undefined;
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
