// The hub: the kernel's machinery with the features set up on it. A host
// (hosts/bun, hosts/electron) builds one, hands it each request with what
// it knows of the connection (Peer) and runs it until it stops.
import { Hono, type MiddlewareHandler } from 'hono';
import type { Logger } from '#shared/lib/log.ts';
import { writeLine, type Header, type Reply } from '#shared/proto/agentproto/index.ts';
import type { Access } from './access/index.ts';
import { Caller } from './access/caller.ts';
import { call, open } from './agent.ts';
import type { Audit } from './audit.ts';
import { DiagnosticHub } from './diagnostics/ring.ts';
import { PresenceArbitrator } from './devices/presence.ts';
import type { Store as Settings } from './config/settings/index.ts';
import { enableSetting, routeMeta, type FeatureContext, type FeatureDef, type RouteMeta, type ServiceOptions } from './feature.ts';
import { Fail, featureOff } from './fail.ts';
import { Http, routeMetaOf } from './http/app.ts';
import type { Env, Peer } from './http/env.ts';
import type { Guard } from './http/guard.ts';
import type { Machine } from './machines/machine.ts';
import type { Machines } from './machines/manager.ts';
import { closeStream, type AgentStream } from './machines/transport/session.ts';
import { Pages } from './pages.ts';

export interface HubOptions {
  guard: Guard;
  audit: Audit;
  /** The grants that give each request its level. */
  access: Access;
  logger: Logger;
  machines: Machines;
  settings: Settings;
  features: readonly FeatureDef[];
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
  /** Answers a request. */
  fetch(req: Request, peer: Peer): Promise<Response>;
  /** Runs the machines and the features' services until signal ends. */
  run(signal: AbortSignal): Promise<void>;
  /** Drops what features keep for a removed machine. */
  forget(machine: string): void;
}

type AgentServe = (m: Machine, conn: AgentStream, h: Header) => void;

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
    access: o.access,
    logger: o.logger,
    machine: (id) => o.machines.get(id),
    diagnostics,
  });
  const presence = o.presence ?? new PresenceArbitrator();
  const pages = new Pages({ logger: o.logger, audit, presence, defaultOwner: 'backend' });
  const uiPages = new Pages({ logger: o.logger, audit, trackActive: false, defaultOwner: 'ui' });
  pages.declareOutbound('plugin', 'backend');
  const services: Array<{ name: string; feature: FeatureDef; fn: (signal: AbortSignal) => Promise<void>; whileEnabled: boolean }> = [];
  const enabledCleanups = new Set<() => void>();
  const forgetters: Array<(id: string) => void> = [];
  const streams = new Map<string, { feature: FeatureDef; serve: AgentServe }>();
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
  const enabled = (f: FeatureDef): boolean => {
    const key = enableSetting(f);
    return key === undefined || o.settings.bool(key);
  };

  /** Runs a feature's background service only while the feature is enabled:
   * waits when disabled at startup, aborts its child signal and awaits clean
   * shutdown when toggled off, and respawns with a fresh AbortController when
   * toggled back on (or exits cleanly once hubSignal aborts). */
  async function runWhileEnabled(
    serviceName: string,
    f: FeatureDef,
    fn: (signal: AbortSignal) => Promise<void>,
    hubSignal: AbortSignal,
  ): Promise<void> {
    if (hubSignal.aborted) return;
    if (enableSetting(f) === undefined) {
      await Promise.resolve()
        .then(() => fn(hubSignal))
        .catch((e) => o.logger(`${serviceName}: ${(e as Error).message}`));
      return;
    }

    let childAc: AbortController | null = null;
    let activeRun: Promise<void> | null = null;
    // Prevents busy-restarting a service that returned or threw on its own
    // until the feature is toggled off and back on.
    let ranForCurrentEnable = false;

    let dirty = false;
    let wake: (() => void) | null = null;
    const nudge = () => {
      dirty = true;
      const w = wake;
      wake = null;
      w?.();
    };
    const waitChange = () => {
      if (dirty) {
        dirty = false;
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        wake = () => {
          dirty = false;
          resolve();
        };
      });
    };

    const onSettings = () => {
      if (!enabled(f)) {
        ranForCurrentEnable = false;
        childAc?.abort();
      }
      nudge();
    };
    const onHubAbort = () => {
      childAc?.abort();
      nudge();
    };

    const offSettings = o.settings.onChange(onSettings);
    hubSignal.addEventListener('abort', onHubAbort, { once: true });

    try {
      while (!hubSignal.aborted) {
        dirty = false;
        if (enabled(f)) {
          if (!activeRun && !ranForCurrentEnable) {
            const ac = new AbortController();
            childAc = ac;
            ranForCurrentEnable = true;
            const run = Promise.resolve()
              .then(() => fn(ac.signal))
              .catch((e) => {
                o.logger(`${serviceName}: ${(e as Error).message}`);
              })
              .finally(() => {
                if (childAc === ac) childAc = null;
                if (activeRun === run) activeRun = null;
                nudge();
              });
            activeRun = run;
            if (hubSignal.aborted || !enabled(f)) ac.abort();
          }
          await waitChange();
        } else {
          if (childAc) childAc.abort();
          if (activeRun) {
            await activeRun;
            continue;
          }
          ranForCurrentEnable = false;
          if (hubSignal.aborted) break;
          await waitChange();
        }
      }
      if (childAc) childAc.abort();
      if (activeRun) await activeRun;
    } finally {
      offSettings();
      hubSignal.removeEventListener('abort', onHubAbort);
    }
  }

  for (const f of o.features) {
    const gate: MiddlewareHandler<Env> = async (_c, next) => {
      if (!enabled(f)) throw featureOff();
      await next();
    };
    const route = (prefix: string, meta?: RouteMeta): Hono<Env> => {
      const sub = new Hono<Env>();
      const pre: MiddlewareHandler<Env>[] = [];
      if (f.toggle !== false) pre.push(gate);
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
      machines: o.machines,
      settings: o.settings,
      pages,
      presence,
      audit,
      enabledFor: () => enabled(f),
      api: route(`/api/p/${f.id}`, { pluginTag: f.id }),
      machineApi: route(`/api/m/:id/p/${f.id}`, { pluginTag: f.id }),
      route,
      meta: routeMeta,
      machine: http.machine,
      mutating: (event) =>
        http.mutating((c) => [prefix, c.var.event ?? event].filter(Boolean).join('.'), f.toggle === false ? {} : { plugin: f.id }),
      admin: (event) =>
        http.mutating((c) => [prefix, c.var.event ?? event].filter(Boolean).join('.'), f.toggle === false ? {} : { plugin: f.id }, 'admin'),
      writable: http.writable,
      caller: (c) => new Caller(o.access, c.var.who, c.var.client, c.var.deviceClass, c.env.deviceId),
      callerForUser: (user, client = 'remote', deviceClass = 'desktop') => new Caller(o.access, user ? { user } : {}, client, deviceClass),
      forget: (machine) => forget(machine),
      // Each page whose caller may read what the message is of: the
      // plugin's routes of that machine, or the hub's own (Caller.mayHear).
      broadcast: (data, machine = '') =>
        pages.broadcast({ t: 'plugin', plugin: f.id, m: machine, data }, (p) => !p.caller || p.caller.mayHear(f.id, machine)),
      call: (m, proto, action, params, opts) => call(m, proto, action, params, opts),
      open: (m, proto, action, params, opts) => open(m, proto, action, params, opts),
      agentStream: (op, serve) => {
        if (streams.has(op)) throw new Error(`agent op ${op} is served by ${streams.get(op)!.feature.id} already`);
        streams.set(op, { feature: f, serve });
      },
      onEnabledChange: (fn) => {
        if (enableSetting(f) === undefined) return () => {};
        let cur = enabled(f);
        let unsubscribed = false;
        const offSettings = o.settings.onChange(() => {
          if (unsubscribed) return;
          const next = enabled(f);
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
      service: (name, fn, opts?: ServiceOptions) =>
        services.push({ name: `${f.id}: ${name}`, feature: f, fn, whileEnabled: opts?.whileEnabled === true }),
      onForget: (fn) => forgetters.push(fn),
    };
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
        http.recordRouteBase(r.method, path, baseMeta);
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
  http.app.get('/ws', routeMeta({ owner: 'backend', kind: 'ws', operation: 'hub', isBootstrapRead: true }), (c) => {
    if (!c.env.upgrade) throw new Fail('upgrade_required', 426);
    const caller = new Caller(o.access, c.var.who, c.var.client, c.var.deviceClass, c.env.deviceId);
    return c.env.upgrade(
      (ch) =>
        pages.connect(ch, {
          client: c.var.client,
          level: c.var.level,
          who: c.var.who,
          deviceClass: c.var.deviceClass,
          deviceId: c.env.deviceId,
          caller,
          hubLevel: () => o.access.levelOf(c.var.who, c.var.client, []),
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
    if (!enabled(s.feature)) return void refuse({ ok: false, error: 'plugin is off', code: 'plugin_disabled' });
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
    fetch: (req, peer) => Promise.resolve(http.app.fetch(req, peer)),
    async run(signal) {
      try {
        await Promise.all([
          o.machines.run(signal),
          ...services.map(({ name, feature, fn, whileEnabled }) =>
            whileEnabled
              ? runWhileEnabled(name, feature, fn, signal)
              : fn(signal).catch((e) => o.logger(`${name}: ${(e as Error).message}`)),
          ),
        ]);
      } finally {
        for (const off of [...enabledCleanups]) off();
        presence.close();
      }
    },
    forget,
  };
}
