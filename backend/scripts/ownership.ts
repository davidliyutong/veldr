// Verifies the hub's UI-side vs backend split (PLAN.md §4.2, docs/architecture.md):
//   1. Every setting has an explicit owner ('ui' | 'backend'), every UI-owned
//      setting has scope 'app', every machine-scoped setting belongs to backend,
//      and backend code never reads a UI-owned setting.
//   2. Every HTTP route, WebSocket endpoint, and proxy subtree of the composed
//      hub is listed in backend/kernel/ownership.ts (ROUTE_OWNERSHIP) with an
//      explicit owner, with no missing or stale entries, and every WebSocket
//      upgrade site maps to a 'ws' or 'proxy' entry.
//   3. Every /ws and /api/ui/ws event (inbound handlers from live Pages +
//      outbound message literals scanned from backend sources) is tagged in
//      WS_EVENTS, with /api/ui/ws restricted to owner 'ui'.
//   4. UI-side modules (kernel/ownership.ts, kernel/ui/, kernel/config/ui/,
//      kernel/config/keybindings/) respect dependency
//      direction: ownership.ts has zero imports, and no UI-side module imports
//      backend internal modules directly.
//
// Run by scripts/check.sh (`cd backend && bun scripts/ownership.ts`).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, normalize, relative } from 'node:path';
import { REPO_ROOT } from '#shared/lib/repo.ts';
import { discard } from '#shared/lib/log.ts';
import { Access } from '#kernel/access/index.ts';
import { noAudit } from '#kernel/audit.ts';
import { Keybindings } from '#kernel/config/keybindings/index.ts';
import { hubModules } from '#kernel/config/registry.ts';
import { Settings, type Module } from '#kernel/config/settings/index.ts';
import { UI } from '#kernel/config/ui/index.ts';
import { createHub } from '#kernel/hub.ts';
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

const VALID_OWNERS = new Set(['ui', 'backend']);
const VALID_KINDS = new Set(['http', 'ws', 'proxy']);
const VALID_DIRECTIONS = new Set(['in', 'out']);
const VALID_CHANNELS = new Set<EventChannel>(['/ws', '/api/ui/ws']);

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

/** Strips line and block comments while preserving string literals so regex
 * scans do not trip over comments. */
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
      if (relFile === 'backend/kernel/ownership.ts' && specifiers.length > 0) {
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

/** Checks every composed HTTP/WS/proxy route matches ROUTE_OWNERSHIP bidirectionally. */
export function checkRouteOwnership(
  hubRoutes: ReadonlyArray<{ method: string; path: string }>,
  rules: readonly RouteOwnership[],
  root?: string,
): string[] {
  const errors: string[] = [];
  const live = new Set<string>();
  for (const { method, path } of hubRoutes) {
    // Global guard middleware (app.use in kernel/http/app.ts) is not an endpoint.
    if (method === 'ALL' && path === '/*') continue;
    live.add(`${method} ${path}`);
  }
  const declared = new Map<string, RouteOwnership>();
  for (const rule of rules) {
    const k = `${rule.method} ${rule.path}`;
    if (declared.has(k)) errors.push(`ownership: duplicate route entry ${k}`);
    if (!VALID_OWNERS.has(rule.owner)) errors.push(`ownership: route ${k} has invalid owner ${String(rule.owner)}`);
    if (!VALID_KINDS.has(rule.kind)) errors.push(`ownership: route ${k} has invalid kind ${String(rule.kind)}`);
    declared.set(k, rule);
  }
  for (const k of live) {
    if (!declared.has(k)) errors.push(`ownership: route '${k}' missing from ROUTE_OWNERSHIP (backend/kernel/ownership.ts)`);
  }
  for (const k of declared.keys()) {
    if (!live.has(k)) errors.push(`ownership: stale route '${k}' in ROUTE_OWNERSHIP (not registered on hub)`);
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
  // Every WebSocket upgrade site in backend source must correspond to a ws/proxy rule.
  if (root) {
    const upgradeFiles: string[] = [];
    for (const rel of ['backend/kernel', 'backend/features']) {
      for (const abs of collectTsFiles(join(root, rel))) {
        const clean = stripComments(readFileSync(abs, 'utf8'));
        if (/\.(?:env\.)?upgrade\(/.test(clean)) upgradeFiles.push(relative(root, abs).replaceAll('\\', '/'));
      }
    }
    const wsCount = rules.filter((r) => r.kind === 'ws' || r.kind === 'proxy').length;
    if (upgradeFiles.length > wsCount) {
      errors.push(
        `ownership: found ${upgradeFiles.length} WebSocket upgrade sites (${upgradeFiles.join(', ')}) but only ${wsCount} ws/proxy routes`,
      );
    }
    if (WS_ENDPOINTS.length === 0) errors.push('ownership: WS_ENDPOINTS is empty');
  }
  return errors;
}

/** Scans backend sources for outbound /ws and /api/ui/ws event type literals. */
export function scanOutboundWsEvents(root: string): Set<string> {
  const found = new Set<string>();
  const scanRoots = [
    'backend/kernel/pages.ts',
    'backend/kernel/hub.ts',
    'backend/kernel/config/routes.ts',
    'backend/kernel/ui/routes.ts',
    'backend/kernel/webapps/routes.ts',
    'backend/features',
  ];
  const patterns = [
    /\b(?:pages|uiPages|legacyPages\??)\.broadcast\(\s*\{\s*t:\s*['"]([^'"]+)['"]/g,
    /\bp\.send\(\s*\{\s*t:\s*['"]([^'"]+)['"]/g,
    /\bconst\s+msg\s*=\s*\{\s*t:\s*['"]([^'"]+)['"]/g,
    /\bev\(\s*['"](bridge\.[a-z]+)['"]/g,
    /\bthis\.broadcast\(\s*\{\s*t:\s*['"](bridge\.[a-z]+)['"]/g,
  ];
  for (const rel of scanRoots) {
    for (const abs of collectTsFiles(join(root, rel))) {
      const clean = stripComments(readFileSync(abs, 'utf8'));
      for (const re of patterns) {
        for (const m of clean.matchAll(re)) found.add(m[1]!);
      }
      // bridge.ts computes bridge.leave / bridge.close with a ternary.
      if (abs.endsWith('/vscode/bridge.ts')) {
        for (const m of clean.matchAll(/['"](bridge\.[a-z]+)['"]/g)) found.add(m[1]!);
      }
      // downloads.ts constructs DownloadEvent with t: 'download'.
      if (abs.endsWith('/files/downloads.ts') && clean.includes("t: 'download'")) {
        found.add('download');
      }
    }
  }
  return found;
}

/** Checks inbound and outbound /ws and /api/ui/ws events against WS_EVENTS. */
export function checkWsEvents(
  inboundByChannel: Record<EventChannel, readonly string[]>,
  events: readonly WsEventOwnership[],
  root?: string,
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
  // Outbound event check against scanned source literals.
  if (root) {
    const emitted = scanOutboundWsEvents(root);
    const declaredOut = new Set(events.filter((e) => e.direction === 'out').map((e) => e.type));
    for (const t of emitted) {
      if (!declaredOut.has(t)) errors.push(`ownership: outbound /ws event '${t}' missing from WS_EVENTS`);
    }
    for (const t of declaredOut) {
      if (!emitted.has(t)) errors.push(`ownership: stale outbound /ws event '${t}' in WS_EVENTS`);
    }
  }
  return errors;
}

/** Runs all hub-split ownership and dependency direction checks on the repository. */
export function runAllOwnershipChecks(root = REPO_ROOT): string[] {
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

  return [
    ...checkSettingsOwnership(modules, root),
    ...checkRouteOwnership(hub.http.app.routes, ROUTE_OWNERSHIP, root),
    ...checkWsEvents({ '/ws': hub.pages.handledTypes(), '/api/ui/ws': hub.uiPages.handledTypes() }, WS_EVENTS, root),
    ...checkUiDependencyDirection(root),
  ];
}

if (import.meta.main) {
  const errors = runAllOwnershipChecks(REPO_ROOT);
  for (const e of errors) console.error(e);
  process.exit(errors.length ? 1 : 0);
}
