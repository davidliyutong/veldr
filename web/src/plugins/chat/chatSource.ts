// A chat as the conversation view sees it (conversation/source.ts): the
// events of a chat that a machine's chat host runs, through a subscription
// of the client's chat connection (ChatConn: the page's WebSocket,
// connection.ts, in the desktop app; the phone's hublink session in the
// Mobile PWA), and its commands. What it asks of the client it runs in is
// its ChatSourceHost; the desktop app's is source.ts's.
//
// Cold attaches load locally first: the recent tail window when at the bottom
// (tail: INITIAL_TAIL_EVENTS), or a bidirectional local window centered on the
// chat's saved session reading position (around: anchorSeq). Replay events of
// a cold window are buffered and emitted together once caught up to replayTo,
// eliminating per-event waterfall renders. Earlier/newer pages are fetched on
// demand (ChatSourceHost.events, Op.Events), and leaving a historical window
// jumps atomically to the live tail without a blank flash. Attaching again
// sends the last stored sequence number the source has, so only what came
// since is replayed.
import { blocksText, readChat, readUsage, type ContentBlock, type SourceEvent, type Usage } from '../../conversation/model';
import { deleteSavedScroll, peekSavedScroll } from '../../conversation/scrollState';
import type { ChatSource, Delivery, PermissionReply, QuestionReply, RewindOptions, WindowState } from '../../conversation/source';
import { RETRY_RESET_MS, retryDelay } from '../../lib/retry';
import { CLOSED, CommandError, readError, type AttachedWindow, type SubHandler, type Subscription } from './connection';
import type { Command, Event } from './protocol';
import type { LiveChat } from './state';

/** What a source attaches and sends its chat's commands on: the page's
 * ChatConnection, or another client's of the same contract. */
export interface ChatConn {
  /** Subscribes to a chat's events after handler.from() (connection.ts
   * SubHandler); ends with the subscription's detach. */
  attach(m: string, chat: string, handler: SubHandler): Subscription;
  /** Sends a command on the chat's subscription; resolves once the host took
   * it, rejects with a CommandError otherwise (unsure: it may have been
   * carried out). */
  command(m: string, chat: string, cmd: Command): Promise<void>;
}

/** One page of a chat's stored events (GET /api/m/{id}/p/chat/events). */
export interface EventsPage {
  events: Event[];
  first: number;
  last: number;
  hasEarlier: boolean;
  hasLater: boolean;
}

/** What a source asks of the client it runs in. */
export interface ChatSourceHost {
  readonly conn: ChatConn;
  /** One page of stored events before or after a sequence number. */
  events(m: string, chat: string, q: { before?: number; after?: number; limit?: number }): Promise<EventsPage>;
  /** The client is read-only on machine m (it only observes there): every
   * control is disabled. */
  viewOnly(m: string): boolean;
  /** The chat's last sequence number as the client knows it (its state), 0
   * when unknown: a source that has more to load says it is loading. */
  knownSeq(m: string, chat: string): number;
  /** Machine m as the client knows it, when it does: whether it is connected
   * and its terminal core starts (an attach refused meanwhile is waited out;
   * a disabled machine's is not tried again until the client wakes the
   * source). */
  machine?(m: string): { status?: string; hcState?: string } | undefined;
  /** What the source tells of its chat as it goes (its link, the chat's
   * state, usage); undefined once it ended. */
  setLive(m: string, chat: string, patch: Partial<LiveChat> | undefined): void;
  /** What the client keeps of the chat beside the source is stale (it is
   * gone, or its log started over). */
  forget?(m: string, chat: string): void;
}

/** Initial local-first window size for cold tail / around attaches. */
export const INITIAL_TAIL_EVENTS = 300;
/** Page size for on-demand loadEarlier / loadLater fetches. */
export const PAGE_EVENTS = 200;
/** Safety flush interval during replay so very slow/large legacy replays
 * still make visible progress rather than waiting indefinitely. */
export const REPLAY_PROGRESS_MS = 1_500;
/** The most stored events a source keeps for subscribers that come later,
 * and the most live increments. */
export const MAX_STORED = 20_000;
export const MAX_LIVE = 4_000;
/** How long a command waits for the chat to be attached. */
export const ATTACH_WAIT_MS = 15_000;
/** The waits before attaching again after the hub ended a subscription. */
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 30_000;

/** The codes of a subscription's end after which it is not attached
 * again: the chat is no more, or the request cannot be taken. */
/** Detach codes that attaching again does not mend: the source tries no more. */
export const FINAL: ReadonlySet<string> = new Set(['unknown_chat', 'bad_request', 'plugin_disabled', CLOSED]);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Cheap approximate UTF-8 byte size of an event for cache budgeting. */
function approxSize(v: unknown, depth = 0): number {
  if (v === null || v === undefined) return 8;
  if (typeof v === 'string') return v.length * 2 + 16;
  if (typeof v === 'number' || typeof v === 'boolean') return 16;
  if (depth >= 6) return 64;
  if (Array.isArray(v)) {
    let n = 32;
    for (let i = 0; i < v.length; i++) n += approxSize(v[i], depth + 1);
    return n;
  }
  if (typeof v === 'object') {
    let n = 48;
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) n += k.length * 2 + approxSize(val, depth + 1);
    return n;
  }
  return 16;
}

/** The usage after an update of the agent's (usage_update): its tokens and
 * cost; the limits stay. */
function usageAfter(prev: Usage | undefined, u: Record<string, unknown>): Usage | undefined {
  const next = readUsage({ ...u, size: typeof u.size === 'number' && u.size > 0 ? u.size : (prev?.size ?? 0) });
  if (!next) return prev;
  if (!next.cost && prev?.cost && u.cost === undefined) next.cost = prev.cost;
  if (!next.limits && prev?.limits) next.limits = prev.limits;
  return next;
}

/** In-memory snapshot saved when an idle source detaches its WS subscription. */
export interface DetachedSnapshot {
  latestInfo?: SourceEvent;
  headQueued: Event[];
  stored: Event[];
  approxBytes: number;
  last: number;
  windowFirst?: number;
  hostFirst?: number;
  pagedSupported: boolean;
  usage?: Usage;
  lastState?: string;
}

export class ChatSourceCore implements ChatSource {
  /** The chat's id: drafts are kept by it. */
  readonly id: string;
  private readonly fns = new Set<(ev: SourceEvent) => void>();
  private readonly winFns = new Set<(w: WindowState) => void>();
  /** Latest chat metadata snapshot (`{ t: 'info', chat }`), kept apart from
   * numbered stored events so `stored` remains strictly ordered by ascending seq. */
  private latestInfo?: SourceEvent;
  /** The queued events of messages still waiting from before the window the
   * host replayed (AttachedWindow.queued), given after latestInfo: the
   * composer shows them queued. */
  private headQueued: Event[] = [];
  private stored: Event[] = [];
  private approxBytes = 0;
  private liveEvents: Event[] = [];
  /** The last stored seq taken. */
  private last = 0;
  /** Lowest seq in the currently loaded window, and lowest seq on the host. */
  private windowFirst?: number;
  private hostFirst?: number;
  /** True while browsing a historical `around` window with newer stored events beyond `last`. */
  private browsingHistory = false;
  /** False once a host has shown it does not support windowed attach / Op.Events. */
  private pagedSupported = true;
  /** Anchor seq from session scroll memory for the first cold attach. */
  private coldAround?: number;
  /** True while waiting for initial cold history window (suppresses empty-state flash). */
  private initialLoading = false;
  /** True while buffering an initial/reset replay batch before atomic emit. */
  private replaying = false;
  private replayActivity = false;
  private replayTarget = 0;
  private replayBuf: SourceEvent[] = [];
  private replayTimer: ReturnType<typeof setTimeout> | undefined;
  /** Zero-flash jumpToLatest: keep old view until new tail attaches, then emit reset + tail atomically. */
  private pendingReset = false;
  private forceColdAttach = false;
  private upgradeLive = false;
  private jumpWaiters: Array<() => void> = [];
  private earlierFlight?: Promise<boolean>;
  private laterFlight?: Promise<boolean>;
  /** The current subscription (its handle is set once attach returned: the
   * hub may answer before that). */
  private cur?: { sub?: Subscription };
  private attachedNow = false;
  private waiters: Array<{ resolve(): void; reject(e: CommandError): void; timer: ReturnType<typeof setTimeout> }> = [];
  private retry = RETRY_MIN_MS;
  private attachedAt?: number;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;
  /** The hub said there is no such chat. */
  private gone = false;
  private usage?: Usage;
  /** The chat's last observed host state (working/waiting/starting/idle/…). */
  private lastState?: string;
  /** Its next subscription attaches again (a reattach first). */
  private again = false;
  /** Number of commands currently awaiting an ack on this subscription. */
  private inFlight = 0;
  /** A reset event arrived while a command (e.g. rewind) was awaiting its ack. */
  private deferredReset = false;

  constructor(
    readonly m: string,
    readonly chat: string,
    protected readonly host: ChatSourceHost,
    cached?: DetachedSnapshot,
  ) {
    this.id = chat;
    if (cached) {
      this.latestInfo = cached.latestInfo;
      this.headQueued = cached.headQueued;
      this.stored = cached.stored;
      this.approxBytes = cached.approxBytes;
      this.last = cached.last;
      this.windowFirst = cached.windowFirst;
      this.hostFirst = cached.hostFirst;
      this.pagedSupported = cached.pagedSupported;
      this.usage = cached.usage;
      this.lastState = cached.lastState;
    } else {
      const saved = peekSavedScroll(chat);
      if (saved && !saved.atEnd && saved.anchorSeq && saved.anchorSeq > 0) {
        this.coldAround = saved.anchorSeq;
      }
      const knownSeq = host.knownSeq(m, chat);
      if (knownSeq > 0 || this.coldAround !== undefined) {
        this.initialLoading = true;
      }
    }
    this.attach();
  }

  /** The page is read-only: every control is disabled. */
  get viewOnly(): boolean {
    return this.host.viewOnly(this.m);
  }

  /** Whether this chat's agent is currently active (working, waiting, or starting). */
  get active(): boolean {
    return this.lastState === 'working' || this.lastState === 'waiting' || this.lastState === 'starting';
  }

  /** Snapshot for detachedCache when an idle source disconnects its WS subscription.
   * Returns undefined for deleted, empty, or historical-browsing sources. */
  snapshotForCache(): DetachedSnapshot | undefined {
    if (this.gone || this.browsingHistory || this.pendingReset || this.replaying || this.stored.length === 0 || this.last <= 0) {
      return undefined;
    }
    return {
      latestInfo: this.latestInfo,
      headQueued: this.headQueued,
      stored: this.stored,
      approxBytes: this.approxBytes,
      last: this.last,
      windowFirst: this.windowFirst,
      hostFirst: this.hostFirst,
      pagedSupported: this.pagedSupported,
      usage: this.usage,
      lastState: this.lastState,
    };
  }

  /** Stored user turns (User or Queued(taken)) in order, with their sequence
   * numbers and plain text previews (used by header rewind turn pickers). */
  userTurns(): Array<{ seq: number; text: string }> {
    const out: Array<{ seq: number; text: string }> = [];
    const seenClient = new Set<string>();
    const waitingContent = new Map<string, ContentBlock[]>();
    for (const raw of this.stored) {
      if (!isObject(raw)) continue;
      const ev = raw as unknown as Event;
      if (
        ev.t === 'queued' &&
        ev.state === 'waiting' &&
        typeof ev.message === 'string' &&
        ev.message &&
        Array.isArray(ev.content) &&
        ev.content.length > 0
      ) {
        waitingContent.set(ev.message, ev.content as ContentBlock[]);
        continue;
      }
      const isUser = ev.t === 'user' || (ev.t === 'queued' && ev.state === 'taken');
      if (!isUser || typeof ev.seq !== 'number') continue;
      const cid = typeof ev.clientId === 'string' && ev.clientId ? ev.clientId : '';
      if (cid) {
        if (seenClient.has(cid)) continue;
        seenClient.add(cid);
      }
      const rawContent = Array.isArray(ev.content) ? (ev.content as ContentBlock[]) : [];
      const content =
        rawContent.length > 0
          ? rawContent
          : ev.t === 'queued' && typeof ev.message === 'string'
            ? (waitingContent.get(ev.message) ?? [])
            : [];
      const text = blocksText(content).replace(/\s+/g, ' ').trim();
      out.push({ seq: ev.seq, text });
    }
    return out;
  }

  windowState(): WindowState {
    const hasEarlier =
      this.pagedSupported && this.windowFirst !== undefined && this.hostFirst !== undefined && this.windowFirst > this.hostFirst;
    return {
      loading: this.initialLoading || this.replaying,
      hasEarlier,
      hasLater: this.browsingHistory,
    };
  }

  subscribeWindow(fn: (state: WindowState) => void): () => void {
    this.winFns.add(fn);
    fn(this.windowState());
    return () => void this.winFns.delete(fn);
  }

  private notifyWindow(): void {
    if (this.winFns.size === 0) return;
    const w = this.windowState();
    for (const fn of [...this.winFns]) fn(w);
  }

  subscribe(fn: (ev: SourceEvent) => void): () => void {
    this.fns.add(fn);
    // While buffering a cold replay (not a pendingReset swap), hold back until
    // flushReplay delivers the complete atomic batch.
    if (!this.replaying || this.pendingReset) {
      if (this.latestInfo) fn(this.latestInfo);
      for (const ev of this.headQueued) fn(ev);
      for (const ev of this.stored) fn(ev);
      for (const ev of this.liveEvents) fn(ev);
    }
    return () => void this.fns.delete(fn);
  }

  /** Fetches one page of earlier stored events strictly before the loaded
   * window and prepends them to subscribers; resolves to whether more remain. */
  loadEarlier(): Promise<boolean> {
    if (!this.windowState().hasEarlier || this.windowFirst === undefined || this.stopped || this.gone) {
      return Promise.resolve(false);
    }
    if (this.earlierFlight) return this.earlierFlight;
    const before = this.windowFirst;
    const run = async (): Promise<boolean> => {
      try {
        const page = await this.host.events(this.m, this.chat, { before, limit: PAGE_EVENTS });
        if (this.stopped || this.gone) return false;
        if (page.first > 0) this.hostFirst = page.first;
        const older = page.events.filter((e): e is Event => typeof e.seq === 'number' && e.seq < (this.windowFirst ?? before));
        if (older.length > 0) {
          this.windowFirst = older[0].seq!;
          this.stored = [...older, ...this.stored];
          for (const ev of older) this.approxBytes += approxSize(ev);
          if (this.browsingHistory && this.stored.length > MAX_STORED) {
            // While browsing a historical window, bound memory by trimming from the far tail
            // (never from the front we just prepended).
            const dropped = this.stored.splice(MAX_STORED);
            for (const d of dropped) this.approxBytes = Math.max(0, this.approxBytes - approxSize(d));
            if (this.stored.length > 0) this.last = this.stored[this.stored.length - 1].seq!;
          }
          for (const ev of older) this.emit(ev);
        }
        if (!page.hasEarlier) {
          if (this.windowFirst !== undefined) this.hostFirst = this.windowFirst;
        }
        this.notifyWindow();
        return this.windowState().hasEarlier;
      } catch (e) {
        const code = typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined;
        if (code === 'bad_request' || code === 'unsupported') {
          // Older chat host without Op.Events: stop offering server paging.
          this.pagedSupported = false;
          this.notifyWindow();
          return false;
        }
        throw e;
      } finally {
        if (this.earlierFlight === flight) this.earlierFlight = undefined;
      }
    };
    const flight = run();
    this.earlierFlight = flight;
    return flight;
  }

  /** Fetches one page of newer stored events after the loaded historical
   * window; once caught up to the end, seamlessly upgrades to the live stream. */
  loadLater(): Promise<boolean> {
    if (!this.browsingHistory || this.stopped || this.gone) return Promise.resolve(false);
    if (this.laterFlight) return this.laterFlight;
    const after = this.last;
    const run = async (): Promise<boolean> => {
      try {
        const page = await this.host.events(this.m, this.chat, { after, limit: PAGE_EVENTS });
        if (this.stopped || this.gone || !this.browsingHistory) return false;
        if (page.first > 0) this.hostFirst = page.first;
        const newer = page.events.filter((e): e is Event => typeof e.seq === 'number' && e.seq > this.last);
        if (newer.length > 0) {
          for (const ev of newer) {
            this.last = ev.seq!;
            this.windowFirst ??= ev.seq!;
            this.track(ev);
            this.stored.push(ev);
            this.approxBytes += approxSize(ev);
          }
          if (this.stored.length > MAX_STORED) {
            const dropped = this.stored.splice(0, this.stored.length - MAX_STORED);
            for (const d of dropped) this.approxBytes = Math.max(0, this.approxBytes - approxSize(d));
            this.windowFirst = this.stored[0]?.seq;
          }
          for (const ev of newer) this.emit(ev);
        }
        if (!page.hasLater) {
          this.browsingHistory = false;
          this.coldAround = undefined;
          this.upgradeToLive();
        }
        this.notifyWindow();
        return this.browsingHistory;
      } finally {
        if (this.laterFlight === flight) this.laterFlight = undefined;
      }
    };
    const flight = run();
    this.laterFlight = flight;
    return flight;
  }

  /** Leaves historical browsing mode and atomically reloads the latest tail
   * window + live stream without flashing blank. */
  jumpToLatest(): Promise<void> {
    if (this.stopped || this.gone) return Promise.resolve();
    if (!this.browsingHistory && !this.pendingReset) return Promise.resolve();
    const p = new Promise<void>((resolve) => this.jumpWaiters.push(resolve));
    if (this.pendingReset) return p;
    this.browsingHistory = false;
    this.coldAround = undefined;
    this.pendingReset = true;
    this.forceColdAttach = true;
    this.notifyWindow();
    const prev = this.cur;
    this.cur = undefined;
    this.attachedNow = false;
    prev?.sub?.detach();
    this.attach();
    return p;
  }

  /** Upgrades a paused historical subscription to a live tail subscription
   * starting at `this.last` with zero redundant replay. */
  private upgradeToLive(): void {
    if (this.stopped || this.gone) return;
    const prev = this.cur;
    this.cur = undefined;
    this.attachedNow = false;
    this.upgradeLive = true;
    prev?.sub?.detach();
    this.attach();
  }

  send(content: ContentBlock[], clientId: string, delivery?: Delivery): Promise<void> {
    if (this.browsingHistory) void this.jumpToLatest();
    return this.command({ op: 'prompt', content, clientId, ...(delivery ? { delivery } : {}) });
  }
  cancel(): Promise<void> {
    return this.command({ op: 'cancel' });
  }
  respond(permission: string, reply: PermissionReply): Promise<void> {
    return this.command(
      'option' in reply
        ? { op: 'permission', request: permission, option: reply.option }
        : { op: 'permission', request: permission, cancelled: true },
    );
  }
  answer(question: string, reply: QuestionReply): Promise<void> {
    return this.command(
      'answers' in reply
        ? { op: 'answer', request: question, answers: reply.answers }
        : { op: 'answer', request: question, cancelled: true },
    );
  }
  setConfig(id: string, value: string): Promise<void> {
    return this.command({ op: 'set_config', config: id, value });
  }
  cancelQueued(message: string): Promise<void> {
    return this.command({ op: 'cancel_queued', message });
  }
  steerQueued(message: string, delivery: 'steer' | 'interrupt' = 'steer'): Promise<void> {
    return this.command({ op: 'steer_queued', message, delivery });
  }
  compact(instructions?: string): Promise<void> {
    return this.command({ op: 'compact', ...(instructions ? { instructions } : {}) });
  }
  stopTask(taskId: string): Promise<void> {
    return this.command({ op: 'stop_task', task: taskId });
  }
  rewind(seq: number, opts: RewindOptions = {}): Promise<void> {
    return this.command({
      op: 'rewind',
      seq,
      ...(opts.content ? { content: opts.content } : {}),
      ...(opts.clientId ? { clientId: opts.clientId } : {}),
      ...(opts.restoreFiles ? { restoreFiles: true } : {}),
    });
  }
  /** Sets the chat's title. */
  rename(title: string): Promise<void> {
    return this.command({ op: 'rename', title });
  }
  /** Attaches again now if the chat is not attached (a pane shows it
   * again after the hub ended its subscription). */
  wake() {
    if (this.stopped || this.gone || this.cur) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.retry = RETRY_MIN_MS;
    this.attach();
  }

  /** Ends the subscription for good. */
  stop() {
    this.stopped = true;
    this.deferredReset = false;
    this.clearReplay();
    this.resolveJumpWaiters();
    clearTimeout(this.retryTimer);
    this.cur?.sub?.detach();
    this.cur = undefined;
    this.attachedNow = false;
    this.fail(new CommandError('ended'));
    this.fns.clear();
    this.winFns.clear();
    this.host.setLive(this.m, this.chat, undefined);
  }

  // ---- the subscription ----

  private clearReplay(): void {
    clearTimeout(this.replayTimer);
    this.replayTimer = undefined;
    this.replaying = false;
    this.replayActivity = false;
    this.replayTarget = 0;
    this.replayBuf = [];
    this.initialLoading = false;
  }

  private resolveJumpWaiters(): void {
    for (const r of this.jumpWaiters.splice(0)) r();
  }

  private flushReplay(done: boolean): void {
    clearTimeout(this.replayTimer);
    this.replayTimer = undefined;
    this.initialLoading = false;
    const finished = done || !this.replayActivity;
    this.replayActivity = false;
    if (finished) {
      this.replaying = false;
      this.replayTarget = 0;
    } else if (this.replaying) {
      this.replayTimer = setTimeout(() => this.flushReplay(false), REPLAY_PROGRESS_MS);
    }
    const batch = this.replayBuf;
    this.replayBuf = [];
    for (const ev of batch) this.emit(ev);
    this.notifyWindow();
    if (finished) this.resolveJumpWaiters();
  }

  private attach() {
    if (this.stopped) return;
    this.attachedNow = false;
    this.live({ link: 'attaching', linkError: undefined });
    const cur: { sub?: Subscription } = {};
    this.cur = cur;
    cur.sub = this.host.conn.attach(this.m, this.chat, {
      from: () => (this.forceColdAttach ? 0 : this.last),
      window: () => ({
        tail: INITIAL_TAIL_EVENTS,
        ...(this.coldAround ? { around: this.coldAround } : {}),
      }),
      attached: (chat, first, again, win) => {
        if (cur === this.cur) this.attached(cur, chat, first, again || this.again, win);
      },
      event: (ev) => {
        if (cur === this.cur) this.event(ev);
      },
      detached: (error) => {
        if (cur !== this.cur) return;
        this.cur = undefined;
        this.attachedNow = false;
        this.detached(error.code, error);
      },
      offline: () => {
        if (cur !== this.cur) return;
        this.attachedNow = false;
        this.live({ link: 'offline' });
      },
    });
  }

  private attached(
    cur: { sub?: Subscription },
    chat: Record<string, unknown>,
    first: number | undefined,
    again: boolean,
    win?: AttachedWindow,
  ) {
    this.again = false;
    this.forceColdAttach = false;
    this.attachedAt = performance.now();
    const seq = typeof chat.seq === 'number' ? chat.seq : undefined;
    const gap = !this.pendingReset && first !== undefined && this.last > 0 && first > this.last + 1;
    if (!this.pendingReset && ((again && seq !== undefined && seq < this.last) || gap)) {
      // Another log than the one the source has, or one without the events
      // that follow what it has: from its start/tail.
      this.clearReplay();
      this.headQueued = [];
      this.stored = [];
      this.approxBytes = 0;
      this.liveEvents = [];
      this.last = 0;
      this.windowFirst = undefined;
      this.browsingHistory = false;
      this.coldAround = undefined;
      this.usage = undefined;
      this.live({ usage: undefined });
      this.emit({ t: 'reset' });
      this.notifyWindow();
      this.cur = undefined;
      queueMicrotask(() => {
        cur.sub?.detach();
        if (!this.cur) this.attach();
      });
      return;
    }

    const wasPendingReset = this.pendingReset;
    if (wasPendingReset) {
      this.pendingReset = false;
      this.clearReplay();
      this.stored = [];
      this.approxBytes = 0;
      this.liveEvents = [];
      this.last = 0;
      this.windowFirst = undefined;
      this.browsingHistory = false;
      this.replayBuf.push({ t: 'reset' });
    } else if (again && !this.upgradeLive) {
      this.liveEvents = [];
      this.emit({ t: 'reattach' });
    }
    this.upgradeLive = false;

    this.hostFirst = first;
    this.attachedNow = true;
    const info = readChat(chat);
    this.usage = info?.usage ?? this.usage;
    if (info?.state) this.lastState = info.state;
    this.live({ link: 'attached', linkError: undefined, info, state: info?.state, error: info?.error, usage: this.usage });
    this.latestInfo = { t: 'info', chat };

    let target = 0;
    const totalSeq = seq ?? 0;
    // A window of its own (cold): the messages waiting from before it.
    if (this.last === 0) this.headQueued = win?.queued ?? [];
    if (win && (win.replayFrom !== undefined || win.replayTo !== undefined || win.hasLater)) {
      this.pagedSupported = true;
      if (this.last === 0) this.windowFirst = win.replayFrom ?? first;
      this.browsingHistory = win.hasLater === true;
      target = win.replayTo ?? 0;
    } else if (this.last === 0) {
      if (totalSeq > 0) this.pagedSupported = false;
      this.windowFirst = first;
      this.browsingHistory = false;
      target = totalSeq;
    } else if (totalSeq > this.last + 8) {
      // Large incremental catch-up after disconnect: buffer atomically too.
      target = totalSeq;
    }

    if (target > this.last) {
      this.replaying = true;
      this.replayTarget = target;
      this.replayBuf.push(this.latestInfo, ...this.headQueued);
      clearTimeout(this.replayTimer);
      this.replayTimer = setTimeout(() => this.flushReplay(false), REPLAY_PROGRESS_MS);
      this.notifyWindow();
    } else {
      this.initialLoading = false;
      if (this.replayBuf.length > 0) {
        this.replayBuf.push(this.latestInfo, ...this.headQueued);
        this.flushReplay(true);
      } else {
        this.emit(this.latestInfo);
        for (const ev of this.headQueued) this.emit(ev);
        this.notifyWindow();
        this.resolveJumpWaiters();
      }
    }

    for (const w of this.waiters.splice(0)) {
      clearTimeout(w.timer);
      w.resolve();
    }
  }

  private detached(code: string, error: { code: string; message: string; stderr?: string }) {
    if (this.stopped) return;
    if (this.replaying) this.flushReplay(true);
    else {
      this.initialLoading = false;
      this.notifyWindow();
      this.resolveJumpWaiters();
    }
    if (code === 'unknown_chat') {
      this.gone = true;
      this.host.forget?.(this.m, this.chat);
      this.live({ link: 'gone', linkError: error });
      this.fail(new CommandError(code, error.message));
      return;
    }
    const ms = this.host.machine?.(this.m);
    const transientCore = code === 'no_terminal_core' && !!ms && (ms.status !== 'ready' || ms.hcState === 'starting');
    this.live({ link: code === 'offline' || code === 'lost' || transientCore ? 'offline' : 'failed', linkError: error });
    if (FINAL.has(code)) {
      this.fail(new CommandError(code, error.message));
      return;
    }
    // The events after the last one taken come again; increments may
    // have been lost meanwhile.
    this.again = true;
    if (this.attachedAt !== undefined && performance.now() - this.attachedAt >= RETRY_RESET_MS) this.retry = RETRY_MIN_MS;
    this.attachedAt = undefined;
    // Pause retry timers while the machine is disabled; re-enabling wakes held
    // sources immediately via syncMachineWatch().
    if (ms?.status === 'disabled') return;
    const wait = code === 'lost' && this.retry === RETRY_MIN_MS ? 0 : retryDelay(this.retry);
    this.retry = Math.min(this.retry * 2, RETRY_MAX_MS);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.attach();
    }, wait);
  }

  private performReset() {
    const prev = this.cur;
    this.clearReplay();
    this.pendingReset = false;
    this.forceColdAttach = false;
    this.upgradeLive = false;
    this.headQueued = [];
    this.stored = [];
    this.approxBytes = 0;
    this.liveEvents = [];
    this.last = 0;
    this.windowFirst = undefined;
    this.browsingHistory = false;
    this.coldAround = undefined;
    this.usage = undefined;
    deleteSavedScroll(this.chat);
    this.host.forget?.(this.m, this.chat);
    this.live({ usage: undefined });
    this.attachedNow = false;
    this.emit({ t: 'reset' });
    this.notifyWindow();
    this.cur = undefined;
    queueMicrotask(() => {
      prev?.sub?.detach();
      if (!this.stopped && !this.cur) this.attach();
    });
  }

  private event(ev: Event) {
    // Rewind broadcasts a reset event whose seq is the new truncated head
    // (lower than this.last): clear local log and re-attach from 0 so live
    // subscribers reload the truncated history cleanly. Guard against replaying
    // a stored reset immediately after attach from 0, and defer detaching while
    // an in-flight command (such as rewind itself) is still awaiting its ack.
    if ((ev as { t: string }).t === 'reset') {
      if (this.last === 0 && this.stored.length === 0 && ev.live !== true) return;
      if (this.inFlight > 0) {
        this.deferredReset = true;
        return;
      }
      this.performReset();
      return;
    }
    const stored = ev.live !== true && typeof ev.seq === 'number';
    if (stored) {
      if (ev.seq! <= this.last) return;
      this.last = ev.seq!;
      this.windowFirst ??= ev.seq!;
      this.track(ev);
      // What arrived live for this item is replaced by it.
      if (typeof ev.item === 'string' && ev.item) this.liveEvents = this.liveEvents.filter((x) => x.item !== ev.item);
      if (ev.t === 'turn' && ev.state !== 'start') this.liveEvents = [];
      this.keep(ev);
      return;
    }
    if (ev.t === 'ack') return;
    if (this.replaying) this.flushReplay(true);
    this.liveEvents.push(ev);
    if (this.liveEvents.length > MAX_LIVE) this.liveEvents.splice(0, this.liveEvents.length - MAX_LIVE);
    this.emit(ev);
  }

  /** What the store keeps of a stored event: the chat's state, what it
   * states, its usage. */
  private track(ev: Event) {
    if (ev.t === 'info') {
      const info = readChat(ev.chat);
      if (!info) return;
      this.usage = info.usage ?? this.usage;
      if (info.state) this.lastState = info.state;
      this.live({ info, state: info.state, error: info.error, usage: this.usage });
    } else if (ev.t === 'state' && typeof ev.state === 'string') {
      this.lastState = ev.state;
      this.live({ state: ev.state, error: ev.state === 'failed' ? readError(ev.error) : undefined });
    } else if (ev.t === 'update' && isObject(ev.update) && ev.update.sessionUpdate === 'usage_update') {
      const usage = usageAfter(this.usage, ev.update);
      if (usage !== this.usage) {
        this.usage = usage;
        this.live({ usage });
      }
    }
  }

  /** Keeps a stored event for subscribers that come later, and gives it to
   * those there (or buffers it during initial/reset replay). */
  private keep(ev: Event) {
    this.stored.push(ev);
    this.approxBytes += approxSize(ev);
    if (this.stored.length > MAX_STORED) {
      const dropped = this.stored.splice(0, this.stored.length - MAX_STORED);
      for (const d of dropped) this.approxBytes = Math.max(0, this.approxBytes - approxSize(d));
      this.windowFirst = this.stored[0]?.seq;
    }
    if (this.replaying) {
      this.replayActivity = true;
      this.replayBuf.push(ev);
      if (ev.seq! >= this.replayTarget) this.flushReplay(true);
      return;
    }
    this.emit(ev);
  }

  private emit(ev: SourceEvent) {
    for (const fn of [...this.fns]) fn(ev);
  }

  private live(patch: Partial<LiveChat>) {
    if (!this.stopped) this.host.setLive(this.m, this.chat, patch);
  }

  // ---- commands ----

  private fail(e: CommandError) {
    for (const w of this.waiters.splice(0)) {
      clearTimeout(w.timer);
      w.reject(e);
    }
  }

  /** Resolves once the chat is attached. */
  private ready(): Promise<void> {
    if (this.attachedNow) return Promise.resolve();
    if (this.stopped) return Promise.reject(new CommandError('ended'));
    if (this.gone) return Promise.reject(new CommandError('unknown_chat'));
    const p = new Promise<void>((resolve, reject) => {
      const w = {
        resolve,
        reject,
        timer: setTimeout(() => {
          this.waiters = this.waiters.filter((x) => x !== w);
          reject(new CommandError('offline'));
        }, ATTACH_WAIT_MS),
      };
      this.waiters.push(w);
    });
    this.wake();
    return p;
  }

  protected async command(cmd: Omit<Command, 'id'>): Promise<void> {
    if (this.viewOnly) throw new CommandError('forbidden');
    await this.ready();
    this.inFlight++;
    try {
      await this.host.conn.command(this.m, this.chat, cmd as Command);
    } finally {
      this.inFlight--;
      if (this.inFlight === 0 && this.deferredReset && !this.stopped) {
        this.deferredReset = false;
        this.performReset();
      }
    }
  }
}
