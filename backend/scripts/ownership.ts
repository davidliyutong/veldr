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
//   4. UI-side modules (`kernel/ownership.ts`, `kernel/ui/`, `kernel/webapps/`,
//      `kernel/config/ui/`, `kernel/config/keybindings/`) respect dependency
//      direction: `ownership.ts` has zero imports, and no UI-side module
//      imports backend internal modules directly.
//
// Usage:
//   cd backend && bun scripts/ownership.ts --write   # regenerate kernel/ownership.ts
//   cd backend && bun scripts/ownership.ts           # verify (run in scripts/check.sh)
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, normalize, relative } from 'node:path';
import { REPO_ROOT } from '#shared/lib/repo.ts';
import { discard } from '#shared/lib/log.ts';
import { Access, OPERATIONS, type Operation } from '#kernel/access/index.ts';
import { noAudit } from '#kernel/audit.ts';
import { Keybindings } from '#kernel/config/keybindings/index.ts';
import { hubModules } from '#kernel/config/registry.ts';
import { Settings, type Module } from '#kernel/config/settings/index.ts';
import { UI } from '#kernel/config/ui/index.ts';
import { createHub } from '#kernel/hub.ts';
import type { DeclaredRoute } from '#kernel/http/app.ts';
import { Guard } from '#kernel/http/guard.ts';
import { Machines } from '#kernel/machines/manager.ts';
import { Registry } from '#kernel/machines/registry.ts';
import {
  matchRoute,
  ROUTE_OWNERSHIP,
  WS_ENDPOINTS,
  WS_EVENTS,
  type EventChannel,
  type RouteOwnership,
  type WsEventOwnership,
} from '#kernel/ownership.ts';
import { describedFeatures, hostRoutes } from '#hosts/common/compose.ts';

export const OWNERSHIP_REL_PATH = 'backend/kernel/ownership.ts';

const VALID_OWNERS = new Set(['ui', 'backend']);
const VALID_KINDS = new Set(['http', 'ws', 'proxy']);
const VALID_DIRECTIONS = new Set(['in', 'out']);
const VALID_CHANNELS = new Set<EventChannel>(['/ws', '/api/ui/ws']);
const VALID_OPERATIONS = new Set<string>(OPERATIONS);

/** Backend internal prefixes that UI-side modules must never import. */
export const FORBIDDEN_BACKEND_IMPORTS: readonly string[] = [
  'backend/features/',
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

/** UI-side source roots under backend/ subject to dependency direction checks. */
export const UI_SIDE_PATHS: readonly string[] = [
  'backend/kernel/ownership.ts',
  'backend/kernel/ui',
  'backend/kernel/webapps',
  'backend/kernel/config/ui',
  'backend/kernel/config/keybindings',
];

const PACKAGE_ALIASES: Record<string, string> = {
  '#shared/': 'backend/shared/',
  '#kernel/': 'backend/kernel/',
  '#machine/': 'backend/machine/',
  '#features/': 'backend/features/',
  '#hosts/': 'backend/hosts/',
};

export interface CollectedOwnership {
  readonly modules: readonly Module[];
  readonly routes: readonly RouteOwnership[];
  readonly wsEvents: readonly WsEventOwnership[];
  readonly pluginOperations: Readonly<Record<string, Operation>>;
  readonly inboundByChannel: Record<EventChannel, readonly string[]>;
  readonly outboundByChannel: Record<EventChannel, readonly WsEventOwnership[]>;
  readonly featureInboundErrors: readonly string[];
}

/** Walks path (file or directory) and collects non-test .ts files. */
function collectTsFiles(absPath: string): string[] {
  let st;
  try {
    st = statSync(absPath);
  } catch {
    return [];
  }
  if (st.isFile()) return absPath.endsWith('.ts') && !absPath.endsWith('.test.ts') ? [absPath] : [];
  const out: string[] = [];
  for (const name of readdirSync(absPath)) {
    if (name === 'node_modules' || name === 'testdata') continue;
    const child = join(absPath, name);
    const cst = statSync(child);
    if (cst.isDirectory()) out.push(...collectTsFiles(child));
    else if (name.endsWith('.ts') && !name.endsWith('.test.ts') && name !== 'testing.ts') out.push(child);
  }
  return out.sort();
}

/** Strips line and block comments while preserving string literals. */
export function stripComments(src: string): string {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    const next = src[i + 1];
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      out += ch;
      i++;
      while (i < src.length) {
        const c = src[i]!;
        out += c;
        i++;
        if (c === '\\' && i < src.length) {
          out += src[i]!;
          i++;
        } else if (c === quote) {
          break;
        }
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') out += '\n';
        i++;
      }
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/** Extracts all import/export-from/dynamic-import/require specifiers from TS source. */
export function extractSpecifiers(src: string): string[] {
  const clean = stripComments(src);
  const out: string[] = [];
  const patterns = [
    /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /\b(?:import|require)\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const re of patterns) {
    for (const m of clean.matchAll(re)) out.push(m[1]!);
  }
  return out;
}

/** Resolves a TS import specifier in relFile (repo-relative) to a repo-relative
 * path if it targets backend/, or returns undefined for external/node packages. */
export function resolveBackendImport(relFile: string, specifier: string): string | undefined {
  for (const [alias, target] of Object.entries(PACKAGE_ALIASES)) {
    if (specifier.startsWith(alias)) return normalize(target + specifier.slice(alias.length)).replaceAll('\\', '/');
  }
  if (specifier.startsWith('.')) {
    const resolved = normalize(join(dirname(relFile), specifier)).replaceAll('\\', '/');
    return resolved.startsWith('backend/') ? resolved : undefined;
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
    for (const abs of collectTsFiles(join(root, rel))) {
      const relFile = relative(root, abs).replaceAll('\\', '/');
      const specifiers = extractSpecifiers(readFileSync(abs, 'utf8'));
      if (relFile === OWNERSHIP_REL_PATH && specifiers.length > 0) {
        errors.push(`${relFile}: ownership registry must have zero imports (found: ${specifiers.join(', ')})`);
        continue;
      }
      for (const spec of specifiers) {
        const target = resolveBackendImport(relFile, spec);
        if (target && isForbiddenBackendImport(target)) {
          errors.push(`${relFile}: UI-side module must not import backend internal module '${spec}' (${target})`);
        }
      }
    }
  }
  return errors;
}

/** Checks every setting has owner and ui => app, UI declares only owner 'ui',
 * and backend code never reads UI settings. */
export function checkSettingsOwnership(modules: readonly Module[], root?: string, uiModule: Module = UI): string[] {
  const errors: string[] = [];
  for (const [key, def] of Object.entries(uiModule.settings)) {
    if (def.owner !== 'ui') {
      errors.push(`UI setting ${key}: kernel/config/ui may declare only owner 'ui' settings (got '${String(def.owner)}')`);
    }
  }
  const settings = new Settings('', { modules });
  const defs = settings.defs();
  if (defs.length < 50) errors.push(`settings: expected at least 50 settings, found ${defs.length}`);
  const uiKeys = new Set<string>();
  for (const d of defs) {
    if (!VALID_OWNERS.has(d.owner)) errors.push(`setting ${d.key}: invalid owner ${String(d.owner)}`);
    if (d.owner === 'ui' && d.scope !== 'app') errors.push(`setting ${d.key}: owner 'ui' must have scope 'app' (got '${d.scope}')`);
    if (d.scope !== 'app' && d.owner !== 'backend')
      errors.push(`setting ${d.key}: scope '${d.scope}' must have owner 'backend' (got '${d.owner}')`);
    if (d.owner === 'ui') uiKeys.add(d.key);
  }
  if (root) {
    const scanRoots = ['backend/features', 'backend/hosts/common/compose.ts', 'backend/kernel/hub.ts'];
    const readRe = /\bsettings\.(?:get|bool|string|number)\(\s*['"]([^'"]+)['"]/g;
    for (const rel of scanRoots) {
      for (const abs of collectTsFiles(join(root, rel))) {
        const relFile = relative(root, abs).replaceAll('\\', '/');
        const clean = stripComments(readFileSync(abs, 'utf8'));
        for (const m of clean.matchAll(readRe)) {
          const key = m[1]!;
          if (uiKeys.has(key)) errors.push(`${relFile}: backend code reads UI-owned setting '${key}'`);
        }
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
    ...(r.isBootstrapRead ? { isBootstrapRead: true } : {}),
    ...(r.perMachinePlugin ? { perMachinePlugin: r.perMachinePlugin } : {}),
    ...(r.machineParam ? { machineParam: r.machineParam } : {}),
    ...(r.pluginTag ? { pluginTag: r.pluginTag } : {}),
  };
}

/** Composes the hub in memory and extracts declarative routes, /ws events and
 * plugin operations directly from `defineFeature`, `ctx.meta`/`routeMeta` and
 * `Pages` — zero source-text regex scraping. */
export function collectOwnershipData(): CollectedOwnership {
  const features = describedFeatures();
  const modules = hubModules(features);
  const settings = new Settings('', { modules });
  const hub = createHub({
    guard: new Guard({ allowedOrigins: [], logger: discard }),
    audit: noAudit,
    access: new Access(),
    logger: discard,
    machines: new Machines({
      specs: [],
      registry: Registry.memory(),
      logger: discard,
      dial: () => Promise.reject(new Error('no machines')),
    }),
    settings,
    features,
  });
  const stop = hostRoutes(hub, { settings, keybindings: new Keybindings(''), sshLogin: true });
  stop();

  const routes = hub.http.declaredRoutes().map(toRouteOwnership).sort(cmpRoute);
  const wsEvents = [...hub.uiPages.declaredEvents('/api/ui/ws'), ...hub.pages.declaredEvents('/ws')].sort(cmpWsEvent);

  const pluginOpsEntries: Array<[string, Operation]> = [];
  for (const f of features) {
    if (!f.operation || !VALID_OPERATIONS.has(f.operation)) {
      throw new Error(`ownership: feature '${f.id}' is missing a valid declarative operation (got '${String(f.operation)}')`);
    }
    pluginOpsEntries.push([f.id, f.operation]);
  }
  pluginOpsEntries.sort(([a], [b]) => cmpStr(a, b));
  const pluginOperations = Object.fromEntries(pluginOpsEntries) as Record<string, Operation>;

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
    pluginOperations,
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
  if (rule.isBootstrapRead) extras.push('isBootstrapRead: true');
  if (rule.perMachinePlugin) extras.push(`perMachinePlugin: '${rule.perMachinePlugin}'`);
  if (rule.machineParam) extras.push(`machineParam: '${rule.machineParam}'`);
  if (rule.pluginTag) extras.push(`pluginTag: '${rule.pluginTag}'`);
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
export function renderOwnershipModule(data: Pick<CollectedOwnership, 'routes' | 'wsEvents' | 'pluginOperations'>): string {
  const opUnion = OPERATIONS.map((op) => `'${op}'`).join('\n  | ');
  const pluginOpsLines = Object.entries(data.pluginOperations)
    .sort(([a], [b]) => cmpStr(a, b))
    .map(([id, op]) => `  ${/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(id) ? id : `'${id}'`}: '${op}',`)
    .join('\n');
  const routeLines = [...data.routes].sort(cmpRoute).map(formatRouteCall).join('\n');
  const eventLines = [...data.wsEvents].sort(cmpWsEvent).map(formatEventCall).join('\n');

  return `// GENERATED by \`make tokens\` (\`cd backend && bun scripts/ownership.ts --write\`).
// Do not edit by hand: declare route metadata in place via \`defineFeature\`,
// \`ctx.route\`, \`ctx.meta\` or \`routeMeta\`, and /ws events in \`protocol.ts\`.
//
// Machine-readable ownership & access-target registry for the hub's two halves
// (docs/architecture.md): every HTTP route, WebSocket endpoint, reverse-proxy
// subtree, and /ws or /api/ui/ws event carries an explicit owner ('ui' | 'backend')
// and backend operation category. The UI's static files are no route of the hub:
// the desktop shell serves them from its own resources (isShellAsset).
//
// Zero imports: Electron's main process (desktop/src/remoteRouter.ts), the
// access target classifier (kernel/access/target.ts), the backend API contract
// snapshot generator (spec/hub-api/), and scripts/check.sh all import this
// module directly without pulling in Hono, SQLite, or backend features.

/** Which half of the hub owns a route, WebSocket channel, event, or setting. */
export type Owner = 'ui' | 'backend';

/** Endpoint transport kind: plain HTTP, WebSocket upgrade, or HTTP+WS proxy. */
export type EndpointKind = 'http' | 'ws' | 'proxy';

/** Backend operation category (mirrors kernel/access/types.ts Operation without imports). */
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
  readonly isBootstrapRead?: boolean;
  readonly perMachinePlugin?: string;
  readonly machineParam?: string;
  readonly pluginTag?: string;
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
  ...(extra?.isBootstrapRead ? { isBootstrapRead: true } : {}),
  ...(extra?.perMachinePlugin ? { perMachinePlugin: extra.perMachinePlugin } : {}),
  ...(extra?.machineParam ? { machineParam: extra.machineParam } : {}),
  ...(extra?.pluginTag ? { pluginTag: extra.pluginTag } : {}),
});

const ev = (type: string, direction: EventDirection, owner: Owner, channel: EventChannel = '/ws'): WsEventOwnership => ({
  type,
  direction,
  owner,
  channel,
});

/** Default operation category of each registered feature/plugin (derived from \`defineFeature\`). */
export const PLUGIN_OPERATIONS: Readonly<Record<string, RouteOperation>> = {
${pluginOpsLines}
};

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
    console.log(
      `wrote ${OWNERSHIP_REL_PATH} (routes=${data.routes.length}, wsEvents=${data.wsEvents.length}, plugins=${Object.keys(data.pluginOperations).length})`,
    );
    process.exit(0);
  }
  const errors = runAllOwnershipChecks(REPO_ROOT);
  for (const e of errors) console.error(e);
  process.exit(errors.length ? 1 : 0);
}
