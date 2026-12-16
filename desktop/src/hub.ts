// The app's hub runs as the Stage 1 compiled Bun executable (`<slug>
// desktop`), which the main process spawns over stdio, restarts when it
// crashes (the windows stay) and stops when the app quits. Nothing listens
// on TCP: the main process hands the hub the requests of the app's windows,
// which it intercepts at the app's origin (protocol.ts), and the channels
// (WebSockets) it brokers between a frame and the hub, over the binary
// stdio multiplex (backend/hosts/desktop/mux.ts) and unified stream bridge
// (backend/shared/proto/hublink/bridge.ts + backend/hosts/desktop/control.ts). The
// client is the desktop app because the main process says so; the verify key
// of the system's prompts goes to the hub in its start message only.
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { statSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import { PassThrough } from 'node:stream';
import type { DesktopRpcEvent, DesktopRpcRequest, DesktopRpcResponse, FromHub, HubStart, ToHub } from '../../backend/hosts/desktop/control';
import { muxParent } from '../../backend/hosts/desktop/mux';
import {
  bridgeRequest,
  channelClient,
  pipePort,
  refuseChannel,
  type ChannelClient,
  type ChannelHead,
  type Port,
  type RequestHead,
} from '../../backend/shared/proto/hublink/bridge';
import { nativeDevFile } from '../../backend/shared/lib/nativefile';
import { withoutForeignRuntimeVars } from '../../backend/shared/lib/bunenv';
import { ENV_PREFIX, SLUG } from '../../backend/shared/lib/brand';
import type { ShellKey } from '@workspace/desktop-contract/shell';
import { APP_HOST, APP_ORIGIN } from './origin';
import type { Platform } from './platform';

export { ENV_PREFIX };

// A failure the launcher explains in the UI language; detail is technical
// (an exit code, the hub's message) and shown as is.
export class DesktopError extends Error {
  constructor(
    readonly key: ShellKey,
    readonly detail = '',
  ) {
    super(detail ? `${key} (${detail})` : key);
  }
}

/** The instance of a run: `desktop`, or in development `dev` or the one
 * <prefix>DESKTOP_DEV names (`1` is `dev`), so that a smoke test can run
 * beside a development instance in use; never `desktop` itself. */
export function hubInstance(dev: boolean, devValue: string | undefined): string {
  if (!dev) return 'desktop';
  if (!devValue || devValue === '1') return 'dev';
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(devValue) || devValue === 'desktop') throw new DesktopError('desktop.badInstance', devValue);
  return devValue;
}

/** The instance of the machines' nodes (their data directory and terminal
 * hub) a hub of instance uses: the app's is the default one, which it
 * shares with every hub of the default instance, as a server's UI;
 * a development instance keeps its own. */
export function nodeInstance(instance: string): string {
  return instance === 'desktop' ? '' : instance;
}

/** A new key for the system's prompts (verify.ts): 32 random bytes as hex,
 * for one launch (the hub's restarts keep it). It goes to the hub in the
 * start message and is kept in the main process: never in a cookie, an
 * environment variable, an argument or a log. */
export function verifyKey(random: (n: number) => Buffer = randomBytes): string {
  return random(32).toString('hex');
}

/** The user's home directory, honoring $HOME (%USERPROFILE% on Windows) when
 * set to an absolute path so isolated instances never inherit the OS account's
 * real home (macOS app.getPath('home') ignores $HOME). */
export function userHome(env: NodeJS.ProcessEnv, fallback: string, platform: Platform): string {
  const h = platform === 'win32' ? env.USERPROFILE : env.HOME;
  if (h && (platform === 'win32' ? win32.isAbsolute(h) : posix.isAbsolute(h))) return h;
  return fallback;
}

export function hubEnv(env: NodeJS.ProcessEnv, home: string, platform: Platform): NodeJS.ProcessEnv {
  // Strip foreign Bun runtime/debugger/config variables (BUN_BE_BUN,
  // BUN_OPTIONS, BUN_INSPECT*, BUN_CONFIG_*) before spawning the compiled Bun
  // hub executable: Bun evaluates them in its native entrypoint before JS
  // main() runs.
  const clean = withoutForeignRuntimeVars(env);
  // The hub takes the user's proxy (HTTPS_PROXY, HTTP_PROXY, NO_PROXY) for
  // its own fetch itself: nothing is added here that the programs it starts
  // would inherit.
  // Windows keeps its Path as it is (its name differs in case, which adding
  // PATH alongside it would duplicate).
  if (platform === 'win32') return clean;
  // Finder and desktop launchers do not load shell rc files. Include common
  // installations without executing the user's login shell or interpolating
  // shell commands.
  const paths = [
    clean.PATH || '',
    posix.join(home, '.local/bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ];
  return { ...clean, PATH: paths.filter(Boolean).join(posix.delimiter) };
}

/** On Linux, Chromium inside Electron leaves internal IPC and debugging
 * sockets open without FD_CLOEXEC; Node's `child_process.spawn` (libuv) does
 * not close inherited fds >= 3. Close them in bash (dash only supports fds
 * 0-9 in `exec N<&-`) before `exec`ing the built-in hub so it never inherits
 * Electron's sockets or TCP debug listeners. */
const LINUX_CLOSE_FDS_SH =
  'for f in /proc/self/fd/*; do fd=${f##*/}; case "$fd" in ""|*[!0-9]*|0|1|2) ;; *) eval "exec ${fd}<&-" 2>/dev/null || : ;; esac; done; exec "$@"';

/** Command and arguments used to spawn the built-in hub process. */
export function hubSpawnSpec(
  command: string,
  args: readonly string[],
  platform: Platform = process.platform as Platform,
  exists: (path: string) => boolean = isExistingFile,
): { command: string; args: string[] } {
  if (platform === 'linux') {
    const bash = ['/bin/bash', '/usr/bin/bash'].find((p) => exists(p));
    if (bash) return { command: bash, args: ['-c', LINUX_CLOSE_FDS_SH, 'bash', command, ...args] };
  }
  return { command, args: [...args] };
}

function isExistingFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export interface ResolveRtcBinOptions {
  /** Environment variables (checked for `${ENV_PREFIX}RTC_BIN`). */
  env?: NodeJS.ProcessEnv;
  /** Path to the hub executable; checks for a sibling `<slug>-rtc[.exe]` beside it. */
  hubBin?: string;
  /** Repository root directory; checks `dist/native/rtc-<os>-<arch>[.exe]` (native/build.sh) in development. */
  repoRoot?: string;
  /** Whether the desktop app is packaged (skips the dev `dist/native` fallback when true). */
  isPackaged?: boolean;
  /** Target architecture (defaults to process.arch). */
  arch?: string;
  /** Target platform (defaults to process.platform). */
  platform?: Platform;
  /** File-existence predicate (injectable for tests). */
  exists?: (path: string) => boolean;
}

/** Resolves the optional Go/Pion WebRTC helper binary (`<slug>-rtc[.exe]`) in priority order:
 * 1. `${ENV_PREFIX}RTC_BIN` environment variable (when non-empty and exists)
 * 2. Bundled sibling `<slug>-rtc[.exe]` next to the hub executable
 * 3. `dist/native/rtc-<os>-<arch>[.exe]` in `repoRoot` (development only)
 * Returns undefined when absent so Hub startup degrades gracefully without WebRTC. */
export function resolveRtcBin(opts: ResolveRtcBinOptions = {}): string | undefined {
  const platform = opts.platform ?? (process.platform as Platform);
  const pathMod = platform === 'win32' ? win32 : posix;
  const ext = platform === 'win32' ? '.exe' : '';
  const binName = `${SLUG}-rtc${ext}`;
  const exists = opts.exists ?? isExistingFile;

  const fromEnv = opts.env?.[`${ENV_PREFIX}RTC_BIN`]?.trim();
  if (fromEnv && exists(fromEnv)) return fromEnv;

  const hubBin = opts.hubBin?.trim();
  if (hubBin) {
    const sibling = pathMod.join(pathMod.dirname(hubBin), binName);
    if (exists(sibling)) return sibling;
  }

  const dev = nativeDevFile('rtc', platform, opts.arch ?? process.arch);
  if (!opts.isPackaged && opts.repoRoot && dev) {
    const devCandidate = pathMod.join(opts.repoRoot, 'dist', 'native', dev);
    if (exists(devCandidate)) return devCandidate;
  }

  return undefined;
}

/** The spawned hub process as the host uses it. */
export interface HubChild {
  readonly pid?: number;
  postMessage(message: ToHub, transfer?: unknown[]): void;
  /** Opens a request stream directly on the child's stdio mux without a MessageChannel hop. */
  openRequest?(head: RequestHead): Port;
  /** Opens a channel stream directly on the child's stdio mux without a MessageChannel hop. */
  openChannel?(head: ChannelHead): Port;
  on(event: 'message', fn: (message: unknown) => void): unknown;
  on(event: 'exit', fn: (code: number) => void): unknown;
  kill(): boolean;
  readonly stderr: NodeJS.ReadableStream | null;
}

/** Wraps a ChildProcess running `<slug> desktop` (stdin/stdout binary mux)
 * as a HubChild, piping transferred MessagePorts onto virtual mux ports. */
export function stdioChild(proc: ChildProcess, portOf: (end: unknown) => Port): HubChild {
  const stderr = new PassThrough();
  proc.stderr?.pipe(stderr, { end: false });
  const exitListeners: Array<(code: number) => void> = [];
  let exited = false;
  let stopping = false;
  let mux: ReturnType<typeof muxParent> | undefined;
  const emitExit = (code: number) => {
    if (exited) return;
    exited = true;
    mux?.close();
    stderr.end();
    for (const fn of exitListeners) fn(code);
  };
  mux = muxParent(proc.stdout!, proc.stdin!, {
    onDisconnect: () => {
      // During an explicit graceful stop, let `proc` finish exiting and emit
      // `close` with its true code (bounded by HubHost.stop's deadline).
      // Otherwise, if the stdio mux closed or broke before `proc` exited,
      // terminate the child and trigger HubHost's recovery immediately.
      if (exited || stopping) return;
      if (proc.exitCode === null && proc.signalCode === null) {
        try {
          proc.kill('SIGKILL');
        } catch {
          // already gone
        }
      }
      emitExit(proc.exitCode ?? 1);
    },
  });
  proc.on('error', (err) => {
    stderr.write(`hub spawn: ${err.message}\n`);
    emitExit(1);
  });
  proc.on('close', (code, signal) => emitExit(code ?? (signal ? -1 : 0)));
  return {
    get pid() {
      return proc.pid;
    },
    stderr,
    openRequest(head: RequestHead): Port {
      return mux!.send({ t: 'request', head }, true)!;
    },
    openChannel(head: ChannelHead): Port {
      return mux!.send({ t: 'channel', head }, true)!;
    },
    postMessage(m: ToHub, transfer: unknown[] = []) {
      if (m.t === 'stop') stopping = true;
      if (m.t === 'request' || m.t === 'channel') {
        const vport = mux!.send(m, true)!;
        if (transfer[0]) pipePort(portOf(transfer[0]), vport);
        else vport.close();
        return;
      }
      mux!.send(m, false);
    },
    on(event: 'message' | 'exit', fn: (arg: never) => void) {
      if (event === 'message') mux.onMessage(fn as (m: FromHub) => void);
      else exitListeners.push(fn as (code: number) => void);
      return undefined;
    },
    kill() {
      return proc.kill('SIGKILL');
    },
  };
}

/** What the host needs to spawn the hub and broker MessagePorts (a test
 * gives worker_threads'). */
export interface HubSpawner {
  fork(): HubChild;
  /** A new MessageChannel: the ends as they are sent, and the bridge's
   * view of one. */
  pair(): [unknown, unknown];
  port(end: unknown): Port;
}

export interface HubHostOptions {
  spawner: HubSpawner;
  start: HubStart;
  /** The hub keeps crashing: it is not started again. */
  lost(error: DesktopError): void;
  /** How long a start may take. */
  startMs?: number;
  /** How many restarts within restartWindowMs before giving up. */
  maxRestarts?: number;
  restartWindowMs?: number;
  /** Writes the hub's log (the app's standard error). */
  log?: (chunk: string) => void;
  now?: () => number;
}

const isFromHub = (m: unknown): m is FromHub => typeof m === 'object' && m !== null && typeof (m as { t?: unknown }).t === 'string';

type BootReason = 'initial' | 'recovery' | 'development';
type Gate = PromiseWithResolvers<void>;
type HubPhase =
  | { kind: 'new' | 'lost' }
  | { kind: 'booting'; child: HubChild; reason: BootReason; gate: Gate; timer: NodeJS.Timeout }
  | { kind: 'serving'; child: HubChild }
  | { kind: 'failed'; reason: BootReason; child?: HubChild }
  | { kind: 'backoff'; timer: NodeJS.Timeout; gate: Gate }
  | { kind: 'replacing'; child: HubChild; gate: Gate; exit: Gate; timer: NodeJS.Timeout }
  | { kind: 'stopping'; child: HubChild; exit: Gate; timer: NodeJS.Timeout }
  | { kind: 'stopped'; done: Promise<void> };

// @state desktop-hub-host | Desktop main process | Child startup, exit, restart or shutdown | Retry runtime crashes within budget | Await child exit before replacement | Desktop lifetime
export class HubHost {
  private phase: HubPhase = { kind: 'new' };
  private restarting?: Promise<void>;
  private crashes: number[] = [];
  private stderr = '';
  private readonly rpcListeners = new Set<(req: DesktopRpcRequest) => void>();

  constructor(private readonly o: HubHostOptions) {}

  /** Subscribes to hub->desktop RPC requests arriving on the stdio control channel. */
  onRpc(fn: (req: DesktopRpcRequest) => void): () => void {
    this.rpcListeners.add(fn);
    return () => {
      this.rpcListeners.delete(fn);
    };
  }

  private send(message: ToHub): boolean {
    const phase = this.phase;
    if (phase.kind !== 'serving' && phase.kind !== 'booting') return false;
    try {
      phase.child.postMessage(message);
      return true;
    } catch {
      return false;
    }
  }

  sendRpcResponse(res: DesktopRpcResponse): boolean {
    return this.send({ t: 'rpc_res', res });
  }

  sendRpcEvent(event: DesktopRpcEvent): boolean {
    return this.send({ t: 'rpc_event', event });
  }

  get pid(): number | undefined {
    return 'child' in this.phase ? this.phase.child?.pid : undefined;
  }

  /** The end of the hub's log, for the failure dialog. */
  get diagnostics(): string {
    return this.stderr;
  }

  async start(): Promise<void> {
    if (this.phase.kind !== 'new') throw new DesktopError('desktop.hubLost');
    const gate = Promise.withResolvers<void>();
    this.launch('initial', gate);
    return gate.promise;
  }

  private launch(reason: BootReason, gate: Gate) {
    let child: HubChild;
    try {
      child = this.o.spawner.fork();
    } catch (error) {
      this.phase = { kind: 'failed', reason };
      gate.reject(error);
      return;
    }
    const fail = (error: unknown) => {
      if (this.phase !== boot) return;
      clearTimeout(boot.timer);
      this.phase = { kind: 'failed', reason, child };
      gate.reject(error);
    };
    const boot = {
      kind: 'booting' as const,
      child,
      reason,
      gate,
      timer: setTimeout(() => {
        fail(new DesktopError('desktop.hubTimeout'));
        child.kill();
      }, this.o.startMs ?? 30_000),
    };
    this.phase = boot;
    child.stderr?.on('data', (data: Buffer | string) => {
      const text = data.toString();
      this.stderr = (this.stderr + text).slice(-16_384);
      this.o.log?.(text);
    });
    child.on('exit', (code) => this.exited(child, code));
    child.on('message', (m) => {
      if (!isFromHub(m)) return;
      if (m.t === 'ready' && this.phase === boot) {
        clearTimeout(boot.timer);
        if (reason === 'development') this.crashes = [];
        this.phase = { kind: 'serving', child };
        gate.resolve();
      } else if (m.t === 'failed') fail(new DesktopError('desktop.hubFailed', m.message));
      else if (m.t === 'rpc' && (this.phase === boot || (this.phase.kind === 'serving' && this.phase.child === child))) {
        for (const fn of [...this.rpcListeners]) {
          try {
            fn(m.req);
          } catch {
            /* Isolate RPC listeners. */
          }
        }
      }
    });
    try {
      child.postMessage({ t: 'start', start: this.o.start });
    } catch (error) {
      fail(error);
      child.kill();
    }
  }

  private exited(child: HubChild, code: number) {
    const phase = this.phase;
    if (!('child' in phase) || phase.child !== child) return;
    if ('timer' in phase) clearTimeout(phase.timer);
    if (phase.kind === 'stopping' || phase.kind === 'replacing') {
      phase.exit.resolve();
      if (phase.kind === 'stopping') this.phase = { kind: 'stopped', done: phase.exit.promise };
      else this.launch('development', phase.gate);
      return;
    }
    if (phase.kind === 'booting') phase.gate.reject(new DesktopError('desktop.hubExited', String(code)));
    if (phase.kind !== 'serving' && phase.reason !== 'recovery') {
      this.phase = { kind: 'failed', reason: phase.reason };
      return;
    }
    const now = (this.o.now ?? Date.now)();
    const window = this.o.restartWindowMs ?? 60_000;
    this.crashes = this.crashes.filter((t) => now - t < window);
    this.crashes.push(now);
    if (this.crashes.length > (this.o.maxRestarts ?? 3)) {
      this.phase = { kind: 'lost' };
      this.o.lost(new DesktopError('desktop.hubLost', String(code)));
      return;
    }
    this.o.log?.(`hub exited (${code}); starting it again\n`);
    const delay = Math.min(100 * 2 ** (this.crashes.length - 1), 2000) * (0.8 + Math.random() * 0.4);
    const gate = Promise.withResolvers<void>();
    gate.promise.catch(() => {});
    this.phase = { kind: 'backoff', gate, timer: setTimeout(() => this.launch('recovery', gate), delay) };
  }

  /** Serialize development reloads. A replacement waits for the old process to release its lock. */
  restart(deadline = 5_000): Promise<void> {
    const next = () => this.replace(deadline);
    const run = (this.restarting?.then(next, next) ?? next()).finally(() => {
      if (this.restarting === run) this.restarting = undefined;
    });
    this.restarting = run;
    return run;
  }

  private replace(deadline: number): Promise<void> {
    const phase = this.phase;
    if (
      phase.kind !== 'serving' &&
      phase.kind !== 'backoff' &&
      !((phase.kind === 'booting' || phase.kind === 'failed') && phase.reason !== 'initial')
    )
      return Promise.resolve();
    const gate = Promise.withResolvers<void>();
    if (phase.kind === 'backoff' || !phase.child) {
      if (phase.kind === 'backoff') {
        clearTimeout(phase.timer);
        phase.gate.resolve();
      }
      this.launch('development', gate);
    } else this.retire(phase.child, deadline, gate);
    return gate.promise;
  }

  private retire(child: HubChild, deadline: number, gate?: Gate) {
    const phase = this.phase;
    if (phase.kind === 'booting') {
      clearTimeout(phase.timer);
      phase.gate.reject(new DesktopError('desktop.hubLost'));
    }
    const exit = Promise.withResolvers<void>();
    const timer = setTimeout(() => child.kill(), deadline);
    this.phase = gate ? { kind: 'replacing', child, gate, exit, timer } : { kind: 'stopping', child, exit, timer };
    try {
      child.postMessage({ t: 'stop' });
    } catch {
      child.kill();
    }
    return exit.promise;
  }

  private async serving(): Promise<HubChild> {
    for (;;) {
      const phase = this.phase;
      if (phase.kind === 'serving') return phase.child;
      if (!('gate' in phase)) throw new DesktopError('desktop.hubLost');
      // A restart may supersede a failed boot while the caller is waiting.
      await phase.gate.promise.catch(() => {});
    }
  }

  /** A request of the app (a window's, intercepted, or the shell's own):
   * the hub's response, or 503 while it cannot be reached. origin is the
   * origin of the page that made it (protocol.ts), undefined for one the
   * browser or the shell started; it is the Origin the hub sees, in place
   * of any the request carries. */
  async request(req: Request, origin?: string): Promise<Response> {
    let child: HubChild;
    try {
      child = await this.serving();
    } catch {
      return Response.json({ error: 'unavailable', message: 'the hub is not running' }, { status: 503 });
    }
    const headers: [string, string][] = [];
    req.headers.forEach((v, k) => {
      if (k !== 'origin') headers.push([k, v]);
    });
    if (origin !== undefined) headers.push(['origin', origin]);
    if (!req.headers.has('host')) headers.push(['host', new URL(req.url).host]);
    const head: RequestHead = { method: req.method, url: req.url, headers, body: req.body !== null };
    if (child.openRequest) {
      let port: Port | undefined;
      try {
        port = child.openRequest(head);
        return await bridgeRequest(port, head, req.body, req.signal, { closeMessage: 'the hub is gone' });
      } catch {
        port?.close();
        return Response.json({ error: 'unavailable', message: 'the hub went away' }, { status: 502 });
      }
    }
    const [ours, theirs] = this.o.spawner.pair();
    const ourPort = this.o.spawner.port(ours);
    try {
      child.postMessage({ t: 'request', head }, [theirs]);
      return await bridgeRequest(ourPort, head, req.body, req.signal, { closeMessage: 'the hub is gone' });
    } catch {
      ourPort.close();
      this.o.spawner.port(theirs).close();
      return Response.json({ error: 'unavailable', message: 'the hub went away' }, { status: 502 });
    }
  }

  /** The shell's own request of the hub at path. */
  fetch(path: string, init?: RequestInit): Promise<Response> {
    return this.request(new Request(new URL(path, APP_ORIGIN), init));
  }

  /** Hands the hub one end of a channel (the other is a frame's): once it
   * serves, or the end is told the channel failed. */
  async connect(head: ChannelHead, end: unknown): Promise<void> {
    let child: HubChild;
    try {
      child = await this.serving();
    } catch {
      refuseChannel(this.o.spawner.port(end), 'the hub is not running');
      return;
    }
    try {
      child.postMessage({ t: 'channel', head }, [end]);
    } catch {
      refuseChannel(this.o.spawner.port(end), 'the hub is not running');
    }
  }

  /** The shell's own channel to the hub at path. */
  channel(path: string, on: Parameters<typeof channelClient>[1]): ChannelClient {
    const [ours, theirs] = this.o.spawner.pair();
    const client = channelClient(this.o.spawner.port(ours), on);
    void this.connect(
      {
        url: new URL(path, APP_ORIGIN).href,
        headers: [
          ['host', APP_HOST],
          ['upgrade', 'websocket'],
          ['connection', 'Upgrade'],
        ],
      },
      theirs,
    );
    return client;
  }

  /** Stops the hub: it ends its machines' sessions (up to 15 s); only
   * this owned process is killed if it has not ended within deadline ms,
   * never the terminal cores. */
  stop(deadline = 20_000): Promise<void> {
    const phase = this.phase;
    if (phase.kind === 'stopped') return phase.done;
    if (phase.kind === 'stopping') return phase.exit.promise;
    if (phase.kind === 'replacing') {
      const { child, exit, timer, gate } = phase;
      this.phase = { kind: 'stopping', child, exit, timer };
      void exit.promise.then(() => gate.reject(new DesktopError('desktop.hubLost')));
      return exit.promise;
    }
    if (phase.kind === 'backoff') {
      clearTimeout(phase.timer);
      phase.gate.resolve();
    }
    if ('child' in phase && phase.child) return this.retire(phase.child, deadline);
    const done = Promise.resolve();
    this.phase = { kind: 'stopped', done };
    return done;
  }
}

/** Why a frame's request for a channel is refused, or its head: the frame
 * of the app's origin asks for a path of it, with WebSocket subprotocols.
 * The main process builds the head from what it knows of the frame (its
 * origin), not from what the page says. */
export function channelHead(frameOrigin: string | undefined, path: unknown, protocols: unknown): ChannelHead | undefined {
  if (frameOrigin !== APP_ORIGIN) return undefined;
  if (typeof path !== 'string' || path.length > 8192 || !path.startsWith('/') || path.startsWith('//')) return undefined;
  let url: URL;
  try {
    url = new URL(path, APP_ORIGIN);
  } catch {
    return undefined;
  }
  if (url.origin !== APP_ORIGIN) return undefined;
  if (
    !Array.isArray(protocols) ||
    protocols.length > 16 ||
    !protocols.every((p) => typeof p === 'string' && /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/.test(p))
  )
    return undefined;
  const headers: [string, string][] = [
    ['host', APP_HOST],
    ['origin', APP_ORIGIN],
    ['upgrade', 'websocket'],
    ['connection', 'Upgrade'],
  ];
  if (protocols.length) headers.push(['sec-websocket-protocol', protocols.join(', ')]);
  return { url: url.href, headers };
}

/** A channel's id as the preload makes it. */
export const isChannelId = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(v);
