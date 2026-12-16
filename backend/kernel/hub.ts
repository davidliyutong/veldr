// The hub: the kernel's machinery with the features set up on it. A host
// (hosts/bun, hosts/electron) builds one, hands it each request with what
// it knows of the connection (Peer) and runs it until it stops.
import { Hono, type MiddlewareHandler } from 'hono';
import type { Logger } from '#shared/lib/log.ts';
import { writeLine, type Header, type Reply } from '#shared/proto/agentproto/index.ts';
import { call, open } from './agent.ts';
import type { Audit } from './audit.ts';
import { DiagnosticHub } from './diagnostics/ring.ts';
import { PresenceArbitrator } from './devices/presence.ts';
import type { Store as Settings } from './config/settings/index.ts';
import { enableSetting, routeMeta, type FeatureContext, type FeatureDef, type RouteMeta } from './feature.ts';
import { Fail, featureOff } from './fail.ts';
import { Http, routeMetaOf } from './http/app.ts';
import type { Env, Peer } from './http/env.ts';
import type { ForwardProvider } from './hublink/forward.ts';
import type { Guard } from './http/guard.ts';
import type { Machine } from './machines/machine.ts';
import type { Machines } from './machines/manager.ts';
import { closeStream, type AgentStream } from './machines/transport/session.ts';
import { Pages } from './pages.ts';

export interface HubOptions {
  guard: Guard;
  audit: Audit;
  logger: Logger;
  machines: Machines;
  settings: Settings;
  features: readonly FeatureDef[];
  hubId?: string;
  /** Optional shared bounded diagnostic ring buffer (created if omitted). */
  diagnostics?: DiagnosticHub;
  /** Optional shared human-presence arbitrator (created if omitted). */
  presence?: PresenceArbitrator;
}

export interface Hub {
  readonly http: Http;
  readonly pages: Pages;
  /** The UI-side event channel (/api/ui/ws): UI settings and keybindings
   * only, with no backend feature events. */
  readonly uiPages: Pages;
  readonly presence: PresenceArbitrator;
  readonly machines: Machines;
  /** Bounded diagnostic ring buffer for hub, machine, feature, and audit events. */
  readonly diagnostics: DiagnosticHub;
  /** Features mounted on this hub (for declarative ownership and API snapshot generation). */
  readonly features: readonly FeatureDef[];
  readonly forward?: ForwardProvider;
  /** Answers a request. */
  fetch(req: Request, peer: Peer): Promise<Response>;
  /** Runs the machines and the features' services until signal ends. */
  run(signal: AbortSignal): Promise<void>;
  /** Drops what features keep for a removed machine. */
  forget(machine: string): void;
}

type AgentServe = (m: Machine, conn: AgentStream, h: Header) => void;
type Service = (signal: AbortSignal) => Promise<void>;

/** A toggle starts at most one run. Disable aborts it immediately, and
 * re-enabling queues its replacement behind the previous cleanup. */
function runWhileEnabled(ctx: FeatureContext, run: Service, hub: AbortSignal): Promise<void> {
  if (hub.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let active: AbortController | undefined;
    let finished = Promise.resolve();
    const transition = (on: boolean) => {
      if (!on) {
        const current = active;
        active = undefined;
        current?.abort();
        return;
      }
      const next = new AbortController();
      active = next;
      finished = finished.then(() => {
        if (!next.signal.aborted) return run(next.signal);
      });
    };
    const unsubscribe = ctx.onEnabledChange(transition);
    transition(ctx.enabled());
    hub.addEventListener(
      'abort',
      () => {
        unsubscribe();
        transition(false);
        resolve(finished);
      },
      { once: true },
    );
  });
}

/** The requests a route's path takes: a parameter is one segment, a
 * wildcard anything (Hono's /x/* takes /x too). */
function pathPattern(path: string): RegExp {
  const segs = path.split('/').slice(1);
  const re = segs
    .map((s, i) => {
      if (s === '*') return i === segs.length - 1 ? '(?:/.*)?' : '/[^/]*';
      if (s.startsWith(':')) return '/[^/]+';
      return '/' + s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('');
  return new RegExp(`^${re || '/'}$`);
}

/** Fails when a route of one feature takes requests of another's route:
 * its gate and middleware would run before the other's handler. */
function checkOverlaps(mounts: ReadonlyArray<{ feature: FeatureDef; prefix: string; sub: Hono<Env> }>): void {
  const routes = mounts.flatMap(({ feature, prefix, sub }) =>
    sub.routes
      .filter((r) => !routeMetaOf(r.handler))
      .map((r) => {
        const path = r.path === '/' ? prefix : prefix + r.path;
        return { feature, method: r.method, path, pattern: pathPattern(path), sample: path.replace(/:[^/]+/g, 'x') };
      }),
  );
  for (const x of routes)
    for (const y of routes)
      if (x.feature !== y.feature && (x.method === 'ALL' || y.method === 'ALL' || x.method === y.method) && x.pattern.test(y.sample))
        throw new Error(
          `feature ${x.feature.id}: ${x.method} ${x.path} takes the requests of ${y.method} ${y.path} of feature ${y.feature.id}`,
        );
}

export function createHub(o: HubOptions): Hub {
  const diagnostics = o.diagnostics ?? new DiagnosticHub();
  const audit = diagnostics.wrapAudit(o.audit);
  const http = new Http({
    guard: o.guard,
    audit,
    logger: o.logger,
    machine: (id) => o.machines.get(id),
    diagnostics,
  });
  const presence = o.presence ?? new PresenceArbitrator();
  const pages = new Pages({ logger: o.logger, audit, presence, defaultOwner: 'backend' });
  const uiPages = new Pages({ logger: o.logger, audit, trackActive: false, defaultOwner: 'ui' });
  pages.declareOutbound('plugin', 'backend');
  const services: Service[] = [];
  let forward: ForwardProvider | undefined;
  const enabledCleanups = new Set<() => void>();
  const forgetters: Array<(id: string) => void> = [];
  const streams = new Map<string, { feature: string; enabled: () => boolean; serve: AgentServe }>();
  const mounts: Array<{ feature: FeatureDef; prefix: string; sub: Hono<Env>; pre: MiddlewareHandler<Env>[]; meta?: RouteMeta }> = [];

  const forget = (machine: string) => {
    for (const fn of forgetters) {
      try {
        fn(machine);
      } catch (e) {
        o.logger(`forget ${machine}: ${(e as Error).message}`);
      }
    }
  };
  for (const f of o.features) {
    const key = enableSetting(f);
    const enabled = () => key === undefined || o.settings.bool(key);
    const gate: MiddlewareHandler<Env> = async (_c, next) => {
      if (!enabled()) throw featureOff();
      await next();
    };
    const route = (prefix: string, meta?: RouteMeta): Hono<Env> => {
      const sub = new Hono<Env>();
      const pre: MiddlewareHandler<Env>[] = [];
      if (key !== undefined) pre.push(gate);
      if (prefix.includes(':id')) pre.push(http.machine);
      mounts.push({ feature: f, prefix, sub, pre, meta });
      return sub;
    };
    if (f.wsEvents) {
      for (const ev of f.wsEvents) {
        if (ev.direction === 'out') pages.declareOutbound(ev.type, ev.owner ?? f.owner ?? 'backend');
      }
    }
    const prefix = f.audit ?? f.id;
    const featureLogger = diagnostics.asLogger(`feature:${f.id}`, { source: 'feature', pluginId: f.id }, o.logger);
    const ctx: FeatureContext = {
      id: f.id,
      logger: featureLogger,
      hubId: o.hubId,
      machines: o.machines,
      settings: o.settings,
      pages,
      presence,
      audit,
      enabled,
      api: route(`/api/p/${f.id}`),
      machineApi: route(`/api/m/:id/p/${f.id}`),
      route,
      meta: routeMeta,
      machine: http.machine,
      mutating: (event) => http.mutating({ prefix, name: event }, key === undefined ? {} : { plugin: f.id }),
      forget: (machine) => forget(machine),
      broadcast: (data, machine = '') => {
        if (enabled()) pages.broadcast({ t: 'plugin', plugin: f.id, m: machine, data });
      },
      call: (m, proto, action, params, opts) => call(m, proto, action, params, opts),
      open: (m, proto, action, params, opts) => open(m, proto, action, params, opts),
      agentStream: (op, serve) => {
        if (streams.has(op)) throw new Error(`agent op ${op} is served by ${streams.get(op)!.feature} already`);
        streams.set(op, { feature: f.id, enabled, serve });
      },
      onEnabledChange: (fn) => {
        if (key === undefined) return () => {};
        let cur = enabled();
        let unsubscribed = false;
        const offSettings = o.settings.onChange(() => {
          if (unsubscribed) return;
          const next = enabled();
          if (next === cur) return;
          cur = next;
          try {
            fn(next);
          } catch (e) {
            o.logger(`${f.id}: onEnabledChange: ${(e as Error).message}`);
          }
        });
        const off = () => {
          if (unsubscribed) return;
          unsubscribed = true;
          enabledCleanups.delete(off);
          offSettings();
        };
        enabledCleanups.add(off);
        return off;
      },
      service: (name, fn, opts) => {
        const run: Service = async (signal) => {
          if (opts?.whileEnabled && signal.aborted) return;
          try {
            await fn(signal);
          } catch (e) {
            o.logger(`${f.id}: ${name}: ${(e as Error).message}`);
          }
        };
        services.push(opts?.whileEnabled && key !== undefined ? (signal) => runWhileEnabled(ctx, run, signal) : run);
      },
      onForget: (fn) => forgetters.push(fn),
    };
    if (f.dialForward) {
      if (forward) throw new Error(`forward streams are served by ${forward.owner} already`);
      forward = { owner: f.id, dial: f.dialForward, enabled, onEnabledChange: ctx.onEnabledChange };
    }
    f.setup(ctx);
  }
  // Each route of a feature is registered on its own, its gate and machine
  // first: prefixes are shared (/api, /api/m/:id), so middleware of one
  // feature must not reach the routes of another, as a mounted app's would.
  // A route that would (a use() or all('/*') under a shared prefix, or the
  // same route twice) is refused here.
  checkOverlaps(mounts);
  for (const { feature, prefix, sub, pre, meta: mountMeta } of mounts) {
    const seen = new Set<string>();
    const baseMeta: RouteMeta = {
      owner: feature.owner ?? 'backend',
      ...(feature.operation ? { operation: feature.operation } : {}),
      ...mountMeta,
    };
    for (const r of sub.routes) {
      const path = r.path === '/' ? prefix : prefix + r.path;
      const key = `${r.method} ${path}`;
      const rmeta = routeMetaOf(r.handler);
      if (rmeta) {
        http.recordRouteMeta(r.method, path, rmeta);
        continue;
      }
      if (!seen.has(key)) {
        seen.add(key);
        http.recordRouteBase(r.method, path, baseMeta, feature.id);
        const handlers = [...pre, r.handler];
        if (r.method === 'ALL') http.app.all(path, ...(handlers as [MiddlewareHandler<Env>]));
        else http.app.on(r.method, path, ...(handlers as [MiddlewareHandler<Env>]));
      } else {
        if (r.method === 'ALL') http.app.all(path, r.handler as MiddlewareHandler<Env>);
        else http.app.on(r.method, path, r.handler as MiddlewareHandler<Env>);
      }
    }
  }

  // The pages' event channel (pages.ts).
  http.app.get('/ws', routeMeta({ owner: 'backend', kind: 'ws', operation: 'hub' }), (c) => {
    if (!c.env.upgrade) throw new Fail('upgrade_required', 426);
    return c.env.upgrade(
      (ch) =>
        pages.connect(ch, {
          client: c.var.client,
          who: c.var.who,
          deviceClass: c.var.deviceClass,
          deviceId: c.env.deviceId,
        }),
      { compress: true },
    );
  });

  o.machines.setStreamHandler((m, conn, h) => {
    const s = streams.get(h.op);
    const refuse = async (rep: Reply) => {
      await writeLine(conn.stream, rep).catch(() => {});
      conn.reader.release();
      closeStream(conn.stream);
    };
    if (!s) return void refuse({ ok: false, error: 'unsupported op' });
    if (!s.enabled()) return void refuse({ ok: false, error: 'plugin is off', code: 'plugin_disabled' });
    s.serve(m, conn, h);
  });

  return {
    http,
    pages,
    uiPages,
    presence,
    machines: o.machines,
    diagnostics,
    features: o.features,
    forward,
    fetch: (req, peer) => Promise.resolve(http.app.fetch(req, peer)),
    async run(signal) {
      try {
        await Promise.all([o.machines.run(signal), ...services.map((run) => run(signal))]);
      } finally {
        for (const off of [...enabledCleanups]) off();
        presence.close();
      }
    },
    forget,
  };
}
