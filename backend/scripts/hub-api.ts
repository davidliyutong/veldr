// The core and each plugin own separate parts of one API. Both the
// live and the on-disk snapshot use the same deterministic projection.
// Run with --write to regenerate or --check to compare.
import { hostEvents, hostRoutes } from '#hosts/common/host-declarations.ts';
import { routes as catalogRoutes } from '#hosts/common/catalog.ts';
import { declarations } from '#hosts/common/declarations.ts';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { REPO_ROOT } from '#shared/lib/repo.ts';
import type { WireProtocol } from '#kernel/plugins/declarations.ts';
import { pluginProtocol } from '../../packages/client-core/src/plugins.ts';
import { FORWARD_CAPABILITY, HUBLINK_API_VERSION, HUBLINK_PROTO_VERSION } from '#shared/proto/hublink/hello.ts';
import { KERNEL_ERROR_CODES } from '#kernel/error-codes.ts';
import { collectCapabilities, coreCapabilities, pluginCapabilities } from '#kernel/hublink/capabilities.ts';
import type { EndpointKind } from '#kernel/http/contract.ts';
import { ROUTE_OWNERSHIP } from '#kernel/ownership.ts';

export const SNAPSHOT_REL_PATH = 'spec/hub-api/snapshot.json';

export interface RouteContract {
  readonly method: string;
  readonly path: string;
  readonly kind: EndpointKind;
}

export interface HubApiSnapshot {
  readonly schemaVersion: 1;
  readonly api: number;
  readonly proto: number;
  readonly capabilities: readonly string[];
  readonly routes: readonly RouteContract[];
  readonly proxies: readonly RouteContract[];
  readonly wsEvents: {
    readonly in: readonly string[];
    readonly out: readonly string[];
  };
  readonly protocols: Readonly<Record<string, WireProtocol>>;
  readonly errorCodes: readonly string[];
}

export interface HubApiDiff {
  readonly breaking: readonly string[];
  readonly additive: readonly string[];
  readonly apiDecreased: boolean;
  readonly requiresApiBump: boolean;
  readonly inSync: boolean;
}

const sortUnique = (items: Iterable<string>): string[] => [...new Set(items)].sort();

/** Builds the deterministic machine-readable backend API contract snapshot
 * directly from the compiled catalog and declarative protocol definitions. */
function snapshotParts() {
  const liveRoutes = catalogRoutes.map(({ route }) => route);
  const liveMap = new Map(liveRoutes.map((r) => [`${r.method} ${r.path}`, r]));
  const ownershipMap = new Map(ROUTE_OWNERSHIP.map((r) => [`${r.method} ${r.path}`, r]));

  for (const [k, rule] of ownershipMap) {
    if (!liveMap.has(k)) {
      throw new Error(`hub-api: route '${k}' in ROUTE_OWNERSHIP is not registered on the composed hub (run \`make tokens\`)`);
    }
    const live = liveMap.get(k)!;
    if (live.owner !== rule.owner || live.kind !== rule.kind) {
      throw new Error(`hub-api: route '${k}' in ROUTE_OWNERSHIP disagrees with live declaration (run \`make tokens\`)`);
    }
  }
  for (const k of liveMap.keys()) {
    if (!ownershipMap.has(k)) {
      throw new Error(`hub-api: live route '${k}' is missing from ROUTE_OWNERSHIP (run \`make tokens\`)`);
    }
  }

  const parts = new Map<string, ApiPart>();
  for (const plugin of declarations) {
    const events = (plugin.wsEvents ?? []).map((e) => ({ ...e, owner: e.owner ?? plugin.owner ?? 'backend' }));
    parts.set(plugin.id, {
      ...part(plugin.routes, events, plugin.errorCodes ?? []),
      capabilities: pluginCapabilities(plugin),
      protocols: {
        ...plugin.protocols,
        ...(plugin.forward ? { hublinkForward: { lane: 'bulk', capability: FORWARD_CAPABILITY, openFields: ['m', 'port'] } } : {}),
      },
    });
  }
  const core: HubApiSnapshot = {
    schemaVersion: 1,
    api: HUBLINK_API_VERSION,
    proto: HUBLINK_PROTO_VERSION,
    capabilities: coreCapabilities,
    ...part(
      hostRoutes,
      hostEvents.filter((e) => e.channel === '/ws'),
      KERNEL_ERROR_CODES,
    ),
    protocols: { plugins: pluginProtocol() },
  };
  return { core, parts };
}

type ApiPart = Omit<HubApiSnapshot, 'schemaVersion' | 'api' | 'proto'>;
const compareRoutes = (a: RouteContract, b: RouteContract) =>
  a.path !== b.path ? (a.path < b.path ? -1 : 1) : a.method < b.method ? -1 : a.method > b.method ? 1 : 0;

function part(
  input: readonly (RouteContract & { owner: string })[],
  events: readonly { type: string; direction: string; owner: string }[],
  errors: readonly string[],
) {
  const routes = input
    .filter((r) => r.owner === 'backend')
    .map(({ method, path, kind }) => ({ method, path, kind }))
    .sort(compareRoutes);
  const names = (direction: string) =>
    sortUnique(events.filter((e) => e.owner === 'backend' && e.direction === direction).map((e) => e.type));
  return {
    routes,
    proxies: routes.filter((r) => r.kind === 'proxy'),
    wsEvents: { in: names('in'), out: names('out') },
    errorCodes: sortUnique(errors),
  };
}

function aggregate(core: HubApiSnapshot, parts: Iterable<ApiPart>): HubApiSnapshot {
  const all = [core, ...parts];
  const { schemaVersion, api, proto } = core;
  const capabilities = collectCapabilities(all.map((p) => p.capabilities));
  const declared = all.flatMap((p) => Object.entries(p.protocols));
  const protocols = Object.fromEntries(declared.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  const routes = all.flatMap((p) => p.routes).sort(compareRoutes);
  const proxies = all.flatMap((p) => p.proxies).sort(compareRoutes);
  const names = (direction: 'in' | 'out') => all.flatMap((p) => p.wsEvents[direction]).sort();
  const wsEvents = { in: names('in'), out: names('out') };
  for (const keys of [routes.map((r) => r.method + ' ' + r.path), wsEvents.in, wsEvents.out, declared.map(([id]) => id)]) {
    if (new Set(keys).size !== keys.length) throw Error('duplicate hub API claim');
  }
  return {
    schemaVersion,
    api,
    proto,
    capabilities,
    routes,
    proxies,
    wsEvents,
    protocols,
    errorCodes: sortUnique(all.flatMap((p) => p.errorCodes)),
  };
}

export function buildHubApiSnapshot(_root = REPO_ROOT): HubApiSnapshot {
  const { core, parts } = snapshotParts();
  return aggregate(core, parts.values());
}

const shard = (id: string) => 'plugins/' + id + '/hub-api.json';
function readParts(root: string) {
  const read = (path: string) => JSON.parse(readFileSync(join(root, path), 'utf8'));
  const core = read(SNAPSHOT_REL_PATH) as HubApiSnapshot;
  const parts = new Map<string, ApiPart>();
  for (const entry of readdirSync(join(root, 'plugins'), { withFileTypes: true })) {
    if (entry.isDirectory() && existsSync(join(root, shard(entry.name)))) parts.set(entry.name, read(shard(entry.name)));
  }
  return { core, parts };
}

export function readHubApiSnapshot(root = REPO_ROOT) {
  const { core, parts } = readParts(root);
  return aggregate(core, parts.values());
}

function diffStringList(label: string, prev: readonly string[], next: readonly string[], breaking: string[], additive: string[]): void {
  const prevSet = new Set(prev);
  const nextSet = new Set(next);
  for (const x of prev) if (!nextSet.has(x)) breaking.push(`removed ${label}: ${x}`);
  for (const x of next) if (!prevSet.has(x)) additive.push(`added ${label}: ${x}`);
}

/** Compares a baseline (committed) snapshot against the current live snapshot.
 * Any removal or kind/value change of an existing contract item is flagged as
 * breaking and requires bumping `HUBLINK_API_VERSION` (`api`). */
export function diffHubApiSnapshots(baseline: HubApiSnapshot, current: HubApiSnapshot): HubApiDiff {
  const breaking: string[] = [];
  const additive: string[] = [];

  if (current.proto !== baseline.proto) {
    if (current.proto < baseline.proto) breaking.push(`proto version decreased: ${baseline.proto} -> ${current.proto}`);
    else additive.push(`proto version bumped: ${baseline.proto} -> ${current.proto}`);
  }

  diffStringList('capability', baseline.capabilities, current.capabilities, breaking, additive);

  const prevRoutes = new Map(baseline.routes.map((r) => [`${r.method} ${r.path}`, r]));
  const nextRoutes = new Map(current.routes.map((r) => [`${r.method} ${r.path}`, r]));
  for (const [k, r] of prevRoutes) {
    const cur = nextRoutes.get(k);
    if (!cur) breaking.push(`removed route: ${k}`);
    else if (cur.kind !== r.kind) breaking.push(`changed route kind for ${k}: ${r.kind} -> ${cur.kind}`);
  }
  for (const [k] of nextRoutes) {
    if (!prevRoutes.has(k)) additive.push(`added route: ${k}`);
  }

  const prevProxies = new Map(baseline.proxies.map((r) => [`${r.method} ${r.path}`, r]));
  const nextProxies = new Map(current.proxies.map((r) => [`${r.method} ${r.path}`, r]));
  for (const [k] of prevProxies) if (!nextProxies.has(k)) breaking.push(`removed proxy route: ${k}`);
  for (const [k] of nextProxies) if (!prevProxies.has(k)) additive.push(`added proxy route: ${k}`);

  diffStringList('/ws inbound event', baseline.wsEvents.in, current.wsEvents.in, breaking, additive);
  diffStringList('/ws outbound event', baseline.wsEvents.out, current.wsEvents.out, breaking, additive);

  // Names and numbers in a protocol are owned by its declaring plugin.
  // Lists are additive, while removing or reassigning a value is breaking.
  for (const [name, before] of Object.entries(baseline.protocols)) {
    const after = current.protocols[name];
    if (!after) {
      breaking.push('removed protocol: ' + name);
      continue;
    }
    for (const [key, value] of Object.entries(before)) {
      const next = after[key];
      const label = name + '.' + key;
      if (Array.isArray(value) && Array.isArray(next)) {
        diffStringList(label, value, next, breaking, additive);
      } else if (typeof value === 'object' && typeof next === 'object' && !Array.isArray(value) && !Array.isArray(next)) {
        const names = (map: object) => Object.entries(map).map(([k, v]) => k + '=' + v);
        diffStringList(label, names(value), names(next), breaking, additive);
      } else if (value !== next) {
        breaking.push('changed protocol field: ' + label);
      }
    }
    for (const key of Object.keys(after)) if (!Object.hasOwn(before, key)) additive.push('added protocol field: ' + name + '.' + key);
  }
  for (const name of Object.keys(current.protocols)) if (!Object.hasOwn(baseline.protocols, name)) additive.push('added protocol: ' + name);

  // Backend HTTP/protocol error codes
  diffStringList('error code', baseline.errorCodes, current.errorCodes, breaking, additive);

  const apiDecreased = current.api < baseline.api;
  const requiresApiBump = breaking.length > 0 && current.api <= baseline.api;
  const inSync = JSON.stringify(baseline) === JSON.stringify(current);
  return { breaking, additive, apiDecreased, requiresApiBump, inSync };
}

export function formatSnapshot(snap: HubApiSnapshot): string {
  return JSON.stringify(snap, null, 2) + '\n';
}

export function checkHubApiSnapshot(root = REPO_ROOT): string[] {
  const errors: string[] = [];
  let baseline: HubApiSnapshot;
  try {
    const { core, parts } = readParts(root);
    const expected = snapshotParts();
    for (const id of parts.keys()) if (!expected.parts.has(id)) errors.push('orphan ' + shard(id));
    for (const [id, part] of expected.parts) {
      if (!parts.has(id)) errors.push('missing ' + shard(id));
      else if (JSON.stringify(parts.get(id)) !== JSON.stringify(part)) errors.push('stale ' + shard(id));
    }
    if (JSON.stringify(core) !== JSON.stringify(expected.core)) errors.push('stale ' + SNAPSHOT_REL_PATH);
    baseline = aggregate(core, parts.values());
  } catch (e) {
    return [`${SNAPSHOT_REL_PATH}: missing or unreadable (${(e as Error).message}); run \`make tokens\``];
  }
  const current = buildHubApiSnapshot(root);
  const diff = diffHubApiSnapshots(baseline, current);
  if (diff.apiDecreased) {
    errors.push(`hub-api: HUBLINK_API_VERSION decreased (${baseline.api} -> ${current.api})`);
  }
  if (diff.requiresApiBump) {
    errors.push(
      `hub-api: breaking backend API changes require bumping HUBLINK_API_VERSION (currently ${current.api}, baseline ${baseline.api}):`,
    );
    for (const b of diff.breaking) errors.push(`  - ${b}`);
  }
  if (!diff.inSync) {
    if (diff.additive.length > 0) {
      errors.push(
        `hub-api: ${SNAPSHOT_REL_PATH} is out of date with additive changes (register a capability if adding a feature, then run \`make tokens\`):`,
      );
      for (const a of diff.additive) errors.push(`  + ${a}`);
    } else if (!diff.requiresApiBump && !diff.apiDecreased) {
      errors.push(`hub-api: ${SNAPSHOT_REL_PATH} is out of sync; run \`make tokens\``);
    }
  }
  return errors;
}

if (import.meta.main) {
  const write = process.argv.includes('--write');
  const outPath = join(REPO_ROOT, SNAPSHOT_REL_PATH);
  if (write) {
    const { core, parts } = snapshotParts();
    const snap = aggregate(core, parts.values());
    mkdirSync(dirname(outPath), { recursive: true });
    for (const [id, part] of parts) writeFileSync(join(REPO_ROOT, shard(id)), JSON.stringify(part, null, 2) + '\n');
    writeFileSync(outPath, formatSnapshot(core), 'utf8');
    console.log(
      `wrote ${SNAPSHOT_REL_PATH} (api=${snap.api}, proto=${snap.proto}, routes=${snap.routes.length}, errorCodes=${snap.errorCodes.length})`,
    );
    process.exit(0);
  }
  const errors = checkHubApiSnapshot(REPO_ROOT);
  for (const e of errors) console.error(e);
  process.exit(errors.length ? 1 : 0);
}
