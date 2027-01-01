// Host RPC connection handling, request dispatch, attach/watch subscription
// multiplexing, and bounded probe concurrency gating.
import type { Socket } from 'node:net';
import { Reader } from '../../../../../backend/shared/lib/streamio.ts';
import { VERSION } from '../../../../../backend/shared/proto/agentproto/index.ts';
import * as chat from '../../../../../backend/shared/proto/chatproto/index.ts';
import { errorOf, perr, type Chat } from '../chat.ts';
import type { Journal } from '../journal.ts';
import { parseCommand, parseRequest, type Request } from '../requests.ts';
import { SUBSCRIBER_LIMITS, Subscriber, type SubscriberLimits } from '../subscriber.ts';
import {
  MAX_CALLS,
  MAX_CONNS,
  MAX_DISCARD,
  MAX_PROBES,
  MAX_PROBE_QUEUE,
  MAX_REFUSING,
  QUEUED_HEAD_BYTES,
  QUEUED_WINDOW_MAX,
  fitBytes,
  refusal,
  type HostRuntimeInfo,
  type HostTiming,
} from './runtime.ts';

/** FIFO semaphore bounding concurrent session-list and model-probe calls. */
export class ProbeGate {
  private probes = 0;
  private readonly queue: Array<{ grant(): void; abort(): void }> = [];

  /** A probe's bound: the host's life, startTimeout and the connection.
   * Waiting for a slot and the probe get one each, so time in the queue does
   * not shorten the probe's own. */
  signal(hostSignal: AbortSignal, startTimeout: number, connSignal?: AbortSignal): AbortSignal {
    return AbortSignal.any([hostSignal, AbortSignal.timeout(startTimeout), ...(connSignal ? [connSignal] : [])]);
  }

  /** Acquires one of MAX_PROBES concurrent probe slots, waiting in FIFO order
   * (up to MAX_PROBE_QUEUE waiters) while busy. Returns null on grant, or an
   * error response if the queue is full or signal aborts while waiting. */
  async acquire(signal: AbortSignal): Promise<chat.Response | null> {
    if (signal.aborted) return { error: errorOf(signal.reason, signal) };
    if (this.probes < MAX_PROBES) {
      this.probes++;
      return null;
    }
    if (this.queue.length >= MAX_PROBE_QUEUE) {
      return refusal(chat.Code.ProbeBusy, 'too many probes run');
    }
    return new Promise<chat.Response | null>((resolve) => {
      const waiter = {
        grant: () => {
          signal.removeEventListener('abort', onAbort);
          resolve(null);
        },
        abort: () => {
          signal.removeEventListener('abort', onAbort);
          resolve({ error: errorOf(signal.reason, signal) });
        },
      };
      const onAbort = () => {
        const i = this.queue.indexOf(waiter);
        if (i >= 0) this.queue.splice(i, 1);
        waiter.abort();
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.queue.push(waiter);
    });
  }

  /** Releases a probe slot to the next queued waiter, or decrements probes. */
  release(): void {
    const next = this.queue.shift();
    if (next) next.grant();
    else this.probes = Math.max(0, this.probes - 1);
  }
}

/** Narrow Host surface required by socket RPC dispatch and attach/watch loops. */
export interface RpcHost {
  readonly o: HostTiming;
  readonly pluginVersion?: string;
  readonly runtime?: HostRuntimeInfo;
  readonly journal: Journal;
  readonly stopping: boolean;
  readonly conns: Map<Socket, boolean>;
  readonly refusing: Set<Socket>;
  readonly watchers: Set<Subscriber>;
  readonly states: Map<string, chat.ChatState>;
  readonly changes: Map<string | undefined, number>;
  readonly subscriberLimits?: SubscriberLimits;
  readonly queuedWindowMax?: number;
  track(p: Promise<unknown>): void;
  pokeQuiet(): void;
  lookup(id: string | undefined): Chat | undefined;
  sorted(): Chat[];
  agents(req: Request): Promise<chat.Response>;
  newChat(req: Request): Promise<chat.Response>;
  closeChat(id: string | undefined): Promise<chat.Response>;
  deleteChat(id: string | undefined): Promise<chat.Response>;
  archiveChat(id: string | undefined, on: boolean): Promise<chat.Response>;
  collabChat(req: Request): Promise<chat.Response>;
  sessions(req: Request, connSignal?: AbortSignal): Promise<chat.Response>;
  seen(req: Request): chat.Response;
  configure(req: Request): Promise<chat.Response>;
  shutdown(): chat.Response;
  trust(req: Request): Promise<chat.Response>;
  untrust(req: Request): Promise<chat.Response>;
  listTrusted(): Promise<chat.Response>;
  hostStatus(): chat.Response;
  models(req: Request, connSignal?: AbortSignal): Promise<chat.Response>;
  forkChat(req: Request): Promise<chat.Response>;
  switchChat(req: Request): Promise<chat.Response>;
  exportChat(req: Request): Promise<chat.Response>;
  chatEvents(req: Request): Promise<chat.Response>;
}

// A request can be waiting on the journal before a chat exists, or on
// the agent while its last published state is still idle. Own the work
// through completion even if the requesting socket has already closed.
async function change(h: RpcHost, c: Chat | undefined, run: () => Promise<void>) {
  const key = c?.id;
  h.changes.set(key, (h.changes.get(key) ?? 0) + 1);
  try {
    await run();
  } finally {
    const left = h.changes.get(key)! - 1;
    if (left) h.changes.set(key, left);
    else {
      h.changes.delete(key);
      if (c && !c.idleTimer && !h.stopping) c.armIdle();
      if (!h.changes.size) h.pokeQuiet();
    }
  }
}

/** Accepts an incoming unix socket connection, enforcing MAX_CONNS / MAX_REFUSING. */
export function acceptConnection(h: RpcHost, sock: Socket): void {
  sock.on('error', () => {});
  if (h.stopping) {
    sock.destroy();
    return;
  }
  if (h.conns.size >= MAX_CONNS) {
    if (h.refusing.size >= MAX_REFUSING) {
      sock.destroy();
      return;
    }
    h.refusing.add(sock);
    h.track(
      (async () => {
        try {
          if (await writeHello(h, sock)) await writeReply(h, sock, refusal(chat.Code.TooMany, 'too many connections'));
        } finally {
          h.refusing.delete(sock);
          sock.destroy();
        }
      })(),
    );
    return;
  }
  h.conns.set(sock, false);
  h.pokeQuiet();
  h.track(
    serveConnection(h, sock).finally(() => {
      sock.destroy();
      h.conns.delete(sock);
      h.pokeQuiet();
    }),
  );
}

function writeHello(h: RpcHost, sock: Socket): Promise<boolean> {
  return writeJsonLine(h, sock, {
    host: { proto: chat.PROTO, version: VERSION, pluginVersion: h.pluginVersion, pid: process.pid, modes: [...chat.MODES] },
    ...(h.runtime ? { runtime: h.runtime } : {}),
  });
}

function writeReply(h: RpcHost, sock: Socket, res: chat.Response): Promise<boolean> {
  return writeJsonLine(h, sock, res);
}

function writeJsonLine(h: RpcHost, sock: Socket, v: unknown): Promise<boolean> {
  let b: string;
  try {
    b = chat.line(v);
  } catch {
    b = '';
  }
  if (b === '' || Buffer.byteLength(b) > chat.MAX_LINE + 1) b = chat.line(refusal(chat.Code.TooLarge, 'the answer does not fit a line'));
  return new Promise((resolve) => {
    if (sock.destroyed) return resolve(false);
    const timer = setTimeout(() => {
      sock.destroy();
      resolve(false);
    }, h.o.requestTimeout);
    sock.write(b, (e) => {
      clearTimeout(timer);
      resolve(!e);
    });
  });
}

/** Speaks the protocol on a connection: the hello, one request and its
 * answer, and for an attach or a watch what follows. */
async function serveConnection(h: RpcHost, sock: Socket): Promise<void> {
  if (!(await writeHello(h, sock))) return;
  const r = new Reader(sock);
  const timer = setTimeout(() => sock.destroy(), h.o.requestTimeout);
  let b: Buffer;
  try {
    b = await chat.readLine(r);
  } catch (e) {
    if (e === chat.ERR_TOO_LARGE) {
      await chat.skipLine(r, MAX_DISCARD).catch(() => {});
      clearTimeout(timer);
      await writeReply(h, sock, refusal(chat.Code.TooLarge, 'a line of more than 16 MiB'));
    }
    clearTimeout(timer);
    return;
  }
  clearTimeout(timer);
  const req = parseRequest(b);
  if (!req) {
    await writeReply(h, sock, refusal(chat.Code.BadRequest, 'the request is not a JSON object of the protocol'));
    return;
  }
  if (h.stopping) {
    await writeReply(h, sock, refusal(chat.Code.Ended, 'the host stops'));
    return;
  }
  const update = (run: () => Promise<chat.Response>) =>
    change(h, h.lookup(req.chat), async () => {
      await writeReply(h, sock, await run());
    });
  const connAc = new AbortController();
  const onClose = () => connAc.abort();
  sock.once('close', onClose);
  try {
    switch (req.op) {
      case chat.Op.Agents:
        return void (await writeReply(h, sock, await h.agents(req)));
      case chat.Op.Chats:
        return void (await writeReply(h, sock, { ok: true, chats: h.sorted().map((c) => c.snapshot()) }));
      case chat.Op.New:
        return update(() => h.newChat(req));
      case chat.Op.Attach:
        sock.off('close', onClose);
        return attachConnection(h, sock, r, req);
      case chat.Op.CloseManaged:
        return update(async () => {
          const current = h.lookup(req.chat)?.r.chat;
          if (
            !current ||
            !req.managed?.enabled ||
            !req.managed.version ||
            current.managedVersion !== req.managed.version ||
            (current.workspaceId ?? '') !== (req.workspaceId ?? '') ||
            current.state === chat.State.Closed ||
            current.state === chat.State.Sleeping ||
            current.state === chat.State.Failed
          ) {
            return refusal(chat.Code.Ended, 'managed session changed');
          }
          return h.closeChat(req.chat);
        });
      case chat.Op.Close:
        return update(() => h.closeChat(req.chat));
      case chat.Op.Delete:
        return update(() => h.deleteChat(req.chat));
      case chat.Op.Archive:
        return update(() => h.archiveChat(req.chat, true));
      case chat.Op.Unarchive:
        return update(() => h.archiveChat(req.chat, false));
      case chat.Op.Sessions:
        return void (await writeReply(h, sock, await h.sessions(req, connAc.signal)));
      case chat.Op.Watch:
        sock.off('close', onClose);
        return watchConnection(h, sock, r);
      case chat.Op.Seen:
        return void (await writeReply(h, sock, h.seen(req)));
      case chat.Op.Configure:
        return update(() => h.configure(req));
      case chat.Op.Shutdown:
        return void (await writeReply(h, sock, h.shutdown()));
      case chat.Op.Trust:
        return update(() => h.trust(req));
      case chat.Op.Untrust:
        return update(() => h.untrust(req));
      case chat.Op.Trusted:
        return void (await writeReply(h, sock, await h.listTrusted()));
      case chat.Op.HostStatus:
        return void (await writeReply(h, sock, h.hostStatus()));
      case chat.Op.Models:
        return void (await writeReply(h, sock, await h.models(req, connAc.signal)));
      case chat.Op.Fork:
        return update(() => h.forkChat(req));
      case chat.Op.Switch:
        return update(() => h.switchChat(req));
      case chat.Op.Export:
        return void (await writeReply(h, sock, await h.exportChat(req)));
      case chat.Op.Events:
        return void (await writeReply(h, sock, await h.chatEvents(req)));
      case chat.Op.Collab:
        return update(() => h.collabChat(req));
    }
    await writeReply(h, sock, refusal(chat.Code.BadRequest, 'unknown op'));
  } finally {
    sock.off('close', onClose);
  }
}

/** Subscribes the connection to a chat and takes its commands until either side closes. */
async function attachConnection(h: RpcHost, sock: Socket, r: Reader, req: Request): Promise<void> {
  const c = h.lookup(req.chat);
  const s = new Subscriber(sock, h.journal, h.subscriberLimits ?? SUBSCRIBER_LIMITS);
  let win: { fromSeq: number; toSeq: number; hasLater: boolean; queued?: chat.Event[] } | undefined;
  if (c && !c.deleted && !(req.from && req.from > 0) && ((req.tail && req.tail > 0) || (req.around && req.around > 0))) {
    await c.flush();
    if (sock.destroyed) return;
    if (!c.deleted && c.r.chat.seq > 0) {
      const limit = Math.min(Math.max(1, req.tail && req.tail > 0 ? req.tail : 300), chat.MAX_EVENTS_LIMIT);
      const upTo = c.r.chat.seq;
      if (req.around && req.around > 0) {
        win = (await h.journal.aroundWindow(c.id, req.around, upTo, limit, chat.MAX_EVENTS_PAGE_BYTES)) ?? undefined;
      } else {
        const tw = await h.journal.tailWindow(c.id, upTo, limit, chat.MAX_EVENTS_PAGE_BYTES);
        if (tw) win = { ...tw, hasLater: false };
      }
      // The page shows the queued messages still waiting (its composer's
      // queue) rather than see them taken later as if sent on their own:
      // a window starts at the oldest within QUEUED_WINDOW_MAX events of
      // its end; the queued events of those before come with the answer.
      if (win) {
        const max = h.queuedWindowMax ?? QUEUED_WINDOW_MAX;
        const earlier = c.waitingQueued().filter((seq) => seq < win!.fromSeq && seq >= c.first);
        const reach = earlier.filter((seq) => win!.toSeq - seq < max);
        if (reach.length > 0) win.fromSeq = Math.min(...reach);
        const beyond = earlier.filter((seq) => seq < win!.fromSeq);
        if (beyond.length > 0) win.queued = fitBytes(await h.journal.eventsAt(c.id, beyond), QUEUED_HEAD_BYTES);
      }
      if (sock.destroyed) return;
    }
  }
  if (!c || !c.subscribe(s, req.from ?? 0, win)) {
    await writeReply(h, sock, refusal(chat.Code.UnknownChat, 'no such chat'));
    return;
  }
  if (req.managed !== undefined) c.setManaged(req.managed);
  if (h.conns.has(sock)) h.conns.set(sock, true);
  // The host's end found the connection before it was attached.
  if (h.stopping) setTimeout(() => sock.destroy(), h.o.stopFlush).unref?.();
  const running = s.run();
  c.catchUpLater();
  const calls = { n: 0 };
  let finish = false;
  for (;;) {
    let b: Buffer;
    try {
      b = await chat.readLine(r);
    } catch (e) {
      if (e === chat.ERR_TOO_LARGE) {
        const t = setTimeout(() => sock.destroy(), h.o.requestTimeout);
        await chat.skipLine(r, MAX_DISCARD).catch(() => {});
        clearTimeout(t);
        s.ack('', perr(chat.Code.TooLarge, 'a line of more than 16 MiB'));
        finish = true;
      }
      break;
    }
    if (b.length === 0) continue;
    const cmd = parseCommand(b);
    if (!cmd) {
      s.ack('', perr(chat.Code.BadRequest, 'the command is not a JSON object of the protocol'));
      continue;
    }
    dispatchCommand(h, c, s, cmd, calls);
  }
  c.unsubscribe(s);
  if (finish) s.finish();
  else s.drop();
  await running;
}

/** Runs a command of an attached connection and acks it. A command that
 * waits for the agent does not hold up the ones after it. */
function dispatchCommand(h: RpcHost, c: Chat, s: Subscriber, cmd: chat.Command, calls: { n: number }): void {
  if (h.stopping) return s.ack(cmd.id, perr(chat.Code.Ended, 'the host stops'));
  let afterAck: (() => Promise<void>) | undefined;
  let call: (() => Promise<chat.ChatError | undefined>) | null = null;
  switch (cmd.op) {
    case chat.CommandOp.Prompt:
      // Always update hub-authoritative managed config state (absent -> fail closed).
      c.setManaged(cmd.managed);
      call = () => c.prompt(cmd);
      break;
    case chat.CommandOp.Cancel:
      call = () => c.cancelTurn();
      break;
    case chat.CommandOp.Permission:
      return s.ack(cmd.id, c.answerPermission(cmd));
    case chat.CommandOp.Answer:
      return s.ack(cmd.id, c.answerQuestion(cmd));
    case chat.CommandOp.SetConfig:
      c.setManaged(cmd.managed);
      call = () => c.setConfig(cmd.config ?? '', cmd.value ?? '');
      break;
    case chat.CommandOp.CancelQueued:
      call = () => c.cancelQueued(cmd.message);
      break;
    case chat.CommandOp.SteerQueued:
      call = () => c.steerQueued(cmd.message, cmd.delivery);
      break;
    case chat.CommandOp.Compact:
      c.setManaged(cmd.managed);
      call = () => c.compact(cmd.instructions);
      break;
    case chat.CommandOp.Rename:
      return s.ack(cmd.id, c.rename(cmd.title));
    case chat.CommandOp.Handoff:
      call = () => c.handoff();
      break;
    case chat.CommandOp.StopTask:
      call = () => c.stopTask(cmd.task);
      break;
    case chat.CommandOp.Rewind:
      call = async () => {
        c.setManaged(cmd.managed);
        const res = await c.rewind(cmd);
        afterAck = res.afterAck;
        return res.err;
      };
      break;
    default:
      return s.ack(cmd.id, perr(chat.Code.BadRequest, 'unknown op'));
  }
  if (calls.n >= MAX_CALLS) return s.ack(cmd.id, perr(chat.Code.Busy, 'too many commands wait for the agent'));
  calls.n++;
  const f = call;
  h.track(
    change(h, c, async () => {
      try {
        s.ack(cmd.id, await f());
      } catch (e) {
        s.ack(cmd.id, errorOf(e));
      } finally {
        calls.n--;
      }
      await afterAck?.();
    }),
  );
}

/** Sends the states of every chat, then each change, until either side closes. */
async function watchConnection(h: RpcHost, sock: Socket, r: Reader): Promise<void> {
  const s = new Subscriber(sock, null, h.subscriberLimits ?? SUBSCRIBER_LIMITS);
  if (h.conns.has(sock)) h.conns.set(sock, true);
  const states = [...h.states.values()].sort((a, b) => {
    const x = Date.parse(a.updated) || 0;
    const y = Date.parse(b.updated) || 0;
    if (x !== y) return y - x;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  let head = chat.line({ ok: true, states });
  if (Buffer.byteLength(head) > chat.MAX_LINE + 1) head = chat.line(refusal(chat.Code.TooLarge, 'the answer does not fit a line'));
  s.head = [head];
  h.watchers.add(s);
  const running = s.run();
  // The client sends nothing more: what it reads tells that it left.
  let read = 0;
  for (;;) {
    const b = await r.chunk(64 << 10).catch(() => null);
    if (b === null) break;
    read += b.length;
    if (read > 1 << 20) break;
  }
  h.watchers.delete(s);
  s.drop();
  await running;
}
