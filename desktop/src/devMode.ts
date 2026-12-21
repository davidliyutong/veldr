// Development-only desktop shell support (PLAN D0):
//   - CDP debug port policy: unpackaged dev builds accept
//     --remote-debugging-port on a random port listening strictly on loopback
//     (127.0.0.1) so Playwright connectOverCDP can inspect windows and
//     WebContentsViews; packaged builds reject remote debugging flags.
//   - Source-mode Hub execution: run the Hub from TypeScript source with bun
//     on an isolated dev instance and restart it cleanly when backend source
//     files change while keeping open Electron windows attached.
//   - Vite dev server proxy + dev-mode CSP: the UI's static files (the
//     requests protocol.ts hands the shell's assets) of a window's origin
//     come from a local loopback Vite dev server, whose loopback HTTP/WS HMR
//     connection the page's policy allows (csp.ts devAppCSP).
import { readFileSync, watch as fsWatch, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import { SECURITY_HEADERS } from '../../backend/shared/lib/securityHeaders';
import { devAppCSP } from './csp';
import { ENV_PREFIX } from './hub';
import { badPath, requestPath } from './paths';
import type { ShellAssets } from './uiAssets';

export const LOOPBACK_DEBUG_ADDRESS = '127.0.0.1';

const DEBUG_SWITCHES = ['remote-debugging-port', 'remote-debugging-address', 'remote-debugging-pipe'] as const;

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

const HOP_BY_HOP_REQUEST_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'accept-encoding',
  'origin',
]);

/** Minimal command-line interface matching Electron's app.commandLine. */
export interface CommandLineLike {
  hasSwitch(switchName: string): boolean;
  getSwitchValue(switchName: string): string;
  appendSwitch(switchName: string, value?: string): void;
  removeSwitch?(switchName: string): void;
}

export type DebugPortDecision =
  | { readonly kind: 'disabled' }
  | { readonly kind: 'enabled'; readonly port: string; readonly address: typeof LOOPBACK_DEBUG_ADDRESS }
  | { readonly kind: 'rejected'; readonly reason: string };

interface ParsedFlag {
  present: boolean;
  values: string[];
}

/** Extracts occurrences of --<name>, --<name>=<val>, or --<name> <val> from
 * argv before any `--` terminator (case-insensitive switch name). */
function parseArgvFlag(argv: readonly string[], name: string): ParsedFlag {
  const lower = `--${name.toLowerCase()}`;
  const prefix = `${lower}=`;
  const values: string[] = [];
  let present = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') break;
    const argLower = arg.toLowerCase();
    if (argLower === lower) {
      present = true;
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('-')) {
        values.push(next);
        i++;
      } else {
        values.push('');
      }
    } else if (argLower.startsWith(prefix)) {
      present = true;
      values.push(arg.slice(prefix.length));
    }
  }
  return { present, values };
}

function stripDebugSwitches(commandLine: CommandLineLike): void {
  for (const sw of DEBUG_SWITCHES) commandLine.removeSwitch?.(sw);
}

/** Enforces the remote-debugging-port policy before app.whenReady().
 *
 * Packaged builds always reject --remote-debugging-port (and related remote
 * debugging switches), stripping them so the caller can exit immediately.
 * Unpackaged dev builds accept --remote-debugging-port (bare or =0 selects a
 * random OS-assigned port; explicit 1..65535 is also accepted) and always bind
 * strictly to loopback (127.0.0.1), rejecting any non-loopback address. */
export function enforceDebugPort(opts: { isPackaged: boolean; argv: readonly string[]; commandLine: CommandLineLike }): DebugPortDecision {
  const { isPackaged, argv, commandLine } = opts;
  const portFlag = parseArgvFlag(argv, 'remote-debugging-port');
  const addrFlag = parseArgvFlag(argv, 'remote-debugging-address');
  const pipeFlag = parseArgvFlag(argv, 'remote-debugging-pipe');

  const hasPort = portFlag.present || commandLine.hasSwitch('remote-debugging-port');
  const hasAddr = addrFlag.present || commandLine.hasSwitch('remote-debugging-address');
  const hasPipe = pipeFlag.present || commandLine.hasSwitch('remote-debugging-pipe');

  if (isPackaged) {
    if (hasPort || hasAddr || hasPipe) {
      stripDebugSwitches(commandLine);
      return { kind: 'rejected', reason: 'remote debugging flags are refused in packaged builds' };
    }
    return { kind: 'disabled' };
  }

  // Dev build: refuse any non-loopback remote-debugging-address.
  const addresses: string[] = [...addrFlag.values];
  if (commandLine.hasSwitch('remote-debugging-address')) {
    addresses.push(commandLine.getSwitchValue('remote-debugging-address'));
  }
  for (const rawAddr of addresses) {
    if (rawAddr.trim() !== LOOPBACK_DEBUG_ADDRESS) {
      stripDebugSwitches(commandLine);
      return {
        kind: 'rejected',
        reason: `remote debugging address must be ${LOOPBACK_DEBUG_ADDRESS}, got ${JSON.stringify(rawAddr)}`,
      };
    }
  }

  if (!hasPort) {
    return { kind: 'disabled' };
  }

  const rawPort = (portFlag.present ? portFlag.values.at(-1) : commandLine.getSwitchValue('remote-debugging-port')) ?? '';
  const trimmed = rawPort.trim();
  let port: string;
  if (trimmed === '' || trimmed === '0' || trimmed.toLowerCase() === 'auto') {
    port = '0';
  } else if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    if (!Number.isSafeInteger(n) || n < 0 || n > 65535) {
      stripDebugSwitches(commandLine);
      return { kind: 'rejected', reason: `invalid remote debugging port: ${rawPort}` };
    }
    port = String(n);
  } else {
    stripDebugSwitches(commandLine);
    return { kind: 'rejected', reason: `invalid remote debugging port: ${rawPort}` };
  }

  commandLine.removeSwitch?.('remote-debugging-port');
  commandLine.appendSwitch('remote-debugging-port', port);
  commandLine.removeSwitch?.('remote-debugging-address');
  commandLine.appendSwitch('remote-debugging-address', LOOPBACK_DEBUG_ADDRESS);
  return { kind: 'enabled', port, address: LOOPBACK_DEBUG_ADDRESS };
}

export interface DevToolsEndpoint {
  readonly port: number;
  readonly wsPath: string;
  readonly httpUrl: string;
  readonly wsUrl: string;
}

/** Reads Chromium's <userData>/DevToolsActivePort file to discover the random
 * loopback CDP port assigned when launched with --remote-debugging-port=0. */
export function readDevToolsEndpoint(userDataDir: string): DevToolsEndpoint | undefined {
  let raw: string;
  try {
    raw = readFileSync(join(userDataDir, 'DevToolsActivePort'), 'utf8');
  } catch {
    return undefined;
  }
  const [portLine = '', pathLine = ''] = raw.trim().split(/\r?\n/);
  if (!/^\d+$/.test(portLine)) return undefined;
  const port = Number(portLine);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return undefined;
  const wsPath = pathLine.startsWith('/') ? pathLine : '/devtools/browser';
  return {
    port,
    wsPath,
    httpUrl: `http://${LOOPBACK_DEBUG_ADDRESS}:${port}`,
    wsUrl: `ws://${LOOPBACK_DEBUG_ADDRESS}:${port}${wsPath}`,
  };
}

/** Validates a loopback HTTP(S) origin (e.g. a local Vite dev server) and
 * returns its normalized origin string; throws for non-loopback or malformed
 * URLs so dev proxying can never target external hosts. */
export function parseLoopbackOrigin(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    throw new Error(`invalid loopback origin: ${raw}`);
  }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) {
    throw new Error(`loopback origin must be credential-free http(s): ${raw}`);
  }
  const host = u.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]' && host !== '::1') {
    throw new Error(`origin must be loopback (127.0.0.1, localhost, or ::1): ${raw}`);
  }
  return u.origin;
}

export interface DevModeConfig {
  /** Whether the Hub runs from TypeScript source via bun. */
  readonly sourceHub: boolean;
  /** Executable spawned for the Hub child process. */
  readonly hubCommand: string;
  /** Arguments passed to hubCommand. */
  readonly hubArgs: readonly string[];
  /** Loopback Vite dev server origin when renderer assets are proxied. */
  readonly viteOrigin: string | undefined;
  /** Backend source directory to watch for Hub auto-restart (source mode only). */
  readonly watchBackendDir: string | undefined;
}

/** Resolves development-mode runtime settings. Packaged builds always get
 * standard production settings regardless of environment variables. */
export function resolveDevMode(opts: {
  isPackaged: boolean;
  env: NodeJS.ProcessEnv;
  repoRoot: string;
  defaultHubBin: string;
  envPrefix?: string;
}): DevModeConfig {
  if (opts.isPackaged) {
    return {
      sourceHub: false,
      hubCommand: opts.defaultHubBin,
      hubArgs: ['desktop'],
      viteOrigin: undefined,
      watchBackendDir: undefined,
    };
  }
  const prefix = opts.envPrefix ?? ENV_PREFIX;
  const viteOrigin = parseLoopbackOrigin(opts.env[`${prefix}DEV_VITE_URL`]);
  const rawSource = opts.env[`${prefix}DEV_HUB_SOURCE`]?.trim() ?? '';
  const sourceHub = rawSource !== '' && rawSource !== '0' && rawSource.toLowerCase() !== 'false';
  if (!sourceHub) {
    return {
      sourceHub: false,
      hubCommand: opts.defaultHubBin,
      hubArgs: ['desktop'],
      viteOrigin,
      watchBackendDir: undefined,
    };
  }
  const entry =
    rawSource === '1' || rawSource.toLowerCase() === 'true' ? join(opts.repoRoot, 'backend', 'hosts', 'bun', 'main.ts') : rawSource;
  const bunBin = opts.env[`${prefix}BUN_BIN`]?.trim() || 'bun';
  const rawWatch = opts.env[`${prefix}DEV_WATCH`]?.trim().toLowerCase();
  const watchDisabled = rawWatch === '0' || rawWatch === 'false';
  const watchBackendDir = watchDisabled ? undefined : opts.env[`${prefix}DEV_BACKEND_DIR`]?.trim() || join(opts.repoRoot, 'backend');
  return {
    sourceHub: true,
    hubCommand: bunBin,
    hubArgs: [entry, 'desktop'],
    viteOrigin,
    watchBackendDir,
  };
}

/** The UI's static files from the loopback Vite dev server: what the window
 * asks of its own origin is fetched from Vite (over the network, past the
 * session's handler) and answered with the development policy. */
export function viteAssets(viteOrigin: string): ShellAssets {
  const normalizedVite = parseLoopbackOrigin(viteOrigin);
  if (!normalizedVite) throw new Error('viteAssets requires a loopback Vite origin');
  const csp = devAppCSP(normalizedVite);

  return async (req, at) => {
    if (req.initiatorOrigin !== undefined && req.initiatorOrigin !== at.origin) {
      return Response.json(
        { error: 'origin_not_allowed', message: 'origin not allowed' },
        { status: 403, headers: { 'Cache-Control': 'no-store', ...SECURITY_HEADERS } },
      );
    }
    const destination = requestPath(req);
    if (!destination) return badPath();
    if (destination !== 'navigation' && destination !== 'file') return Response.json({ error: 'not_found' }, { status: 404 });
    const url = new URL(req.url);
    const target = new URL(url.pathname + url.search, normalizedVite);
    const reqHeaders = new Headers();
    req.headers.forEach((v, k) => {
      if (!HOP_BY_HOP_REQUEST_HEADERS.has(k.toLowerCase())) reqHeaders.set(k, v);
    });
    let upstream: Response;
    try {
      upstream = await at.bypass(
        new Request(target.href, { method: req.method, headers: reqHeaders, redirect: 'manual', signal: req.signal }),
      );
    } catch {
      return new Response('Vite dev server unavailable\n', {
        status: 503,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS },
      });
    }
    const outHeaders = new Headers(upstream.headers);
    outHeaders.delete('content-encoding');
    outHeaders.delete('content-length');
    outHeaders.delete('transfer-encoding');
    const loc = outHeaders.get('location');
    if (loc && loc.startsWith(normalizedVite)) {
      outHeaders.set('location', at.origin + loc.slice(normalizedVite.length));
    }
    outHeaders.set('Content-Security-Policy', csp);
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) outHeaders.set(k, v);
    const body = NULL_BODY_STATUSES.has(upstream.status) || req.method === 'HEAD' ? null : upstream.body;
    return new Response(body, { status: upstream.status, statusText: upstream.statusText, headers: outHeaders });
  };
}

/** Whether a path relative to backend/ is a runtime source file whose edits
 * should trigger a dev-mode Hub restart (ignores tests, fixtures, build
 * scripts, node_modules, hidden files and editor temp files). */
export function isBackendSourceFile(relativePath: string): boolean {
  const norm = relativePath.replaceAll('\\', '/').replace(/^\/+/, '');
  if (!norm) return false;
  const parts = norm.split('/');
  for (const part of parts) {
    if (!part || part.startsWith('.') || part === 'node_modules' || part === 'testdata' || part === 'dist') return false;
  }
  if (parts[0] === 'scripts') return false;
  const base = parts[parts.length - 1];
  if (base.endsWith('~') || base.endsWith('.swp') || base.endsWith('.tmp') || base.endsWith('.d.ts')) return false;
  if (/\.test\.[cm]?[jt]sx?$/.test(base) || base === 'testing.ts') return false;
  return /\.(?:[cm]?ts|[cm]?js|json)$/.test(base);
}

export interface WindowRef {
  isDestroyed(): boolean;
}

export interface RestartableHub {
  readonly pid?: number;
  restart(deadline?: number): Promise<void>;
}

export interface DevHubRestarterOptions<W extends WindowRef = WindowRef> {
  hub: RestartableHub;
  /** Returns currently tracked Electron windows (main + detached). */
  getWindows(): readonly W[];
  /** Called after a successful restart with the preserved live windows. */
  onReattached?: (windows: readonly W[], pid: number | undefined) => void;
  /** Called if restarting fails (e.g. TypeScript syntax error); windows stay open. */
  onError?: (error: unknown) => void;
  log?: (line: string) => void;
  debounceMs?: number;
  deadlineMs?: number;
  setTimer?: (fn: () => void, ms: number) => () => void;
}

export interface DevHubRestarter<W extends WindowRef = WindowRef> {
  schedule(reason?: string): void;
  restartNow(reason?: string): Promise<readonly W[]>;
  dispose(): void;
}

/** Coordinates debounced, serialized dev-mode Hub restarts while keeping open
 * Electron window references intact and reattaching listeners cleanly. */
export function createDevHubRestarter<W extends WindowRef = WindowRef>(opts: DevHubRestarterOptions<W>): DevHubRestarter<W> {
  const debounceMs = opts.debounceMs ?? 200;
  const deadlineMs = opts.deadlineMs ?? 5_000;
  const setTimer =
    opts.setTimer ??
    ((fn, ms) => {
      const t = setTimeout(fn, ms);
      return () => clearTimeout(t);
    });

  let disposed = false;
  let cancelDebounce: (() => void) | undefined;
  let inFlight: Promise<readonly W[]> | undefined;
  let queuedTask: Promise<readonly W[]> | undefined;
  let queuedReason: string | undefined;

  const liveWindows = (): readonly W[] => opts.getWindows().filter((w) => !w.isDestroyed());

  const runRestart = async (reason?: string): Promise<readonly W[]> => {
    if (disposed) return liveWindows();
    const label = reason ? ` (${reason})` : '';
    opts.log?.(`[dev] restarting hub${label}...\n`);
    try {
      await opts.hub.restart(deadlineMs);
      if (disposed) return liveWindows();
      const kept = liveWindows();
      opts.onReattached?.(kept, opts.hub.pid);
      opts.log?.(`[dev] hub restarted (pid ${opts.hub.pid ?? '?'}), kept ${kept.length} window(s)\n`);
      return kept;
    } catch (error) {
      if (!disposed) {
        opts.onError?.(error);
        opts.log?.(`[dev] hub restart failed: ${error instanceof Error ? error.message : String(error)}\n`);
      }
      return liveWindows();
    }
  };

  const restartNow = (reason?: string): Promise<readonly W[]> => {
    if (disposed) return Promise.resolve(liveWindows());
    cancelDebounce?.();
    cancelDebounce = undefined;
    if (inFlight) {
      queuedReason = reason;
      if (!queuedTask) {
        const prev = inFlight;
        queuedTask = prev.then(() => {
          queuedTask = undefined;
          if (disposed) return liveWindows();
          const nextReason = queuedReason;
          queuedReason = undefined;
          return restartNow(nextReason);
        });
      }
      return queuedTask;
    }
    const task = runRestart(reason).finally(() => {
      if (inFlight === task) inFlight = undefined;
    });
    inFlight = task;
    return task;
  };

  return {
    schedule(reason?: string) {
      if (disposed) return;
      cancelDebounce?.();
      cancelDebounce = setTimer(() => {
        cancelDebounce = undefined;
        void restartNow(reason);
      }, debounceMs);
    },
    restartNow,
    dispose() {
      disposed = true;
      queuedTask = undefined;
      queuedReason = undefined;
      cancelDebounce?.();
      cancelDebounce = undefined;
    },
  };
}

/** Only the server parts restart the development hub. Vite owns UI edits. */
export function isPluginServerSource(path: string): boolean {
  const rel = path.replaceAll('\\', '/');
  return (
    /^[a-z][a-z0-9]*\/(?:protocol\.ts$|(?:hub|machine|shared)\/)/.test(rel) &&
    (isBackendSourceFile(rel) || (rel.endsWith('.toml') && isBackendSourceFile(rel + '.ts')))
  );
}

export interface WatchFactory {
  (
    dir: string,
    options: { recursive: boolean },
    listener: (event: string, filename: string | Buffer | null) => void,
  ): Pick<FSWatcher, 'close' | 'on'>;
}

/** Watches backendDir recursively for source changes and invokes onChange for
 * runtime backend source files. Returns a cleanup function that stops watching. */
export function watchBackendSources(
  backendDir: string,
  onChange: (relativePath: string) => void,
  opts: { watch?: WatchFactory; log?: (line: string) => void; accepts?: (path: string) => boolean } = {},
): () => void {
  const watchFn: WatchFactory = opts.watch ?? ((dir, o, fn) => fsWatch(dir, o, fn));
  let watcher: Pick<FSWatcher, 'close' | 'on'>;
  try {
    watcher = watchFn(backendDir, { recursive: true }, (_event, filename) => {
      if (!filename) return;
      const rel = typeof filename === 'string' ? filename : filename.toString('utf8');
      if ((opts.accepts ?? isBackendSourceFile)(rel)) onChange(rel.replaceAll('\\', '/'));
    });
    watcher.on('error', (err) => {
      opts.log?.(`[dev] backend watcher error: ${err.message}\n`);
    });
  } catch (err) {
    opts.log?.(`[dev] failed to watch ${backendDir}: ${err instanceof Error ? err.message : String(err)}\n`);
    return () => {};
  }
  let closed = false;
  return () => {
    if (closed) return;
    closed = true;
    try {
      watcher.close();
    } catch {
      // already closed
    }
  };
}
