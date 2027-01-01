// One Machine Extension Host serves plugin sessions attached by its node.
// The Rust node owns the transports and native operations.
import { posix } from 'node:path';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import type { Dirs } from '#shared/host/hostdirs.ts';
import type { Logger } from '#shared/lib/log.ts';
import { raceTimeout } from '#shared/lib/process-lifecycle.ts';
import { Reader } from '#shared/lib/streamio.ts';
import { waitForResource } from '#shared/lib/wait.ts';
import { Op, readLine, writeLine, yamuxConfig, type Header, type NodeInfo, type Reply } from '#shared/proto/agentproto/index.ts';
import { isStreamMux, type MuxStream, type StreamMux } from '#shared/proto/mux.ts';
import { createYamux, closeStream } from '#shared/proto/yamux.ts';
import { servePlugin, type Running } from './dispatch.ts';
import { createPluginNativeLoader } from '#shared/plugins/native.ts';
import { ServicePrograms } from './service-programs.ts';
import { PackageWorkers } from './package-action.ts';
import { expandPath } from './paths.ts';
import { cleanEnv } from './env.ts';
import type { ActionContext, MachineEnv, MachineSession, MachineSide, OpHandler } from './feature.ts';
import { serveArchive } from './fsops.ts';
import { TerminalCore } from './core.ts';
import { serveHC } from './coreop.ts';
import { pipeUnix } from './pipe.ts';
import { launchService } from './service.ts';
import { housekeep } from './housekeeping.ts';
import { boundLogs } from './logbound.ts';
import { serveLogs } from './logs.ts';
import { serveOpen } from './open.ts';
import { privacyStatus } from './privacy.ts';
import type { Conn } from './stream.ts';

/** How long a stream's header may take. */
const HEADER_MS = 30_000;
/** How long a session that ended waits for its requests, and the agent's
 * close for what it runs. */
export const DRAIN_MS = 5000;
/** All features close concurrently within this deadline. */
export const CLOSE_MS = 15_000;

/** The ops of features, refused as an unknown plugin is when no feature of
 * the agent serves them (the build does not, or a test's agent has not
 * the feature). */
const FEATURE_OPS = new Map<string, string>([
  [Op.CodeServer, 'vscode'],
  [Op.GUI, 'gui'],
  [Op.Detect, 'agents'],
]);

/** The refusal of a feature this build does not serve. */
export const unknownPlugin = (id: string): Reply => ({
  ok: false,
  code: 'unknown_plugin',
  error: `unknown_plugin: unknown plugin ${JSON.stringify(id)}`,
});

/** One hub's session of the agent. */
export class AgentSession implements MachineSession {
  readonly packages: PackageWorkers;
  readonly id: number;
  /** Names the hub (its process), the same for its sessions after
   * reconnects. */
  readonly client: string;
  /** SSH_CONNECTION of the ssh session the hub came through; "" for the
   * local machine. */
  readonly sshConn: string;
  readonly mux: StreamMux;
  /** Its pipes to unix sockets (dial-unix), by path. */
  private readonly pipes = new Map<string, { open: number; last: number }>();

  constructor(id: number, mux: StreamMux, client: string, sshConn: string, programs = new PackageWorkers()) {
    this.packages = programs;
    this.id = id;
    this.mux = mux;
    this.client = client;
    this.sshConn = sshConn;
  }

  get live(): boolean {
    return !this.mux.closed;
  }

  dialed(path: string): { open: number; last: number } {
    const p = this.pipes.get(path);
    return p ? { ...p } : { open: 0, last: 0 };
  }

  /** Counts the pipe while it connects and runs. The bridge's last
   * connection time advances only when the dial succeeds. */
  piping(path: string): { opened(): void; closed(): void } {
    const p = this.pipes.get(path) ?? { open: 0, last: 0 };
    p.open++;
    this.pipes.set(path, p);
    return {
      opened: () => (p.last = performance.now()),
      closed: () => {
        p.open--;
        if (p.open === 0 && p.last === 0) this.pipes.delete(path);
      },
    };
  }

  /** Opens a stream towards the hub with header h and reads its reply
   * within timeoutMs; the stream and its reader after the reply. */
  async ask(h: Header, timeoutMs: number, signal?: AbortSignal): Promise<{ conn: Conn; reply: Reply }> {
    const deadline = new AbortController();
    const t = setTimeout(() => deadline.abort(new Error('no answer')), timeoutMs);
    const active = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
    let stream: MuxStream | undefined;
    const stop = () => stream?.destroy();
    try {
      // A mux may still grant a stream after the caller has gone. Reset it
      // before sending any header, including at the handoff to this method.
      stream = await waitForResource(
        () => this.mux.open(),
        active,
        (late) => late.on('error', () => {}).destroy(),
      );
      stream.on('error', () => {}); // A peer reset can arrive after reader.release().
      active.throwIfAborted();
      active.addEventListener('abort', stop, { once: true });
      const reader = new Reader(stream);
      await writeLine(stream, h);
      const reply = await readLine<Reply>(reader);
      active.throwIfAborted();
      return { conn: { stream, reader }, reply };
    } catch (e) {
      stop();
      active.throwIfAborted();
      throw e;
    } finally {
      clearTimeout(t);
      active.removeEventListener('abort', stop);
    }
  }
}

export interface AgentOptions {
  instance: string;
  dirs: Dirs;
  logger: Logger;
  /** The machine sides of the features this build serves. */
  features: MachineSide[];
  /** How often the agent applies its retention rules. */
  housekeepMs?: number;
  /** How often it looks at its logs' sizes (logbound.ts). */
  logCheckMs?: number;
  /** How often its sockets are checked (sockets.ts). */
  socketWatchMs?: number;
  /** Reads a connection's peer credentials (tests give another). */
  peerCred?: (c: Socket) => { pid: number; uid: number };
  /** The herdr-core this build carries (tests give one). */
  carryHC?: () => { gz: Buffer; digest: string } | null;
  /** Gives the veldr-holder this build carries (tests give another). */
  carryPtyHolder?: () => { gz: Buffer; digest: string } | null;
  /** Gives the termcore daemon this build carries (tests give another). */
  carryTermcore?: () => { gz: Buffer; digest: string } | null;
  /** A veldr-holder to run instead of the installed one (tests). */
  ptyHolderBin?: string;
  /** A termcore daemon to run instead of the installed one (tests). */
  termcoreBin?: string;
  onSessionChange?: (count: number) => void;
  /** How long close waits for the features
   * (CLOSE_MS). */
  closeMs?: number;
}

export class Agent {
  readonly instance: string;
  readonly dirs: Dirs;
  readonly logger: Logger;
  readonly hc: TerminalCore;
  readonly programs = new ServicePrograms();
  private readonly features = new Map<string, Running>();
  /** The ops features serve (Served.ops). */
  private readonly ops = new Map<string, OpHandler>();
  private readonly stop = new AbortController();
  private readonly running = new Set<Promise<unknown>>();
  private readonly sessions = new Set<AgentSession>();
  // Draining sessions still hold their package files until worker shutdown.
  private seq = 0;
  private privacyOp: Promise<unknown> = Promise.resolve();
  private readonly onSessionChange?: (count: number) => void;
  private readonly closeMs: number;
  private readonly logPaths: readonly string[];

  constructor(o: AgentOptions) {
    this.instance = o.instance;
    this.dirs = o.dirs;
    this.logger = o.logger;
    this.onSessionChange = o.onSessionChange;
    this.closeMs = o.closeMs ?? CLOSE_MS;
    this.hc = new TerminalCore(o.instance, o.dirs, {
      carryHC: o.carryHC,
      carryPtyHolder: o.carryPtyHolder,
      carryTermcore: o.carryTermcore,
      ptyHolderBin: o.ptyHolderBin,
      termcoreBin: o.termcoreBin,
      logger: o.logger,
    });
    for (const side of o.features) {
      const served = side.start(this.env(side.protocol.id));
      this.features.set(side.protocol.id, { protocol: side.protocol, served });
      for (const [op, handler] of Object.entries(served.ops ?? {})) this.ops.set(op, handler);
    }
    const logs = [posix.join(o.dirs.host, 'node.log'), ...[...this.features.values()].flatMap((f) => f.served.logs ?? [])];
    this.logPaths = [...logs, this.hc.internal.logPath];
    const signal = this.stop.signal;
    this.spawn(
      housekeep({
        base: o.dirs.base,
        host: o.dirs.host,
        run: o.dirs.run,
        logger: o.logger,
        signal,
        everyMs: o.housekeepMs,
        extra: [
          async (now) => {
            await this.programs.housekeep(now);
            await Promise.all(this.liveSessions().map((session) => session.packages.housekeep(now)));
          },
          ...[...this.features.values()].flatMap((f) => (f.served.housekeep ? [f.served.housekeep.bind(f.served)] : [])),
        ],
      }),
    );
    // The node's log and the logs of what features
    // start in sessions of their own grow while those run.
    this.spawn(boundLogs({ paths: () => [...logs, ...this.programs.logs()], signal, logger: o.logger, everyMs: o.logCheckMs }));
    this.spawn(serveOpen(this, { signal, everyMs: o.socketWatchMs, peerCred: o.peerCred }));
  }

  private spawn(p: Promise<unknown>): void {
    const q = p.catch((e) => this.logger(`agent: ${(e as Error).message}`)).finally(() => this.running.delete(q));
    this.running.add(q);
  }

  /** Ends what the agent runs, waiting at most DRAIN_MS, then what its
   * features own (Served.close) each waited for at
   * most closeMs: one that hangs is named in the log and left. */
  async close(): Promise<void> {
    this.stop.abort();
    for (const s of this.sessions) s.mux.close();
    await raceTimeout(Promise.allSettled(this.running), DRAIN_MS);
    const open = new Set<string>();
    const ends = [...this.features].map(async ([id, f]) => {
      open.add(id);
      try {
        await f.served.close?.();
      } catch (e) {
        this.logger(`${id}: close: ${(e as Error).message}`);
      } finally {
        open.delete(id);
      }
    });
    open.add('services');
    ends.push(
      this.programs
        .close()
        .catch((error) => this.logger('services: close: ' + String(error)))
        .finally(() => {
          open.delete('services');
        }),
    );
    if (!(await raceTimeout(Promise.all(ends), this.closeMs)))
      this.logger(`close: ${[...open].join(', ')} did not end within ${this.closeMs / 1000} s`);
  }

  async canSuspend(signal: AbortSignal): Promise<boolean> {
    if (this.hc.handedOver || !(await this.programs.canSuspend())) return false;
    for (const { served } of this.features.values()) {
      if (served.canSuspend && !(await served.canSuspend())) return false;
    }
    return (await Promise.all(this.liveSessions().map((s) => s.packages.canSuspend(signal)))).every(Boolean);
  }

  get signal(): AbortSignal {
    return this.stop.signal;
  }

  expand(p: string) {
    return expandPath(this.dirs.home, p);
  }

  /** What the machine sides of features get. */
  env(pluginId?: string): Omit<MachineEnv, 'sessions'> & { sessions(): AgentSession[] } {
    const loadNativeAddon = pluginId
      ? createPluginNativeLoader({ pluginId })
      : <T = Record<string, unknown>>(): T => {
          throw new Error('loadNativeAddon requires a plugin context');
        };
    return {
      instance: this.instance,
      home: this.dirs.home,
      base: this.dirs.base,
      host: this.dirs.host,
      run: this.dirs.run,
      logger: this.logger,
      expand: (p) => this.expand(p),
      environ: () => cleanEnv(),
      hcSocket: this.hc.socket,
      coreKind: (signal) => this.hc.running(signal),
      launchService: (argv, signal) => launchService(argv, this.dirs.home, cleanEnv(), signal),
      sessions: () => this.liveSessions(),
      signal: this.stop.signal,
      loadNativeAddon,
    };
  }

  /** The live sessions, oldest first. */
  liveSessions(): AgentSession[] {
    return [...this.sessions].filter((s) => s.live).sort((a, b) => a.id - b.id);
  }

  /** Serves one hub's session over conn (a raw Duplex wrapped in Yamux, or an
   * already-established StreamMux such as QuicMux) until it ends: the hub's
   * process is client ("" when unknown), and it came through the ssh session
   * sshConn ("" for the local machine). */
  async serve(conn: Duplex | StreamMux, client: string, sshConn: string, programs?: PackageWorkers): Promise<void> {
    const mux: StreamMux = isStreamMux(conn) ? conn : createYamux(conn, false, yamuxConfig);
    const s = new AgentSession(++this.seq, mux, client, sshConn, programs);
    this.sessions.add(s);
    this.onSessionChange?.(this.sessions.size);
    const ended = new AbortController();
    const onStop = () => mux.close();
    this.stop.signal.addEventListener('abort', onStop, { once: true });
    const requests = new Set<Promise<void>>();
    try {
      for (;;) {
        let st: MuxStream;
        try {
          st = await mux.accept();
        } catch {
          break;
        }
        const p = this.handle(s, st, ended.signal).catch((e) => this.logger(`stream: ${(e as Error).message}`));
        requests.add(p);
        void p.finally(() => requests.delete(p));
      }
    } finally {
      // The requests still running fail with their streams; they are waited
      // for, so that what they staged is gone.
      ended.abort();
      mux.close();
      this.stop.signal.removeEventListener('abort', onStop);
      await raceTimeout(Promise.allSettled([...requests, s.packages.close()]), DRAIN_MS);
      this.sessions.delete(s);
      this.onSessionChange?.(this.sessions.size);
    }
  }

  /** Native streams drain at the node. Only tell plugins that their
   * machine resources now belong to another generation. */
  retire(next: NodeInfo): void {
    this.hc.retire();
    this.programs.retire(next);
    for (const [id, f] of this.features) {
      try {
        f.served.handOver?.(next);
      } catch (e) {
        this.logger(`${id}: hand over: ${(e as Error).message}`);
      }
    }
  }

  private ctx(s: AgentSession, signal: AbortSignal, taskTrace?: string, pluginId?: string): ActionContext {
    const { signal: _, ...env } = this.env(pluginId);
    const binding = pluginId ? s.packages.services.get(pluginId) : undefined;
    return {
      ...env,
      loadNativeAddon: binding?.loadNativeAddon ?? env.loadNativeAddon,
      sessions: binding?.sessions ?? env.sessions,
      client: s.client,
      session: s,
      signal,
      taskTrace,
    };
  }

  private async handle(s: AgentSession, stream: MuxStream, ended: AbortSignal): Promise<void> {
    // A hub may reset any stream at any time (an aborted request): its error
    // reaches the handler's own listeners, and never fails the node for want
    // of one, as between a reader's release and the next handler's.
    stream.on('error', () => {});
    const reader = new Reader(stream);
    const conn: Conn = { stream, reader };
    const t = setTimeout(() => stream.destroy(new Error('no header in time')), HEADER_MS);
    let h: Header;
    try {
      h = await readLine<Header>(reader);
    } catch {
      reader.releaseRaw();
      closeStream(stream);
      return;
    } finally {
      clearTimeout(t);
    }
    const selected = s.packages.services.get(h.op === Op.Plugin ? (h.plugin ?? '') : (FEATURE_OPS.get(h.op) ?? ''));
    const signal = AbortSignal.any([ended, this.stop.signal, ...(selected ? [selected.withdraw.signal] : [])]);
    const fail = (e: unknown) => writeLine(stream, { ok: false, error: e instanceof Error ? e.message : String(e) } satisfies Reply);
    let close = true;
    try {
      switch (h.op) {
        case Op.FsArchive:
          await serveArchive(conn, h, (p) => this.expand(p));
          break;
        case Op.DialUnix:
          close = false;
          await this.dialUnix(s, conn, h);
          break;
        case Op.HC:
          await serveHC(conn, h, this.hc, signal);
          break;
        case Op.Privacy: {
          const run = () => privacyStatus(this.dirs.home, this.hc, signal);
          const p = this.privacyOp.then(run, run);
          this.privacyOp = p.catch(() => {});
          await writeLine(stream, { ok: true, privacy: await p } satisfies Reply);
          break;
        }
        case Op.Plugin: {
          close = false;
          const context = (sig: AbortSignal) => this.ctx(s, sig, h.task_trace, h.plugin);
          const services = selected ? s.packages.services : this.features;
          await servePlugin(conn, h, services, context, signal, this.logger, { programs: s.packages, context });
          break;
        }
        case Op.Logs:
          await serveLogs(conn, h, [...this.logPaths, ...[...s.packages.services.values()].flatMap((f) => f.served.logs ?? [])]);
          break;
        default: {
          const op = this.ops.get(h.op) ?? selected?.served.ops?.[h.op];
          if (op) await op(conn, h, this.ctx(s, signal, undefined, selected?.protocol.id));
          else if (FEATURE_OPS.has(h.op)) await writeLine(stream, unknownPlugin(FEATURE_OPS.get(h.op)!));
          else await fail(`unknown op ${JSON.stringify(h.op)}`);
        }
      }
    } catch (e) {
      if (!closedErr(e)) this.logger(`op ${h.op}: ${(e as Error).message}`);
    } finally {
      if (close) {
        reader.releaseRaw();
        closeStream(stream);
      }
    }
  }

  /** dial-unix: pipes a socket below the run directory (a bare name is one
   * in it), counted for the session while it lasts (MachineSession.dialed:
   * VS Code's code-server is kept for the sessions that show it, and its
   * bridge leads to the one that opened it last). */
  private async dialUnix(s: AgentSession, conn: Conn, h: Header): Promise<void> {
    let path = h.path ?? '';
    try {
      if (path !== '' && !path.includes('/')) path = posix.join(this.dirs.run, path);
      path = this.expand(path);
      const rel = posix.relative(this.dirs.run, path);
      if (rel.startsWith('..') || posix.isAbsolute(rel)) throw new Error(`dial-unix: ${path} is outside ${this.dirs.run}`);
    } catch (e) {
      await writeLine(conn.stream, { ok: false, error: (e as Error).message } satisfies Reply).catch(() => {});
      closeStream(conn.stream);
      return;
    }
    const pipe = s.piping(path);
    try {
      await pipeUnix(conn, path, pipe.opened);
    } finally {
      pipe.closed();
    }
  }
}

/** Whether e is a stream that went away. */
export function closedErr(e: unknown): boolean {
  const m = e instanceof Error ? e.message : String(e);
  const code = (e as { code?: string })?.code;
  return (
    code === 'ECONNRESET' ||
    code === 'EPIPE' ||
    code === 'ESTREAMCLOSED' ||
    code === 'ESESSIONSHUTDOWN' ||
    m === 'stream closed' ||
    m.includes('EOF') ||
    m.includes('broken pipe')
  );
}
