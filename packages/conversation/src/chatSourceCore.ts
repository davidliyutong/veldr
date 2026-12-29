// A chat as the conversation view sees it (conversation/source.ts): the
// events of a chat that a machine's chat host runs, through a subscription
// of the client's chat connection (ChatConn of chatProtocol.ts: the page's
// WebSocket in the desktop app; the phone's hublink session in the Mobile
// PWA), and its commands. What it asks of the client it runs in is its
// ChatSourceHost; the desktop app's is plugins/chat/source.ts, the phone's
// is mobile/src/chat/source.ts.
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
import { isObject } from './model/decode';
import { blocksText, readChat, readUsage, type ContentBlock, type SourceEvent, type Usage } from './model';
import { deleteSavedScroll, peekSavedScroll } from './scrollState';
import type { ChatSource, Delivery, PermissionReply, QuestionReply, RewindOptions, WindowState } from './source';
import { ApiError } from '@workspace/client-core/apiError';
import { scopedKey } from '@workspace/client-core/clientScope';
import { RETRY_RESET_MS, retryDelay } from '@workspace/client-core/retry';
import {
  CLOSED,
  readError,
  seqOf,
  type AttachedWindow,
  type ChatConn,
  type ChatLivePatch,
  type Command,
  type Event,
  type EventsPage,
  type Subscription,
} from './chatProtocol';

export type { ChatConn, ChatLivePatch, EventsPage };

/** The error of a command or a subscription, with its code (chatproto's,
 * the hub's, or the client's own: offline, timeout, too_many, too_large).
 * unsure: the command was sent and may have been carried out all the
 * same. */
export class CommandError extends ApiError {
  readonly stderr?: string;
  readonly unsure: boolean;

  constructor(code: string, message = code, stderr?: string, unsure = false) {
    super(code, message);
    this.name = 'CommandError';
    this.stderr = stderr;
    this.unsure = unsure;
  }
}

/** What a source asks of the client it runs in. */
export interface ChatSourceHost {
  readonly conn: ChatConn;
  /** One page of stored events before or after a sequence number. */
  events(m: string, chat: string, q: { before?: number; after?: number; limit?: number }): Promise<EventsPage>;
  /** Handing a chat over freezes its source, including pending commands. */
  viewOnly(m: string, chat: string): boolean;
  /** The chat's last sequence number as the client knows it (its state), 0
   * when unknown: a source that has more to load says it is loading. */
  knownSeq(m: string, chat: string): number;
  /** Machine m as the client knows it, when it does: whether it is connected
   * and its terminal core starts (an attach refused meanwhile is waited out;
   * a disabled machine's is not tried again until the client wakes the
   * source). */
  machine?(m: string): { status?: string } | undefined;
  /** What the source tells of its chat as it goes (its link, the chat's
   * state, usage); undefined once it ended. */
  setLive(m: string, chat: string, patch: Partial<ChatLivePatch> | undefined): void;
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
/** The most stored events and approximate bytes a source keeps for subscribers
 * that come later (always retaining at least MIN_STORED_TAIL newest stored
 * events), and the bounds for retained live increments. */
export const MAX_STORED = 20_000;
export const MAX_STORED_BYTES = 16 << 20;
export const MIN_STORED_TAIL = 50;
export const MAX_LIVE = 4_000;
export const MAX_LIVE_BYTES = 4 << 20;
/** How long a command waits for the chat to be attached. */
export const ATTACH_WAIT_MS = 15_000;
/** The waits before attaching again after the hub ended a subscription. */
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 30_000;

/** The codes of a subscription's end after which it is not attached
 * again: the chat is no more, or the request cannot be taken. */
/** Detach codes that attaching again does not mend: the source tries no more. */
export const FINAL: ReadonlySet<string> = new Set(['unknown_chat', 'bad_request', 'plugin_disabled', CLOSED]);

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

const TEXT_CHUNK_UPDATES: ReadonlySet<string> = new Set(['agent_message_chunk', 'agent_thought_chunk', 'user_message_chunk']);

interface PlainTextChunkInfo {
  parent: string | undefined;
  item: string | undefined;
  sessionUpdate: string;
  messageId: string | undefined;
  text: string;
}

interface LiveEntry {
  ev: Event;
  bytes: number;
  chunk?: PlainTextChunkInfo;
  textParts?: string[];
  at?: string;
}

function plainTextLiveChunk(ev: Event): PlainTextChunkInfo | undefined {
  if (ev.t !== 'update' || ev.live !== true) return undefined;
  const u = ev.update;
  if (!isObject(u) || typeof u.sessionUpdate !== 'string' || !TEXT_CHUNK_UPDATES.has(u.sessionUpdate)) return undefined;
  if (u._meta !== undefined) return undefined;
  const content = u.content;
  if (!isObject(content) || content.type !== 'text' || typeof content.text !== 'string') return undefined;
  if (content.annotations !== undefined) return undefined;
  return {
    parent: typeof ev.parent === 'string' && ev.parent ? ev.parent : undefined,
    item: typeof ev.item === 'string' && ev.item ? ev.item : undefined,
    sessionUpdate: u.sessionUpdate,
    messageId: typeof u.messageId === 'string' && u.messageId ? u.messageId : undefined,
    text: content.text,
  };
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

// Only a cold restore can request an anchor. A jump replaces the whole
// window, whereas an upgrade follows the last historical sequence in place.
type Position = { kind: 'restore'; around: number } | { kind: 'history' } | { kind: 'jump' } | { kind: 'upgrade' } | { kind: 'tail' };

// The connection can reattach the same subscription after a socket change.
// Each attached response owns its own outstanding reads and dispatch rights.
interface Attachment {
  earlier?: Promise<boolean>;
  later?: Promise<boolean>;
}

type Subscriber = (event: SourceEvent) => void;
type Replay =
  | { kind: 'idle' | 'initial' }
  | { kind: 'buffering'; target: number; timer: ReturnType<typeof setTimeout>; batch: SourceEvent[]; joined: Set<Subscriber> };

export class ChatSourceCore implements ChatSource {
  /** This visit's draft and reading position. The wire always uses chat. */
  readonly id: string;
  private readonly fns = new Set<Subscriber>();
  private readonly winFns = new Set<(w: WindowState) => void>();
  /** Latest chat metadata snapshot (`{ t: 'info', chat }`), kept apart from
   * numbered stored events so `stored` remains strictly ordered by ascending seq. */
  private latestInfo?: SourceEvent;
  /** The queued events of messages still waiting from before the window the
   * host replayed (AttachedWindow.queued), given after latestInfo: the
   * composer shows them queued. */
  private headQueued: Event[] = [];
  private stored: Event[] = [];
  private storedSizes: number[] = [];
  private approxBytes = 0;
  private liveEntries: LiveEntry[] = [];
  private liveBytes = 0;
  /** The last stored seq taken. */
  private last = 0;
  /** Lowest seq in the currently loaded window, and lowest seq on the host. */
  private windowFirst?: number;
  private hostFirst?: number;
  private position: Position = { kind: 'tail' };
  private pagedSupported = true;
  private replay: Replay = { kind: 'idle' };
  private jumpWaiters: Array<() => void> = [];
  /** The current subscription (its handle is set once attach returned: the
   * hub may answer before that). */
  private cur?: { sub?: Subscription };
  private attachment?: Attachment;
  private waiters: Array<{ resolve(owner: Attachment): void; reject(e: CommandError): void; timer: ReturnType<typeof setTimeout> }> = [];
  private retry = RETRY_MIN_MS;
  private attachedAt?: number;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private lifecycle: 'live' | 'detaching' | 'stopped' = 'live';
  /** The hub said there is no such chat. */
  private gone = false;
  private usage?: Usage;
  /** The chat's last observed host state (working/waiting/starting/idle/…). */
  private lastState?: string;
  /** Its next subscription attaches again (a reattach first). */
  private again = false;
  /** Number of commands currently awaiting an ack on this subscription. */
  private inFlight = 0;
  /** Total commands still in progress (waiting for attach or awaiting an ack). */
  private pendingCommands = 0;
  private readonly idleFns = new Set<() => void>();
  /** A reset event arrived while a command (e.g. rewind) was awaiting its ack. */
  private deferredReset = false;

  constructor(
    readonly m: string,
    readonly chat: string,
    protected readonly host: ChatSourceHost,
    cached?: DetachedSnapshot,
  ) {
    this.id = scopedKey(chat);
    const saved = peekSavedScroll(this.id);
    const anchor = saved && !saved.atEnd ? saved.anchorSeq : undefined;
    if (cached && (!anchor || (cached.windowFirst !== undefined && anchor >= cached.windowFirst && anchor <= cached.last))) {
      this.latestInfo = cached.latestInfo;
      this.headQueued = cached.headQueued;
      this.stored = cached.stored.slice();
      this.storedSizes = this.stored.map((ev) => approxSize(ev));
      this.approxBytes = this.storedSizes.reduce((sum, sz) => sum + sz, 0);
      this.last = cached.last;
      this.windowFirst = cached.windowFirst;
      this.hostFirst = cached.hostFirst;
      this.pagedSupported = cached.pagedSupported;
      this.usage = cached.usage;
      this.lastState = cached.lastState;
    } else {
      if (anchor) this.position = { kind: 'restore', around: anchor };
      const knownSeq = host.knownSeq(m, chat);
      if (knownSeq > 0 || this.position.kind === 'restore') {
        this.replay = { kind: 'initial' };
      }
    }
    this.attach();
  }

  /** The page is read-only: every control is disabled. */
  get viewOnly(): boolean {
    return this.host.viewOnly(this.m, this.chat);
  }

  /** Whether this chat's agent is currently active (working, waiting, or starting). */
  get active(): boolean {
    return this.lastState === 'working' || this.lastState === 'waiting' || this.lastState === 'starting';
  }

  /** Whether any command (waiting to attach or awaiting an ack) is still pending. */
  get hasPendingCommands(): boolean {
    return this.pendingCommands > 0;
  }

  /** Subscribes to transitions from pending commands (>0) back to idle (0). */
  onCommandsIdle(fn: () => void): () => void {
    this.idleFns.add(fn);
    return () => void this.idleFns.delete(fn);
  }

  private notifyCommandsIdle(): void {
    for (const fn of [...this.idleFns]) fn();
  }

  /** Snapshot for detachedCache when an idle source disconnects its WS subscription.
   * Returns undefined for deleted, empty, or historical-browsing sources. */
  snapshotForCache(): DetachedSnapshot | undefined {
    if (this.gone || this.position.kind !== 'tail' || this.replay.kind === 'buffering' || this.stored.length === 0 || this.last <= 0) {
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
      loading: this.replay.kind !== 'idle',
      hasEarlier,
      hasLater: this.position.kind === 'history',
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

  subscribe(fn: Subscriber): () => void {
    this.fns.add(fn);
    // A pane joining a slow replay also needs the prefix already shown to other panes.
    if (this.replay.kind === 'buffering') this.replay.joined.add(fn);
    else this.snapshot(fn);
    return () => {
      this.fns.delete(fn);
      if (this.replay.kind === 'buffering') this.replay.joined.delete(fn);
    };
  }

  /** Replays the current retained snapshot to `fn` without altering the caller's
   * subscription state. When an atomic replay batch is buffering, registers
   * `subscriber` to receive the complete snapshot when the replay flushes and
   * returns `false` so the caller does not apply a partial prefix now. */
  resync(fn: Subscriber, subscriber?: Subscriber): boolean {
    if (this.replay.kind === 'buffering') {
      if (subscriber && this.fns.has(subscriber)) this.replay.joined.add(subscriber);
      if (this.replay.batch.some((ev) => ev.t === 'reset')) fn({ t: 'reset' });
      return false;
    }
    this.snapshot(fn);
    return true;
  }

  private snapshot(fn: Subscriber) {
    if (this.latestInfo) fn(this.latestInfo);
    for (const ev of this.headQueued) fn(ev);
    for (const ev of this.stored) fn(ev);
    for (const entry of this.liveEntries) fn(this.materializeLive(entry));
  }

  private materializeLive(entry: LiveEntry): Event {
    if (!entry.textParts || entry.textParts.length <= 1) return entry.ev;
    const text = entry.textParts.join('');
    entry.textParts = [text];
    const u = entry.ev.update as Record<string, unknown>;
    const c = u.content as Record<string, unknown>;
    const merged: Event = {
      ...entry.ev,
      ...(entry.ev.at === undefined && entry.at !== undefined ? { at: entry.at } : {}),
      update: {
        ...u,
        content: { ...c, text },
      } as Event['update'],
    };
    entry.ev = merged;
    return merged;
  }

  private clearLive() {
    this.liveEntries = [];
    this.liveBytes = 0;
  }

  private dropLiveByItem(item: string, parent: unknown) {
    if (this.liveEntries.length === 0) return;
    const p = typeof parent === 'string' && parent ? parent : undefined;
    const kept: LiveEntry[] = [];
    let bytes = 0;
    for (const entry of this.liveEntries) {
      const ep = typeof entry.ev.parent === 'string' && entry.ev.parent ? entry.ev.parent : undefined;
      if (entry.ev.item === item && ep === p) continue;
      kept.push(entry);
      bytes += entry.bytes;
    }
    this.liveEntries = kept;
    this.liveBytes = bytes;
  }

  private dropLiveByParent(parent: string) {
    if (this.liveEntries.length === 0) return;
    const kept: LiveEntry[] = [];
    let bytes = 0;
    for (const entry of this.liveEntries) {
      if (entry.ev.parent === parent) continue;
      kept.push(entry);
      bytes += entry.bytes;
    }
    this.liveEntries = kept;
    this.liveBytes = bytes;
  }

  private pushLive(ev: Event) {
    const chunk = plainTextLiveChunk(ev);
    if (chunk && this.liveEntries.length > 0) {
      const last = this.liveEntries[this.liveEntries.length - 1];
      if (
        last.chunk &&
        last.chunk.parent === chunk.parent &&
        last.chunk.item === chunk.item &&
        last.chunk.sessionUpdate === chunk.sessionUpdate &&
        last.chunk.messageId === chunk.messageId
      ) {
        if (!last.textParts) last.textParts = [last.chunk.text];
        last.textParts.push(chunk.text);
        if (last.at === undefined && typeof ev.at === 'string') last.at = ev.at;
        const added = chunk.text.length * 2;
        last.bytes += added;
        this.liveBytes += added;
        this.trimLive();
        return;
      }
    }
    const bytes = approxSize(ev);
    this.liveEntries.push({
      ev,
      bytes,
      ...(chunk ? { chunk, textParts: [chunk.text] } : {}),
      ...(typeof ev.at === 'string' ? { at: ev.at } : {}),
    });
    this.liveBytes += bytes;
    this.trimLive();
  }

  private trimLive() {
    while (this.liveEntries.length > MAX_LIVE || this.liveBytes > MAX_LIVE_BYTES) {
      let dropIdx = -1;
      for (let i = 0; i < this.liveEntries.length; i++) {
        if (this.liveEntries[i].ev.t !== 'state') {
          dropIdx = i;
          break;
        }
      }
      if (dropIdx < 0) {
        if (this.liveEntries.length <= 1) break;
        dropIdx = 0;
      }
      const [dropped] = this.liveEntries.splice(dropIdx, 1);
      this.liveBytes = Math.max(0, this.liveBytes - dropped.bytes);
    }
  }

  private trimStoredFront(): boolean {
    let drop = 0;
    const n = this.stored.length;
    let bytes = this.approxBytes;
    while (n - drop > MAX_STORED || (bytes > MAX_STORED_BYTES && n - drop > MIN_STORED_TAIL)) {
      bytes = Math.max(0, bytes - this.storedSizes[drop]);
      drop++;
    }
    if (drop === 0) return false;
    const priorFirst = this.windowFirst ?? this.stored[0]?.seq;
    this.stored.splice(0, drop);
    this.storedSizes.splice(0, drop);
    this.approxBytes = bytes;
    this.windowFirst = this.stored[0]?.seq;
    if (this.hostFirst === undefined && priorFirst !== undefined) this.hostFirst = priorFirst;
    return true;
  }

  private trimStoredBack(minKeep: number): void {
    const floor = Math.max(MIN_STORED_TAIL, minKeep);
    let keep = this.stored.length;
    let bytes = this.approxBytes;
    while (keep > MAX_STORED || (bytes > MAX_STORED_BYTES && keep > floor)) {
      keep--;
      bytes = Math.max(0, bytes - this.storedSizes[keep]);
    }
    if (keep === this.stored.length) return;
    this.stored.splice(keep);
    this.storedSizes.splice(keep);
    this.approxBytes = bytes;
    if (this.stored.length > 0) this.last = this.stored[this.stored.length - 1].seq!;
  }

  /** Fetches one page of earlier stored events strictly before the loaded
   * window and prepends them to subscribers; resolves to whether more remain. */
  loadEarlier(): Promise<boolean> {
    const owner = this.attachment;
    if (!owner || this.replay.kind === 'buffering' || !this.windowState().hasEarlier || this.windowFirst === undefined) {
      return Promise.resolve(false);
    }
    if (owner.earlier) return owner.earlier;
    const before = this.windowFirst;
    const run = async (): Promise<boolean> => {
      try {
        const page = await this.host.events(this.m, this.chat, { before, limit: PAGE_EVENTS });
        if (this.attachment !== owner || this.windowFirst !== before) return false;
        if (page.first > 0) this.hostFirst = page.first;
        const older = page.events.filter((e): e is Event => typeof e.seq === 'number' && e.seq < before);
        if (older.length > 0) {
          this.windowFirst = older[0].seq!;
          const olderSizes = older.map((ev) => approxSize(ev));
          this.stored = [...older, ...this.stored];
          this.storedSizes = [...olderSizes, ...this.storedSizes];
          for (const sz of olderSizes) this.approxBytes += sz;
          if (this.position.kind === 'history') {
            // While browsing a historical window, bound memory by trimming from the far tail
            // (never from the front we just prepended, and never while attached to the live tail).
            this.trimStoredBack(older.length);
          }
          for (const ev of older) this.emit(ev);
          if (this.attachment !== owner) return false;
        }
        if (!page.hasEarlier) {
          if (this.windowFirst !== undefined) this.hostFirst = this.windowFirst;
        }
        this.notifyWindow();
        return this.windowState().hasEarlier;
      } catch (e) {
        if (this.attachment !== owner) return false;
        const code = typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined;
        if (code === 'bad_request' || code === 'unsupported') {
          // Older chat host without Op.Events: stop offering server paging.
          this.pagedSupported = false;
          this.notifyWindow();
          return false;
        }
        throw e;
      }
    };
    owner.earlier = run().finally(() => {
      owner.earlier = undefined;
    });
    return owner.earlier;
  }

  /** Fetches one page of newer stored events after the loaded historical
   * window; once caught up to the end, seamlessly upgrades to the live stream. */
  loadLater(): Promise<boolean> {
    const owner = this.attachment;
    if (!owner || this.replay.kind === 'buffering' || this.position.kind !== 'history') return Promise.resolve(false);
    if (owner.later) return owner.later;
    const after = this.last;
    const run = async (): Promise<boolean> => {
      try {
        const page = await this.host.events(this.m, this.chat, { after, limit: PAGE_EVENTS });
        if (this.attachment !== owner || this.last !== after) return false;
        if (page.first > 0) this.hostFirst = page.first;
        const newer = page.events.filter((e): e is Event => typeof e.seq === 'number' && e.seq > this.last);
        if (newer.length > 0) {
          for (const ev of newer) {
            this.last = ev.seq!;
            this.windowFirst ??= ev.seq!;
            this.track(ev);
            const sz = approxSize(ev);
            this.stored.push(ev);
            this.storedSizes.push(sz);
            this.approxBytes += sz;
          }
          this.trimStoredFront();
          for (const ev of newer) this.emit(ev);
        }
        if (this.attachment !== owner) return false;
        if (!page.hasLater) this.replaceWindow('upgrade');
        this.notifyWindow();
        return this.position.kind === 'history';
      } catch (error) {
        if (this.attachment !== owner) return false;
        throw error;
      }
    };
    owner.later = run().finally(() => {
      owner.later = undefined;
    });
    return owner.later;
  }

  /** Keep the visible history until the replacement tail is ready. */
  jumpToLatest(): Promise<void> {
    if (this.lifecycle !== 'live' || this.gone || (this.position.kind !== 'history' && this.position.kind !== 'jump')) {
      return Promise.resolve();
    }
    const p = new Promise<void>((resolve) => this.jumpWaiters.push(resolve));
    if (this.position.kind === 'history') {
      this.replaceWindow('jump');
      this.notifyWindow();
    }
    return p;
  }

  private replaceWindow(kind: 'jump' | 'upgrade') {
    const prev = this.cur;
    this.attachment = undefined;
    this.cur = undefined;
    this.position = { kind };
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.clearReplay();
    prev?.sub?.detach();
    this.attach();
  }

  send(content: ContentBlock[], clientId: string, delivery?: Delivery): Promise<void> {
    if (this.position.kind === 'history') void this.jumpToLatest();
    return this.command({ op: 'prompt', content, clientId, ...(delivery ? { delivery } : {}) });
  }
  cancel(): Promise<void> {
    return this.command({ op: 'cancel' });
  }
  respond(permission: string, reply: PermissionReply): Promise<void> {
    return this.command({ op: 'permission', request: permission, ...reply });
  }
  answer(question: string, reply: QuestionReply): Promise<void> {
    return this.command({ op: 'answer', request: question, ...reply });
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
    if (this.lifecycle !== 'live' || this.gone || this.cur) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.retry = RETRY_MIN_MS;
    this.attach();
  }

  /** Detaches view listeners and subscription without rejecting in-flight
   * commands with CommandError('ended'). Any command still awaiting attachment
   * keeps the underlying subscription until dispatched, then detaches cleanly. */
  detachView() {
    if (this.lifecycle !== 'live') return;
    this.fns.clear();
    this.winFns.clear();
    this.clearReplay();
    this.resolveJumpWaiters();
    this.deferredReset = false;
    this.host.setLive(this.m, this.chat, undefined);
    if (this.pendingCommands === 0) {
      this.finishDetach();
      return;
    }
    this.lifecycle = 'detaching';
    if (this.pendingCommands === this.inFlight) {
      this.detachSubscription();
    }
  }

  private detachSubscription() {
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.clearReplay();
    this.attachment = undefined;
    this.cur?.sub?.detach();
    this.cur = undefined;
  }

  private finishDetach() {
    this.lifecycle = 'stopped';
    this.detachSubscription();
    this.resolveJumpWaiters();
    this.fail(new CommandError('ended'));
    this.idleFns.clear();
  }

  /** Ends the subscription for good. */
  stop() {
    this.lifecycle = 'stopped';
    this.attachment = undefined;
    this.deferredReset = false;
    this.clearReplay();
    this.resolveJumpWaiters();
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.cur?.sub?.detach();
    this.cur = undefined;
    this.fail(new CommandError('ended'));
    this.fns.clear();
    this.winFns.clear();
    this.idleFns.clear();
    this.host.setLive(this.m, this.chat, undefined);
  }

  // ---- the subscription ----

  private clearReplay() {
    if (this.replay.kind === 'buffering') clearTimeout(this.replay.timer);
    this.replay = { kind: 'idle' };
  }

  private resolveJumpWaiters(): void {
    for (const r of this.jumpWaiters.splice(0)) r();
  }

  private bufferReplay(target: number, batch: SourceEvent[]) {
    if (this.lifecycle !== 'live') return;
    const start = this.last;
    const replay = {
      kind: 'buffering' as const,
      target,
      batch,
      joined: new Set<Subscriber>(),
      timer: setTimeout(() => {
        if (this.replay === replay) this.flushReplay(this.last === start);
      }, REPLAY_PROGRESS_MS),
    };
    this.replay = replay;
  }

  private flushReplay(done = true) {
    const replay = this.replay;
    this.clearReplay();
    if (replay.kind === 'buffering') {
      if (!done && this.lifecycle === 'live') this.bufferReplay(replay.target, []);
      for (const fn of [...this.fns]) {
        if (!this.fns.has(fn)) continue;
        if (replay.joined.has(fn)) this.snapshot(fn);
        else for (const ev of replay.batch) fn(ev);
      }
    }
    this.notifyWindow();
    if (done) this.resolveJumpWaiters();
  }

  private attach() {
    if (this.lifecycle === 'stopped') return;
    this.attachment = undefined;
    this.live({ link: 'attaching', linkError: undefined });
    const cur: { sub?: Subscription } = {};
    this.cur = cur;
    cur.sub = this.host.conn.attach(this.m, this.chat, {
      from: () => (this.position.kind === 'jump' ? 0 : this.last),
      window: () => ({
        tail: INITIAL_TAIL_EVENTS,
        ...(this.position.kind === 'restore' ? { around: this.position.around } : {}),
      }),
      attached: (chat, first, again, win) => {
        if (cur === this.cur) this.attached(chat, first, again || this.again, win);
      },
      event: (ev) => {
        if (cur === this.cur) this.event(ev);
      },
      detached: (error) => {
        if (cur !== this.cur) return;
        this.cur = undefined;
        this.attachment = undefined;
        this.detached(error.code, error);
      },
      offline: () => {
        if (cur !== this.cur) return;
        this.attachment = undefined;
        if (this.replay.kind === 'buffering') this.flushReplay();
        if (cur === this.cur) this.live({ link: 'offline' });
      },
    });
  }

  private attached(chat: Record<string, unknown>, first: number | undefined, again: boolean, win?: AttachedWindow) {
    this.again = false;
    const replacing = this.position.kind === 'jump';
    this.attachedAt = performance.now();
    const seq = seqOf(chat.seq);
    const gap = first !== undefined && this.last > 0 && first > this.last + 1;
    if (!replacing && ((seq !== undefined && seq < this.last) || gap)) {
      // Even the first attachment can reuse a window cached before a rewind.
      this.performReset();
      return;
    }

    if (replacing) {
      this.clearWindow();
    } else if (again && this.position.kind !== 'upgrade') {
      this.clearLive();
      this.emit({ t: 'reattach' });
    }
    this.position = win?.hasLater ? { kind: 'history' } : { kind: 'tail' };
    this.hostFirst = first;
    const owner: Attachment = {};
    this.attachment = owner;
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
      target = win.replayTo ?? 0;
    } else if (this.last === 0) {
      if (totalSeq > 0) this.pagedSupported = false;
      this.windowFirst = first;
      target = totalSeq;
    } else if (totalSeq > this.last + 8) {
      // Large incremental catch-up after disconnect: buffer atomically too.
      target = totalSeq;
    }

    if (this.lifecycle !== 'live') {
      this.clearReplay();
      this.resolveJumpWaiters();
    } else {
      const batch: SourceEvent[] = replacing ? [{ t: 'reset' }] : [];
      batch.push(this.latestInfo, ...this.headQueued);
      if (target > this.last) {
        this.bufferReplay(target, batch);
        this.notifyWindow();
      } else {
        this.clearReplay();
        for (const ev of batch) this.emit(ev);
        this.notifyWindow();
        this.resolveJumpWaiters();
      }
    }

    for (const w of this.waiters.splice(0)) {
      clearTimeout(w.timer);
      w.resolve(owner);
    }
  }

  private detached(code: string, error: { code: string; message: string; stderr?: string }) {
    if (this.lifecycle === 'stopped') return;
    this.flushReplay();
    if (code === 'unknown_chat') {
      this.gone = true;
      this.host.forget?.(this.m, this.chat);
      this.live({ link: 'gone', linkError: error });
      this.fail(new CommandError(code, error.message));
      return;
    }
    const ms = this.host.machine?.(this.m);
    this.live({ link: code === 'offline' || code === 'lost' ? 'offline' : 'failed', linkError: error });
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

  private clearWindow() {
    this.clearReplay();
    this.headQueued = [];
    this.stored = [];
    this.storedSizes = [];
    this.approxBytes = 0;
    this.clearLive();
    this.last = 0;
    this.windowFirst = undefined;
    this.hostFirst = undefined;
    this.latestInfo = undefined;
  }

  private performReset() {
    const prev = this.cur;
    this.attachment = undefined;
    this.position = { kind: 'tail' };
    this.clearWindow();
    this.usage = undefined;
    deleteSavedScroll(this.id);
    this.host.forget?.(this.m, this.chat);
    this.live({ usage: undefined });
    this.emit({ t: 'reset' });
    this.notifyWindow();
    this.cur = undefined;
    queueMicrotask(() => {
      prev?.sub?.detach();
      if (this.lifecycle === 'live' && !this.cur) this.attach();
      else if (this.lifecycle === 'detaching' && !this.cur && this.pendingCommands > this.inFlight) this.attach();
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
      if (typeof ev.item === 'string' && ev.item) this.dropLiveByItem(ev.item, ev.parent);
      if (ev.t === 'turn' && ev.state !== 'start') {
        if (typeof ev.parent === 'string' && ev.parent) this.dropLiveByParent(ev.parent);
        else this.clearLive();
      }
      this.keep(ev);
      return;
    }
    if (ev.t === 'ack') return;
    if (this.replay.kind === 'buffering') this.flushReplay();
    this.pushLive(ev);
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
    const sz = approxSize(ev);
    this.stored.push(ev);
    this.storedSizes.push(sz);
    this.approxBytes += sz;
    const trimmed = this.trimStoredFront();
    if (this.replay.kind === 'buffering') {
      this.replay.batch.push(ev);
      if (ev.seq! >= this.replay.target) this.flushReplay();
      return;
    }
    if (trimmed) this.notifyWindow();
    this.emit(ev);
  }

  private emit(ev: SourceEvent) {
    for (const fn of [...this.fns]) fn(ev);
  }

  private live(patch: Partial<ChatLivePatch>) {
    if (this.lifecycle === 'live') this.host.setLive(this.m, this.chat, patch);
  }

  // ---- commands ----

  private fail(e: CommandError) {
    for (const w of this.waiters.splice(0)) {
      clearTimeout(w.timer);
      w.reject(e);
    }
  }

  /** Resolves once the chat is attached. */
  private ready(): Promise<Attachment> {
    if (this.attachment) return Promise.resolve(this.attachment);
    if (this.lifecycle === 'stopped') return Promise.reject(new CommandError('ended'));
    if (this.gone) return Promise.reject(new CommandError('unknown_chat'));
    const p = new Promise<Attachment>((resolve, reject) => {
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

  private currentLifecycle(): 'live' | 'detaching' | 'stopped' {
    return this.lifecycle;
  }

  protected async command(cmd: Command): Promise<void> {
    if (this.lifecycle !== 'live') throw new CommandError('ended');
    if (this.viewOnly) throw new CommandError('handed_over');
    this.pendingCommands++;
    try {
      const owner = await this.ready();
      if (owner !== this.attachment) {
        throw new CommandError(this.currentLifecycle() === 'stopped' ? 'ended' : this.gone ? 'unknown_chat' : 'offline');
      }
      if (this.viewOnly) throw new CommandError('handed_over');
      this.inFlight++;
      try {
        let pending: Promise<void>;
        if (cmd.op === 'permission' && cmd.option) {
          // Use the same retained history as the card, including pages read
          // outside the live subscription and restored detached snapshots.
          const matches = (event: Event) => event.id === cmd.request && (event.t === 'permission' || event.t === 'permission_done');
          const latest = this.stored.findLast(matches) ?? this.liveEntries.findLast((entry) => matches(entry.ev))?.ev;
          if (latest?.t === 'permission_done') throw new CommandError('not_found');
          pending = this.host.conn.command(this.m, this.chat, cmd, latest);
        } else {
          pending = this.host.conn.command(this.m, this.chat, cmd);
        }
        if (this.currentLifecycle() === 'detaching' && this.pendingCommands === this.inFlight) {
          this.detachSubscription();
        }
        await pending;
      } finally {
        this.inFlight--;
        if (this.inFlight === 0 && this.deferredReset && this.currentLifecycle() === 'live') {
          this.deferredReset = false;
          this.performReset();
        }
      }
    } finally {
      this.pendingCommands--;
      if (this.pendingCommands === 0) {
        this.notifyCommandsIdle();
        if (this.currentLifecycle() === 'detaching') this.finishDetach();
      } else if (this.currentLifecycle() === 'detaching' && this.pendingCommands === this.inFlight) {
        this.detachSubscription();
      }
    }
  }
}
