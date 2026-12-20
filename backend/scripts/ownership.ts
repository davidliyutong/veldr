// Generates and verifies the hub's UI-side vs backend ownership registry
// (`backend/kernel/ownership.ts`; docs/architecture.md):
//   1. Every setting has an explicit owner ('ui' | 'backend'), every UI-owned
//      setting has scope 'app', every machine-scoped setting belongs to backend,
//      and backend code never reads a UI-owned setting.
//   2. Catalog routes describe both halves without starting the hub.
//   3. Events distinguish the two channels.
//   4. UI-side modules, including plugins declared with owner 'ui',
//      never import backend internals.
//
// Usage:
//   cd backend && bun scripts/ownership.ts --write   # regenerate kernel/ownership.ts
//   cd backend && bun scripts/ownership.ts           # verify (run in scripts/check.sh)
import { format } from 'prettier';
import { traverseFast } from '@babel/types';
import { collectTsFiles, isBackendTest, parseSource, extractImports, literal, propertyName, REPO_BACKEND_ALIASES } from './import-graph.ts';
import { declarations } from '#hosts/common/declarations.ts';
import { events, modules, routes as catalogRoutes } from '#hosts/common/catalog.ts';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, normalize, relative } from 'node:path';
import { REPO_ROOT } from '#shared/lib/repo.ts';
import { OPERATIONS } from '#shared/plugins/operations.ts';
import { Settings, type Module } from '#kernel/config/settings/index.ts';
import { UI } from '#kernel/config/ui/index.ts';
import { checkClaims } from '#kernel/plugins/routes.ts';
import type { DeclaredRoute } from '#kernel/http/app.ts';
import type { EventChannel, WsEventOwnership } from '#kernel/http/contract.ts';

type RouteOwnership = DeclaredRoute & Required<Pick<DeclaredRoute, 'operation'>>;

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
  'backend/kernel/plugins/',
  'backend/kernel/pty.ts',
  'backend/kernel/config/routes.ts',
];

const uiPluginRoots = declarations.filter((p) => p.owner === 'ui').map((p) => 'plugins/' + p.id);

export interface CollectedOwnership {
  readonly modules: readonly Module[];
  readonly routes: readonly RouteOwnership[];
  readonly wsEvents: readonly WsEventOwnership[];
  readonly inboundByChannel: Record<EventChannel, readonly string[]>;
  readonly outboundByChannel: Record<EventChannel, readonly WsEventOwnership[]>;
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

/** Checks UI-side dependency direction under root, of the core's UI-side
 * modules and those of the hub plugins (`plugins/<id>`) the UI owns. */
export function checkUiDependencyDirection(root: string, plugins: readonly string[] = uiPluginRoots): string[] {
  const errors: string[] = [];
  const uiPaths = [
    OWNERSHIP_REL_PATH,
    'backend/kernel/ui',
    'backend/kernel/config/ui',
    'backend/kernel/config/keybindings',
    ...plugins.flatMap((path) => [path + '/hub', path + '/shared']),
  ];
  for (const rel of uiPaths) {
    const plugin = plugins.find((path) => rel.startsWith(path + '/'));
    for (const abs of productionSources(join(root, rel))) {
      const relFile = relative(root, abs).replaceAll('\\', '/');
      const specifiers = extractImports(parseSource(readFileSync(abs, 'utf8'), relFile)).map((ref) => ref.specifier);
      if ((relFile === OWNERSHIP_REL_PATH || (plugin && relFile === plugin + '/shared/contract.ts')) && specifiers.length > 0) {
        errors.push(`${relFile}: must have zero imports (found: ${specifiers.join(', ')})`);
        continue;
      }
      for (const spec of specifiers) {
        const target = resolveBackendImport(relFile, spec);
        if (plugin && (target?.startsWith(rel + '/') || target?.startsWith(plugin + '/shared/') || target === plugin + '/manifest.gen.ts'))
          continue;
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

export function collectOwnershipData(): CollectedOwnership {
  checkClaims(catalogRoutes.map(({ route, plugin }) => ({ ...route, feature: plugin?.id ?? '<host>' })));
  const routes = catalogRoutes.map(({ route }) => toRouteOwnership(route)).sort(cmpRoute);
  const wsEvents = [...events].sort(cmpWsEvent);
  const inbound = (channel: EventChannel) => wsEvents.filter((e) => e.channel === channel && e.direction === 'in').map((e) => e.type);
  const outbound = (channel: EventChannel) => wsEvents.filter((e) => e.channel === channel && e.direction === 'out');
  return {
    modules,
    routes,
    wsEvents,
    inboundByChannel: { '/ws': inbound('/ws'), '/api/ui/ws': inbound('/api/ui/ws') },
    outboundByChannel: { '/ws': outbound('/ws'), '/api/ui/ws': outbound('/api/ui/ws') },
  };
}

// This snapshot is evidence for checks and developer tools. The hub and
// desktop do not import it, even for types.
export function renderOwnershipModule(data: Pick<CollectedOwnership, 'routes' | 'wsEvents'>) {
  const rows = (items: readonly unknown[]) => items.map((item) => '  ' + JSON.stringify(item) + ',').join('\n');
  return format(
    [
      '// Generated by make tokens for catalog checks. No runtime consumers.',
      'export const ROUTE_OWNERSHIP = [',
      rows([...data.routes].sort(cmpRoute)),
      '] as const;',
      '',
      'export const WS_EVENTS = [',
      rows([...data.wsEvents].sort(cmpWsEvent)),
      '] as const;',
      '',
    ].join('\n'),
    { parser: 'typescript', printWidth: 140, singleQuote: true },
  );
}

/** Checks every composed HTTP/WS/proxy route matches ROUTE_OWNERSHIP bidirectionally. */
export function checkRouteOwnership(
  hubRoutes: ReadonlyArray<{ method: string; path: string; owner?: string; kind?: string; operation?: string }>,
  rules: readonly RouteOwnership[],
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
export async function checkOwnershipFileSync(root: string, data: CollectedOwnership): Promise<string[]> {
  const abs = join(root, OWNERSHIP_REL_PATH);
  const expected = await renderOwnershipModule(data);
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
export async function runAllOwnershipChecks(root = REPO_ROOT): Promise<string[]> {
  const data = collectOwnershipData();
  const errors = [
    ...checkSettingsOwnership(data.modules, root),
    ...(await checkOwnershipFileSync(root, data)),
    ...checkUiDependencyDirection(root),
  ];
  if (errors.length) return errors;
  // Generation must also work on a checkout without any generated files.
  const { ROUTE_OWNERSHIP, WS_EVENTS } = await import('#kernel/ownership.ts');
  errors.push(
    ...checkRouteOwnership(data.routes, ROUTE_OWNERSHIP),
    ...checkWsEvents(data.inboundByChannel, WS_EVENTS, data.outboundByChannel),
  );
  return errors;
}

if (import.meta.main) {
  const write = process.argv.includes('--write');
  if (write) {
    const data = collectOwnershipData();
    const outPath = join(REPO_ROOT, OWNERSHIP_REL_PATH);
    writeFileSync(outPath, await renderOwnershipModule(data), 'utf8');
    console.log(`wrote ${OWNERSHIP_REL_PATH} (routes=${data.routes.length}, wsEvents=${data.wsEvents.length})`);
    process.exit(0);
  }
  const errors = await runAllOwnershipChecks(REPO_ROOT);
  for (const e of errors) console.error(e);
  process.exit(errors.length ? 1 : 0);
}
