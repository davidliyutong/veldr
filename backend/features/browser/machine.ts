// The browser pane's machine side (docs/features/32-browser-and-ports.md):
// it connects the hub to a service listening on the machine's own
// loopback interface, the way ssh -L does, and lists what listens there.
// Nothing listens on the machine for it: the hub opens a stream per
// connection.
import { connect, type Socket } from 'node:net';
import { CoalesceCache } from '#shared/lib/cache.ts';
import { Fail } from '#shared/lib/fail.ts';
import { closeStream } from '#shared/proto/yamux.ts';
import { defineMachine } from '#machine/feature.ts';
import { pipe } from '#machine/pipe.ts';
import { browserProtocol, MAX_PROBE_PORTS } from './protocol.ts';
import { listening, tidy, type Port } from './machine/listening.ts';
import { probePorts } from './machine/probe.ts';

export interface BrowserMachineOptions {
  /** Bounds connecting to a service of the machine itself (5 s). */
  dialMs?: number;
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
}

/** Connects to port of host within timeoutMs. */
function dialTCP(host: string, port: number, timeoutMs: number, signal: AbortSignal): Promise<Socket> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const c = connect({ host, port });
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

export function browserMachine(o: BrowserMachineOptions = {}) {
  return defineMachine(browserProtocol, () => {
    const listeningCache = new CoalesceCache<Port[]>({
      ttlMs: o.listeningCacheMs ?? 2_000,
      maxEntries: 1,
      now: o.now,
    });
    return {
      actions: {
        // Connects the stream to the port of this machine's loopback, answers,
        // and then carries bytes both ways until either side ends. Only
        // loopback is dialed: the hub reaches what a program of this machine
        // could, not the machine's network.
        dial: async (p, ctx, s) => {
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
          const sock = c;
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
          if (ctx.signal.aborted) {
            end();
            return;
          }
          ctx.signal.addEventListener('abort', end, { once: true });
          try {
            await pipe(s, sock);
          } finally {
            ctx.signal.removeEventListener('abort', end);
          }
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
          const allowed = new Set(listed.map((x) => x.port));
          const requested = p.ports ?? listed.map((x) => x.port);
          const targets: number[] = [];
          const seen = new Set<number>();
          for (const port of requested) {
            if (!allowed.has(port) || seen.has(port)) continue;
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
