// The chat host: the long-lived process of a machine that runs coding
// agents headless, each through its adapter (../adapter.ts), keeps what
// their conversations did in its journal (journal.ts) and serves them on a
// unix socket in the protocol of #shared/proto/chatproto
// (docs/features/37-agent-chats.md).
import { SerialQueue } from '../../../../backend/shared/lib/wait.ts';
import { rmSync } from 'node:fs';
import type { Socket } from 'node:net';
import { posix } from 'node:path';
import { requiresFull, type ChatSpec } from '../../../../backend/shared/agents/kinds.ts';
import type { Logger } from '../../../../backend/shared/lib/log.ts';
import { VERSION } from '../../../../backend/shared/proto/agentproto/index.ts';
import * as chat from '../../../../backend/shared/proto/chatproto/index.ts';
import { inode } from '../../../../backend/machine/sockets.ts';
import type { Adapter, ClientInfo, McpServer, Session } from '../adapter.ts';
import { AgentProcesses, signalGroup } from '../agentproc.ts';
import { GROUPS_DIR, GroupLedger, sweepGroups } from '../groups.ts';
import { isEmbeddedRuntime } from '../runtime.ts';
import { Chat, errorOf, now, perr } from './chat.ts';
import { Environment, agentEnv, isDir, userHome, type Env } from './env.ts';
import {
  endAgentSession,
  endLateSession,
  enforceJournalBounds,
  makeLiveRoom,
  makeRoomForChat,
  stopAllAgents,
  type BoundsHost,
} from './host/bounds.ts';
import {
  archiveChatOp,
  closeChatOp,
  collabChatOp,
  deleteChatOp,
  forgetChat,
  loadJournalChats,
  lookupChat,
  newChatOp,
  type ChatsHost,
} from './host/chats.ts';
import {
  agentsOp,
  checkTrusted,
  configureOp,
  hostStatusOp,
  listTrustedOp,
  modelsOp,
  seenOp,
  sessionsOp,
  trustOp,
  untrustOp,
  type OpsHost,
} from './host/ops.ts';
import { ProbeGate, acceptConnection, type RpcHost } from './host/rpc.ts';
import {
  ENFORCE_BYTES,
  HOST_TIMING,
  MAX_CONNS,
  QUEUED_WINDOW_MAX,
  RunningError,
  listenHostSocket,
  refusal,
  startOptions,
  type HostOptionsBase,
  type HostTiming,
} from './host/runtime.ts';
import { chatEventsOp, exportChatOp, forkChatOp, switchChatOp, type TransferHost } from './host/transfer.ts';
import { Journal, type Row } from './journal.ts';
import type { Subscriber } from './subscriber.ts';
import { cleanAbs } from './trust.ts';

export type HostOptions = HostOptionsBase<Host>;
export { HOST_TIMING, QUEUED_WINDOW_MAX, RunningError, startOptions, type HostTiming };

/** Serves a chat host on the socket of o.run until o.signal ends, a client
 * asks it to stop, a signal comes, or it had neither an agent process nor a
 * connection for idleExit. Rejects with RunningError without serving when
 * another host answers on the socket, and replaces a socket nobody listens
 * on. Before it settles, every agent is ended and the socket removed. */
export async function serveHost(o: HostOptions): Promise<void> {
  if (!posix.isAbsolute(o.base) || !posix.isAbsolute(o.run))
    throw new Error('chathost: the data and run directories must be absolute paths');
  const h = new Host(o);
  await h.serve();
}

export class Host {
  readonly o: HostTiming;
  readonly opts: HostOptions;
  readonly baseDir: string;
  readonly logger: Logger;
  /** Every program the host starts, each group on record in the run
   * directory while it has a process (../groups.ts). */
  readonly procs: AgentProcesses;
  readonly client: ClientInfo;
  journal!: Journal;
  private readonly environment: Environment;
  private readonly abort = new AbortController();
  /** Ends when the host stops: the starts and calls that wait end with it. */
  readonly signal = this.abort.signal;
  stopping = false;
  /** The host stops on a signal of the terminal core. */
  private fast = false;
  private quit!: () => void;
  private readonly quitting = new Promise<string>((r) => (this.quit = () => r('')));
  private ended = false;
  private readonly startedAt = now();
  private current: chat.ClampedHostSettings;
  private written = 0;
  private readonly probeGate = new ProbeGate();
  readonly chats = new Map<string, Chat>();
  readonly changes = new Map<string | undefined, number>();
  /** The connections served: true for one attached to a chat or watching,
   * which ends when it wrote what it still had. */
  private readonly conns = new Map<Socket, boolean>();
  private readonly refusing = new Set<Socket>();
  private quietSince = 0;
  private quietTimer: ReturnType<typeof setTimeout> | null = null;
  private quietPoke = false;
  /** The state each chat's watchers were told last: what a watcher that
   * comes is told first. */
  private readonly watchers = new Set<Subscriber>();
  private readonly states = new Map<string, chat.ChatState>();
  /** The sessions whose agents are being ended. */
  private readonly ending = new Map<Session, Promise<void>>();
  /** What runs for the host and has to end before it does. */
  private readonly tracked = new Set<Promise<unknown>>();
  /** New chats take turns: a chat's check of the session it resumes and
   * its entry in chats are one step. */
  private readonly newTurn = new SerialQueue();
  private enforcing: Promise<void> | null = null;
  private enforceAgain = false;
  private lastSignal: (() => void) | null = null;
  /** Per-kind cached model lists (backed by journal settings table models:<kind>). */
  private readonly modelCache = new Map<string, { models: chat.ModelOption[]; fetchedAt: string }>();

  private readonly boundsHost: BoundsHost;
  private readonly chatsHost: ChatsHost;
  private readonly opsHost: OpsHost;
  private readonly transferHost: TransferHost;
  private readonly rpcHost: RpcHost;

  constructor(o: HostOptions) {
    this.opts = o;
    this.baseDir = o.base;
    this.o = { ...HOST_TIMING, ...o.timing };
    this.logger = o.logger;
    this.client = o.client;
    this.procs = new AgentProcesses({
      ledger: new GroupLedger({ dir: posix.join(o.run, GROUPS_DIR), logger: o.logger, lookMs: this.o.groupsLook }),
    });
    const hostEnv = o.hostEnv ?? (process.env as Env);
    this.environment = new Environment({
      logger: o.logger,
      procs: this.procs,
      hostEnv,
      home: userHome(hostEnv),
      ...(o.environ ? { lookup: o.environ } : {}),
    });
    this.current = chat.defaultHostSettings();

    const self = this;
    this.boundsHost = {
      o: this.o,
      procs: this.procs,
      chats: this.chats,
      ending: this.ending,
      get stopping() {
        return self.stopping;
      },
      get fast() {
        return self.fast;
      },
      settings: () => this.current,
      liveAgents: (except) => this.liveAgents(except),
      setLastSignal: (cb) => void (this.lastSignal = cb),
      forget: (c) => forgetChat(this.chatsHost, c),
      pokeQuiet: () => this.pokeQuiet(),
      logf: (l) => this.logf(l),
    };
    this.chatsHost = {
      get journal() {
        return self.journal;
      },
      get stopping() {
        return self.stopping;
      },
      chats: this.chats,
      states: this.states,
      settings: () => this.current,
      spec: (k) => this.spec(k),
      checkCwd: (cwd) => this.checkCwd(cwd),
      inTerminal: (k, cwd, s) => this.inTerminal(k, cwd, s),
      // Retention also applies after the user revoked Full access.
      forgetAdapterState: async (kind, id) => {
        const spec = this.opts.spec(kind);
        if (spec) await this.opts.adapters[spec.adapter]?.forget?.(id);
      },
      prepareChatConfig: (r, fromJournal) => this.prepareChatConfig(r, fromJournal),
      createChat: (r, restoreClientIDs, env, managed) => new Chat(this, r, restoreClientIDs, env, managed),
      enqueueNewTurn: (fn) => this.newTurn.run(fn),
      roomForChat: () => makeRoomForChat(this.boundsHost),
      endSession: (sess, wait) => this.endSession(sess, wait),
      broadcast: (st) => this.broadcast(st),
      track: (p) => this.track(p),
      pokeQuiet: () => this.pokeQuiet(),
      enforceSoon: () => this.enforceSoon(),
      logf: (l) => this.logf(l),
    };
    this.opsHost = {
      o: this.o,
      opts: this.opts,
      logger: this.logger,
      procs: this.procs,
      client: this.client,
      get journal() {
        return self.journal;
      },
      signal: this.signal,
      startedAt: this.startedAt,
      chats: this.chats,
      get connsSize() {
        return self.conns.size;
      },
      get watchersSize() {
        return self.watchers.size;
      },
      get endingSize() {
        return self.ending.size;
      },
      probeGate: this.probeGate,
      modelCache: this.modelCache,
      settings: () => this.current,
      setSettings: (s) => void (this.current = s),
      spec: (k) => this.spec(k),
      checkCwd: (cwd) => this.checkCwd(cwd),
      env: (sig) => this.env(sig),
      lookup: (id) => lookupChat(this.chats, id),
      endSession: (sess, wait) => this.endSession(sess, wait),
      makeRoom: (except) => this.makeRoom(except),
      enforceSoon: () => this.enforceSoon(),
      logf: (l) => this.logf(l),
    };
    this.transferHost = {
      o: this.o,
      logger: this.logger,
      procs: this.procs,
      client: this.client,
      get journal() {
        return self.journal;
      },
      signal: this.signal,
      get stopping() {
        return self.stopping;
      },
      chats: this.chats,
      settings: () => this.current,
      spec: (k) => this.spec(k),
      env: (sig) => this.env(sig),
      lookup: (id) => lookupChat(this.chats, id),
      prepareChatConfig: (r, fromJournal) => this.prepareChatConfig(r, fromJournal),
      createChat: (r, env, managed) => new Chat(this, r, false, env, managed),
      enqueueNewTurn: (fn) => this.newTurn.run(fn),
      roomForChat: () => makeRoomForChat(this.boundsHost),
      track: (p) => this.track(p),
      pokeQuiet: () => this.pokeQuiet(),
      logf: (l) => this.logf(l),
    };
    this.rpcHost = {
      o: this.o,
      get journal() {
        return self.journal;
      },
      get stopping() {
        return self.stopping;
      },
      conns: this.conns,
      refusing: this.refusing,
      watchers: this.watchers,
      changes: this.changes,
      states: this.states,
      get subscriberLimits() {
        return self.opts.subscriberLimits;
      },
      get queuedWindowMax() {
        return self.opts.queuedWindowMax;
      },
      track: (p) => this.track(p),
      pokeQuiet: () => this.pokeQuiet(),
      lookup: (id) => lookupChat(this.chats, id),
      sorted: () => this.sorted(),
      agents: (req) => agentsOp(this.opsHost, req),
      newChat: (req) => newChatOp(this.chatsHost, req),
      closeChat: (id) => closeChatOp(this.chatsHost, id),
      deleteChat: (id) => deleteChatOp(this.chatsHost, id),
      archiveChat: (id, on) => archiveChatOp(this.chatsHost, id, on),
      collabChat: (req) => collabChatOp(this.chatsHost, req),
      sessions: (req, sig) => sessionsOp(this.opsHost, req, sig),
      seen: (req) => seenOp(this.opsHost, req),
      configure: (req) => configureOp(this.opsHost, req),
      shutdown: () => this.shutdown(),
      trust: (req) => trustOp(this.opsHost, req),
      untrust: (req) => untrustOp(this.opsHost, req),
      listTrusted: () => listTrustedOp(this.opsHost),
      hostStatus: () => hostStatusOp(this.opsHost, this.busy()),
      models: (req, sig) => modelsOp(this.opsHost, req, sig),
      forkChat: (req) => forkChatOp(this.transferHost, req),
      switchChat: (req) => switchChatOp(this.transferHost, req),
      exportChat: (req) => exportChatOp(this.transferHost, req),
      chatEvents: (req) => chatEventsOp(this.transferHost, req),
    };
  }

  private logf(line: string): void {
    this.logger(line);
  }

  /** The settings, clamped. */
  settings(): chat.ClampedHostSettings {
    return this.current;
  }

  /** Has p end before the host does. */
  track(p: Promise<unknown>): void {
    const q = p.catch((e: Error) => this.logf(`unexpected: ${e?.stack ?? e}`));
    this.tracked.add(q);
    void q.finally(() => this.tracked.delete(q));
  }

  /** The user's environment (the login shell's). */
  env(signal: AbortSignal): Promise<Env> {
    return this.environment.get(AbortSignal.any([signal, this.signal]));
  }

  async serve(): Promise<void> {
    const o = this.opts;
    const path = posix.join(o.run, chat.SOCKET_NAME);
    // Connections wait until the journal is read: the hello comes then.
    let loaded = false;
    const starting = new Set<Socket>();
    const served = await listenHostSocket(o.run, path, (c) => {
      c.on('error', () => {});
      if (loaded) {
        acceptConnection(this.rpcHost, c);
      } else if (starting.size >= MAX_CONNS) {
        c.destroy();
      } else {
        starting.add(c);
        c.once('close', () => starting.delete(c));
      }
    });
    const removeSocket = () => {
      if (inode(path) === served.ino) rmSync(path, { force: true });
    };
    try {
      const { journal, pruned, pruneError } = await Journal.open({ base: o.base });
      this.journal = journal;
      if (pruneError) this.logf(`removing other hosts' journals: ${pruneError.message}`);
      else if (pruned.length > 0) this.logf(`removed the journals nobody used for 30 days: ${pruned.join(', ')}`);
      // Full access is the hub's to allow, in this process: a host does
      // not take it from what an earlier one stored.
      const stored = (await journal.settings()) ?? {};
      this.current = chat.clampHostSettings({ ...stored, allowFull: false });
      if (o.settings) this.current = o.settings as chat.ClampedHostSettings;
      await loadJournalChats(this.chatsHost);
    } catch (e) {
      for (const conn of starting) conn.destroy();
      starting.clear();
      served.server.close();
      removeSocket();
      if (this.journal) await this.journal.close();
      throw e;
    }
    this.logf(`serving ${path} for ${o.base} (version ${VERSION}, pid ${process.pid}, ${this.chats.size} chats)`);
    // What a host that was killed left running: the groups of its agents,
    // ended while they are provably theirs (../groups.ts).
    this.track(sweepGroups({ dir: posix.join(o.run, GROUPS_DIR), logger: this.logger, timing: { termMs: this.o.groupsTerm } }));
    o.onHost?.(this);
    loaded = true;
    for (const conn of starting) if (!conn.destroyed) acceptConnection(this.rpcHost, conn);
    starting.clear();

    const enforcer = setInterval(() => this.enforceSoon(), this.o.enforceEvery);
    this.enforceSoon();
    this.pokeQuiet();

    const unsubscribe = o.signals?.((sig) => {
      if (this.lastSignal) return this.lastSignal();
      this.logf(`stopping: ${sig}`);
      this.fast = true;
      this.end(sig);
    });
    const onAbort = () => this.end('the host was asked to end');
    o.signal?.addEventListener('abort', onAbort, { once: true });
    if (o.signal?.aborted) onAbort();

    await this.quitting;
    this.stopping = true;
    let hard: ReturnType<typeof setTimeout> | undefined;
    if (o.exit) {
      const exit = o.exit;
      hard = setTimeout(() => {
        this.logf(`did not stop within ${this.o.stopDeadline / 1000} s: its agents are killed, and it exits`);
        this.killAll();
        exit(1);
      }, this.o.stopDeadline);
    }
    clearInterval(enforcer);
    served.server.close();
    removeSocket();
    await stopAllAgents(this.boundsHost, this.fast);
    // On the terminal core's signal no wait: it kills the host soon, and a
    // record left goes with the next sweep.
    await this.procs.close(this.fast ? 0 : 1000);
    this.abort.abort();
    if (this.quietTimer) clearTimeout(this.quietTimer);
    for (const conn of this.refusing) conn.destroy();
    for (const [conn, attached] of this.conns) {
      if (attached) setTimeout(() => conn.destroy(), this.o.stopFlush).unref?.();
      else conn.destroy();
    }
    for (const c of this.chats.values()) {
      if (c.infoDirty && !c.deleted) c.emitInfo();
      if (c.infoTimer) clearTimeout(c.infoTimer);
      c.infoTimer = null;
      if (c.idleTimer) clearTimeout(c.idleTimer);
      c.stopped = true;
      for (const s of c.subs) s.finish();
    }
    for (const s of this.watchers) s.finish();
    while (this.tracked.size > 0) await Promise.all([...this.tracked]);
    await this.journal.close();
    unsubscribe?.();
    o.signal?.removeEventListener('abort', onAbort);
    clearTimeout(hard);
    this.logf('stopped');
  }

  /** Makes serve end. */
  end(why: string): void {
    if (this.ended) return;
    this.ended = true;
    this.logf(`stopping: ${why}`);
    this.quit();
  }

  private killAll(): void {
    this.procs.signal('SIGKILL');
    for (const c of this.chats.values()) if (c.sess && c.sess.pid > 0) signalGroup(c.sess.pid, 'SIGKILL');
    for (const s of this.ending.keys()) if (s.pid > 0) signalGroup(s.pid, 'SIGKILL');
  }

  private prepareChatConfig(r: Row, fromJournal: boolean): void {
    const found = this.spec(r.chat.kind);
    if ('code' in found || !found.adapter.prepareConfig) return;
    const next = found.adapter.prepareConfig({
      kind: r.chat.kind,
      config: r.chat.config,
      options: r.options,
      fromJournal,
      settings: this.current,
    });
    if (next) r.chat.config = next;
  }

  // ---- what chats share ----

  spec(kind: string | undefined): { spec: ChatSpec; adapter: Adapter } | chat.ChatError {
    const spec = kind ? this.opts.spec(kind) : undefined;
    if (!spec) return perr(chat.Code.Unsupported, 'the kind has no chat');
    if (requiresFull(spec) && !this.settings().allowFull) return perr(chat.Code.NotAllowed, 'full access is not allowed on this machine');
    const adapter = Object.hasOwn(this.opts.adapters, spec.adapter) ? this.opts.adapters[spec.adapter] : undefined;
    if (!adapter) return perr(chat.Code.Unsupported, `this host has no adapter ${spec.adapter}`);
    if (spec.argv.length === 0 && !isEmbeddedRuntime(adapter, spec)) return perr(chat.Code.Unsupported, 'the kind has no chat');
    return { spec, adapter };
  }

  collabMcp(chat: string): McpServer | undefined {
    return this.opts.collabMcp?.(chat);
  }

  async checkCwd(cwd: string | undefined): Promise<chat.ChatError | undefined> {
    if (!cwd || !cleanAbs(cwd)) return perr(chat.Code.BadRequest, 'cwd is not a clean absolute path');
    if (!(await isDir(cwd))) return perr(chat.Code.BadRequest, 'cwd is not a directory');
    return undefined;
  }

  async inTerminal(kind: string, cwd: string, session: string): Promise<chat.ChatError | null> {
    const found = this.spec(kind);
    if ('code' in found || !found.adapter.inTerminal) return null;
    const signal = AbortSignal.any([this.signal, AbortSignal.timeout(this.o.startTimeout)]);
    try {
      const env = agentEnv(await this.env(signal), found.spec.env, cwd);
      const e = await found.adapter.inTerminal(
        { kind, argv: [], env, cwd, sessionId: session, after: '', procs: this.procs, logger: this.logger },
        signal,
      );
      return e && e.code === chat.Code.InTerminal ? e : null;
    } catch (e) {
      const ce = errorOf(e, signal);
      return ce.code === chat.Code.InTerminal ? ce : null;
    }
  }

  trusted(dir: string): Promise<boolean> {
    return checkTrusted(this.opsHost, dir);
  }

  wrote(n: number): void {
    this.written += n;
    if (this.written >= ENFORCE_BYTES) {
      this.written = 0;
      this.enforceSoon();
    }
  }

  pokeQuiet(): void {
    if (this.quietPoke) return;
    this.quietPoke = true;
    setImmediate(() => {
      this.quietPoke = false;
      this.checkQuiet();
    });
  }

  private checkQuiet(): void {
    const live = this.liveAgents(null) > 0 || this.ending.size > 0;
    if (live || this.conns.size > 0 || this.changes.size || this.stopping) {
      this.quietSince = 0;
      if (this.quietTimer) clearTimeout(this.quietTimer);
      this.quietTimer = null;
      return;
    }
    const t = now();
    if (this.quietSince === 0) this.quietSince = t;
    const wait = this.o.idleExit - (t - this.quietSince);
    if (wait > 0) {
      this.quietTimer ??= setTimeout(() => {
        this.quietTimer = null;
        this.pokeQuiet();
      }, wait);
      return;
    }
    this.end(`no agent and no connection for ${this.o.idleExit / 1000} s`);
  }

  private sorted(): Chat[] {
    return [...this.chats.values()].sort((a, b) => {
      const x = Date.parse(a.r.chat.updated) || 0;
      const y = Date.parse(b.r.chat.updated) || 0;
      if (x !== y) return y - x;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
  }

  liveAgents(except: Chat | null): number {
    let n = 0;
    for (const c of this.chats.values()) if (c !== except && (c.sess || c.starting)) n++;
    return n;
  }

  broadcast(st: chat.ChatState): void {
    let b: string;
    try {
      b = chat.line(st);
    } catch {
      return;
    }
    if (st.state === chat.State.Deleted) this.states.delete(st.id);
    else this.states.set(st.id, st);
    for (const s of this.watchers) if (!s.push(b)) this.watchers.delete(s);
  }

  endLate(sess: Session): Promise<void> {
    return endLateSession(this.boundsHost, sess);
  }

  endSession(sess: Session | null, wait: boolean): Promise<void> {
    return endAgentSession(this.boundsHost, sess, wait);
  }

  makeRoom(except: Chat | null): boolean {
    return makeLiveRoom(this.boundsHost, except);
  }

  private busy(): boolean {
    return this.changes.size > 0 || [...this.chats.values()].some((c) => !c.canRetire());
  }

  private shutdown(): chat.Response {
    if (this.busy()) return refusal(chat.Code.Busy, 'a chat works, waits or starts');
    this.stopping = true;
    setImmediate(() => this.end('asked to'));
    return { ok: true };
  }

  enforceSoon(): void {
    if (this.enforcing) {
      this.enforceAgain = true;
      return;
    }
    this.enforcing = (async () => {
      do {
        this.enforceAgain = false;
        try {
          await enforceJournalBounds(this.boundsHost);
          await this.journal.reclaim();
        } catch (e) {
          this.logf(`bounds: ${(e as Error).message}`);
        }
      } while (this.enforceAgain && !this.stopping);
    })().finally(() => (this.enforcing = null));
    this.track(this.enforcing);
  }
}
