// The AI usage feature's hub side (docs/features/29-ai-usage.md): a
// scheduler (usage.ts) asks the connected machines for the limits of the
// AI subscriptions signed in there, merges the accounts seen on several
// machines, keeps their history, fires the alerts and sends the snapshot to
// the pages ({t: "plugin", plugin: "usage", data}). The routes:
//
//   - GET  /api/p/usage[?watch=1]: the snapshot, with an ETag (304 for a
//     matching If-None-Match); watch=1 (the open panel, every minute)
//     counts the panel open for the adaptive cadence;
//   - GET  /api/p/usage/cost?days=&tz=: the spend of the machines' logs
//     (cost.ts), with an ETag;
//   - POST /api/p/usage/refresh: a poll as soon as the gap since the last
//     allows (202 {queued, at});
//   - POST /api/m/:id/p/usage/agy-read: the same poll, reading Antigravity
//     with agy on that machine once (the user confirmed what agy does to
//     its sign-in), whether usage.antigravityCli is on or not;
//   - PUT  /api/m/:id/p/usage/deepseek-key {key}: writes ("" removes) the
//     machine's DeepSeek key file, never audited or returned;
//   - GET  /api/m/:id/p/usage/session?kind=&session=: what a coding agent's
//     session there used, at the user's prices.
import { declarations } from './declarations.ts';
import { z } from '../../../backend/shared/vendor/zod.ts';
import { byId, validSessionId } from '../../../backend/plugin-api/agents.ts';
import { CoalesceCache } from '../../../backend/plugin-api/async.ts';
import { machineReply } from '../../../backend/plugin-api/http.ts';
import { manifest } from '../manifest.gen.ts';
import { defineHubPlugin } from '../../../backend/plugin-api/plugin.ts';

import { Fail, offline } from '../../../backend/plugin-api/errors.ts';
import { readBody } from '../../../backend/plugin-api/http.ts';
import type { Ctx } from '../../../backend/plugin-api/http.ts';
import { active, observePricing, unpriced, type ActivePricing, type PriceSelection } from '../../pricing/hub/contract.ts';
import { usageProtocol, type UserPrice } from '../protocol.ts';
import { SESSION_PROVIDERS } from '../shared/providers.ts';
import { hubDBFile } from './store.ts';
import { WorkerStore } from './store-worker.ts';
import { Usage, type UsageDeps } from './usage.ts';

/** The session reads a machine serves at once: each holds a stream of its
 * agent and may search its session directories. */
export const MAX_SESSION_READS = 8;

/** How long a session usage read is cached on the hub, in ms. Shorter than
 * the client's SESSION_MIN_GAP (10 s) so normal polling stays fresh while
 * multi-tab reads and rapid terminal switches coalesce and hit cache. */
export const SESSION_CACHE_FRESH = 5_000;
const SESSION_CACHE_MAX = 256;

/** The provider whose prices a kind's sessions are priced with: every
 * coding agent whose logs or databases the spend reads (providers.ts
 * SESSION_PROVIDERS). */
export function sessionProvider(kind: string): string | undefined {
  const p = byId(kind)?.usageProvider;
  return p && SESSION_PROVIDERS.has(p) ? p : undefined;
}

const OPENCODE_SESSION_ID = /^ses_[A-Za-z0-9_-]{4,128}$/;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** Whether s is a valid session identifier for kind's usage lookup: a
 * lower-case UUID, or OpenCode's ses_* identifier for opencode. */
export function validUsageSessionId(kind: string, session: string): boolean {
  if (validSessionId(session)) return true;
  return kind === 'opencode' && OPENCODE_SESSION_ID.test(session);
}

/** Whether s is an absolute POSIX directory path bounded to 4096 bytes. */
export function validSessionCwd(cwd: string): boolean {
  return cwd.startsWith('/') && Buffer.byteLength(cwd) <= 4096 && !cwd.includes('\0') && !LONE_SURROGATE.test(cwd);
}

export interface UsageOptions {
  offline?: boolean;
  /** The scheduler's clock, tick and status pages (tests). */
  now?: () => number;
  tickMs?: number;
  status?: UsageDeps['status'];
}

const keyBody = z.object({ key: z.string() });

export const usagePlugin = (options: UsageOptions = {}) =>
  defineHubPlugin(manifest, declarations, (ctx) => {
    const o = { offline: ctx.host.offline, ...options };
    const machine = (id: string) => {
      const m = ctx.machines.get(id);
      if (!m) throw offline();
      return m;
    };
    type Host = ReturnType<typeof machine>;
    const offered = new Map<Host, { binding: number; session: ReturnType<Host['live']> }>();
    const pricing = observePricing(ctx, ctx.optional(active), o.offline, async () => {
      const current = pricing.active();
      usage.spend.invalidate();
      sessionCache.clear();
      usage.broadcast();
      const retired = [...offered].filter(([, entry]) => !current.enabled || entry.binding !== current.binding);
      await Promise.all(
        retired.map(async ([m, { binding, session }]) => {
          offered.delete(m);
          if (session.retired.aborted || ctx.machines.get(m.id) !== m || m.live() !== session) return;
          await ctx.call(m, usageProtocol, 'pricing', { binding, withdraw: true }, { signal: session.retired }).catch(() => {});
        }),
      );
    });
    const withPricing = async <T>(
      m: ReturnType<typeof machine>,
      selected: PriceSelection | undefined,
      request: AbortSignal,
      run: (signal: AbortSignal, revision?: string) => Promise<T>,
    ): Promise<T> => {
      // A missing revision may need one retry. Never redirect that
      // retry, the price table or the log scan to a new session.
      const peer = m.live();
      const signal = AbortSignal.any([request, peer.retired, ...(selected ? [selected.signal] : [])]);
      const check = () => {
        if (peer.retired.aborted || machine(m.id) !== m || m.live() !== peer) throw offline();
        signal.throwIfAborted();
      };
      const read = async (revision?: string) => {
        check();
        const result = await run(signal, revision);
        check();
        return result;
      };
      try {
        if (!selected) return await read();
        const { version: revision, binding } = selected;
        const offer = (send: boolean) => {
          check();
          offered.set(m, { binding, session: peer });
          return ctx.call(
            m,
            usageProtocol,
            'pricing',
            { binding, revision, providers: send ? selected.snapshot.providers : undefined },
            { signal },
          );
        };
        if (!(await offer(false)).present) await offer(true);
        try {
          return await read(revision);
        } catch (e) {
          if (!(e instanceof Fail) || e.code !== 'pricing_missing') throw e;
          await offer(true);
          return await read(revision);
        }
      } catch (error) {
        if (peer.retired.aborted) throw offline();
        throw error;
      }
    };
    const store = new WorkerStore(hubDBFile(ctx.settings.path), ctx.logger, ctx.host.stateWorkerPool, ctx.signal, ctx.host.worker);
    const usage = new Usage({
      offline: o.offline,
      settings: ctx.settings,
      limits: async (m, p, signal) => (await ctx.call(machine(m), usageProtocol, 'limits', p, { signal })).accounts,
      pricing,
      cost: (id, p, request, selected) => {
        const m = machine(id);
        return withPricing(m, selected, request, (signal, revision) =>
          ctx.call(m, usageProtocol, 'cost', revision ? { ...p, pricingBinding: selected!.binding, pricingRevision: revision } : p, {
            signal,
          }),
        );
      },
      ready: () => {
        const ready = ctx.machines.list().filter((m) => m.ready);
        return [...ready.filter((m) => m.kind === 'local'), ...ready.filter((m) => m.kind !== 'local')].map((m) => m.id);
      },
      known: (m) => ctx.machines.get(m) !== undefined,
      disabled: (m) => ctx.machines.get(m)?.state().status === 'disabled',
      broadcast: (s) => ctx.broadcast(s),
      log: ctx.logger,
      store,
      now: o.now,
      tickMs: o.tickMs,
      status: o.status,
    });
    ctx.machines.subscribe({ state: (st) => usage.onMachine(st), agent: (ev) => usage.onAgent(ev) });
    ctx.start((signal) => usage.run(signal));
    ctx.dispose(() => store.close());
    const sessionCache = new CoalesceCache<unknown>({
      ttlMs: SESSION_CACHE_FRESH,
      maxEntries: SESSION_CACHE_MAX,
      now: o.now,
    });
    ctx.dispose(() => sessionCache.clear({ abort: true }));
    ctx.machines.onForget((m) => {
      for (const host of offered.keys()) if (host.id === m) offered.delete(host);
      const done = usage.forget(m);
      sessionCache.invalidatePrefix(`${m}\0`, { abort: true });
      return done;
    });

    const query = (c: Ctx) => new URL(c.req.url).searchParams;
    /** The answer, or 304 when If-None-Match is its ETag. */
    const tagged = (c: Ctx, body: object, etag: string) => {
      c.header('ETag', etag);
      if (c.req.header('If-None-Match') === etag) return c.body(null, 304);
      return c.json(body);
    };

    ctx.http.api.get('/', async (c) => {
      if (query(c).get('watch') === '1') usage.watch();
      await usage.loadHistory();
      const s = usage.snapshot();
      return tagged(c, s, Usage.etag(s));
    });

    ctx.http.api.get('/cost', async (c) => {
      const q = query(c);
      const n = /^[+-]?\d+$/.test(q.get('days') ?? '') ? Number(q.get('days')) : 0;
      const days = Math.min(n >= 1 ? n : 30, 90);
      let tz = /^[+-]?\d+$/.test(q.get('tz') ?? '') ? Number(q.get('tz')) : 0;
      if (tz < -14 * 60 || tz > 14 * 60) tz = 0;
      const { rep, etag } = await usage.spend.report(days, tz, c.req.raw.signal);
      return tagged(c, rep, etag);
    });

    ctx.http.api.post('/refresh', (c) => c.json({ queued: true, at: Math.floor(usage.refresh() / 1000) }, 202));

    ctx.http.machine.post('/agy-read', (c) => {
      const machine = c.var.machine;
      if (!machine.ready) throw offline();
      const session = machine.live();
      const at = usage.refresh({
        machine: machine.id,
        current: () => ctx.machines.get(machine.id) === machine && machine.ready && machine.connected && machine.live() === session,
      });
      return c.json({ queued: true, at: Math.floor(at / 1000) }, 202);
    });

    ctx.http.machine.get('/deepseek-key', (c) =>
      machineReply(c, async (signal) => {
        try {
          return await ctx.call(c.var.machine, usageProtocol, 'deepseekKeyStatus', {}, { signal });
        } catch (e) {
          // Earlier nodes do not report key status.
          if (e instanceof Fail && e.code === 'bad_params' && /unknown action/.test(e.message)) return { saved: false };
          throw e;
        }
      }),
    );

    ctx.http.machine.put('/deepseek-key', async (c) => {
      const body = await readJSON(c, 4096, keyBody);
      await ctx.call(c.var.machine, usageProtocol, 'setDeepseekKey', { key: body.key }, { signal: c.req.raw.signal });
      if (!o.offline && usage.refresh() > usage.now()) usage.broadcast();
      return c.json({ ok: true });
    });

    const reads = new Map<string, number>();
    const connections = new WeakMap<AbortSignal, number>();
    let connectionId = 0;
    ctx.http.machine.get('/session', async (c) => {
      const q = query(c);
      const kind = q.get('kind') ?? '';
      const session = q.get('session') ?? '';
      const cwd = q.get('cwd') ?? '';
      const pidRaw = q.get('pid') ?? '';
      const provider = sessionProvider(kind);
      let pid: number | undefined;
      if (pidRaw) {
        if (!/^[1-9]\d{0,9}$/.test(pidRaw) || Number(pidRaw) > 0x7fffffff) throw new Fail('bad_request', 400, 'pid: a positive process id');
        pid = Number(pidRaw);
      }
      const hasSession = session !== '';
      const hasCwd = cwd !== '';
      const valid =
        !!provider &&
        ((hasSession && validUsageSessionId(kind, session) && (!hasCwd || validSessionCwd(cwd))) ||
          (!hasSession && hasCwd && validSessionCwd(cwd)));
      if (!valid) throw new Fail('bad_request', 400, 'kind: an agent whose sessions are priced; session or cwd: its session');
      const opts = usage.options();
      if (!opts.providers.includes(provider)) throw new Fail('provider_off', 404);
      const m = c.var.machine;
      const codexHomes = provider === 'codex' && opts.codexHomes.length ? opts.codexHomes : undefined;
      const peer = m.live();
      const connection = connections.get(peer.retired) ?? ++connectionId;
      connections.set(peer.retired, connection);
      const read = async (prices: ActivePricing, callerSignal: AbortSignal) => {
        const cacheKey = `${m.id}\0${JSON.stringify([connection, kind, session, cwd, pid ?? null, codexHomes ?? null, prices.key, prices.enabled ? prices.binding : 0])}`;
        const res = await sessionCache.get(cacheKey, { signal: callerSignal }, async (shared) => {
          if (peer.retired.aborted || m.live() !== peer) throw offline();
          const n = reads.get(m.id) ?? 0;
          if (n >= MAX_SESSION_READS) throw new Fail('busy', 429, "too many reads of the machine's sessions at once");
          reads.set(m.id, n + 1);
          try {
            // Decoded by the protocol's schema: nothing else an agent
            // answered reaches the page.
            const params: {
              kind: string;
              session: string;
              cwd?: string;
              pid?: number;
              codexHomes?: string[];
              prices?: Record<string, UserPrice>;
              pricingDisabled?: boolean;
              pricingScope?: string;
            } = { kind, session };
            if (prices.key !== 'hidden') params.pricingScope = pricing.scope();
            if (hasCwd) params.cwd = cwd;
            if (pid !== undefined) params.pid = pid;
            if (codexHomes) params.codexHomes = codexHomes;
            if (!prices.enabled) {
              params.pricingDisabled = true;
            } else if (prices.own) {
              params.prices = { ...prices.own };
            }
            const selected = prices.enabled ? prices : undefined;
            const result = await withPricing(m, selected, shared, (signal, revision) =>
              ctx.call(
                m,
                usageProtocol,
                'session',
                revision ? { ...params, pricingBinding: selected!.binding, pricingRevision: revision } : params,
                { signal },
              ),
            );
            if (prices.key === 'hidden') {
              const { priceVersion: _, ...rest } = result;
              return { ...rest, priced: false, cost: 0 };
            }
            if (selected && selected.version !== result.priceVersion) return { ...result, priced: false, cost: 0 };
            return result;
          } finally {
            const left = (reads.get(m.id) ?? 1) - 1;
            if (left > 0) reads.set(m.id, left);
            else reads.delete(m.id);
          }
        });
        if (peer.retired.aborted || m.live() !== peer) throw offline();
        if (!usage.options().providers.includes(provider)) throw new Fail('provider_off', 404);
        return res;
      };
      return machineReply(c, async (signal) => {
        const selection = usage.prices();
        try {
          const result = await read(selection, signal);
          if (!selection.enabled || !selection.signal.aborted) return result;
        } catch (error) {
          if (!selection.enabled || !selection.signal.aborted) throw error;
        }
        signal.throwIfAborted();
        return read(unpriced(), signal);
      });
    });
  });

/** A request's JSON body of at most limit bytes read with schema; a body
 * too large, not JSON or not of the schema fails with bad_request. */
async function readJSON<S extends z.ZodType>(c: Ctx, limit: number, schema: S): Promise<z.output<S>> {
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(await readBody(c.req.raw, limit)).toString('utf8'));
  } catch (e) {
    throw new Fail('bad_request', 400, (e as Error).message);
  }
  const r = schema.safeParse(raw);
  if (!r.success) throw new Fail('bad_request', 400, r.error.issues.map((i) => i.message).join('; '));
  return r.data;
}
