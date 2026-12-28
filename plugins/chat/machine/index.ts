// The chat feature's machine side (docs/features/37-agent-chats.md): the
// relay between the hub and this machine's chat host (machine/host/), which
// runs coding agents headless and keeps their conversations. Its one action:
//
//   - open {start?}: a connection to the chat host's socket (<run
//     dir>/chat.sock) for the hub. After the reply the stream carries the
//     host's bytes both ways, the host's hello first, until either side
//     closes; one open is one connection to the host.
//
// The host is no child of the agent: when no host serves the socket, the
// agent has the instance's terminal core run one, this build's own
// executable, as a terminal no client shows (MachineEnv.runHidden). It then
// lives as the user's terminals do, while agents, ssh sessions and hubs
// come and go, and ends by itself when it has had nothing to do for a
// while, when the terminal core stops, or when the agent of a newer build
// asks it to make way (never one of an older build: two hubs of different
// builds that reach one machine do not take turns). A host's terminal that
// holds the host's name while nothing serves the socket for longer than a
// host takes to end is stuck: the agent has the terminal core kill it
// (MachineEnv.killHidden) and starts another. Nothing listens on the
// machine for the hub: the hub opens a stream per connection.
import { prepareHolder } from '../../../backend/machine/holder.ts';
import { closeSync, constants, openSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { posix } from 'node:path';
import { detectHostJsRuntimePlatform } from '../../../backend/shared/artifacts/pins/js-runtime.ts';
import { Fail } from '../../../backend/shared/lib/fail.ts';
import { Reader, write } from '../../../backend/shared/lib/streamio.ts';
import { sleep } from '../../../backend/shared/lib/wait.ts';
import { CHAT_HOST_NAME, VERSION, olderVersion } from '../../../backend/shared/proto/agentproto/index.ts';
import * as chat from '../../../backend/shared/proto/chatproto/index.ts';
import { closeStream } from '../../../backend/shared/proto/yamux.ts';
import { ChunkReader, writeLine } from '../../../backend/shared/proto/agentproto/index.ts';
import { defineMachine, type ActionStream } from '../../../backend/machine/feature.ts';
import { tryLock } from '../../../backend/machine/sys/fs.ts';
import { startToken } from '../../../backend/machine/sys/proc.ts';
import { selfCommand } from '../../../backend/machine/self.ts';
import { CLAUDE_SDK, type NpmTarball } from '../shared/claudesdk.ts';
import { GROUPS_DIR, sweepGroups, type SweepTiming } from './groups.ts';
import {
  JsRuntimeStore,
  defaultJsRuntimePin,
  jsRuntimePinKey,
  normalizeJsRuntimePin,
  probeJsRuntime,
  readActiveJsRuntimePin,
  resolveChatHostLaunch,
  sameJsRuntimePin,
  writeActiveJsRuntimePin,
  type JsRuntimeWirePin,
  type ProbedRuntime,
} from './jsruntime.ts';
import { normalizeSdkPin, readActiveSdkPin, sameSdkPin, sdkPinKey, SdkStore, writeActiveSdkPin } from './sdkstore.ts';
import { NOT_RUNNING, chatProtocol } from '../protocol.ts';

/** The codes of an open that made no connection. */
export const OpenCode = {
  /** No chat host serves, and the open was not to start one. */
  NotRunning: NOT_RUNNING,
  /** The instance's terminal core does not run, and the chat host runs as
   * one of its terminals. */
  NoTerminalCore: 'no_terminal_core',
  /** The chat host did not start, or did not serve in time. */
  StartFailed: 'start_failed',
  /** A chat host of another build serves, speaks another protocol than
   * this agent, and does not make way while a chat works or waits; a later
   * open finds this build's host. */
  Upgrading: 'upgrading',
} as const;

/** The times of open, which tests shorten. */
export interface ChatMachineTiming {
  /** How long a host has to serve once the terminal core was asked to run
   * it, and how often its socket is tried. */
  startMs: number;
  pollMs: number;
  /** How long after the terminal core was asked it is asked again, each
   * time twice as long up to askMaxMs: the host's name may still be that of
   * a host that ends, and the terminal core then starts nothing. */
  askAgainMs: number;
  askMaxMs: number;
  /** How long a host takes to end at the most: an old host that makes way
   * is waited for this long, and a name taken this long past startMs while
   * nothing serves is a stuck host's. */
  stopGraceMs: number;
  /** How often an old host's process is looked for. */
  goneMs: number;
  /** How long the socket has to take a connection, and a host to say who
   * it is. */
  dialMs: number;
  helloMs: number;
  /** How long a host has to answer that it ends. */
  shutdownMs: number;
  /** Leave a newly idle agent available for its queued turn. */
  idleGraceMs: number;
}

export const CHAT_MACHINE_TIMING: ChatMachineTiming = {
  startMs: 15_000,
  pollMs: 100,
  askAgainMs: 500,
  askMaxMs: 2000,
  stopGraceMs: chat.STOP_GRACE_MS,
  goneMs: 50,
  dialMs: 1000,
  helloMs: 5000,
  shutdownMs: 10_000,
  idleGraceMs: 1000,
};

/** How long a runtime a host did not serve with is left out. */
const RUNTIME_AVOID_MS = 60 * 60_000;

/** An external runtime with which no host came to serve. */
class RuntimeFailed extends Error {}

/** The longest first line taken from a host. */
const MAX_HELLO = 64 << 10;

/** Timer scheduler used by watchIdle for deferred upgrade retries (tests). */
export interface IdleScheduler {
  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(id: ReturnType<typeof setTimeout> | undefined): void;
}

const DEFAULT_IDLE_SCHEDULER: IdleScheduler = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
};

export interface ChatMachineOptions {
  timing?: Partial<ChatMachineTiming>;
  /** The command that runs this build (selfCommand): the built-in host is
   * its chat-host command. */
  command?: () => string[];
  /** This build's version (VERSION). */
  version?: string;
  /** The Agent SDK's pinned tarball (tests pin their own), and how long the
   * machine's download of it may take. */
  sdkPin?: NpmTarball;
  sdkDownloadMs?: number;
  /** Managed JS runtime pin & hooks for 3-tier standalone chat-host.mjs resolution (tests). */
  runtimePin?: JsRuntimeWirePin | null;
  runtimeDownloadMs?: number;
  stageBundle?: () => Promise<string | null>;
  probeRuntime?: (signal?: AbortSignal) => Promise<ProbedRuntime | null>;
  verifyRuntimeExecutable?: (bin: string, signal?: AbortSignal) => Promise<void>;
  /** The times of the housekeeping's end of the groups a killed host left
   * (tests). */
  groupsTiming?: Partial<SweepTiming>;
  /** Timer scheduler for watchIdle's idle-grace countdown (tests). */
  idleScheduler?: IdleScheduler;
  /** Observer invoked right before a deferred upgrade sends Op.Shutdown (tests). */
  onDeferredShutdown?: () => void;
}

/** A connection to a chat host that said who it is. */
interface HostConn {
  sock: Socket;
  /** What came after the hello (the rest of the socket's stream). */
  reader: Reader;
  /** The host's first line with its newline, as it came. */
  hello: Buffer;
  info: chat.HostInfo;
  token: string | null;
}

/** Connects to the chat host on sock and reads its first line. */
function dial(path: string, t: ChatMachineTiming): Promise<HostConn> {
  return new Promise((resolve, reject) => {
    const sock = connect(path);
    sock.on('error', () => {});
    let done = false;
    const fail = (e: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      reject(e);
    };
    let timer = setTimeout(() => fail(new Error('the socket took no connection in time')), t.dialMs);
    sock.once('error', fail);
    sock.once('connect', () => {
      clearTimeout(timer);
      timer = setTimeout(() => fail(new Error("the chat host's first line did not come in time")), t.helloMs);
      const reader = new Reader(sock);
      reader.line(MAX_HELLO).then(
        (line) => {
          if (done) return;
          let hello: { host?: { proto?: unknown; version?: unknown; pid?: unknown; modes?: unknown } } | null = null;
          try {
            hello = JSON.parse(line);
          } catch {
            hello = null;
          }
          const h = hello?.host;
          if (!h || typeof h.proto !== 'number' || h.proto < 1)
            return fail(new Error(`the chat host's first line is no hello: ${JSON.stringify(line.slice(0, 120))}`));
          const pid = typeof h.pid === 'number' && Number.isSafeInteger(h.pid) && h.pid > 1 && h.pid <= 0x7fffffff ? h.pid : 0;
          const modes = Array.isArray(h.modes) ? chat.MODES.filter((m) => (h.modes as unknown[]).includes(m)) : undefined;
          done = true;
          clearTimeout(timer);
          sock.off('error', fail);
          resolve({
            sock,
            reader,
            hello: Buffer.from(line + '\n', 'utf8'),
            info: { proto: h.proto, version: typeof h.version === 'string' ? h.version : '', pid, ...(modes ? { modes } : {}) },
            token: pid ? startToken(pid) : null,
          });
        },
        (e: Error) => fail(new Error(`the chat host's first line: ${e.message}`)),
      );
    });
  });
}

function upgrading(info: chat.HostInfo): Fail {
  return new Fail(
    OpenCode.Upgrading,
    503,
    `the chat host (version ${info.version}, pid ${info.pid}) speaks protocol ${info.proto}, this agent ${chat.PROTO}, and a chat keeps it running`,
  );
}

/** Ask on the same connection whose hello established the older host's
 * identity. A replacement at the same path must never receive the request. */
async function shutdown(h: HostConn, t: ChatMachineTiming): Promise<'accepted' | 'busy' | 'unconfirmed'> {
  const timer = setTimeout(() => h.sock.destroy(), t.shutdownMs);
  try {
    await write(h.sock, chat.line({ op: chat.Op.Shutdown }));
    const res = JSON.parse((await chat.readLine(h.reader)).toString('utf8')) as chat.Response;
    return res.ok === true && !res.error ? 'accepted' : res.error?.code === chat.Code.Busy ? 'busy' : 'unconfirmed';
  } catch {
    return 'unconfirmed';
  } finally {
    clearTimeout(timer);
    h.sock.destroy();
  }
}

interface DeferredHost {
  info: chat.HostInfo;
  token: string;
  stop: AbortController;
  watching: boolean;
}

function sameHost(h: HostConn, pending: DeferredHost) {
  return (
    h.token === pending.token &&
    h.info.pid === pending.info.pid &&
    h.info.version === pending.info.version &&
    h.info.proto === pending.info.proto
  );
}

// Observe just the host that refused an authorized upgrade. Its initial
// snapshot closes the gap between the refusal and attaching this watch.
// State changes are hints only. Shutdown still checks the live chats.
async function watchIdle(
  path: string,
  pending: DeferredHost,
  t: ChatMachineTiming,
  signal: AbortSignal,
  retry: () => Promise<boolean>,
  scheduler: IdleScheduler = DEFAULT_IDLE_SCHEDULER,
) {
  const h = await dial(path, t);
  let helloTimer: ReturnType<typeof setTimeout> | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const clearIdle = () => {
    if (idleTimer !== undefined) {
      scheduler.clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };
  const close = () => {
    clearTimeout(helloTimer);
    helloTimer = undefined;
    clearIdle();
    h.sock.destroy();
  };
  try {
    if (signal.aborted || !sameHost(h, pending)) return;
    signal.addEventListener('abort', close, { once: true });
    helloTimer = setTimeout(close, t.helloMs);
    await write(h.sock, chat.line({ op: chat.Op.Watch }));
    const reply: chat.Response = JSON.parse((await chat.readLine(h.reader)).toString('utf8'));
    clearTimeout(helloTimer);
    helloTimer = undefined;
    if (!reply.ok || !Array.isArray(reply.states)) return;
    const busy = new Set<string>();
    const update = ({ id, state }: chat.ChatState) => {
      if (!chat.validChatID(id)) throw Error('invalid chat identity');
      if (state === chat.State.Working || state === chat.State.Waiting || state === chat.State.Starting) busy.add(id);
      else busy.delete(id);
      if (busy.size > chat.MAX_CHATS_MAX) throw Error('chat watch capacity');
    };
    // A journal write or agent call can span an entire idle interval
    // without changing the public state. Back off only on an explicit
    // busy reply. A new turn owns the next idle edge.
    const schedule = (delay = t.idleGraceMs) => {
      idleTimer = scheduler.setTimeout(() => {
        idleTimer = undefined;
        void (async () => {
          if (!(await retry())) return close();
          if (signal.aborted || h.sock.destroyed || busy.size || idleTimer !== undefined) return;
          if (delay >= t.startMs) return close();
          schedule(Math.min(t.startMs, Math.max(1, delay * 2)));
        })();
      }, delay);
    };
    for (const state of reply.states) update(state);
    if (!busy.size) schedule();
    while (!signal.aborted) {
      const wasBusy = busy.size > 0;
      update(JSON.parse((await chat.readLine(h.reader)).toString('utf8')));
      if (busy.size) {
        clearIdle();
      } else if (wasBusy) schedule();
    }
  } finally {
    signal.removeEventListener('abort', close);
    close();
  }
}

/** Waits until process pid is no more, for at most ms; whether it is gone.
 * A pid that is not a process of the user's is none of a host's. */
async function gone({ info: { pid }, token }: HostConn, ms: number, t: ChatMachineTiming, signal: AbortSignal): Promise<boolean> {
  if (pid <= 1) return false;
  const deadline = Date.now() + ms;
  for (;;) {
    try {
      const current = token && startToken(pid);
      if (current && current !== token) return true;
      process.kill(pid, 0);
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'ESRCH';
    }
    if (Date.now() >= deadline || signal.aborted) return false;
    await sleep(t.goneMs, signal);
  }
}

/** Copies both ways between the hub's stream (after the reply) and the
 * host's connection, and closes both once either side ends. */
function relay(s: ActionStream, h: HostConn, signal: AbortSignal): Promise<void> {
  const st = s.stream;
  const fromHub = s.reader.release();
  const fromHost = h.reader.release();
  return new Promise((resolve) => {
    let done = false;
    const end = () => {
      if (done) return;
      done = true;
      signal.removeEventListener('abort', end);
      fromHub.unpipe(h.sock);
      fromHost.unpipe(st);
      h.sock.destroy();
      closeStream(st);
      resolve();
    };
    signal.addEventListener('abort', end, { once: true });
    h.sock.on('error', end).on('end', end).on('close', end);
    fromHost.on('error', end).on('end', end);
    fromHub.on('error', end).on('end', end);
    st.on('close', end);
    fromHub.pipe(h.sock, { end: false });
    fromHost.pipe(st, { end: false });
    if (signal.aborted) end();
  });
}

export function chatMachine(o: ChatMachineOptions = {}) {
  const t: ChatMachineTiming = { ...CHAT_MACHINE_TIMING, ...o.timing };
  const version = () => o.version ?? VERSION;
  return defineMachine(chatProtocol, (env) => {
    const path = posix.join(env.run, chat.SOCKET_NAME);
    // Anthropic's Agent SDK in the instance's data directory, which this
    // build's chat host loads for Claude Code's chats.
    const defaultPin = o.sdkPin ?? CLAUDE_SDK;
    const sdk = new SdkStore({ base: env.base, logger: env.logger, pin: defaultPin, downloadMs: o.sdkDownloadMs });
    const sdkStores = new Map<string, SdkStore>();
    const storeForPin = (rawPin: unknown): SdkStore => {
      if (rawPin === undefined) return sdk;
      const pin = normalizeSdkPin(rawPin);
      if (!pin) throw new Fail('bad_request', 400, 'invalid Claude SDK pin');
      if (sameSdkPin(pin, defaultPin)) return sdk;
      const key = sdkPinKey(pin);
      let s = sdkStores.get(key);
      if (!s) {
        s = new SdkStore({ base: env.base, logger: env.logger, pin, downloadMs: o.sdkDownloadMs });
        sdkStores.set(key, s);
      }
      return s;
    };
    const builtinCommand = o.command ?? selfCommand;
    /** Runtimes no host served with, by executable, until when. */
    const failedRuntimes = new Map<string, number>();
    const failedLately = (bin: string) => (failedRuntimes.get(bin) ?? 0) > Date.now();
    /** The host started last is the built-in one for want of a runtime,
     * which the next open that may start a host tells the hub once. */
    let needsRuntime = false;
    const defaultRuntimePin = o.runtimePin !== undefined ? o.runtimePin : defaultJsRuntimePin();
    const hostRuntimePlatform = defaultRuntimePin?.platform ?? detectHostJsRuntimePlatform();
    const defaultRuntimeStore = defaultRuntimePin
      ? new JsRuntimeStore({
          base: env.base,
          logger: env.logger,
          pin: defaultRuntimePin,
          downloadMs: o.runtimeDownloadMs,
          verifyExecutable: o.verifyRuntimeExecutable,
        })
      : null;
    const runtimeStores = new Map<string, JsRuntimeStore>();
    const storeForRuntimePin = (rawPin: unknown): { store: JsRuntimeStore | null; mismatch?: string } => {
      if (rawPin === undefined) return { store: defaultRuntimeStore };
      const pin = normalizeJsRuntimePin(rawPin);
      if (!pin) throw new Fail('bad_request', 400, 'invalid js-runtime pin');
      if (!hostRuntimePlatform || pin.platform !== hostRuntimePlatform) {
        return {
          store: null,
          mismatch: `js-runtime pin platform ${pin.platform} does not match host platform ${hostRuntimePlatform ?? 'unsupported'}`,
        };
      }
      if (defaultRuntimePin && sameJsRuntimePin(pin, defaultRuntimePin) && defaultRuntimeStore) {
        return { store: defaultRuntimeStore };
      }
      const key = jsRuntimePinKey(pin);
      let s = runtimeStores.get(key);
      if (!s) {
        s = new JsRuntimeStore({
          base: env.base,
          logger: env.logger,
          pin,
          downloadMs: o.runtimeDownloadMs,
          verifyExecutable: o.verifyRuntimeExecutable,
        });
        runtimeStores.set(key, s);
      }
      return { store: s };
    };
    // Held while a host is started or replaced: the streams the hub opens
    // at the same time find the host the first of them started, instead
    // of each asking the terminal core for one. One start at a time.
    let connecting: Promise<unknown> = Promise.resolve();
    let deferred: DeferredHost | undefined;

    function cancelDeferred() {
      deferred?.stop.abort();
      deferred = undefined;
    }
    function defer(info: chat.HostInfo, token: string) {
      const pending: DeferredHost = { info, token, stop: new AbortController(), watching: info.proto === chat.PROTO };
      deferred = pending;
      if (info.proto !== chat.PROTO) return;
      const signal = AbortSignal.any([env.signal, pending.stop.signal]);
      void watchIdle(path, pending, t, signal, () => retryDeferred(pending), o.idleScheduler)
        .catch(() => {
          // Older or disconnected hosts may lack a usable watch. Housekeeping
          // can still retry the already authorized replacement.
        })
        .finally(() => {
          pending.watching = false;
        });
    }

    let restarting: Promise<{ version: string; modes?: chat.Mode[] }> | undefined;

    // Node generations overlap as existing sessions drain. Keep the
    // decision, shutdown and replacement under one lock across generations.
    // A competing manual request must not restart the new host a second time.
    async function transition<T>(signal: AbortSignal, wait: boolean, action: () => Promise<T>): Promise<T> {
      signal.throwIfAborted();
      const fd = openSync(posix.join(env.run, 'chat.transition.lock'), constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
      try {
        const until = Date.now() + t.stopGraceMs + 2 * t.startMs + t.helloMs;
        while (!tryLock(fd)) {
          if (!wait || Date.now() >= until) throw new Fail(OpenCode.Upgrading, 503, 'chat host transition in progress');
          await sleep(t.pollMs, signal);
          signal.throwIfAborted();
        }
        return await action();
      } finally {
        closeSync(fd);
      }
    }

    function retryDeferred(pending: DeferredHost) {
      const retry = connecting.then(() =>
        transition(env.signal, false, async () => {
          if (deferred !== pending) return;
          const host = await dial(path, t).catch(() => undefined);
          if (!host) {
            if (startToken(pending.info.pid) !== pending.token) cancelDeferred();
            return;
          }
          if (env.signal.aborted || !sameHost(host, pending) || !olderVersion(host.info.version, version())) {
            host.sock.destroy();
            cancelDeferred();
            return;
          }
          o.onDeferredShutdown?.();
          const result = await shutdown(host, t);
          if (result === 'busy') return true;
          if (result === 'accepted') (await replace(host)).sock.destroy();
          else cancelDeferred();
        }),
      );
      const outcome = retry.catch(() => {
        if (!env.signal.aborted) env.logger('chat: deferred host replacement failed');
      });
      connecting = outcome;
      return outcome.then((busy) => busy === true);
    }

    // Once the host accepts shutdown, recovery belongs to the node.
    async function replace(old: HostConn) {
      cancelDeferred();
      const recovery = AbortSignal.any([env.signal, AbortSignal.timeout(t.stopGraceMs + 2 * t.startMs + t.helloMs)]);
      if (!(await gone(old, t.stopGraceMs, t, recovery))) throw upgrading(old.info);
      const next = await start(recovery, old);
      if (!next.token || (next.info.version !== version() && !olderVersion(version(), next.info.version))) {
        next.sock.destroy();
        throw upgrading(next.info);
      }
      return next;
    }

    /** A connection to the chat host that serves, of any build that speaks
     * this agent's protocol; starts none. */
    async function serving(): Promise<HostConn> {
      let h: HostConn;
      try {
        h = await dial(path, t);
      } catch {
        throw new Fail(OpenCode.NotRunning, 404, 'no chat host serves');
      }
      if (h.info.proto !== chat.PROTO) {
        h.sock.destroy();
        throw upgrading(h.info);
      }
      return h;
    }

    /** A connection to the machine's chat host, which it starts when none
     * serves. A host of an older build than this agent's is asked to make
     * way, which it does when no chat works or waits: once its process is
     * gone, a host of this build takes its place. A host that does not make
     * way, and one of a newer build or of a build whose age is not known (a
     * development build), is used as it is while it speaks this agent's
     * protocol; otherwise upgrading. */
    async function connectHost(signal: AbortSignal): Promise<HostConn> {
      const v = version();
      try {
        const h = await dial(path, t);
        if (h.info.proto === chat.PROTO && (!olderVersion(h.info.version, v) || (deferred?.watching && sameHost(h, deferred)))) return h;
        h.sock.destroy();
      } catch {
        // none serves: one is started
      }
      const turn = connecting.then(() => transition(signal, true, () => connectTurn(signal, v)));
      connecting = turn.catch(() => {});
      return turn;
    }

    async function connectTurn(signal: AbortSignal, v: string): Promise<HostConn> {
      let h: HostConn;
      try {
        h = await dial(path, t);
      } catch {
        return start(signal);
      }
      if (deferred?.watching && sameHost(h, deferred)) return h;
      if (!h.token || !olderVersion(h.info.version, v)) {
        // Never a downgrade, nor a guess.
        if (h.info.proto !== chat.PROTO) {
          h.sock.destroy();
          throw upgrading(h.info);
        }
        return h;
      }
      if (signal.aborted) {
        h.sock.destroy();
        signal.throwIfAborted();
      }
      cancelDeferred();
      const result = await shutdown(h, t);
      if (result === 'accepted') {
        env.logger(`chat: the host of version ${h.info.version} (pid ${h.info.pid}) ends for one of version ${v}`);
        return replace(h);
      }
      if (result === 'busy') defer(h.info, h.token);
      if (h.info.proto !== chat.PROTO) throw upgrading(h.info);
      let again: HostConn;
      try {
        again = await dial(path, t);
      } catch {
        // Losing the socket after a refusal or a lost acknowledgement
        // cannot authorize the stuck-terminal recovery in start().
        throw upgrading(h.info);
      }
      if (again.info.proto !== chat.PROTO) {
        again.sock.destroy();
        throw upgrading(again.info);
      }
      return again;
    }

    /** Has the terminal core run a chat host of this build and returns a
     * connection to it once it serves: once a host says hello that is not
     * the one of pid old, which made way and may still answer while it
     * ends. A name that stays taken past startMs while nothing serves is
     * waited for until a host that ends would have ended (stopGraceMs);
     * then the terminal that holds it is killed (killHidden), and the
     * terminal core asked again. */
    async function start(signal: AbortSignal, old?: HostConn): Promise<HostConn> {
      const launch = await resolveChatHostLaunch({
        base: env.base,
        host: env.host,
        run: env.run,
        home: env.home,
        env: env.environ(),
        logger: env.logger,
        signal,
        builtinCommand,
        stageBundle: o.stageBundle,
        probeRuntime: o.probeRuntime,
        managedPin: o.runtimePin,
        verifyExecutable: o.verifyRuntimeExecutable,
        avoid: failedLately,
      });
      if (launch.tier === 3) {
        needsRuntime = launch.why === 'no_runtime';
        return serveWith(launch.argv, signal, old);
      }
      needsRuntime = false;
      const { kind, version, bin } = launch.runtime;
      env.logger(`chat: starting chat-host.mjs via ${kind} ${version} (${bin})`);
      try {
        const holder = await prepareHolder(env.host);
        return await serveWith([...launch.argv, '--holder-sha256', holder.digest], signal, old, true);
      } catch (e) {
        if (!(e instanceof RuntimeFailed)) throw e;
        failedRuntimes.set(bin, Date.now() + RUNTIME_AVOID_MS);
        env.logger(`chat: no host served with ${kind} ${version} (${bin}): ${e.message}; starting the built-in one`);
      }
      return serveWith([...builtinCommand(), 'chat-host', '--base', env.base, '--run', env.run], signal, old);
    }

    /** Runs argv as the hidden terminal until a host serves (start). With
     * trial, RuntimeFailed once argv twice ended without serving, or startMs
     * passed: what still holds the name then is for the next call. */
    async function serveWith(argv: string[], signal: AbortSignal, old?: HostConn, trial = false): Promise<HostConn> {
      const began = Date.now();
      let deadline = began + t.startMs;
      let ask = Date.now();
      let wait = t.askAgainMs;
      let phase: 'starting' | 'held' | 'killed' = 'starting';
      let ends = 0;
      let asked = false;
      for (;;) {
        signal.throwIfAborted();
        if (Date.now() >= ask) {
          // Once may be a host that took the name's turn and ended.
          if (trial && asked && !(await env.killHidden(CHAT_HOST_NAME, argv, false, signal).catch(() => true)) && ++ends >= 2)
            throw new RuntimeFailed('it ended without serving');
          asked = true;
          try {
            await env.runHidden(CHAT_HOST_NAME, argv, signal);
          } catch (e) {
            if (e instanceof Fail && e.code === OpenCode.NoTerminalCore) throw e;
            throw new Fail(OpenCode.StartFailed, 500, (e as Error).message);
          }
          ask = Date.now() + wait;
          wait = Math.min(2 * wait, t.askMaxMs);
        }
        let last: Error | null = null;
        try {
          const h = await dial(path, t);
          // The host that made way, still ending.
          if (old && h.info.pid === old.info.pid && (!old.token || !h.token || old.token === h.token)) h.sock.destroy();
          else {
            // Another agent (of another build) may have started it.
            if (h.info.proto !== chat.PROTO) {
              h.sock.destroy();
              throw upgrading(h.info);
            }
            return h;
          }
        } catch (e) {
          if (e instanceof Fail) throw e;
          last = e as Error;
        }
        if (Date.now() >= deadline) {
          if (trial) throw new RuntimeFailed(`nothing served within ${Math.round(t.startMs / 1000)} s`);
          let next = 0;
          if (!old && phase === 'starting') {
            try {
              if (await env.killHidden(CHAT_HOST_NAME, argv, false, signal)) {
                phase = 'held';
                next = began + t.startMs + t.stopGraceMs - Date.now();
              }
            } catch {
              // not the host's: nothing to wait for
            }
          } else if (phase === 'held') {
            let ok = false;
            let failed: Error | null = null;
            try {
              ok = await env.killHidden(CHAT_HOST_NAME, argv, true, signal);
            } catch (e) {
              failed = e as Error;
            }
            if (ok)
              env.logger(
                `chat: the host's terminal held its name and served nothing for ${Math.round((Date.now() - began) / 1000)} s: killed`,
              );
            else if (failed) env.logger(`chat: a stuck host's terminal: ${failed.message}`);
            if (ok || !failed) {
              // The name is free: once more.
              phase = 'killed';
              next = t.startMs;
              ask = Date.now();
              wait = t.askAgainMs;
            }
          }
          if (next <= 0) {
            env.logger(`chat: the host does not serve ${path}: ${last?.message ?? 'no answer'}`);
            throw new Fail(OpenCode.StartFailed, 500, `the chat host did not serve within ${Math.round((Date.now() - began) / 1000)} s`);
          }
          deadline = Date.now() + next;
        }
        if (signal.aborted) throw new Fail(OpenCode.StartFailed, 500, 'the agent stops');
        await sleep(t.pollMs, signal);
      }
    }

    async function restart(signal: AbortSignal) {
      signal.throwIfAborted();
      const old = await serving();
      if (!old.token || (old.info.version !== version() && !olderVersion(old.info.version, version()))) {
        old.sock.destroy();
        throw upgrading(old.info);
      }
      if (signal.aborted) {
        old.sock.destroy();
        signal.throwIfAborted();
      }
      const result = await shutdown(old, t);
      if (result === 'busy') throw new Fail(chat.Code.Busy, 409, 'chat: host busy');
      if (result !== 'accepted') throw upgrading(old.info);
      const next = await replace(old);
      try {
        if (next.info.version !== version()) throw upgrading(next.info);
        return { version: next.info.version, modes: next.info.modes };
      } finally {
        next.sock.destroy();
      }
    }

    return {
      actions: {
        restart: async (_p, ctx) => {
          if (!restarting) {
            restarting = connecting
              .then(() => transition(ctx.signal, false, () => restart(ctx.signal)))
              .finally(() => {
                restarting = undefined;
              });
            connecting = restarting.catch(() => {});
          }
          return restarting;
        },
        // Makes sure a chat host serves (with start, else it takes one that
        // serves), answers, and then carries bytes both ways between the
        // stream and a connection to the host until either side ends: the
        // host's first line, which says who it is, comes first, as the host
        // wrote it.
        open: async (p, ctx, s) => {
          const h = p.start === false ? await serving() : await connectHost(ctx.signal);
          try {
            const tell = p.start !== false && needsRuntime;
            if (tell) needsRuntime = false;
            await s.reply({ needsRuntime: tell });
            await write(s.stream, h.hello);
          } catch {
            h.sock.destroy();
            closeStream(s.stream);
            return;
          }
          await relay(s, h, ctx.signal);
        },
        // Whether the Agent SDK is installed; with url, the machine's own
        // download of it, checked as an upload is (fetched when it was).
        sdk: async (p, ctx) => {
          const store = storeForPin(p.pin);
          if (await store.installed()) {
            if (p.pin !== undefined) await writeActiveSdkPin(env.base, store.pin, defaultPin);
            return { installed: true, version: store.pin.version };
          }
          if (!p.url) return { installed: false, version: store.pin.version };
          try {
            const fetched = await store.fetch(p.url, { env: ctx.environ(), signal: ctx.signal });
            if (p.pin !== undefined) await writeActiveSdkPin(env.base, store.pin, defaultPin);
            return fetched
              ? { installed: true, fetched: true, version: store.pin.version }
              : { installed: true, version: store.pin.version };
          } catch (e) {
            if (e instanceof Fail) throw e;
            return { installed: false, version: store.pin.version, error: (e as Error).message };
          }
        },
        // The tarball in chunks after the reply, installed, then a second
        // line. An upload that failed before its end is read on and dropped,
        // so that the hub, which reads that line after its last chunk, gets
        // it.
        sdkUpload: async (p, _ctx, s) => {
          const store = storeForPin(p.pin);
          await s.reply();
          let out: { ok: boolean; error?: string } = { ok: true };
          try {
            await store.receive(new ChunkReader(s.reader));
            if (p.pin !== undefined) await writeActiveSdkPin(env.base, store.pin, defaultPin);
          } catch (e) {
            out = { ok: false, error: (e as Error).message };
            s.reader.release().resume();
          }
          await writeLine(s.stream, out);
        },
        // Checks Tier 1 external runtime (node >= 22.13 / bun >= 1.4) first, then
        // Tier 2 managed js-runtime; installs via url when online and missing.
        runtime: async (p, ctx) => {
          const probed = await (o.probeRuntime
            ? o.probeRuntime(ctx.signal)
            : probeJsRuntime({ env: ctx.environ(), home: env.home, signal: ctx.signal, logger: env.logger, avoid: failedLately }));
          if (probed && !failedLately(probed.bin)) {
            return { ready: true, tier: 1, kind: probed.kind, version: probed.version };
          }
          const resolved = storeForRuntimePin(p.pin);
          if (resolved.mismatch) {
            return {
              ready: false,
              ...(hostRuntimePlatform ? { platform: hostRuntimePlatform } : {}),
              error: resolved.mismatch,
            };
          }
          const store = resolved.store;
          if (!store) {
            return { ready: false, tier: 3, kind: 'builtin', error: 'no managed js-runtime pin for this platform' };
          }
          if (await store.installed()) {
            if (p.pin !== undefined) await writeActiveJsRuntimePin(env.base, store.pin, defaultRuntimePin);
            return { ready: true, tier: 2, kind: 'managed', version: store.pin.version, platform: store.pin.platform };
          }
          if (!p.url) {
            return { ready: false, version: store.pin.version, platform: store.pin.platform };
          }
          try {
            const fetched = await store.fetch(p.url, { env: ctx.environ(), signal: ctx.signal });
            if (p.pin !== undefined) await writeActiveJsRuntimePin(env.base, store.pin, defaultRuntimePin);
            return {
              ready: true,
              tier: 2,
              kind: 'managed',
              version: store.pin.version,
              platform: store.pin.platform,
              ...(fetched ? { fetched: true } : {}),
            };
          } catch (e) {
            if (e instanceof Fail) throw e;
            return { ready: false, version: store.pin.version, platform: store.pin.platform, error: (e as Error).message };
          }
        },
        // Hub-uploaded verified js-runtime archive in chunks (offline transfer).
        runtimeUpload: async (p, ctx, s) => {
          const resolved = storeForRuntimePin(p.pin);
          if (resolved.mismatch) throw new Fail('bad_request', 400, resolved.mismatch);
          const store = resolved.store;
          if (!store) throw new Fail('bad_request', 400, 'no managed js-runtime pin for this platform');
          await s.reply();
          let out: { ok: boolean; error?: string } = { ok: true };
          try {
            await store.receive(new ChunkReader(s.reader), ctx.signal);
            if (p.pin !== undefined) await writeActiveJsRuntimePin(env.base, store.pin, defaultRuntimePin);
          } catch (e) {
            out = { ok: false, error: (e as Error).message };
            s.reader.release().resume();
          }
          await writeLine(s.stream, out);
        },
      },
      // A version of the Agent SDK or managed js-runtime unused for 14 days
      // goes; the agents' groups that a chat host that was killed left go too,
      // while they are provably its own (machine/groups.ts), also when no host
      // starts again.
      housekeep: async (now) => {
        // Only a start-authorized demand can schedule this retry. Passive
        // observers cannot create a host or replace an unrelated process.
        if (deferred) await retryDeferred(deferred);
        const active = await readActiveSdkPin(env.base);
        await sdk.prune(now, active?.version ?? '');
        const activeRuntime = await readActiveJsRuntimePin(env.base);
        if (defaultRuntimeStore) await defaultRuntimeStore.prune(now, activeRuntime?.version ?? '');
        await sweepGroups({ dir: posix.join(env.run, GROUPS_DIR), logger: env.logger, timing: o.groupsTiming });
      },
    };
  });
}
