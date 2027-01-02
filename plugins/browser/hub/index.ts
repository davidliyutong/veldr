// The browser pane's hub side (docs/features/32-browser-and-ports.md):
// port forwards (forwards.ts) and the ports that listen on a machine.
//
//   - GET    /api/p/browser/forwards: the forwards, the kept ones that
//     could not be made again, the disabled ones, whether this client can
//     use them, and the table revision ({forwards, unrestored, disabled,
//     available, rev}): they listen
//     on the hub host's loopback, which is the client's localhost only when
//     the client is on that host;
//   - POST   /api/m/:id/p/browser/forwards {port, local?, label?, mode?}:
//     makes (or finds) the forward of a port of the machine, a use of it;
//     refused to a client that is not on the hub's host (403
//     forward_local_only) and for the local machine, whose ports need
//     none (400 local_machine); audited as browser.forward with both
//     ports (never raw label);
//   - PUT    /api/m/:id/p/browser/forwards/:port {local?, label?, mode?}:
//     creates or updates a forward (strict local rebind returning 409
//     port_in_use on conflict, mode, sanitized label); audited as
//     browser.forward_set without logging raw label;
//   - DELETE /api/m/:id/p/browser/forwards/:port: ends it, or forgets a
//     kept one that is not made, audited as browser.forward_stop, and
//     broadcasts {t:'forwards', rev, stopped};
//   - POST   /api/m/:id/p/browser/forwards/:port/disable: ends it and
//     keeps it disabled until a PUT or POST enables it, audited as
//     browser.forward_disable, and broadcasts {t:'forwards', rev, stopped};
//   - GET    /api/m/:id/p/browser/connect?host=&port= (WebSocket): a
//     connection to a host the machine reaches, for the desktop's proxy
//     rules (ChannelStream); refused before the upgrade when the machine
//     cannot connect; audited as browser.proxy without the host, which
//     would record what the user visits;
//   - GET    /api/m/:id/p/browser/listening[?probe=1]: the TCP ports the
//     user's programs listen on, on the machine's loopback or every
//     address ({ports}); with probe=1, includes detected protocol cached
//     for 30 s ('unknown' on older nodes without the probe action);
//   - POST   /api/m/:id/p/browser/listening/:port/stop {pid}: ends the
//     program that listens on the port (SIGTERM, the machine's stop
//     action), never the hub itself; audited as browser.listener_stop
//     with the port and the pid.
//
// Manual forwards are kept in the hub's database (saved.ts) and made again
// when the hub starts, the feature is turned on and their machine connects
// (forwards.ts restore, retry), each audited as browser.forward_restore.
//
// A forwarded service is another site than the UI: it gets a port of its
// own, hence an origin of its own, which the hub's Origin guard refuses.
import type { PassThrough, Readable } from 'node:stream';
import { localForwarder } from '../../../backend/plugin-api/loopback.ts';
import { manifest } from '../manifest.gen.ts';
import { declarations } from './declarations.ts';
import { z } from '../../../backend/shared/vendor/zod.ts';
import { CoalesceCache } from '../../../backend/plugin-api/async.ts';
import { PeriodicTask } from '../../../backend/plugin-api/async.ts';
import { defineHubPlugin, type HubPlugin, type Context } from '../../../backend/plugin-api/plugin.ts';
import type { ForwardDialer } from '../../../backend/plugin-api/channels.ts';
import { Fail, offline } from '../../../backend/plugin-api/errors.ts';
import { readBody } from '../../../backend/plugin-api/http.ts';
import type { Ctx } from '../../../backend/plugin-api/http.ts';
import { closeStream } from '../../../backend/plugin-api/machines.ts';
import { ChannelStream, pipeSocket } from '../../../backend/plugin-api/streams.ts';
import { Forwards, type ForwardChangeOptions, type ForwardsOptions } from './forwards.ts';
import { browserProtocol, MAX_PROBE_PORTS, type PortProtocol } from '../protocol.ts';
import { forwardsDBFile, SavedForwards } from './saved.ts';
import { DEFAULT_IDLE } from './settings.ts';

/** Bounds a forward's JSON. */
const MAX_BODY = 4 << 10;

/** Proxied connections at once, of every desktop and machine. */
export const MAX_PROXIED = 512;

/** How long a machine's listening ports are cached on the hub, in ms. */
export const LISTENING_CACHE_TTL_MS = 3_000;
const LISTENING_CACHE_MAX = 128;

/** How long protocol probe results are cached on the hub, in ms. */
export const PROBE_CACHE_TTL_MS = 30_000;
const PROBE_CACHE_MAX = 128;

export interface BrowserOptions extends Pick<
  ForwardsOptions,
  'now' | 'maxForwards' | 'maxConns' | 'useEveryMs' | 'listen' | 'store' | 'retryDelaysMs'
> {
  /** How often idle forwards are looked for (30 s). */
  reapEveryMs?: number;
  /** The hub's own process and its parent, never stopped (tests). */
  own?: number[];
}

export interface BrowserPlugin extends HubPlugin {
  /** The forwards, once the feature is set up. */
  forwards(): Forwards | undefined;
  /** Whether a single-shot idle-reap timer is currently armed (for tests). */
  hasReapTimer(): boolean;
}

const forwardMode = z.enum(['auto', 'manual']);

const createForwardSchema = z
  .object({
    port: z.int().nullish(),
    local: z.int().nullish(),
    label: z.string().nullish(),
    mode: forwardMode.nullish(),
  })
  .nullable();

const stopListenerSchema = z.object({ pid: z.int() });

const setForwardSchema = z
  .object({
    local: z.int().nullish(),
    label: z.string().nullish(),
    mode: forwardMode.nullish(),
  })
  .nullable();

async function parseJson<S extends z.ZodType>(c: Ctx, schema: S): Promise<z.output<S>> {
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(await readBody(c.req.raw, MAX_BODY)).toString('utf8'));
  } catch (e) {
    throw new Fail('bad_request', 400, (e as Error).message);
  }
  const r = schema.safeParse(raw);
  if (!r.success) throw new Fail('bad_request', 400, r.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));
  return r.data;
}

function parsePortParam(raw: string): number {
  if (!/^[+-]?\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new Fail('bad_request', 400, 'port is a number');
  return Number(raw);
}

function changeOptsOf(
  body: {
    local?: number | null;
    label?: string | null;
    mode?: 'auto' | 'manual' | null;
  } | null,
): ForwardChangeOptions {
  const opts: ForwardChangeOptions = {};
  if (!body) return opts;
  if (body.local != null) {
    if (body.local < 1024 || body.local > 65535) throw new Fail('bad_request', 400, 'local port is 1024 to 65535');
    opts.local = body.local;
  }
  if (body.label !== undefined) opts.label = body.label;
  if (body.mode != null) opts.mode = body.mode;
  return opts;
}

const json = (c: Ctx, v: object, status: 200 = 200) => {
  c.header('Cache-Control', 'no-store');
  return c.json(v, status);
};

interface ListedPort {
  port: number;
  process?: string;
  pid?: number;
}

const dial =
  (open: Context['open']): ForwardDialer =>
  async (mc, port, signal) => {
    const { conn } = await open(mc, browserProtocol, 'dial', { port }, { signal });
    let released: Readable | undefined;
    const ensureReadable = (): Readable => (released ??= conn.reader.release());
    return {
      get readable() {
        return ensureReadable();
      },
      writable: conn.stream,
      ...(conn.stream.takeNativeSpliceHandle
        ? {
            takeNativeSplice: async () => {
              // Detach without piping into a PassThrough when `readable` has not
              // been accessed yet (avoids Readable.read() double-delivering chunks
              // into a piped PassThrough while taking the native splice handle).
              const preRead = released ? Buffer.alloc(0) : conn.reader.releaseRaw();
              if (released && released !== conn.stream) {
                conn.stream.unpipe(released as PassThrough);
              }
              const handoff = await conn.stream.takeNativeSpliceHandle!();
              if (!handoff) {
                // Restore cleanly for TS relay fallback.
                if (released && released !== conn.stream) {
                  if (conn.stream.readableEnded) (released as PassThrough).end();
                  else conn.stream.pipe(released as PassThrough);
                } else {
                  if (preRead.length > 0) conn.reader.unread(preRead);
                  ensureReadable();
                }
                return null;
              }
              const prefix: Buffer[] = [];
              if (preRead.length > 0) prefix.push(preRead);
              if (released && released !== conn.stream) {
                for (;;) {
                  const c = released.read() as Buffer | null;
                  if (!c) break;
                  prefix.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
                }
                released.destroy();
              }
              if (handoff.initialReadBytes?.length) prefix.push(handoff.initialReadBytes);
              return {
                owner: handoff.owner,
                handle: handoff.handle,
                ...(prefix.length > 0 ? { initialReadBytes: Buffer.concat(prefix) } : {}),
                abort: handoff.abort,
              };
            },
          }
        : {}),
      close: () => {
        closeStream(conn.stream);
        if (released && released !== conn.stream) released.destroy();
      },
    };
  };

export function browserPlugin(o: BrowserOptions = {}): BrowserPlugin {
  let forwards: Forwards | undefined;
  let hasReapTimerRef = () => false;
  const def = defineHubPlugin(manifest, declarations, (ctx) => {
    const dialForward = dial(ctx.open);
    ctx.forward(dialForward);
    const now = o.now ?? Date.now;
    const idleMsOf = () => {
      const idle = ctx.settings.number('browser.forwardIdle');
      return (Number.isFinite(idle) ? idle : DEFAULT_IDLE) * 60_000;
    };
    // The manual forwards are kept in the hub's database; a hub without a
    // settings file keeps none.
    const store = o.store ?? (ctx.settings.path ? new SavedForwards(forwardsDBFile(ctx.settings.path), ctx.logger) : undefined);
    const fw = new Forwards({
      ...o,
      bindLocal: localForwarder(ctx.activation),
      store,
      // A kept forward is for the ssh machine of its id with the target
      // it had: the local machine's ports need no forward.
      identity: (m) => {
        const mc = ctx.machines.get(m);
        return !mc || mc.local ? undefined : (mc.spec().target ?? '');
      },
      // The host keys its node tells (Info.host_keys), fingerprints only.
      hostKeys: (m) => {
        const keys = ctx.machines.get(m)?.state().info?.host_keys;
        if (!Array.isArray(keys)) return undefined;
        const ok = keys.filter((k): k is string => typeof k === 'string' && /^SHA256:[A-Za-z0-9+/]{43}$/.test(k)).slice(0, 8);
        return ok.length ? ok : undefined;
      },
      onRestored: (f) =>
        ctx.audit.log(null, 'browser.forward_restore', {
          m: f.m,
          port: f.port,
          local: f.local,
        }),
      logger: ctx.logger,
      onChange: (rev, stopped) => {
        ctx.broadcast(stopped?.length ? { t: 'forwards', rev, stopped } : { t: 'forwards', rev });
        reaper.reschedule();
      },
      // A connection of a forward: a stream to the machine's agent, which
      // dials the port on the machine's own loopback.
      dial: async (m, port, signal) => {
        const mc = ctx.machines.get(m);
        if (!mc) throw offline();
        return dialForward(mc, port, signal);
      },
    });
    forwards = fw;

    const reaper = new PeriodicTask({
      nextDelay: () => {
        const idleMs = idleMsOf();
        if (idleMs <= 0) return undefined;
        let earliest = Infinity;
        for (const f of fw.list()) {
          if (f.mode !== 'auto') continue;
          const used = fw.entry(f.m, f.port)?.used;
          if (used !== undefined && used < earliest) earliest = used;
        }
        if (!Number.isFinite(earliest)) return undefined;
        // Forwards.reap expires when `now - used > idleMs` (strict >).
        let delay = Math.max(1, earliest + idleMs - now() + 1);
        if (o.reapEveryMs !== undefined) delay = Math.min(delay, Math.max(1, o.reapEveryMs));
        return delay;
      },
      run: () => {
        fw.reap(idleMsOf());
      },
    });
    hasReapTimerRef = () => reaper.armed;

    ctx.settings.onChange((changes) => {
      if (changes.some((ch) => ch.key === 'browser.forwardIdle')) reaper.reschedule();
    });
    // The kept forwards are made again when the hub starts, and those
    // that could not be are tried once more when their machine connects.
    const status = new Map<string, string>();
    ctx.machines.subscribe({
      state: (st) => {
        const was = status.get(st.id);
        status.set(st.id, st.status);
        if (st.status === 'ready' && was !== 'ready') fw.retry(st.id);
      },
    });
    ctx.start(async (signal) => {
      fw.restore();
      reaper.start();
      await new Promise<void>((r) => (signal.aborted ? r() : signal.addEventListener('abort', () => r(), { once: true })));
      reaper.dispose();
      await fw.close();
    });
    const listeningCache = new CoalesceCache<ListedPort[]>({
      ttlMs: LISTENING_CACHE_TTL_MS,
      maxEntries: LISTENING_CACHE_MAX,
      now: o.now,
    });
    const probeCache = new CoalesceCache<Map<number, PortProtocol>>({
      ttlMs: PROBE_CACHE_TTL_MS,
      maxEntries: PROBE_CACHE_MAX,
      now: o.now,
    });
    // A removed machine's forwards, kept ones and cached ports end.
    ctx.machines.onForget((m) => {
      fw.forget(m);
      listeningCache.invalidate(m, { abort: true });
      probeCache.invalidatePrefix(`${m}\n`, { abort: true });
    });

    ctx.http.api.get('/forwards', (c) =>
      json(c, {
        forwards: fw.list(),
        unrestored: fw.unrestored(),
        disabled: fw.disabled(),
        available: c.var.sameHost,
        rev: fw.rev,
      }),
    );

    ctx.http.machine.post('/forwards', async (c) => {
      const body = await parseJson(c, createForwardSchema);
      const port = body?.port ?? 0;
      c.var.audit.port = port;
      if (!c.var.sameHost)
        throw new Fail(
          'forward_local_only',
          403,
          "forwards listen on the hub's host: only the desktop app of the hub's own host uses them; a paired device forwards through hublink",
        );
      if (c.var.machine.local) throw new Fail('local_machine', 400, "the local machine's ports need no forward");
      if (port < 1 || port > 65535) throw new Fail('bad_request', 400, 'port is 1 to 65535');
      const opts = changeOptsOf(body);
      const f = await fw.ensure(c.var.machine.id, port, opts);
      c.var.audit.local = f.local;
      return json(c, f);
    });

    ctx.http.machine.put('/forwards/:port', async (c) => {
      if (!c.var.sameHost)
        throw new Fail(
          'forward_local_only',
          403,
          "forwards listen on the hub's host: only the desktop app of the hub's own host uses them; a paired device forwards through hublink",
        );
      if (c.var.machine.local) throw new Fail('local_machine', 400, "the local machine's ports need no forward");
      const port = parsePortParam(c.req.param('port'));
      if (port < 1 || port > 65535) throw new Fail('bad_request', 400, 'port is 1 to 65535');
      const body = await parseJson(c, setForwardSchema);
      const opts = changeOptsOf(body);
      if (opts.local !== undefined) c.var.audit.local = opts.local;
      if (opts.mode !== undefined) c.var.audit.mode = opts.mode;
      // Raw label is intentionally omitted from audit records.
      const f = await fw.set(c.var.machine.id, port, opts);
      c.var.audit.local = f.local;
      c.var.audit.mode = f.mode;
      return json(c, f);
    });

    ctx.http.machine.delete('/forwards/:port', (c) => {
      const port = parsePortParam(c.req.param('port'));
      if (!fw.stop(c.var.machine.id, port)) throw new Fail('not_found', 404, 'no such forward');
      return json(c, { ok: true });
    });

    ctx.http.machine.post('/forwards/:port/disable', (c) => {
      const port = parsePortParam(c.req.param('port'));
      if (!fw.disable(c.var.machine.id, port)) throw new Fail('not_found', 404, 'no such forward');
      return json(c, { ok: true });
    });

    let proxied = 0;
    ctx.http.machine.get('/connect', async (c) => {
      const upgrade = c.env.upgrade;
      if (!upgrade) throw new Fail('upgrade_required', 426);
      const port = parsePortParam(c.req.query('port') ?? '');
      const params = browserProtocol.actions.connect.params.safeParse({ host: c.req.query('host'), port });
      if (!params.success) throw new Fail('bad_request', 400, 'host and port are required');
      if (proxied >= MAX_PROXIED) throw new Fail('too_many', 429);
      proxied++;
      const m = c.var.machine;
      const { conn } = await ctx.open(m, browserProtocol, 'connect', params.data, { signal: c.req.raw.signal }).catch((e: unknown) => {
        proxied--;
        throw e;
      });
      // A client gone before the upgrade never opens the channel: its signal
      // ends the machine's stream, which alone counts.
      conn.stream.once('close', () => proxied--);
      ctx.audit.log(c.var.who, 'browser.proxy', { machine: m.id, port });
      return upgrade((ch) => {
        const stream = new ChannelStream({ send: (d) => ch.send(d), close: () => ch.close() });
        stream.on('error', () => {});
        void pipeSocket(stream, conn.reader.release(), conn.stream).then(() => closeStream(conn.stream));
        return { message: (d) => stream.receive(d), close: () => stream.channelClosed() };
      });
    });

    ctx.http.machine.get('/listening', async (c) => {
      const m = c.var.machine;
      const ports = await listeningCache.get(m.id, { signal: c.req.raw.signal }, async (signal) => {
        const r = await ctx.call(m, browserProtocol, 'listening', {}, { signal });
        return r.ports;
      });
      if (c.req.query('probe') !== '1') return json(c, { ports });
      if (ports.length === 0) return json(c, { ports: [] });
      const toProbe = ports.slice(0, MAX_PROBE_PORTS).map((p) => p.port);
      const cacheKey = `${m.id}\n${toProbe.join(',')}`;
      const protocols = await probeCache.get(cacheKey, { signal: c.req.raw.signal }, async (signal) => {
        try {
          const r = await ctx.call(m, browserProtocol, 'probe', { ports: toProbe }, { signal });
          return new Map<number, PortProtocol>(r.results.map((x) => [x.port, x.protocol]));
        } catch (e) {
          // Older nodes without the probe action refuse with bad_params,
          // unsupported, unknown_action or failed; report 'unknown'.
          if (e instanceof Fail && e.code !== 'offline' && e.code !== 'transport') {
            return new Map<number, PortProtocol>();
          }
          throw e;
        }
      });
      return json(c, {
        ports: ports.map((p) => ({
          ...p,
          protocol: protocols.get(p.port) ?? 'unknown',
        })),
      });
    });

    ctx.http.machine.post('/listening/:port/stop', async (c) => {
      const port = parsePortParam(c.req.param('port'));
      c.var.audit.port = port;
      if (port < 1 || port > 65535) throw new Fail('bad_request', 400, 'port is 1 to 65535');
      const body = await parseJson(c, stopListenerSchema);
      c.var.audit.pid = body.pid;
      if (body.pid < 2) throw new Fail('bad_request', 400, 'pid is 2 or more');
      const m = c.var.machine;
      // The hub's own listeners (its forwards, its published address) are
      // among the local machine's ports: never the hub or what runs it.
      if (m.local && (o.own ?? [process.pid, process.ppid]).includes(body.pid))
        throw new Fail('invalid_pid', 400, 'refusing to stop the hub or the program that runs it');
      const r = await ctx.call(m, browserProtocol, 'stop', { port, pid: body.pid }, { signal: c.req.raw.signal });
      listeningCache.invalidate(m.id);
      ctx.broadcast({ t: 'changed', kind: 'listening', port }, m.id);
      return json(c, {
        ok: true,
        pid: r.pid,
        ...(r.process ? { process: r.process } : {}),
      });
    });
  });
  return Object.assign(def, {
    forwards: () => forwards,
    hasReapTimer: () => hasReapTimerRef(),
  });
}
