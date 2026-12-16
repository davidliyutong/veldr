// Generates and verifies the hub's UI-side vs backend ownership registry
// (`backend/kernel/ownership.ts`; docs/architecture.md):
//   1. Every setting has an explicit owner ('ui' | 'backend'), every UI-owned
//      setting has scope 'app', every machine-scoped setting belongs to backend,
//      and backend code never reads a UI-owned setting.
//   2. Every HTTP route, WebSocket endpoint, and proxy subtree of the composed
//      hub carries declarative in-place metadata (`defineFeature`, `ctx.route`,
//      `ctx.meta`, `routeMeta`) — owner, kind, operation, and access target
//      attributes — from which zero-import `backend/kernel/ownership.ts` is
//      generated (`--write`) and verified (`--check` / default).
//   3. Every /ws and /api/ui/ws event (live inbound handlers on Pages +
//      declaratively registered outbound events via `Pages.declareOutbound` and
//      feature `protocol.ts` `WS_EVENTS`) is recorded in `WS_EVENTS`, with
//      `/api/ui/ws` restricted to owner 'ui'.
//   4. UI-side modules (`kernel/ownership.ts`, `kernel/ui/`, `plugins/browser/hub/webapps/`,
//      `kernel/config/ui/`, `kernel/config/keybindings/`) respect dependency
//      direction: `ownership.ts` has zero imports, and no UI-side module
//      imports backend internal modules directly.
//
// Usage:
//   cd backend && bun scripts/ownership.ts --write   # regenerate kernel/ownership.ts
//   cd backend && bun scripts/ownership.ts           # verify (run in scripts/check.sh)
import { traverseFast } from '@babel/types';
import { collectTsFiles, isBackendTest, parseSource, extractImports, literal, propertyName, REPO_BACKEND_ALIASES } from './import-graph.ts';
import { withHubDescription, type HubDescription } from './describe-hub.ts';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, normalize, relative } from 'node:path';
import { REPO_ROOT } from '#shared/lib/repo.ts';
import { OPERATIONS } from '#kernel/http/operations.ts';
import { Settings, type Module } from '#kernel/config/settings/index.ts';
import { UI } from '#kernel/config/ui/index.ts';
import type { DeclaredRoute } from '#kernel/http/app.ts';
import {
  matchRoute,
  ROUTE_OWNERSHIP,
  WS_ENDPOINTS,
  WS_EVENTS,
  type EventChannel,
  type RouteOwnership,
  type WsEventOwnership,
} from '#kernel/ownership.ts';

export const OWNERSHIP_REL_PATH = 'backend/kernel/ownership.ts';

const VALID_OWNERS = new Set(['ui', 'backend']);
const VALID_KINDS = new Set(['http', 'ws', 'proxy']);
const VALID_DIRECTIONS = new Set(['in', 'out']);
const VALID_CHANNELS = new Set<EventChannel>(['/ws', '/api/ui/ws']);
const VALID_OPERATIONS = new Set<string>(OPERATIONS);

/** Backend internal prefixes that UI-side modules must never import. */
export const FORBIDDEN_BACKEND_IMPORTS: readonly string[] = [
  'plugins/',
  'backend/machine/',
  'backend/hosts/',
  'backend/shared/store/',
  'backend/kernel/machines/',
  'backend/kernel/access/',
  'backend/kernel/devices/',
  'backend/kernel/hublink/',
  'backend/kernel/agent.ts',
  'backend/kernel/hub.ts',
  'backend/kernel/feature.ts',
  'backend/kernel/pty.ts',
  'backend/kernel/config/routes.ts',
];

const WEB_APPS_ROOT = 'plugins/browser/hub/webapps';
const WEB_APPS_CONTRACT = 'plugins/browser/shared/contract.ts';

/** UI-side source roots subject to dependency direction checks. */
export const UI_SIDE_PATHS: readonly string[] = [
  'backend/kernel/ownership.ts',
  'backend/kernel/ui',
  WEB_APPS_ROOT,
  WEB_APPS_CONTRACT,
  'backend/kernel/config/ui',
  'backend/kernel/config/keybindings',
];

export interface CollectedOwnership {
  readonly modules: readonly Module[];
  readonly routes: readonly RouteOwnership[];
  readonly wsEvents: readonly WsEventOwnership[];
  readonly inboundByChannel: Record<EventChannel, readonly string[]>;
  readonly outboundByChannel: Record<EventChannel, readonly WsEventOwnership[]>;
  readonly featureInboundErrors: readonly string[];
}

function productionSources(path: string) {
  if (statSync(path, { throwIfNoEntry: false })?.isFile()) return [path];
  return collectTsFiles(path, (file) => !isBackendTest(file)).map((file) => join(path, file));
}

/** Resolves a TS import specifier in relFile (repo-relative) to a repo-relative
 * path if it targets backend/ or plugins/, or returns undefined for external/node packages. */
export function resolveBackendImport(relFile: string, specifier: string): string | undefined {
  for (const [alias, target] of Object.entries(REPO_BACKEND_ALIASES)) {
    if (specifier.startsWith(alias)) return normalize(target + specifier.slice(alias.length)).replaceAll('\\', '/');
  }
  if (specifier.startsWith('.')) {
    const resolved = normalize(join(dirname(relFile), specifier)).replaceAll('\\', '/');
    return resolved.startsWith('backend/') || resolved.startsWith('plugins/') ? resolved : undefined;
  }
  return undefined;
}

/** Checks that a single import target violates none of FORBIDDEN_BACKEND_IMPORTS. */
export function isForbiddenBackendImport(resolvedPath: string): boolean {
  return FORBIDDEN_BACKEND_IMPORTS.some((prefix) => (prefix.endsWith('/') ? resolvedPath.startsWith(prefix) : resolvedPath === prefix));
}

/** Checks UI-side dependency direction under root. */
export function checkUiDependencyDirection(root: string): string[] {
  const errors: string[] = [];
  for (const rel of UI_SIDE_PATHS) {
    for (const abs of productionSources(join(root, rel))) {
      const relFile = relative(root, abs).replaceAll('\\', '/');
      const specifiers = extractImports(parseSource(readFileSync(abs, 'utf8'), relFile)).map((ref) => ref.specifier);
      if ((relFile === OWNERSHIP_REL_PATH || relFile === WEB_APPS_CONTRACT) && specifiers.length > 0) {
        errors.push(`${relFile}: must have zero imports (found: ${specifiers.join(', ')})`);
        continue;
      }
      for (const spec of specifiers) {
        const target = resolveBackendImport(relFile, spec);
        // Keep the desktop catalog independent even of its package's forwarding service.
        if (rel === WEB_APPS_ROOT && (target?.startsWith(WEB_APPS_ROOT + '/') || target === WEB_APPS_CONTRACT)) continue;
        if (target && isForbiddenBackendImport(target)) {
          errors.push(`${relFile}: UI-side module must not import backend internal module '${spec}' (${target})`);
        }
      }
    }
  }
  return errors;
}

/** Settings validates ownership and scope at registration. Also check which
 * modules may declare UI settings and that backend code never reads them. */
export function checkSettingsOwnership(modules: readonly Module[], root?: string, uiModule: Module = UI): string[] {
  const errors: string[] = [];
  if (!uiModule.settings || !Object.keys(uiModule.settings).length) errors.push('UI module is missing its settings');
  for (const [key, def] of Object.entries(uiModule.settings ?? {})) {
    if (def.owner !== 'ui') {
      errors.push(`UI setting ${key}: kernel/config/ui may declare only owner 'ui' settings (got '${String(def.owner)}')`);
    }
  }
  const settings = new Settings('', { modules });
  const defs = settings.defs();
  if (!defs.length) errors.push('No settings registered');
  const uiKeys = new Set(defs.filter((d) => d.owner === 'ui').map((d) => d.key));
  if (root) {
    const scanRoots = ['plugins', 'backend/hosts/common/compose.ts', 'backend/kernel/hub.ts'];
    const reads = new Set(['get', 'bool', 'string', 'number']);
    for (const rel of scanRoots) {
      for (const abs of productionSources(join(root, rel))) {
        const relFile = relative(root, abs).replaceAll('\\', '/');
        if (/^plugins\/[^/]+\/ui\//.test(relFile)) continue;
        traverseFast(parseSource(readFileSync(abs, 'utf8'), relFile), (node) => {
          if (node.type !== 'CallExpression' && node.type !== 'OptionalCallExpression') return;
          const fn = node.callee;
          if (fn.type !== 'MemberExpression' && fn.type !== 'OptionalMemberExpression') return;
          if (propertyName(fn.object) !== 'settings' || !reads.has(propertyName(fn) ?? '')) return;
          const key = literal(node.arguments[0]);
          if (key && uiKeys.has(key)) errors.push(`${relFile}:${fn.loc!.start.line}: backend code reads UI-owned setting '${key}'`);
        });
      }
    }
  }
  return errors;
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function cmpRoute(a: Pick<RouteOwnership, 'owner' | 'path' | 'method'>, b: Pick<RouteOwnership, 'owner' | 'path' | 'method'>): number {
  if (a.owner !== b.owner) return a.owner === 'ui' ? -1 : 1;
  return cmpStr(a.path, b.path) || cmpStr(a.method, b.method);
}

function cmpWsEvent(a: WsEventOwnership, b: WsEventOwnership): number {
  if (a.channel !== b.channel) return a.channel === '/api/ui/ws' ? -1 : 1;
  if (a.direction !== b.direction) return a.direction === 'in' ? -1 : 1;
  if (a.owner !== b.owner) return a.owner === 'backend' ? -1 : 1;
  return cmpStr(a.type, b.type);
}

function toRouteOwnership(r: DeclaredRoute): RouteOwnership {
  if (!r.operation || !VALID_OPERATIONS.has(r.operation)) {
    throw new Error(`ownership: route '${r.method} ${r.path}' is missing a valid declarative operation (got '${String(r.operation)}')`);
  }
  return {
    method: r.method,
    path: r.path,
    kind: r.kind,
    owner: r.owner,
    operation: r.operation,
    ...(r.subOp ? { subOp: r.subOp } : {}),
    ...(r.machineParam ? { machineParam: r.machineParam } : {}),
  };
}

/** Composes the hub in memory and extracts declarative routes and /ws events directly from `defineFeature`, `ctx.meta`/`routeMeta` and
 * `Pages` — zero source-text regex scraping. */
export function collectOwnershipData(): CollectedOwnership {
  return withHubDescription(readOwnership);
}

function readOwnership({ hub, features, modules }: HubDescription): CollectedOwnership {
  const routes = hub.http.declaredRoutes().map(toRouteOwnership).sort(cmpRoute);
  const wsEvents = [...hub.uiPages.declaredEvents('/api/ui/ws'), ...hub.pages.declaredEvents('/ws')].sort(cmpWsEvent);

  for (const f of features) {
    if (!f.operation || !VALID_OPERATIONS.has(f.operation)) {
      throw new Error(`ownership: feature '${f.id}' is missing a valid declarative operation (got '${String(f.operation)}')`);
    }
  }

  // Verify feature-declared inbound /ws events match live Pages.on() registrations
  // (besides built-in 'ping' and 'active' owned by Pages itself).
  const featureInboundErrors: string[] = [];
  const builtInInbound = new Set(['ping', 'active']);
  const liveWsInbound = new Set(hub.pages.handledTypes());
  const declaredFeatureInbound = new Set<string>();
  for (const f of features) {
    for (const ev of f.wsEvents ?? []) {
      if (ev.direction !== 'in') continue;
      declaredFeatureInbound.add(ev.type);
      if (!liveWsInbound.has(ev.type)) {
        featureInboundErrors.push(`ownership: feature '${f.id}' declares inbound /ws event '${ev.type}' that is not registered on Pages`);
      }
    }
  }
  for (const t of liveWsInbound) {
    if (!builtInInbound.has(t) && !declaredFeatureInbound.has(t)) {
      featureInboundErrors.push(`ownership: live inbound /ws handler '${t}' is not declared in any feature's protocol.ts WS_EVENTS`);
    }
  }

  return {
    modules,
    routes,
    wsEvents,
    inboundByChannel: {
      '/ws': hub.pages.handledTypes(),
      '/api/ui/ws': hub.uiPages.handledTypes(),
    },
    outboundByChannel: {
      '/ws': hub.pages.declaredEvents('/ws').filter((e) => e.direction === 'out'),
      '/api/ui/ws': hub.uiPages.declaredEvents('/api/ui/ws').filter((e) => e.direction === 'out'),
    },
    featureInboundErrors,
  };
}

function formatRouteCall(rule: RouteOwnership): string {
  const extras: string[] = [];
  if (rule.kind !== 'http') extras.push(`kind: '${rule.kind}'`);
  if (rule.subOp) extras.push(`subOp: '${rule.subOp}'`);
  if (rule.machineParam) extras.push(`machineParam: '${rule.machineParam}'`);
  const base = `'${rule.method}', '${rule.path}', '${rule.owner}', '${rule.operation}'`;
  return extras.length ? `  r(${base}, { ${extras.join(', ')} }),` : `  r(${base}),`;
}

function formatEventCall(e: WsEventOwnership): string {
  return e.channel === '/ws'
    ? `  ev('${e.type}', '${e.direction}', '${e.owner}'),`
    : `  ev('${e.type}', '${e.direction}', '${e.owner}', '${e.channel}'),`;
}

/** Renders the zero-import `backend/kernel/ownership.ts` module from live
 * declarative feature & host route metadata. */
export function renderOwnershipModule(data: Pick<CollectedOwnership, 'routes' | 'wsEvents'>): string {
  const opUnion = OPERATIONS.map((op) => `'${op}'`).join('\n  | ');
  const routeLines = [...data.routes].sort(cmpRoute).map(formatRouteCall).join('\n');
  const eventLines = [...data.wsEvents].sort(cmpWsEvent).map(formatEventCall).join('\n');

  return `// GENERATED by \`make tokens\` (\`cd backend && bun scripts/ownership.ts --write\`).
// Do not edit by hand: declare route metadata in place via \`defineFeature\`,
// \`ctx.route\`, \`ctx.meta\` or \`routeMeta\`, and /ws events in \`protocol.ts\`.
//
// Machine-readable ownership registry for the hub's two halves
// (docs/architecture.md): every HTTP route, WebSocket endpoint, reverse-proxy
// subtree, and /ws or /api/ui/ws event carries an explicit owner ('ui' | 'backend')
// and backend operation category. The UI's static files are no route of the hub:
// the desktop shell serves them from its own resources (isShellAsset).
//
// Zero imports: Electron's main process (desktop/src/remoteRouter.ts), the
// backend API contract
// snapshot generator (spec/hub-api/), and scripts/check.sh all import this
// module directly without pulling in Hono, SQLite, or backend features.

/** Which half of the hub owns a route, WebSocket channel, event, or setting. */
export type Owner = 'ui' | 'backend';

/** Endpoint transport kind: plain HTTP, WebSocket upgrade, or HTTP+WS proxy. */
export type EndpointKind = 'http' | 'ws' | 'proxy';

/** Backend operation category (mirrors kernel/http/operations.ts Operation without imports). */
export type RouteOperation =
  | ${opUnion};

export interface RouteOwnership {
  /** HTTP method ('GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'ALL'). */
  readonly method: string;
  /** Canonical Hono path pattern (e.g. '/api/m/:id/file', '/m/:id/code/*'). */
  readonly path: string;
  readonly kind: EndpointKind;
  readonly owner: Owner;
  readonly operation: RouteOperation;
  readonly subOp?: string;
  readonly machineParam?: string;
}

export type EventDirection = 'in' | 'out';
export type EventChannel = '/ws' | '/api/ui/ws';

export interface WsEventOwnership {
  /** JSON message discriminator (\`t\` field). */
  readonly type: string;
  /** 'in': client -> hub; 'out': hub -> client. */
  readonly direction: EventDirection;
  readonly owner: Owner;
  readonly channel: EventChannel;
}

type RouteExtras = Partial<Omit<RouteOwnership, 'method' | 'path' | 'owner' | 'operation'>>;

const r = (method: string, path: string, owner: Owner, operation: RouteOperation, extra?: RouteExtras): RouteOwnership => ({
  method,
  path,
  kind: extra?.kind ?? 'http',
  owner,
  operation,
  ...(extra?.subOp ? { subOp: extra.subOp } : {}),
  ...(extra?.machineParam ? { machineParam: extra.machineParam } : {}),
});

const ev = (type: string, direction: EventDirection, owner: Owner, channel: EventChannel = '/ws'): WsEventOwnership => ({
  type,
  direction,
  owner,
  channel,
});

/** Every HTTP route, WebSocket endpoint and proxy subtree registered by the hub. */
export const ROUTE_OWNERSHIP: readonly RouteOwnership[] = [
${routeLines}
];

/** Every WebSocket-capable endpoint (explicit WS upgrades and HTTP+WS proxies). */
export const WS_ENDPOINTS: readonly RouteOwnership[] = ROUTE_OWNERSHIP.filter((x) => x.kind === 'ws' || x.kind === 'proxy');

/** Every JSON message type (\`t\`) on the /ws and /api/ui/ws event channels. */
export const WS_EVENTS: readonly WsEventOwnership[] = [
${eventLines}
];

export interface MatchedRoute {
  readonly rule: RouteOwnership;
  readonly params: Readonly<Record<string, string>>;
}

interface CompiledRoute {
  readonly rule: RouteOwnership;
  readonly pattern: RegExp;
  /** Lower tier matches first: 0 exact, 1 parameterized, 2 prefix wildcard. */
  readonly tier: number;
  readonly staticSegments: number;
  readonly paramNames: readonly string[];
}

function compilePattern(path: string): { pattern: RegExp; tier: number; staticSegments: number; paramNames: string[] } {
  const segs = path.split('/').slice(1);
  let hasParam = false;
  let hasWildcard = false;
  let staticSegments = 0;
  const paramNames: string[] = [];
  const re = segs
    .map((s, i) => {
      if (s === '*') {
        hasWildcard = true;
        return i === segs.length - 1 ? '(?:/.*)?' : '/[^/]*';
      }
      if (s.startsWith(':')) {
        hasParam = true;
        paramNames.push(s.slice(1));
        return '/([^/]+)';
      }
      staticSegments++;
      return '/' + s.replace(/[.*+?^$()|[\\]\\\\]/g, '\\\\$&');
    })
    .join('');
  const tier = hasWildcard ? 2 : hasParam ? 1 : 0;
  return { pattern: new RegExp(\`^\${re || '/'}$\`), tier, staticSegments, paramNames };
}

const COMPILED: readonly CompiledRoute[] = ROUTE_OWNERSHIP.map((rule) => ({
  rule,
  ...compilePattern(rule.path),
})).sort((a, b) => a.tier - b.tier || b.staticSegments - a.staticSegments);

const COMPILED_WS: readonly CompiledRoute[] = COMPILED.filter((c) => c.rule.kind === 'ws' || c.rule.kind === 'proxy');

function cleanPathname(pathname: string): string {
  const q = pathname.indexOf('?');
  const path = q >= 0 ? pathname.slice(0, q) : pathname;
  return path.startsWith('/') ? path : \`/\${path}\`;
}

function extractParams(c: CompiledRoute, match: RegExpExecArray): Record<string, string> {
  const params: Record<string, string> = {};
  for (let i = 0; i < c.paramNames.length; i++) params[c.paramNames[i]!] = match[i + 1]!;
  return params;
}

/** Matches an HTTP or WebSocket request (method, pathname) to its rule and
 * captured path parameters; undefined for a path no route of the hub serves. */
export function matchRouteWithParams(method: string, pathname: string): MatchedRoute | undefined {
  const m = method.toUpperCase();
  const path = cleanPathname(pathname);
  for (const c of COMPILED) {
    if (c.rule.method !== 'ALL' && c.rule.method !== m) continue;
    const hit = c.pattern.exec(path);
    if (hit) return { rule: c.rule, params: extractParams(c, hit) };
  }
  return undefined;
}

/** Matches pathname against any registered route regardless of HTTP method. */
export function matchRouteAnyMethod(pathname: string): MatchedRoute | undefined {
  const path = cleanPathname(pathname);
  for (const c of COMPILED) {
    const hit = c.pattern.exec(path);
    if (hit) return { rule: c.rule, params: extractParams(c, hit) };
  }
  return undefined;
}

/** Matches an HTTP or WebSocket request (method, pathname) to its ownership rule;
 * undefined for a path no route of the hub serves. */
export function matchRoute(method: string, pathname: string): RouteOwnership | undefined {
  return matchRouteWithParams(method, pathname)?.rule;
}

/** Whether a request is for the UI's static files, which the desktop shell
 * serves itself (the app shell index.html for client-side routes such as
 * \`/\`, \`/window/tab\` or \`/m/:id/gui/:win\`): a GET or HEAD outside \`/api\`
 * that no route of the hub takes, as given and with its percent-encoding
 * decoded once (as the hub's router decodes it, and fully). A HEAD is answered as its GET
 * by the hub, so it is matched as one. */
export function isShellAsset(method: string, pathname: string): boolean {
  const m = method.toUpperCase();
  if (m !== 'GET' && m !== 'HEAD') return false;
  const hubs = (p: string) => {
    const path = cleanPathname(p);
    return path === '/api' || path.startsWith('/api/') || matchRoute('GET', path) !== undefined;
  };
  if (hubs(pathname)) return false;
  // Decoded as the router decodes (decodeURI keeps %2F) and fully: a
  // path any of them makes a route of is the hub's.
  for (const decode of [decodeURI, decodeURIComponent]) {
    let decoded: string;
    try {
      decoded = decode(pathname);
    } catch {
      return false;
    }
    if (hubs(decoded)) return false;
  }
  return true;
}

/** Which half of the hub serves an HTTP request (method, pathname). */
export function routeOwner(method: string, pathname: string): Owner | undefined {
  return matchRoute(method, pathname)?.owner;
}

/** Which half of the hub serves a WebSocket upgrade at pathname. */
export function wsEndpointOwner(pathname: string): Owner | undefined {
  const path = cleanPathname(pathname);
  for (const c of COMPILED_WS) {
    if (c.pattern.test(path)) return c.rule.owner;
  }
  return undefined;
}

/** Which half of the hub owns a /ws (or /api/ui/ws) event type. */
export function wsEventOwner(type: string, direction?: EventDirection, channel?: EventChannel): Owner | undefined {
  for (const e of WS_EVENTS) {
    if (e.type !== type) continue;
    if (direction && e.direction !== direction) continue;
    if (channel && e.channel !== channel) continue;
    return e.owner;
  }
  return undefined;
}

/** Routes belonging to one half of the hub (for desktop routing or spec/hub-api). */
export function routesByOwner(owner: Owner): readonly RouteOwnership[] {
  return ROUTE_OWNERSHIP.filter((x) => x.owner === owner);
}

/** /ws and /api/ui/ws events belonging to one half of the hub. */
export function wsEventsByOwner(owner: Owner): readonly WsEventOwnership[] {
  return WS_EVENTS.filter((x) => x.owner === owner);
}
`;
}

/** Checks every composed HTTP/WS/proxy route matches ROUTE_OWNERSHIP bidirectionally. */
export function checkRouteOwnership(
  hubRoutes: ReadonlyArray<{ method: string; path: string; owner?: string; kind?: string; operation?: string }>,
  rules: readonly RouteOwnership[],
  root?: string,
): string[] {
  const errors: string[] = [];
  const live = new Map<string, { method: string; path: string; owner?: string; kind?: string; operation?: string }>();
  for (const r of hubRoutes) {
    // Global guard middleware (app.use in kernel/http/app.ts) is not an endpoint.
    if (r.method === 'ALL' && r.path === '/*') continue;
    live.set(`${r.method} ${r.path}`, r);
  }
  const declared = new Map<string, RouteOwnership>();
  for (const rule of rules) {
    const k = `${rule.method} ${rule.path}`;
    if (declared.has(k)) errors.push(`ownership: duplicate route entry ${k}`);
    if (!VALID_OWNERS.has(rule.owner)) errors.push(`ownership: route ${k} has invalid owner ${String(rule.owner)}`);
    if (!VALID_KINDS.has(rule.kind)) errors.push(`ownership: route ${k} has invalid kind ${String(rule.kind)}`);
    if (!VALID_OPERATIONS.has(rule.operation)) errors.push(`ownership: route ${k} has invalid operation ${String(rule.operation)}`);
    declared.set(k, rule);
  }
  for (const [k, liveRoute] of live) {
    const rule = declared.get(k);
    if (!rule) {
      errors.push(`ownership: route '${k}' missing from ROUTE_OWNERSHIP (run \`make tokens\`)`);
      continue;
    }
    if (liveRoute.owner && rule.owner !== liveRoute.owner) {
      errors.push(`ownership: route '${k}' owner mismatch (generated '${rule.owner}' vs live '${liveRoute.owner}')`);
    }
    if (liveRoute.kind && rule.kind !== liveRoute.kind) {
      errors.push(`ownership: route '${k}' kind mismatch (generated '${rule.kind}' vs live '${liveRoute.kind}')`);
    }
    if (liveRoute.operation && rule.operation !== liveRoute.operation) {
      errors.push(`ownership: route '${k}' operation mismatch (generated '${rule.operation}' vs live '${liveRoute.operation}')`);
    }
  }
  for (const k of declared.keys()) {
    if (!live.has(k)) errors.push(`ownership: stale route '${k}' in ROUTE_OWNERSHIP (not registered on hub; run \`make tokens\`)`);
  }
  // Verify matchRoute resolves every declared route's sample path to its declared owner.
  for (const rule of rules) {
    const sample = rule.path.replace(/:([A-Za-z_]+)/g, 'sample').replace(/\/\*$/, '/nested/path');
    const method = rule.method === 'ALL' ? 'GET' : rule.method;
    const matched = matchRoute(method, sample);
    if (!matched || matched.owner !== rule.owner) {
      errors.push(`ownership: matchRoute(${method}, ${sample}) returned ${matched?.owner ?? 'undefined'}, expected ${rule.owner}`);
    }
  }
  if (root && WS_ENDPOINTS.length === 0) errors.push('ownership: WS_ENDPOINTS is empty');
  return errors;
}

/** Checks inbound and outbound /ws and /api/ui/ws events against WS_EVENTS. */
export function checkWsEvents(
  inboundByChannel: Record<EventChannel, readonly string[]>,
  events: readonly WsEventOwnership[],
  outboundByChannel?: Record<EventChannel, readonly WsEventOwnership[]>,
): string[] {
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const e of events) {
    const k = `${e.channel} ${e.direction} ${e.type}`;
    if (seen.has(k)) errors.push(`ownership: duplicate WS event '${k}'`);
    if (!VALID_OWNERS.has(e.owner)) errors.push(`ownership: WS event '${k}' has invalid owner ${String(e.owner)}`);
    if (!VALID_DIRECTIONS.has(e.direction)) errors.push(`ownership: WS event '${k}' has invalid direction ${String(e.direction)}`);
    if (!VALID_CHANNELS.has(e.channel)) errors.push(`ownership: WS event '${k}' has invalid channel ${String(e.channel)}`);
    if (e.channel === '/api/ui/ws' && e.owner !== 'ui') errors.push(`ownership: /api/ui/ws event '${e.type}' must have owner 'ui'`);
    seen.add(k);
  }
  // Bidirectional check for live registered inbound handlers per channel.
  for (const channel of ['/ws', '/api/ui/ws'] as const) {
    const live = new Set(inboundByChannel[channel]);
    const declared = new Set(events.filter((e) => e.channel === channel && e.direction === 'in').map((e) => e.type));
    for (const t of live) {
      if (!declared.has(t)) errors.push(`ownership: inbound ${channel} event '${t}' missing from WS_EVENTS`);
    }
    for (const t of declared) {
      if (!live.has(t)) errors.push(`ownership: stale inbound ${channel} event '${t}' in WS_EVENTS`);
    }
  }
  // Bidirectional check for declaratively registered outbound events per channel.
  if (outboundByChannel) {
    for (const channel of ['/ws', '/api/ui/ws'] as const) {
      const live = new Map(outboundByChannel[channel].map((e) => [e.type, e.owner]));
      const declared = new Map(events.filter((e) => e.channel === channel && e.direction === 'out').map((e) => [e.type, e.owner]));
      for (const [t, owner] of live) {
        if (!declared.has(t)) errors.push(`ownership: outbound ${channel} event '${t}' missing from WS_EVENTS`);
        else if (declared.get(t) !== owner) {
          errors.push(`ownership: outbound ${channel} event '${t}' owner mismatch ('${declared.get(t)}' vs '${owner}')`);
        }
      }
      for (const t of declared.keys()) {
        if (!live.has(t)) errors.push(`ownership: stale outbound ${channel} event '${t}' in WS_EVENTS`);
      }
    }
  }
  return errors;
}

/** Verifies generated `backend/kernel/ownership.ts` on disk matches live metadata. */
export function checkOwnershipFileSync(root: string, data: CollectedOwnership): string[] {
  const abs = join(root, OWNERSHIP_REL_PATH);
  const expected = renderOwnershipModule(data);
  let actual: string;
  try {
    actual = readFileSync(abs, 'utf8');
  } catch (e) {
    return [`${OWNERSHIP_REL_PATH}: missing or unreadable (${(e as Error).message}); run \`make tokens\``];
  }
  const errors: string[] = [];
  if (actual !== expected) {
    errors.push(
      `${OWNERSHIP_REL_PATH}: generated file is out of date; run \`make tokens\` (or \`cd backend && bun scripts/ownership.ts --write\`)`,
    );
  }
  return errors;
}

/** Runs all hub-split ownership and dependency direction checks on the repository. */
export function runAllOwnershipChecks(root = REPO_ROOT): string[] {
  const data = collectOwnershipData();
  return [
    ...checkSettingsOwnership(data.modules, root),
    ...checkRouteOwnership(data.routes, ROUTE_OWNERSHIP, root),
    ...checkWsEvents(data.inboundByChannel, WS_EVENTS, data.outboundByChannel),
    ...data.featureInboundErrors,
    ...checkOwnershipFileSync(root, data),
    ...checkUiDependencyDirection(root),
  ];
}

if (import.meta.main) {
  const write = process.argv.includes('--write');
  if (write) {
    const data = collectOwnershipData();
    if (data.featureInboundErrors.length > 0) {
      for (const e of data.featureInboundErrors) console.error(e);
      process.exit(1);
    }
    const outPath = join(REPO_ROOT, OWNERSHIP_REL_PATH);
    writeFileSync(outPath, renderOwnershipModule(data), 'utf8');
    console.log(`wrote ${OWNERSHIP_REL_PATH} (routes=${data.routes.length}, wsEvents=${data.wsEvents.length})`);
    process.exit(0);
  }
  const errors = runAllOwnershipChecks(REPO_ROOT);
  for (const e of errors) console.error(e);
  process.exit(errors.length ? 1 : 0);
}
