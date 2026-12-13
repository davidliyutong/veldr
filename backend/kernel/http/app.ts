// The hub's HTTP front: Hono, serving the desktop app's built-in stdio bridge
// and authenticated hublink sessions. Every request passes the guard
// (guard.ts); errors are Fails (../fail.ts) answered as {error, message}. Each
// request gets its user's level (../access) from the authenticated transport
// (never from proxy headers); one without a level is refused; routes that
// change state are `mutating`: refused below operate and audited with their
// outcome.
import { Hono, type MiddlewareHandler } from 'hono';
import { createMiddleware } from 'hono/factory';
import type { z } from 'zod';
import { SLUG } from '#shared/lib/brand.ts';
import type { Logger } from '#shared/lib/log.ts';
import { whoOf, type Audit, type AuditFields } from '../audit.ts';
import { atLeast, deviceClassAllows, levelAllows, type Access, type DeviceClass, type Level, type Operation } from '../access/index.ts';
import { requestTarget } from '../access/target.ts';
import { Fail, failOf, forbidden, unknownMachine } from '../fail.ts';
import type { DiagnosticHub } from '../diagnostics/ring.ts';
import type { Machine } from '../machines/machine.ts';
import type { EndpointKind, Owner } from '../ownership.ts';
import { SECURITY_HEADERS } from '#shared/lib/securityHeaders.ts';
import type { Guard, RequestFacts } from './guard.ts';
import type { Ctx, Env } from './env.ts';

/** Declarative metadata attached to a route (in-place via `routeMeta` / `ctx.meta`,
 * on a mount via `ctx.route(prefix, meta)`, or via `defineFeature`). Evaluated
 * directly by `scripts/ownership.ts` and `scripts/hub-api.ts` to generate the
 * zero-import `kernel/ownership.ts` table and `spec/hub-api/snapshot.json`. */
export interface RouteMeta {
  readonly owner?: Owner;
  readonly kind?: EndpointKind;
  readonly operation?: Operation;
  readonly subOp?: string;
  readonly isBootstrapRead?: boolean;
  readonly perMachinePlugin?: string | null;
  /** Exclude plugin resource tag (e.g., monitor/volumes and chat/host/stop require machine grant only). */
  readonly machineOnly?: boolean;
  /** Path parameter name carrying the target machine ID (auto-inferred as 'id' for /api/m/:id and /m/:id; null disables). */
  readonly machineParam?: string | null;
  /** Plugin resource tag (auto-set by ctx.api/ctx.machineApi unless machineOnly; null disables). */
  readonly pluginTag?: string | null;
}

export interface DeclaredRoute {
  readonly method: string;
  readonly path: string;
  readonly kind: EndpointKind;
  readonly owner: Owner;
  readonly operation?: Operation;
  readonly subOp?: string;
  readonly isBootstrapRead?: boolean;
  readonly perMachinePlugin?: string;
  readonly machineParam?: string;
  readonly pluginTag?: string;
}

const ROUTE_META_SYM = Symbol('routeMeta');

/** Attaches declarative route metadata in-place on a Hono route registration
 * without altering handler types (works alongside `jsonBody`, `mutating`, etc.). */
export function routeMeta(meta: RouteMeta): MiddlewareHandler<Env> {
  const mw: MiddlewareHandler<Env> = async (_c, next) => {
    await next();
  };
  (mw as unknown as Record<symbol, RouteMeta>)[ROUTE_META_SYM] = meta;
  return mw;
}

/** Extracts declarative route metadata attached via `routeMeta`, if any. */
export function routeMetaOf(handler: unknown): RouteMeta | undefined {
  if (typeof handler !== 'function') return undefined;
  return (handler as unknown as Record<symbol, RouteMeta | undefined>)[ROUTE_META_SYM];
}

function hasMachineIdParam(path: string): boolean {
  return path === '/api/m/:id' || path.startsWith('/api/m/:id/') || path.startsWith('/m/:id/');
}

export interface HttpOptions {
  guard: Guard;
  audit: Audit;
  /** The grants that give each request its level. */
  access: Access;
  logger: Logger;
  /** The machine of an id in a path. */
  machine: (id: string) => Machine | undefined;
  /** Optional bounded diagnostic ring buffer for HTTP 4xx/5xx visibility. */
  diagnostics?: DiagnosticHub;
}

/** The facts of a request the guard looks at. */
export const factsOf = (c: Ctx): RequestFacts => ({
  host: c.req.header('Host') ?? new URL(c.req.url).host,
  headers: c.req.raw.headers,
});

/** Sets the security headers on an answer; a Response of another origin
 * (a proxied one) has immutable headers and is copied first. */
function secure(c: Ctx): void {
  const set = () => {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) c.res.headers.set(k, v);
  };
  try {
    set();
  } catch {
    if (c.res.status < 200) return; // an upgrade's answer, which the host consumes
    c.res = new Response(c.res.body, c.res);
    set();
  }
}

export class Http {
  readonly app = new Hono<Env>();
  readonly options: HttpOptions;
  private readonly routeBases = new Map<string, RouteMeta>();
  private readonly routeOverrides = new Map<string, RouteMeta>();

  constructor(o: HttpOptions) {
    this.options = o;
    const { app } = this;
    app.use(async (c, next) => {
      const facts = factsOf(c);
      const isHublink = !c.env.desktop && !!c.env.deviceId;
      // Identity comes exclusively from the authenticated transport (Peer.user
      // from a paired hublink session or built-in desktop stdio), never from
      // HTTP request headers.
      const who = whoOf(c.env.remote, c.env.desktop ? undefined : c.env.user);
      const refused = o.guard.check(facts, { authenticatedTransport: isHublink });
      if (refused) {
        const [code, why] = {
          host: ['host_not_allowed', 'host not allowed'],
          origin: ['origin_not_allowed', 'origin not allowed'],
        }[refused];
        c.header('Cache-Control', 'no-store');
        c.res = c.json(new Fail(code, 403, `${SLUG}: ${why}`).body(), 403);
        secure(c);
        return;
      }
      const client = c.env.desktop ? 'desktop' : 'remote';
      const deviceClass: DeviceClass = c.env.desktop ? 'desktop' : (c.env.deviceClass ?? 'desktop');
      const target = requestTarget(c.req.method, c.req.path, o.access);
      const decision = o.access.evaluate({
        user: who,
        client,
        deviceClass,
        resourceTags: target.tags,
        requiredLevel: 'view',
        operation: target.operation,
      });
      const hubLevel = o.access.levelOf(who, client, []);
      let level: Level | undefined = decision.allowed ? decision.level : undefined;
      if (!decision.allowed) {
        if (decision.reason === 'device_class_denied') {
          o.audit.log(who, 'denied.device_class', {
            path: c.req.path,
            device_class: deviceClass,
            operation: target.operation,
          });
          c.header('Cache-Control', 'no-store');
          c.res = c.json(new Fail('device_class_denied', 403, 'operation not allowed for this device class').body(), 403);
          secure(c);
          return;
        }
        if (
          decision.reason === 'no_grant' &&
          target.isBootstrapRead &&
          levelAllows('view', target.operation) &&
          o.access.hasAnyGrant(who, client)
        ) {
          level = 'view';
        } else if (
          decision.reason === 'no_grant' &&
          target.perMachinePlugin &&
          deviceClassAllows(deviceClass, target.operation) &&
          o.access.hasPluginMachineGrant(who, client, target.perMachinePlugin, 'operate')
        ) {
          level = 'operate';
        } else {
          o.audit.log(who, 'denied.access', {
            path: c.req.path,
            ...(decision.reason === 'user_disabled' ? { reason: 'user_disabled' } : {}),
          });
          c.header('Cache-Control', 'no-store');
          c.res = c.json(forbidden().body(), 403);
          secure(c);
          return;
        }
      }
      c.set('client', client);
      c.set('deviceClass', deviceClass);
      c.set('level', level!);
      c.set('hubLevel', hubLevel);
      c.set('resourceTags', target.tags);
      // Only the desktop app's built-in hub windows, in process, are on this
      // host; a paired hublink session never is, nor is any other peer,
      // whatever address it came from.
      c.set('sameHost', !isHublink && c.env.desktop);
      c.set('trustedOrigin', o.guard.trustedOrigin(facts));
      c.set('who', who);
      c.set('audit', {});
      await next();
      secure(c);
    });
    const quietRateLimit = new Map<string, number>();
    app.onError((err, c) => {
      const f = failOf(err);
      // The hub's own failures; a machine's or a program's (502, 503,
      // 504) are answers, not faults of the hub.
      if (f.status === 500) o.logger(`${c.req.method} ${c.req.path}: ${f.message}`);
      if (o.diagnostics) {
        const isQuiet = f.status === 401 || f.status === 404;
        let recordIt = true;
        if (isQuiet) {
          const key = `${c.req.method} ${c.req.path} ${f.code}`;
          const now = Date.now();
          const last = quietRateLimit.get(key) ?? 0;
          if (now - last < 5_000) recordIt = false;
          else {
            if (quietRateLimit.size > 256) quietRateLimit.clear();
            quietRateLimit.set(key, now);
          }
        }
        if (recordIt) {
          const mid = c.var.machine?.id;
          o.diagnostics.record({
            source: mid ? 'machine' : 'hub',
            channel: mid ? `machine:${mid}` : 'hub',
            level: f.status >= 500 ? 'error' : isQuiet ? 'info' : 'warn',
            ...(mid ? { machineId: mid } : {}),
            code: f.code,
            message: `${c.req.method} ${c.req.path} -> ${f.status} ${f.code}: ${f.message}`,
            ...(f.detail ? { detail: f.detail } : {}),
          });
        }
      }
      c.header('Cache-Control', 'no-store');
      return c.json(f.body(), f.status as 400);
    });
    app.notFound((c) => {
      c.header('Cache-Control', 'no-store');
      return c.json(new Fail('not_found', 404, `no route for ${c.req.method} ${c.req.path}`).body(), 404);
    });
  }

  /** Records feature/mount default metadata for a mounted route. */
  recordRouteBase(method: string, path: string, meta: RouteMeta): void {
    const key = `${method} ${path}`;
    const prev = this.routeBases.get(key);
    this.routeBases.set(key, prev ? { ...prev, ...meta } : { ...meta });
  }

  /** Records per-route override metadata (extracted from `routeMeta` middleware). */
  recordRouteMeta(method: string, path: string, meta: RouteMeta): void {
    const key = `${method} ${path}`;
    const prev = this.routeOverrides.get(key);
    this.routeOverrides.set(key, prev ? { ...prev, ...meta } : { ...meta });
  }

  /** Every registered endpoint on this hub with its resolved declarative metadata,
   * in registration order (excluding global `ALL /*` guard middleware). */
  declaredRoutes(): DeclaredRoute[] {
    const inline = new Map<string, RouteMeta>();
    const order: Array<{ method: string; path: string; key: string }> = [];
    const seen = new Set<string>();
    for (const r of this.app.routes) {
      if (r.method === 'ALL' && r.path === '/*') continue;
      const key = `${r.method} ${r.path}`;
      const meta = routeMetaOf(r.handler);
      if (meta) {
        const prev = inline.get(key);
        inline.set(key, prev ? { ...prev, ...meta } : { ...meta });
      }
      if (!seen.has(key)) {
        seen.add(key);
        order.push({ method: r.method, path: r.path, key });
      }
    }
    return order.map(({ method, path, key }) => {
      const merged: RouteMeta = {
        ...this.routeBases.get(key),
        ...this.routeOverrides.get(key),
        ...inline.get(key),
      };
      const machineParam = merged.machineParam === null ? undefined : (merged.machineParam ?? (hasMachineIdParam(path) ? 'id' : undefined));
      const pluginTag = merged.machineOnly || merged.pluginTag === null ? undefined : (merged.pluginTag ?? undefined);
      const perMachinePlugin = merged.perMachinePlugin === null ? undefined : (merged.perMachinePlugin ?? undefined);
      return {
        method,
        path,
        kind: merged.kind ?? 'http',
        owner: merged.owner ?? 'backend',
        ...(merged.operation ? { operation: merged.operation } : {}),
        ...(merged.subOp ? { subOp: merged.subOp } : {}),
        ...(merged.isBootstrapRead ? { isBootstrapRead: true } : {}),
        ...(perMachinePlugin ? { perMachinePlugin } : {}),
        ...(machineParam ? { machineParam } : {}),
        ...(pluginTag ? { pluginTag } : {}),
      };
    });
  }

  /** Records an event in the audit log for a request. */
  audit(c: Ctx, event: string, fields?: AuditFields): void {
    this.options.audit.log(c.var.who, event, fields);
  }

  /** A route that changes state: refused below need (operate), then
   * audited as event once the handler answered, with what it acted on
   * (c.var.audit), the path's parameters and how it ended (status; error,
   * its code). A success that changed nothing (c.var.unchanged) is not. */
  mutating(event: string | ((c: Ctx) => string), base: AuditFields = {}, need: Level = 'operate'): MiddlewareHandler<Env> {
    return createMiddleware<Env>(async (c, next) => {
      if (!atLeast(c.var.level, need)) throw forbidden();
      await next();
      const status = c.res.status;
      if (c.var.unchanged && status < 400 && !c.error) return;
      const fields: AuditFields = { ...base };
      if (c.var.machine) fields.machine = c.var.machine.id;
      // The path's parameters; a machine's id is its machine field.
      for (const [k, v] of Object.entries(c.req.param() as Record<string, string>))
        if (v && !(k in fields) && !(k === 'id' && c.var.machine)) fields[k] = v;
      for (const [k, v] of Object.entries(c.var.audit)) if (!(k in fields)) fields[k] = v;
      fields.status = status;
      if (status >= 400) fields.error = c.error ? failOf(c.error).code : await codeOf(c.res);
      this.audit(c, typeof event === 'string' ? (c.var.event ?? event) : event(c), fields);
    });
  }

  /** Refuses a request below operate. */
  readonly writable: MiddlewareHandler<Env> = createMiddleware<Env>(async (c, next) => {
    if (!atLeast(c.var.level, 'operate')) throw forbidden();
    await next();
  });

  /** Resolves the machine of the path's :id (c.var.machine). */
  readonly machine: MiddlewareHandler<Env> = createMiddleware<Env>(async (c, next) => {
    const m = this.options.machine(c.req.param('id') ?? '');
    if (!m) throw unknownMachine();
    c.set('machine', m);
    await next();
  });
}

/** The error code of an answer that a handler wrote itself. */
async function codeOf(res: Response): Promise<string> {
  try {
    const j = (await res.clone().json()) as { error?: unknown };
    if (typeof j.error === 'string' && j.error) return j.error;
  } catch {
    // not JSON
  }
  return 'failed';
}

/** The body of a request, at most limit bytes. */
export async function readBody(req: Request, limit: number): Promise<Uint8Array> {
  const declared = Number(req.headers.get('Content-Length') ?? '0');
  if (declared > limit) throw new Fail('too_large', 413, `request body over ${limit} bytes`);
  if (!req.body) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let n = 0;
  const reader = req.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > limit) {
      await reader.cancel();
      throw new Fail('too_large', 413, `request body over ${limit} bytes`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** Validates a request's JSON body of at most limit bytes (1 MiB) against
 * schema; c.req.valid('json') is then typed. A body that does not parse or
 * match fails with code (bad_request). */
export function jsonBody<S extends z.ZodType>(schema: S, opts: { limit?: number; code?: string } = {}) {
  const code = opts.code ?? 'bad_request';
  return createMiddleware<Env, string, { in: { json: z.input<S> }; out: { json: z.output<S> } }>(async (c, next) => {
    const bytes = await readBody(c.req.raw, opts.limit ?? 1 << 20);
    let raw: unknown;
    try {
      raw = JSON.parse(Buffer.from(bytes).toString('utf8'));
    } catch (e) {
      throw new Fail(code, 400, `invalid JSON: ${(e as Error).message}`);
    }
    const r = schema.safeParse(raw);
    if (!r.success) throw new Fail(code, 400, r.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));
    c.req.addValidatedData('json', r.data as object);
    await next();
  });
}
