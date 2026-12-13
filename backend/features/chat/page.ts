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
//
// What the page may do is its user's level on the chats of the machine a
// message names (kernel/access/caller.ts), asked at each attach and command,
// not at the WebSocket's opening: below view an attach is refused
// (forbidden), below operate a subscription reads redacted and starts
// nothing, and commands are refused. When the grants change, a subscription
// the page may no longer view ends (forbidden), and one whose mode no longer
// fits its level ends as lost, so that the page attaches again in the mode
// it has now (reconcile).
import * as chat from '#shared/proto/chatproto/index.ts';
import { atLeast, type Level } from '#kernel/access/index.ts';
import type { Caller } from '#kernel/access/caller.ts';
import type { AuditFields } from '#kernel/audit.ts';
import { CloseCode, type Channel, type ChannelHandlers, type Message } from '#kernel/channel.ts';
import type { PresenceArbitrator } from '#kernel/devices/presence.ts';
import { auditOf, auditText, type AuditRecord } from './audit.ts';
import { asChatError, statusOf, TIMEOUT } from './errors.ts';
import { readError, type HostConn, type Response } from './hostconn.ts';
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
} from './wire.ts';

/** Try again later: the page is too far behind. */
const TRY_AGAIN_LATER = 1013;

const bytes = (s: string) => Buffer.byteLength(s);

/** An id a page gives: present and at most MAX_PAGE_ID bytes. */
const pageID = (s: string) => s !== '' && bytes(s) <= MAX_PAGE_ID;

export interface PageDeps {
  board: ChatSwitchboard;
  /** The page's user and its level on a machine's chats now
   * (kernel/access): below view the page gets nothing of the machine;
   * below operate it reads, redacted, starts nothing on the machine and
   * sends no command. */
  caller: Caller;
  /** Writes an audit record of the page's user. */
  audit: (event: string, fields: AuditFields) => void;
  /** Whether chatId on machine m was handed over to a successor and is read-only. */
  isReadOnly?: (m: string, chatId: string) => boolean;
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

let nextChatPresenceSeq = 0;

export class ChatPage {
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
  /** closing: send what waits, then close with closeCode; closed: nothing
   * more is sent. */
  private closing = false;
  closed = false;
  private closeCode: number = CloseCode.GoingAway;
  private closeWhy = '';
  /** A deadline for the current stretch without send progress. */
  private blockedTimer: ReturnType<typeof setTimeout> | undefined;
  /** Per audit event, when a refusal of it was last written and how many
   * came since. */
  private readonly refused = new Map<string, { at: number; n: number }>();
  private readonly offAccess: () => void;

  constructor(ch: Channel, d: PageDeps) {
    this.ch = ch;
    this.d = d;
    this.offAccess = d.caller.onChange(() => this.reconcile());
  }

  /** The page's level on machine m's chats now; undefined: none. */
  level(m: string): Level | undefined {
    return this.d.caller.machineLevel(m, 'chat', 'chat');
  }

  /** The channel's handlers; gone runs once the page ended. */
  handlers(gone: () => void): ChannelHandlers {
    return {
      message: (data) => this.message(data),
      close: () => {
        this.shut();
        gone();
      },
      drain: () => this.flush(),
    };
  }

  private message(data: Message): void {
    if (this.closed || typeof data !== 'string') return;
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
    this.closed = true;
    this.d.presence?.removeDesktopSession?.(this.presenceSessionId);
    this.offAccess();
    this.out = [];
    this.head = this.ctrlN = this.ctrlBytes = 0;
    this.unblocked();
    const subs = [...this.subs.values()];
    this.subs.clear();
    for (const s of subs) s.gone = true;
    for (const s of subs) s.abort();
  }

  /** Closes the channel now, dropping what waits. */
  private abort(code: number, why: string): void {
    if (this.closed) return;
    this.closed = true;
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
      s.gone = true;
      if (code) this.send(detached(s.id, { code, message: 'the chat plugin is off' }));
    }
    if (!this.closing && !this.closed) {
      this.closing = true;
      this.closeCode = CloseCode.GoingAway;
      this.closeWhy = code || 'the hub stops';
      this.flush();
    }
    for (const s of subs) s.abort();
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
    if (this.closed || this.closing) return;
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
    if (this.closed) return;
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
    if (this.closing) {
      this.closed = true;
      this.ch.close(this.closeCode, this.closeWhy);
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
    if (this.closed || this.closing) return;
    // Attaching under an id the page has replaces that subscription.
    const old = this.subs.get(m.sub);
    if (old) {
      old.gone = true;
      this.subs.delete(m.sub);
    }
    if (!this.level(m.m)) {
      old?.abort();
      const e = { code: HubCode.Forbidden, message: 'not allowed' };
      this.audit({ event: 'denied.chat', fields: { plugin: 'chat', machine: m.m, chat: m.chat } }, e);
      return refuse(e.code, e.message);
    }
    let perMachine = 0;
    for (const s of this.subs.values()) if (s.m === m.m) perMachine++;
    if (this.subs.size >= MAX_SUBS || perMachine >= MAX_SUBS_PER_MACHINE) {
      old?.abort();
      return refuse(HubCode.TooMany, 'the page has as many subscriptions as it may');
    }
    const tail = m.tail ? Math.min(m.tail, chat.MAX_EVENTS_LIMIT) : 0;
    const s = new Sub(this, m.sub, m.m, m.chat, m.from, tail, m.around);
    this.subs.set(m.sub, s);
    old?.abort();
    this.d.board.watch.inUse(s.m, 1);
    void s.run();
  }

  private detach(id: string): void {
    const s = this.subs.get(id);
    if (!s) {
      if (pageID(id)) this.send(detached(id, { code: HubCode.UnknownSub, message: 'no such subscription' }));
      return;
    }
    s.gone = true;
    this.subs.delete(id);
    s.abort();
  }

  private command(m: ClientMessage): void {
    if (!pageID(m.id)) return;
    const cmd = m.cmd;
    if (!cmd || !COMMAND_OPS.has(cmd.op)) return this.ack(m.id, { code: chat.Code.BadRequest, message: 'no command of the protocol' });
    if (!pageID(m.m) || !chat.validChatID(m.chat))
      // Nothing of it is audited: it names no chat.
      return this.ack(m.id, { code: chat.Code.BadRequest, message: 'a command names a machine and a chat' });
    let rec = auditOf(m.m, m.chat, cmd);
    if (!atLeast(this.level(m.m), 'operate')) {
      const e = { code: HubCode.Forbidden, message: 'not allowed' };
      rec ??= { event: `chat.${cmd.op}`, fields: { plugin: 'chat', machine: m.m, chat: m.chat } };
      this.audit(rec, e);
      return this.ack(m.id, e);
    }
    if (
      this.d.isReadOnly?.(m.m, m.chat) &&
      cmd.op !== chat.CommandOp.Cancel &&
      cmd.op !== chat.CommandOp.CancelQueued &&
      cmd.op !== chat.CommandOp.StopTask &&
      cmd.op !== chat.CommandOp.Rename
    ) {
      const e = { code: HubCode.HandedOver, message: 'this chat was handed over to another agent and is read-only' };
      rec ??= { event: `chat.${cmd.op}`, fields: { plugin: 'chat', machine: m.m, chat: m.chat } };
      this.audit(rec, e);
      return this.ack(m.id, e);
    }
    // On a subscription that may carry commands: one attached as a viewer's
    // started nothing and took no settings (reconcile ends it once the page
    // may operate).
    let s: Sub | undefined;
    for (const c of this.subs.values())
      if (c.m === m.m && c.chat === m.chat && !c.viewOnly) {
        s = c;
        break;
      }
    if (!s) return this.ack(m.id, { code: HubCode.NotAttached, message: 'the page has no subscription to the chat' });
    const e = s.submit(m.id, cmd, rec);
    if (e) {
      this.audit(rec, e);
      this.ack(m.id, e);
    } else if (this.d.caller.deviceClass !== 'mobile') {
      this.d.presence?.touchImplicitDesktopInput({
        client: this.d.caller.client,
        user: this.d.caller.who.user,
        deviceClass: this.d.caller.deviceClass,
        deviceId: this.d.caller.deviceId,
        sessionId: this.presenceSessionId,
      });
    }
  }

  /** The hub's grants, users or tags changed: each subscription is made to
   * fit what the page may do now. One of a machine whose chats the page may
   * no longer view ends, told forbidden; one attached as a viewer's for a
   * page that may operate now, or the other way round, ends as lost, so
   * that the page attaches again in the mode it has now. Commands whose
   * answer had not come are told so (they may have been carried out). */
  private reconcile(): void {
    if (this.closed || this.closing) return;
    for (const s of [...this.subs.values()]) {
      const level = this.level(s.m);
      if (level && s.viewOnly === !atLeast(level, 'operate')) continue;
      this.d.audit('chat.access', { plugin: 'chat', machine: s.m, chat: s.chat, level: level ?? null });
      s.end(
        level
          ? { code: HubCode.Lost, message: 'what the page may do on the machine changed' }
          : { code: HubCode.Forbidden, message: 'not allowed' },
      );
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

/** A page's subscription to a chat: a connection of its own to the chat
 * host, which carries the chat's events and the page's commands. */
export class Sub {
  readonly id: string;
  readonly m: string;
  readonly chat: string;
  /** Attached for a page below operate on the machine's chats: it starts
   * nothing on the machine, reads redacted and carries no command. Fixed at
   * the attach; a change of the page's level ends the subscription
   * (ChatPage.reconcile). */
  readonly viewOnly: boolean;
  private readonly from: number;
  private readonly tail: number;
  private readonly around: number;
  private readonly page: ChatPage;
  private readonly ac = new AbortController();
  /** The page no longer has the subscription (detached, closed): nothing
   * more is sent of it. queued and queuedN are the bytes and the messages
   * of its events that wait to be sent to the page. */
  gone = false;
  queued = 0;
  queuedN = 0;
  /** The page took some of its events: set while nobody waits for it. */
  private roomTaken = false;
  private roomWake: (() => void) | null = null;
  /** The commands queued to write to the host, and whether a write runs. */
  private readonly cmds: QueuedCmd[] = [];
  private writing = false;
  private conn: HostConn | undefined;
  /** The chat's workspace id, seeded from watch state and refined by Op.Attach. */
  private workspaceId: string;
  /** The commands written or to be written, by the hub's id; next numbers
   * them; ended: the subscription ended, commands are refused. */
  private pending = new Map<string, Pending>();
  private next = 0;
  private ended = false;
  /** Why the hub ended the subscription (end), told to the page. */
  private reason: chat.ChatError | undefined;

  constructor(page: ChatPage, id: string, m: string, chatID: string, from: number, tail = 0, around = 0) {
    this.page = page;
    this.id = id;
    this.m = m;
    this.chat = chatID;
    this.viewOnly = !atLeast(page.level(m), 'operate');
    this.from = from;
    this.tail = tail;
    this.around = around;
    this.workspaceId = page.d.board.workspaceOf(m, chatID) ?? '';
  }

  abort(): void {
    this.ac.abort();
  }

  /** Ends the subscription, telling the page why (e). */
  end(e: chat.ChatError): void {
    this.reason ??= e;
    this.ac.abort();
  }

  /** The page took one of its events. */
  room(): void {
    if (this.roomWake) this.roomWake();
    else this.roomTaken = true;
  }

  /** Queues a command for the host under an id of the hub's; an error
   * refuses it at once. */
  submit(id: string, cmd: PageCommand, rec: AuditRecord | undefined): chat.ChatError | undefined {
    if (this.ended || this.ac.signal.aborted) return { code: HubCode.NotAttached, message: 'the subscription ended' };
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
    this.pending.set(hub, { id, rec });
    void this.write();
    return undefined;
  }

  /** Sends the commands to the host in order, once it is attached. */
  private async write(): Promise<void> {
    const c = this.conn;
    if (this.writing || !c) return;
    this.writing = true;
    try {
      while (this.cmds.length > 0 && !this.ac.signal.aborted) {
        const next = this.cmds.shift()!;
        const managed = WAKE_COMMAND_OPS.has(next.cmd.op)
          ? this.page.d.board.managedFor(this.m, this.workspaceId || this.page.d.board.workspaceOf(this.m, this.chat))
          : undefined;
        await c.write(commandLine(next.cmd, next.hub, managed));
      }
    } catch {
      c.destroy();
    } finally {
      this.writing = false;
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
    if (this.reason) e = this.reason;
    this.ac.abort();
    this.ended = true;
    const pending = this.pending;
    this.pending = new Map();
    const pg = this.page;
    const gone = this.gone;
    if (!gone && pg.subs.get(this.id) === this) pg.subs.delete(this.id);
    e ??= pg.d.board.isReady(this.m)
      ? { code: HubCode.Lost, message: 'the connection to the chat host ended' }
      : { code: HubCode.Offline, message: 'machine not connected' };
    if (!gone) pg.send(detached(this.id, e));
    const ackErr = gone ? { code: HubCode.NotAttached, message: 'the page detached the subscription' } : e;
    for (const c of pending.values()) {
      pg.audit(c.rec, ackErr);
      pg.ack(c.id, ackErr);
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
    // the chat's agent: the host takes the machine's settings first. A
    // viewer who may not change the chat starts nothing on the machine: no
    // host, no catch-up of what its session did in a terminal.
    const viewOnly = this.viewOnly;
    let c: HostConn;
    try {
      c = await board.connect(this.m, { start: !viewOnly, agent: !viewOnly, signal });
    } catch (e) {
      return signal.aborted ? undefined : asChatError(e);
    }
    this.conn = c;
    try {
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        c.destroy();
      }, pg.d.timing.attachMs);
      let res: Response;
      try {
        const attachManaged = !viewOnly && this.workspaceId ? board.managedFor(this.m, this.workspaceId) : undefined;
        res = await c.send({
          op: chat.Op.Attach,
          chat: this.chat,
          ...(this.from ? { from: this.from } : {}),
          ...(!this.from && this.tail ? { tail: this.tail } : {}),
          ...(!this.from && this.around ? { around: this.around } : {}),
          ...(viewOnly ? { noCatchUp: true } : {}),
          ...(attachManaged ? { managed: attachManaged } : {}),
        });
      } catch (e) {
        if (signal.aborted) return undefined;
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
      if (typeof kind === 'string' && !viewOnly)
        board
          .ensureSdk(this.m, kind, AbortSignal.any([signal, AbortSignal.timeout(pg.d.timing.sdkMs)]), { audit: pg.d.audit })
          .catch((e: unknown) => {
            if (!signal.aborted) pg.d.board.o.logger(`chat: the Agent SDK on ${this.m}: ${asChatError(e).message}`);
          });
      const it = res.chat && viewOnly ? chat.redactedChat(res.chat as unknown as chat.Chat) : (res.chat ?? undefined);
      const win =
        res.replayFrom || res.replayTo || res.hasLater
          ? {
              ...(res.replayFrom ? { replayFrom: res.replayFrom } : {}),
              ...(res.replayTo ? { replayTo: res.replayTo } : {}),
              ...(res.hasLater ? { hasLater: true } : {}),
              ...(res.queued?.length
                ? { queued: viewOnly ? res.queued.map((e) => chat.redactedEvent(e as unknown as chat.Event)) : res.queued }
                : {}),
            }
          : undefined;
      if (!this.gone) pg.enqueue(attached(this.id, it, res.first ?? 0, win), this);
      void this.write();
      const prefix = eventPrefix(this.id);
      for (;;) {
        let line: Buffer;
        try {
          line = await c.readLine();
        } catch {
          return undefined;
        }
        if (line.length === 0 || line[0] !== 0x7b) continue;
        let text = line.toString('utf8');
        let head: Record<string, unknown>;
        try {
          head = JSON.parse(text);
        } catch {
          continue;
        }
        if (head.t === chat.EventType.Ack) {
          this.acked(typeof head.id === 'string' ? head.id : '', readError(head.error));
          continue;
        }
        if (viewOnly && text.includes('"stderr"')) text = chat.line(chat.redactedEvent(head as unknown as chat.Event)).slice(0, -1);
        if (this.gone) continue;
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
      if (!this.roomTaken && !signal.aborted)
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
      if (signal.aborted || this.gone || this.page.closed) return false;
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
