// A page's WebSocket (wire.ts): its subscriptions, each a connection of its
// own to a machine's chat host that carries the chat's events and the
// page's commands, and the messages it is sent, in order.
//
// What waits to be sent to a page is bounded (Limits.backlog*). The events
// of its subscriptions share half of it: a subscription over its share is
// not read from the chat host until the page took enough of them, and the
// host, whose own bound for a connection that falls behind is reached then,
// drops that connection (the page hears lost and attaches again from its
// last sequence number), while the page's other chats go on. The hub's own
// messages (answers to attaches and commands, ends of subscriptions) take
// the rest: a page that falls that far behind is disconnected (1013, try
// again later), and so is one that takes nothing for Timing.pageWriteMs.
import { Pending as Tasks } from '../../../backend/plugin-api/async.ts';
import * as chat from '../../../backend/plugin-api/chatproto.ts';
import type { Peer, Vars } from '../../../backend/plugin-api/http.ts';
import type { AuditFields } from '../../../backend/plugin-api/log.ts';
import { CloseCode, type Channel, type ChannelHandlers, type Message } from '../../../backend/plugin-api/channels.ts';
import type { PresenceArbitrator } from '../../../backend/plugin-api/channels.ts';
import { auditOf, auditText, type AuditRecord } from './audit.ts';
import { asChatError, statusOf, TIMEOUT } from './errors.ts';
import { readError, type HostConn, type Response } from './hostconn.ts';
import {
  abortStream,
  beginDrain,
  canFlush,
  canReceive,
  completeDrain,
  createStreamLifecycle,
  isClosed,
  type StreamLifecycle,
} from '../shared/stream-lifecycle.ts';
import type { ChatSwitchboard } from './switchboard.ts';
import type { Limits, Timing } from './timing.ts';
import {
  ack,
  attached,
  clientMessage,
  COMMAND_OPS,
  commandLine,
  HubCode,
  detached,
  eventPrefix,
  MAX_CLIENT_MESSAGE,
  MAX_PAGE_ID,
  MAX_SUBS,
  MAX_SUBS_PER_MACHINE,
  type ClientMessage,
  type PageCommand,
} from '../shared/wire.ts';

/** Try again later: the page is too far behind. */
const TRY_AGAIN_LATER = 1013;

const ACK_PREFIX_BUF = Buffer.from(`{"t":"${chat.EventType.Ack}"`, 'utf8');
const ACK_TOKEN_BUF = Buffer.from(`"${chat.EventType.Ack}"`, 'utf8');
const ACK_FALLBACK_MAX_BYTES = 4096;

function mayBeAck(line: Buffer, hasPending: boolean): boolean {
  if (line.length >= ACK_PREFIX_BUF.length && line.compare(ACK_PREFIX_BUF, 0, ACK_PREFIX_BUF.length, 0, ACK_PREFIX_BUF.length) === 0) {
    return true;
  }
  return (hasPending || line.length <= ACK_FALLBACK_MAX_BYTES) && line.includes(ACK_TOKEN_BUF);
}

const bytes = (s: string) => Buffer.byteLength(s);

/** An id a page gives: present and at most MAX_PAGE_ID bytes. */
const pageID = (s: string) => s !== '' && bytes(s) <= MAX_PAGE_ID;

export interface PageDeps {
  board: ChatSwitchboard;
  peer: Pick<Vars, 'client' | 'deviceClass' | 'who'> & Pick<Peer, 'deviceId'>;
  /** Writes an audit record of the page's user. */
  audit: (event: string, fields: AuditFields) => void;
  /** Implicit desktop input renewal for non-mobile chat commands. */
  presence?: Pick<PresenceArbitrator, 'touchImplicitDesktopInput'> & Partial<Pick<PresenceArbitrator, 'removeDesktopSession'>>;
  now: () => number;
  timing: Timing;
  limits: Limits;
}

/** A message waiting to be sent: an event of a subscription (sub), or one
 * of the hub's own. */
interface Out {
  text: string;
  n: number;
  sub?: Sub;
}

interface PageClose {
  readonly code: number;
  readonly why: string;
}

let nextChatPresenceSeq = 0;

export class ChatPage {
  readonly tasks = new Tasks();
  readonly d: PageDeps;
  private readonly presenceSessionId = `chat:${++nextChatPresenceSeq}`;
  /** The subscriptions, by the page's id. */
  readonly subs = new Map<string, Sub>();
  private readonly ch: Channel;
  /** What waits to be sent, from head on; ctrlN and ctrlBytes count the
   * hub's own messages among it. */
  private out: Out[] = [];
  private head = 0;
  private ctrlN = 0;
  private ctrlBytes = 0;
  private lifecycle: StreamLifecycle<PageClose> = createStreamLifecycle();
  /** A deadline for the current stretch without send progress. */
  private blockedTimer: ReturnType<typeof setTimeout> | undefined;
  /** Per audit event, when a refusal of it was last written and how many
   * came since. */
  private readonly refused = new Map<string, { at: number; n: number }>();

  constructor(ch: Channel, d: PageDeps) {
    this.ch = ch;
    this.d = d;
  }

  get closed(): boolean {
    return isClosed(this.lifecycle);
  }

  /** The channel's handlers; gone runs once the page ended. */
  handlers(gone: () => void): ChannelHandlers {
    return {
      message: (data) => this.message(data),
      close: () => {
        this.shut();
        gone();
        return this.tasks.idle();
      },
      drain: () => this.flush(),
    };
  }

  private message(data: Message): void {
    if (!canReceive(this.lifecycle) || typeof data !== 'string') return;
    if (bytes(data) > MAX_CLIENT_MESSAGE) return this.abort(CloseCode.TooBig, 'message too big');
    let raw: unknown;
    try {
      raw = JSON.parse(data);
    } catch {
      return;
    }
    const r = clientMessage.safeParse(raw);
    if (!r.success) return;
    const m = r.data;
    switch (m.op) {
      case 'attach':
        return this.attach(m);
      case 'detach':
        return this.detach(m.sub);
      case 'command':
        return this.command(m);
    }
  }

  /** Ends the page: nothing more is sent, every subscription ends. */
  private shut(): void {
    this.lifecycle = abortStream(this.lifecycle).state;
    this.d.presence?.removeDesktopSession?.(this.presenceSessionId);
    this.out = [];
    this.head = this.ctrlN = this.ctrlBytes = 0;
    this.unblocked();
    const subs = [...this.subs.values()];
    this.subs.clear();
    for (const s of subs) s.detach();
  }

  /** Closes the channel now, dropping what waits. */
  private abort(code: number, why: string): void {
    const next = abortStream(this.lifecycle);
    if (!next.transitioned) return;
    this.lifecycle = next.state;
    this.d.presence?.removeDesktopSession?.(this.presenceSessionId);
    this.out = [];
    this.head = this.ctrlN = this.ctrlBytes = 0;
    this.unblocked();
    this.ch.close(code, why);
  }

  /** Ends every subscription, telling each the code (none for ""), sends
   * what waits and closes the channel: the feature was turned off, the hub
   * stops. */
  finish(code: string): void {
    const subs = [...this.subs.values()];
    this.subs.clear();
    for (const s of subs) {
      s.detach();
      if (code) this.send(detached(s.id, { code, message: 'the chat plugin is off' }));
    }
    const next = beginDrain(this.lifecycle, { code: CloseCode.GoingAway, why: code || 'the hub stops' });
    if (!next.transitioned) return;
    this.lifecycle = next.state;
    this.flush();
  }

  /** Queues a message of the hub's own. */
  send(text: string): void {
    this.enqueue(text);
  }

  ack(id: string, e?: chat.ChatError): void {
    this.send(ack(id, e));
  }

  /** Queues text, an event of subscription sub or a message of the hub's
   * own. Of the latter, a page that fell too far behind is disconnected
   * instead; a subscription's are bounded by its share (Sub.relay). */
  enqueue(text: string, sub?: Sub): void {
    if (!canReceive(this.lifecycle)) return;
    const n = bytes(text);
    if (sub) {
      sub.queued += n;
      sub.queuedN++;
    } else {
      const { backlogMessages, backlogBytes } = this.d.limits;
      if (this.ctrlN >= Math.floor(backlogMessages / 2) || (this.ctrlN > 0 && this.ctrlBytes + n > Math.floor(backlogBytes / 2)))
        // What it missed it reads again when it attaches anew.
        return this.abort(TRY_AGAIN_LATER, 'too slow');
      this.ctrlN++;
      this.ctrlBytes += n;
    }
    this.out.push({ text, n, sub });
    this.flush();
  }

  /** How many messages and bytes of events one subscription may have
   * waiting: half of the backlog, split among the page's subscriptions. */
  share(): [number, number] {
    const n = Math.max(1, this.subs.size);
    const { backlogMessages, backlogBytes } = this.d.limits;
    return [Math.max(2, Math.floor(backlogMessages / (2 * n))), Math.max(64 << 10, Math.floor(backlogBytes / (2 * n)))];
  }

  /** Hands what waits to the channel, in order, while it takes it. */
  private flush(): void {
    if (!canFlush(this.lifecycle)) return;
    while (this.head < this.out.length) {
      if (this.ch.buffered >= this.d.limits.pageBuffered) return this.blocked();
      const e = this.out[this.head];
      this.out[this.head++] = undefined as unknown as Out;
      if (e.sub) {
        e.sub.queued -= e.n;
        e.sub.queuedN--;
        e.sub.room();
      } else {
        this.ctrlN--;
        this.ctrlBytes -= e.n;
      }
      this.ch.send(e.text);
      if (this.blockedTimer) this.unblocked();
    }
    this.out = [];
    this.head = 0;
    this.unblocked();
    const drained = completeDrain(this.lifecycle);
    if (drained.transitioned) {
      this.lifecycle = drained.state;
      this.ch.close(drained.close.code, drained.close.why);
    }
  }

  /** Drain resumes sending. Disconnect a page that took nothing for
   * pageWriteMs. */
  private blocked(): void {
    if (this.head > 1024 && this.head * 2 > this.out.length) {
      this.out = this.out.slice(this.head);
      this.head = 0;
    }
    if (this.blockedTimer) return;
    const timer = setTimeout(() => {
      this.flush();
      if (this.blockedTimer === timer) this.abort(TRY_AGAIN_LATER, 'too slow');
    }, this.d.timing.pageWriteMs);
    this.blockedTimer = timer;
  }

  private unblocked(): void {
    clearTimeout(this.blockedTimer);
    this.blockedTimer = undefined;
  }

  private attach(m: ClientMessage): void {
    if (!pageID(m.sub)) return;
    const refuse = (code: string, message: string) => this.send(detached(m.sub, { code, message }));
    if (!pageID(m.m) || !chat.validChatID(m.chat)) return refuse(chat.Code.BadRequest, 'attach names a machine and a chat');
    // Attaching under an id the page has replaces that subscription.
    const old = this.subs.get(m.sub);
    if (old) {
      this.subs.delete(m.sub);
      old.detach();
    }
    let perMachine = 0;
    for (const s of this.subs.values()) if (s.m === m.m) perMachine++;
    if (this.subs.size >= MAX_SUBS || perMachine >= MAX_SUBS_PER_MACHINE)
      return refuse(HubCode.TooMany, 'the page has as many subscriptions as it may');
    const tail = m.tail ? Math.min(m.tail, chat.MAX_EVENTS_LIMIT) : 0;
    const s = new Sub(this, m.sub, m.m, m.chat, m.from, tail, m.around);
    this.subs.set(m.sub, s);
    this.d.board.watch.inUse(s.m, 1);
    void this.tasks.track(s.run());
  }

  private detach(id: string): void {
    const s = this.subs.get(id);
    if (!s) {
      if (pageID(id)) this.send(detached(id, { code: HubCode.UnknownSub, message: 'no such subscription' }));
      return;
    }
    this.subs.delete(id);
    s.detach();
  }

  /** A retired source still accepts cleanup and rename commands. Only
   * refusals need an audit record for otherwise unaudited operations. */
  checkHandover(machine: string, id: string, cmd: PageCommand, pending: Pending): chat.ChatError | undefined {
    switch (cmd.op) {
      case chat.CommandOp.Cancel:
      case chat.CommandOp.CancelQueued:
      case chat.CommandOp.StopTask:
      case chat.CommandOp.Rename:
        return;
    }
    const error = this.d.board.writeRefusal(machine, id);
    if (error) pending.rec ??= { event: `chat.${cmd.op}`, fields: { plugin: 'chat', machine, chat: id } };
    return error;
  }

  private command(m: ClientMessage): void {
    if (!pageID(m.id)) return;
    const cmd = m.cmd;
    if (!cmd || !COMMAND_OPS.has(cmd.op)) return this.ack(m.id, { code: chat.Code.BadRequest, message: 'no command of the protocol' });
    if (!pageID(m.m) || !chat.validChatID(m.chat))
      // Nothing of it is audited: it names no chat.
      return this.ack(m.id, { code: chat.Code.BadRequest, message: 'a command names a machine and a chat' });
    const pending = { id: m.id, rec: auditOf(m.m, m.chat, cmd) };
    const refused = this.checkHandover(m.m, m.chat, cmd, pending);
    if (refused) {
      this.audit(pending.rec, refused);
      return this.ack(m.id, refused);
    }
    let s: Sub | undefined;
    for (const c of this.subs.values())
      if (c.m === m.m && c.chat === m.chat) {
        s = c;
        break;
      }
    if (!s) return this.ack(m.id, { code: HubCode.NotAttached, message: 'the page has no subscription to the chat' });
    const e = s.submit(cmd, pending);
    if (e) {
      this.audit(pending.rec, e);
      this.ack(m.id, e);
    } else if (this.d.peer.deviceClass !== 'mobile') {
      this.d.presence?.touchImplicitDesktopInput({
        client: this.d.peer.client,
        user: this.d.peer.who.user,
        deviceClass: this.d.peer.deviceClass,
        deviceId: this.d.peer.deviceId,
        sessionId: this.presenceSessionId,
      });
    }
  }

  /** Writes a command's record with how it ended (e undefined: done). Of a
   * page's refusals of one operation, one is written per refusalGapMs;
   * those that come meanwhile are counted into the next one's member
   * repeated. */
  audit(rec: AuditRecord | undefined, e: chat.ChatError | undefined): void {
    if (!rec) return;
    const code = e ? auditText(e.code) : '';
    let repeated = 0;
    if (code) {
      const now = this.d.now();
      let r = this.refused.get(rec.event);
      if (r && now - r.at < this.d.timing.refusalGapMs) {
        r.n++;
        return;
      }
      if (!r) this.refused.set(rec.event, (r = { at: 0, n: 0 }));
      repeated = r.n;
      r.at = now;
      r.n = 0;
    }
    this.d.audit(rec.event, {
      ...rec.fields,
      status: statusOf(code),
      ...(code ? { error: code } : {}),
      ...(repeated > 0 ? { repeated } : {}),
    });
  }
}

/** Commands that may wake a sleeping/closed chat agent and therefore carry
 * the hub's live Managed Config state (`Command.managed`). */
const WAKE_COMMAND_OPS: ReadonlySet<string> = new Set([
  chat.CommandOp.Prompt,
  chat.CommandOp.SetConfig,
  chat.CommandOp.Compact,
  chat.CommandOp.Rewind,
]);

/** A command waiting to be encoded and written to the host. */
interface QueuedCmd {
  cmd: PageCommand;
  hub: string;
}

/** A command that waits for its answer: the page's id of it, and the
 * record to write once it is answered. */
interface Pending {
  id: string;
  rec?: AuditRecord;
}

/** Mutually exclusive lifecycle phases of a page's chat subscription. */
type SubLifecycle =
  | { readonly phase: 'attaching' }
  | { readonly phase: 'attached'; readonly conn: HostConn; writing: boolean }
  | { readonly phase: 'detached' }
  | { readonly phase: 'ended'; readonly byPage: boolean };

const SUB_ATTACHING: SubLifecycle = Object.freeze({ phase: 'attaching' });
const SUB_DETACHED: SubLifecycle = Object.freeze({ phase: 'detached' });
const SUB_ENDED_HOST: Extract<SubLifecycle, { phase: 'ended' }> = Object.freeze({ phase: 'ended', byPage: false });
const SUB_ENDED_PAGE: Extract<SubLifecycle, { phase: 'ended' }> = Object.freeze({ phase: 'ended', byPage: true });

function createSubLifecycle(): SubLifecycle {
  return SUB_ATTACHING;
}

function isSubActive(state: SubLifecycle): boolean {
  return state.phase === 'attaching' || state.phase === 'attached';
}

function attachSub(
  state: SubLifecycle,
  conn: HostConn,
):
  | { readonly transitioned: true; readonly state: Extract<SubLifecycle, { phase: 'attached' }> }
  | { readonly transitioned: false; readonly state: SubLifecycle } {
  if (state.phase !== 'attaching') return { transitioned: false, state };
  return { transitioned: true, state: { phase: 'attached', conn, writing: false } };
}

function detachSub(state: SubLifecycle): { readonly transitioned: boolean; readonly state: SubLifecycle } {
  if (!isSubActive(state)) return { transitioned: false, state };
  return { transitioned: true, state: SUB_DETACHED };
}

function endSub(state: SubLifecycle): {
  readonly transitioned: boolean;
  readonly state: Extract<SubLifecycle, { phase: 'ended' }>;
} {
  if (state.phase === 'ended') return { transitioned: false, state };
  return { transitioned: true, state: state.phase === 'detached' ? SUB_ENDED_PAGE : SUB_ENDED_HOST };
}

/** A page's subscription to a chat: a connection of its own to the chat
 * host, which carries the chat's events and the page's commands. */
export class Sub {
  readonly id: string;
  readonly m: string;
  readonly chat: string;
  private readonly from: number;
  private readonly tail: number;
  private readonly around: number;
  private readonly page: ChatPage;
  private readonly ac = new AbortController();
  private lifecycle: SubLifecycle = createSubLifecycle();
  /** queued and queuedN are the bytes and the messages of this
   * subscription's events that wait to be sent to the page. */
  queued = 0;
  queuedN = 0;
  /** The page took some of its events: set while nobody waits for it. */
  private roomTaken = false;
  private roomWake: (() => void) | null = null;
  /** The commands queued to write to the host. */
  private readonly cmds: QueuedCmd[] = [];
  /** The chat's workspace id, seeded from watch state and refined by Op.Attach. */
  private workspaceId: string;
  /** The commands written or to be written, by the hub's id; next numbers them. */
  private pending = new Map<string, Pending>();
  private next = 0;

  constructor(page: ChatPage, id: string, m: string, chatID: string, from: number, tail = 0, around = 0) {
    this.page = page;
    this.id = id;
    this.m = m;
    this.chat = chatID;
    this.from = from;
    this.tail = tail;
    this.around = around;
    this.workspaceId = page.d.board.workspaceOf(m, chatID) ?? '';
  }

  /** Detaches this subscription on behalf of the page and aborts its host I/O. */
  detach(): void {
    const next = detachSub(this.lifecycle);
    if (!next.transitioned) return;
    this.lifecycle = next.state;
    this.ac.abort();
  }

  /** The page took one of its events. */
  room(): void {
    if (this.roomWake) this.roomWake();
    else this.roomTaken = true;
  }

  /** Queues a command for the host under an id of the hub's; an error
   * refuses it at once. */
  submit(cmd: PageCommand, pending: Pending): chat.ChatError | undefined {
    if (!isSubActive(this.lifecycle)) return { code: HubCode.NotAttached, message: 'the subscription ended' };
    if (this.pending.size >= this.page.d.limits.maxPending)
      return { code: chat.Code.Busy, message: 'too many commands wait for their answer' };
    const hub = `k${++this.next}`;
    let line: string;
    try {
      line = commandLine(cmd, hub);
    } catch {
      return { code: chat.Code.BadRequest, message: 'the command does not encode' };
    }
    if (bytes(line) > chat.MAX_LINE + 1) return { code: chat.Code.TooLarge, message: 'a command longer than the protocol takes' };
    if (this.cmds.length >= this.page.d.limits.subCommands) return { code: chat.Code.Busy, message: 'too many commands wait to be sent' };
    this.cmds.push({ cmd, hub });
    this.pending.set(hub, pending);
    void this.page.tasks.track(this.write(hub));
    return undefined;
  }

  /** Only a command sent synchronously from submit can reuse its check.
   * A handover can commit during attach or while the previous write waits. */
  private async write(checked?: string): Promise<void> {
    if (this.lifecycle.phase !== 'attached' || this.lifecycle.writing) return;
    const state = this.lifecycle;
    state.writing = true;
    try {
      while (this.cmds.length > 0 && this.lifecycle === state) {
        const next = this.cmds.shift()!;
        if (next.hub !== checked) {
          const pending = this.pending.get(next.hub);
          if (!pending) continue;
          const refused = this.page.checkHandover(this.m, this.chat, next.cmd, pending);
          if (refused) {
            this.acked(next.hub, refused);
            continue;
          }
        }
        checked = undefined;
        const managed = WAKE_COMMAND_OPS.has(next.cmd.op)
          ? this.page.d.board.managedFor(this.m, this.workspaceId || this.page.d.board.workspaceOf(this.m, this.chat))
          : undefined;
        await state.conn.write(commandLine(next.cmd, next.hub, managed));
      }
    } catch {
      state.conn.destroy();
    } finally {
      state.writing = false;
    }
  }

  /** Attaches to the chat and relays its events until the subscription or
   * the connection ends; then tells the page how it ended. */
  async run(): Promise<void> {
    let e: chat.ChatError | undefined;
    try {
      e = await this.relay();
    } catch (err) {
      e = asChatError(err);
    }
    const ended = endSub(this.lifecycle);
    this.lifecycle = ended.state;
    this.ac.abort();
    const byPage = ended.state.byPage;
    const pending = this.pending;
    this.pending = new Map();
    const pg = this.page;
    if (byPage || pg.d.board.o.signal.aborted) e = { code: HubCode.NotAttached, message: 'the page detached the subscription' };
    else {
      if (pg.subs.get(this.id) === this) pg.subs.delete(this.id);
      e ??= pg.d.board.isReady(this.m)
        ? { code: HubCode.Lost, message: 'the connection to the chat host ended' }
        : { code: HubCode.Offline, message: 'machine not connected' };
      pg.send(detached(this.id, e));
    }
    for (const c of pending.values()) {
      pg.audit(c.rec, e);
      pg.ack(c.id, e);
    }
    pg.d.board.watch.inUse(this.m, -1);
  }

  /** Attaches and relays; returns why the subscription ended, undefined
   * when the connection to the host ended (or the page ended it). */
  private async relay(): Promise<chat.ChatError | undefined> {
    const pg = this.page;
    const board = pg.d.board;
    const signal = this.ac.signal;
    // The connection lives with the subscription. A prompt on it may start
    // the chat's agent: the host takes the machine's settings first.
    let c: HostConn;
    try {
      c = await board.connect(this.m, { start: true, agent: true, signal });
    } catch (e) {
      return !isSubActive(this.lifecycle) ? undefined : asChatError(e);
    }
    try {
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        c.destroy();
      }, pg.d.timing.attachMs);
      let res: Response;
      try {
        const attachManaged = this.workspaceId ? board.managedFor(this.m, this.workspaceId) : undefined;
        res = await c.send({
          op: chat.Op.Attach,
          chat: this.chat,
          ...(this.from ? { from: this.from } : {}),
          ...(!this.from && this.tail ? { tail: this.tail } : {}),
          ...(!this.from && this.around ? { around: this.around } : {}),
          ...(attachManaged ? { managed: attachManaged } : {}),
        });
      } catch (e) {
        if (!isSubActive(this.lifecycle)) return undefined;
        return timedOut ? TIMEOUT : asChatError(e);
      } finally {
        clearTimeout(timer);
      }
      const chatWs = (res.chat as { workspaceId?: unknown } | undefined)?.workspaceId;
      if (typeof chatWs === 'string' && chatWs) this.workspaceId = chatWs;
      // A prompt may resume a Claude Code chat's agent, which runs on
      // Anthropic's Agent SDK: the machine gets it meanwhile when it lacks
      // it (a chat of another build's host, a version gone unused), unless
      // it failed to lately.
      const kind = (res.chat as { kind?: unknown } | undefined)?.kind;
      if (typeof kind === 'string')
        void pg.tasks.track(
          board
            .ensureSdk(this.m, kind, AbortSignal.any([signal, AbortSignal.timeout(pg.d.timing.sdkMs)]), { audit: pg.d.audit })
            .catch((e: unknown) => {
              if (isSubActive(this.lifecycle)) pg.d.board.o.logger(`chat: the Agent SDK on ${this.m}: ${asChatError(e).message}`);
            }),
        );
      const win =
        res.replayFrom || res.replayTo || res.hasLater
          ? {
              ...(res.replayFrom ? { replayFrom: res.replayFrom } : {}),
              ...(res.replayTo ? { replayTo: res.replayTo } : {}),
              ...(res.hasLater ? { hasLater: true } : {}),
              ...(res.queued?.length ? { queued: res.queued } : {}),
            }
          : undefined;
      const attachedNext = attachSub(this.lifecycle, c);
      if (!attachedNext.transitioned) return undefined;
      this.lifecycle = attachedNext.state;
      pg.enqueue(attached(this.id, res.chat ?? undefined, res.first ?? 0, win), this);
      void pg.tasks.track(this.write());
      const prefix = eventPrefix(this.id);
      for (;;) {
        let line: Buffer;
        try {
          line = await c.readLine();
        } catch {
          return undefined;
        }
        let start = 0;
        let end = line.length;
        while (start < end && (line[start] === 0x20 || line[start] === 0x09 || line[start] === 0x0d)) start++;
        while (end > start && (line[end - 1] === 0x20 || line[end - 1] === 0x09 || line[end - 1] === 0x0d)) end--;
        if (end - start < 2 || line[start] !== 0x7b || line[end - 1] !== 0x7d) continue;
        const frame = start === 0 && end === line.length ? line : line.subarray(start, end);
        const text = frame.toString('utf8');
        if (mayBeAck(frame, this.pending.size > 0)) {
          let head: unknown;
          try {
            head = JSON.parse(text);
          } catch {
            continue;
          }
          if (typeof head !== 'object' || head === null) continue;
          const obj = head as Record<string, unknown>;
          if (obj.t === chat.EventType.Ack) {
            this.acked(typeof obj.id === 'string' ? obj.id : '', readError(obj.error));
            continue;
          }
        }
        if (this.lifecycle.phase !== 'attached') continue;
        pg.enqueue(prefix + text + '}', this);
        const [n, b] = pg.share();
        if ((this.queuedN > n || this.queued > b) && !(await this.waitRoom())) return undefined;
      }
    } finally {
      c.close();
    }
  }

  /** Waits, reading nothing of the host, until the page took half of the
   * subscription's share of its events; false when the subscription ended
   * meanwhile. The host drops a connection that falls behind for long (the
   * page hears lost). */
  private async waitRoom(): Promise<boolean> {
    const signal = this.ac.signal;
    for (;;) {
      if (!this.roomTaken && isSubActive(this.lifecycle))
        await new Promise<void>((resolve) => {
          const done = () => {
            signal.removeEventListener('abort', done);
            this.roomWake = null;
            resolve();
          };
          this.roomWake = done;
          signal.addEventListener('abort', done, { once: true });
        });
      this.roomTaken = false;
      if (!isSubActive(this.lifecycle) || this.page.closed) return false;
      const [n, b] = this.page.share();
      if (this.queuedN <= Math.floor(n / 2) && this.queued <= Math.floor(b / 2)) return true;
    }
  }

  /** Relays the host's answer to a command. */
  private acked(id: string, e: chat.ChatError | undefined): void {
    const c = this.pending.get(id);
    if (!c) return;
    this.pending.delete(id);
    this.page.audit(c.rec, e);
    this.page.ack(c.id, e);
  }
}
