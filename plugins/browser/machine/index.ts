// The browser pane's machine side (docs/features/32-browser-and-ports.md):
// it connects the hub to a service listening on the machine's own
// loopback interface, the way ssh -L does, and lists what listens there.
// Nothing listens on the machine for it: the hub opens a stream per
// connection.
import { readdir, readFile, stat } from 'node:fs/promises';
import { lookup } from 'node:dns/promises';
import { BlockList, connect, isIPv6, type Socket } from 'node:net';
import { posix } from 'node:path';
import { execa } from '../../../backend/shared/vendor/execa.ts';
import { HOLDER_BIN, SLUG } from '../../../backend/shared/lib/brand.ts';
import { CoalesceCache } from '../../../backend/shared/lib/cache.ts';
import { Fail } from '../../../backend/shared/lib/fail.ts';
import { closeStream } from '../../../backend/shared/proto/yamux.ts';
import { defineMachine } from '../../../backend/machine/feature.ts';
import { pipe } from '../../../backend/machine/pipe.ts';
import { browserProtocol, MAX_PROBE_PORTS } from '../protocol.ts';
import { listening, tidy, type Port } from './listening.ts';
import { probePorts } from './probe.ts';

export interface BrowserMachineOptions {
  /** Bounds connecting to a service of the machine itself (5 s). */
  dialMs?: number;
  /** The addresses of a proxied host (tests). */
  resolve?: (host: string) => Promise<string[]>;
  /** Whether a proxied connection may go to an address (tests). */
  reachable?: (address: string) => boolean;
  /** Bounds looking for the listening ports (10 s). */
  listeningMs?: number;
  /** How long a listening-ports scan is reused on the machine (2 s). */
  listeningCacheMs?: number;
  /** Override listening-ports reader (tests). */
  listPorts?: (signal: AbortSignal) => Promise<Port[]>;
  /** Probe timing and concurrency overrides (tests). */
  probeBannerMs?: number;
  probePortMs?: number;
  probeTotalMs?: number;
  probeConcurrency?: number;
  /** Clock function for the machine-side listening cache (tests). */
  now?: () => number;
  /** Sends SIGTERM to a process (tests). */
  terminate?: (pid: number) => void;
  /** The node's own process and its parent, never stopped (tests). */
  own?: number[];
  /** Override command-line lookup for probe skip checks (tests). */
  readCmdlines?: (pids: number[], signal: AbortSignal) => Promise<Map<number, string>>;
}

const SKIP_PROCESS_NAMES: ReadonlySet<string> = new Set([
  'claude',
  'codex',
  'kimi',
  'gemini',
  'opencode',
  'aider',
  'goose',
  'qwen',
  'agy',
  'antigravity',
  HOLDER_BIN,
  'termcore',
  SLUG,
]);
const SEMVER_BIN_RE = /^\d+\.\d+\.\d+/;
const GENERIC_RUNTIME_RE = /^(?:node|bun|deno|uv|python\d*(?:\.\d+)*)$/;
const SKIP_CMDLINE_TOKENS = ['claude', 'codex', 'mcp', '@modelcontextprotocol', '.claude/'] as const;
const CLAUDE_LOCK_RE = /^(\d+)\.lock$/;
const MAX_LOCK_BYTES = 64 * 1024;

function isSkippedProcessName(name: string): boolean {
  const low = name.trim().toLowerCase();
  if (!low) return false;
  return SKIP_PROCESS_NAMES.has(low) || SEMVER_BIN_RE.test(low);
}

function isGenericRuntime(name: string): boolean {
  return GENERIC_RUNTIME_RE.test(name.trim().toLowerCase());
}

/** Reads command lines for the given pids best-effort: `/proc/<pid>/cmdline`
 * on Linux, one batched `/bin/ps` call on macOS. */
async function readProcessCmdlines(pids: number[], signal: AbortSignal): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  if (pids.length === 0 || signal.aborted) return out;
  if (process.platform === 'linux') {
    await Promise.all(
      pids.map(async (pid) => {
        try {
          const raw = await readFile(`/proc/${pid}/cmdline`);
          const text = raw.toString('utf8').replace(/\0+/g, ' ').trim();
          if (text) out.set(pid, text);
        } catch {
          // exited or unreadable
        }
      }),
    );
    return out;
  }
  if (process.platform === 'darwin') {
    try {
      const r = await execa('/bin/ps', ['-o', 'pid=,command=', '-p', pids.join(',')], {
        env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
        extendEnv: false,
        reject: false,
        timeout: 1000,
        cancelSignal: signal,
        stdin: 'ignore',
      });
      if (typeof r.stdout === 'string') {
        for (const line of r.stdout.split('\n')) {
          const m = /^\s*(\d+)\s+(.*)$/.exec(line);
          if (m) out.set(Number(m[1]), m[2]!.trim());
        }
      }
    } catch {
      // best effort
    }
  }
  return out;
}

/** Collects ports that must not be actively probed (Claude Code IDE/MCP lock
 * files, the node's own pids, known coding-agent/MCP/internal binaries, and
 * generic runtimes whose command line runs Claude/Codex/MCP servers). */
export async function skipProbePorts(
  listed: readonly Port[],
  signal: AbortSignal,
  opts: {
    home: string;
    env?: Record<string, string | undefined>;
    own: readonly number[];
    readCmdlines?: (pids: number[], signal: AbortSignal) => Promise<Map<number, string>>;
  },
): Promise<Set<number>> {
  const skip = new Set<number>();

  // (a) Claude Code IDE lock files (~/.claude/ide/<port>.lock or $CLAUDE_CONFIG_DIR/ide).
  const claudeCfg = opts.env?.CLAUDE_CONFIG_DIR?.trim();
  const ideDir = claudeCfg ? posix.join(claudeCfg, 'ide') : opts.home ? posix.join(opts.home, '.claude', 'ide') : '';
  if (ideDir) {
    try {
      const names = await readdir(ideDir);
      await Promise.all(
        names.map(async (name) => {
          const m = CLAUDE_LOCK_RE.exec(name);
          if (!m) return;
          const lockPort = Number(m[1]);
          if (lockPort > 0 && lockPort <= 65535) skip.add(lockPort);
          try {
            const p = posix.join(ideDir, name);
            const st = await stat(p);
            if (!st.isFile() || st.size > MAX_LOCK_BYTES) return;
            const parsed = JSON.parse(await readFile(p, 'utf8')) as { port?: unknown };
            if (typeof parsed?.port === 'number' && Number.isInteger(parsed.port) && parsed.port > 0 && parsed.port <= 65535) {
              skip.add(parsed.port);
            }
          } catch {
            // malformed or vanished
          }
        }),
      );
    } catch {
      // absent or unreadable
    }
  }

  const ownSet = new Set(opts.own);
  const checkCmdline: Port[] = [];
  for (const entry of listed) {
    if (skip.has(entry.port)) continue;
    // (b) Own node / parent pids.
    if (entry.pid !== undefined && ownSet.has(entry.pid)) {
      skip.add(entry.port);
      continue;
    }
    // (c) Known coding agents / MCP / internal binaries / semver native binaries.
    if (entry.process && isSkippedProcessName(entry.process)) {
      skip.add(entry.port);
      continue;
    }
    // (d) Generic runtimes that may host MCP / coding-agent servers.
    if (entry.pid !== undefined && entry.process && isGenericRuntime(entry.process)) {
      checkCmdline.push(entry);
    }
  }

  if (checkCmdline.length > 0 && !signal.aborted) {
    const pids = [...new Set(checkCmdline.map((e) => e.pid!))];
    const cmdlines = await (opts.readCmdlines ?? readProcessCmdlines)(pids, signal);
    for (const entry of checkCmdline) {
      const cmd = cmdlines.get(entry.pid!)?.toLowerCase();
      if (cmd && SKIP_CMDLINE_TOKENS.some((tok) => cmd.includes(tok))) {
        skip.add(entry.port);
      }
    }
  }

  return skip;
}

const PRIVATE_TO_MACHINE = new BlockList();
PRIVATE_TO_MACHINE.addSubnet('0.0.0.0', 8);
PRIVATE_TO_MACHINE.addSubnet('127.0.0.0', 8);
PRIVATE_TO_MACHINE.addSubnet('169.254.0.0', 16);
PRIVATE_TO_MACHINE.addAddress('::', 'ipv6');
PRIVATE_TO_MACHINE.addAddress('::1', 'ipv6');
PRIVATE_TO_MACHINE.addSubnet('fe80::', 10, 'ipv6');
for (const [net, bits] of [
  ['::ffff:0.0.0.0', 104],
  ['::ffff:127.0.0.0', 104],
  ['::ffff:169.254.0.0', 112],
] as const)
  PRIVATE_TO_MACHINE.addSubnet(net, bits, 'ipv6');

export const proxyReachable = (address: string) => !PRIVATE_TO_MACHINE.check(address, isIPv6(address) ? 'ipv6' : 'ipv4');

const resolveHost = async (host: string) => (await lookup(host, { all: true })).map((a) => a.address);

/** The addresses tried for one proxied connection. */
const MAX_ADDRESSES = 4;

/** Connects to port of host within timeoutMs. */
function dialTCP(host: string, port: number, timeoutMs: number, signal: AbortSignal): Promise<Socket> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const c = connect({ host, port, allowHalfOpen: true });
    const fail = (e: Error) => {
      clearTimeout(t);
      signal.removeEventListener('abort', abort);
      c.destroy();
      reject(e);
    };
    const t = setTimeout(() => fail(new Error(`no answer within ${timeoutMs / 1000} s`)), timeoutMs);
    const abort = () => fail(new Error('the agent stopped'));
    signal.addEventListener('abort', abort, { once: true });
    c.once('error', fail);
    c.once('connect', () => {
      clearTimeout(t);
      signal.removeEventListener('abort', abort);
      c.off('error', fail);
      resolve(c);
    });
  });
}

type ActionStream = Parameters<typeof pipe>[0] & { reply(): Promise<unknown> };

/** Answers, then carries bytes both ways until both sides finish or signal aborts. */
async function carry(s: ActionStream, sock: Socket, signal: AbortSignal): Promise<void> {
  sock.on('error', () => {});
  try {
    await s.reply();
  } catch {
    sock.destroy();
    return;
  }
  const end = () => {
    sock.destroy();
    closeStream(s.stream);
  };
  if (signal.aborted) return end();
  signal.addEventListener('abort', end, { once: true });
  try {
    await pipe(s, sock);
  } finally {
    signal.removeEventListener('abort', end);
  }
}

export function browserMachine(o: BrowserMachineOptions = {}) {
  return defineMachine(browserProtocol, (env) => {
    const listeningCache = new CoalesceCache<Port[]>({
      ttlMs: o.listeningCacheMs ?? 2_000,
      maxEntries: 1,
      now: o.now,
    });
    return {
      actions: {
        // Connects the stream to the port of this machine's loopback, answers,
        // and then carries bytes both ways until both directions finish. Only
        // loopback is dialed: the hub reaches what a program of this machine
        // could, not the machine's network.
        dial: async (p, ctx, s) => {
          if (s.stream.pipeLoopback) return s.stream.pipeLoopback(p.port, ctx.signal);
          let c: Socket | null = null;
          let last: unknown;
          for (const host of ['127.0.0.1', '::1']) {
            try {
              c = await dialTCP(host, p.port, o.dialMs ?? 5000, ctx.signal);
              break;
            } catch (e) {
              ctx.signal.throwIfAborted();
              last = e;
            }
          }
          if (!c) {
            const said = (last as Error).message;
            throw new Fail('refused', 502, `nothing answers on port ${p.port} of the machine: ${said}`, { detail: said });
          }
          await carry(s, c, ctx.signal);
        },
        connect: async (p, ctx, s) => {
          let sock: Socket | undefined;
          let said = 'no address may be reached';
          try {
            const addresses = (await (o.resolve ?? resolveHost)(p.host)).filter(o.reachable ?? proxyReachable);
            for (const address of addresses.slice(0, MAX_ADDRESSES)) {
              try {
                sock = await dialTCP(address, p.port, o.dialMs ?? 4000, ctx.signal);
                break;
              } catch (e) {
                ctx.signal.throwIfAborted();
                said = (e as Error).message;
              }
            }
          } catch (e) {
            ctx.signal.throwIfAborted();
            said = (e as Error).message;
          }
          if (!sock) throw new Fail('refused', 502, 'the machine cannot connect to the host', { detail: said });
          await carry(s, sock, ctx.signal);
        },
        listening: async (_, ctx) => {
          const ports = await listeningCache.get('listening', { signal: ctx.signal, timeoutMs: o.listeningMs ?? 10_000 }, async (signal) =>
            tidy(await (o.listPorts ?? listening)(signal)),
          );
          return { ports };
        },
        // Probes only ports present in the machine's listening list, at most
        // MAX_PROBE_PORTS (64), on loopback only.
        probe: async (p, ctx) => {
          const listed = await listeningCache.get('listening', { signal: ctx.signal, timeoutMs: o.listeningMs ?? 10_000 }, async (signal) =>
            tidy(await (o.listPorts ?? listening)(signal)),
          );
          const skipped = await skipProbePorts(listed, ctx.signal, {
            home: env.home,
            env: env.environ(),
            own: o.own ?? [process.pid, process.ppid],
            readCmdlines: o.readCmdlines,
          });
          const allowed = new Set(listed.map((x) => x.port));
          const requested = p.ports ?? listed.map((x) => x.port);
          const targets: number[] = [];
          const seen = new Set<number>();
          for (const port of requested) {
            if (!allowed.has(port) || skipped.has(port) || seen.has(port)) continue;
            seen.add(port);
            targets.push(port);
            if (targets.length >= MAX_PROBE_PORTS) break;
          }
          const results = await probePorts(targets, {
            signal: ctx.signal,
            bannerMs: o.probeBannerMs,
            perPortMs: o.probePortMs,
            totalMs: o.probeTotalMs,
            concurrency: o.probeConcurrency,
          });
          return { results };
        },
        // Ends the program listening on a port, asked for by the user in the
        // Ports panel: only the process a new look finds on that port, the
        // one the page named, and never the node or what started it.
        stop: async (p, ctx) => {
          listeningCache.invalidate('listening');
          const listed = await listeningCache.get('listening', { signal: ctx.signal, timeoutMs: o.listeningMs ?? 10_000 }, async (signal) =>
            tidy(await (o.listPorts ?? listening)(signal)),
          );
          const found = listed.find((x) => x.port === p.port);
          if (!found?.pid) throw new Fail('not_found', 404, `no program of the user listens on port ${p.port}`);
          if (found.pid !== p.pid) throw new Fail('stale', 409, `another process listens on port ${p.port} now`);
          if ((o.own ?? [process.pid, process.ppid]).includes(found.pid))
            throw new Fail('invalid_pid', 400, 'refusing to stop the node or the program that runs it');
          try {
            (o.terminate ?? ((pid: number) => void process.kill(pid, 'SIGTERM')))(found.pid);
          } catch (e) {
            const code = (e as NodeJS.ErrnoException).code;
            if (code === 'ESRCH') throw new Fail('not_found', 404, `process ${found.pid} is gone`);
            if (code === 'EPERM') throw new Fail('permission_denied', 403, `not allowed to stop process ${found.pid}`);
            const said = (e as Error).message;
            throw new Fail('failed', 500, `stopping process ${found.pid}: ${said}`, { detail: said });
          }
          listeningCache.invalidate('listening');
          return { pid: found.pid, ...(found.process ? { process: found.process } : {}) };
        },
      },
    };
  });
}
