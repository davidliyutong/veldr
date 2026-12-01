// Machine-readable backend API contract snapshot generator and checker
// (PLAN.md §6.4, spec/hub-api/snapshot.json):
//
// Covers every `backend`-owned HTTP route, WebSocket endpoint, code-server
// proxy subtree, `/ws` backend event, `/api/v1/term` protocol, `/api/p/chat/ws`
// protocol, `/m/:id/gui/:win/ws` protocol, hublink `forward` stream, advertised
// capabilities, and HTTP/protocol error codes. `ui`-owned routes are excluded.
//
//   bun scripts/hub-api.ts --write      write spec/hub-api/snapshot.json
//   bun scripts/hub-api.ts --check      verify snapshot sync & breaking-change API bump
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { discard } from '#shared/lib/log.ts';
import { REPO_ROOT } from '#shared/lib/repo.ts';
import { Code as ChatProtoCode } from '#shared/proto/chatproto/index.ts';
import { HUBLINK_API_VERSION, HUBLINK_PROTO_VERSION } from '#shared/proto/hublink/hello.ts';
import { Access } from '#kernel/access/index.ts';
import { noAudit } from '#kernel/audit.ts';
import { Keybindings } from '#kernel/config/keybindings/index.ts';
import { hubModules } from '#kernel/config/registry.ts';
import { Settings } from '#kernel/config/settings/index.ts';
import { createHub } from '#kernel/hub.ts';
import { Guard } from '#kernel/http/guard.ts';
import { FORWARD_CAPABILITY, HUBLINK_SERVER_CAPS } from '#kernel/hublink/index.ts';
import { Machines } from '#kernel/machines/manager.ts';
import { Registry } from '#kernel/machines/registry.ts';
import { ROUTE_OWNERSHIP, routesByOwner, wsEventsByOwner, type EndpointKind } from '#kernel/ownership.ts';
import { COMMAND_OPS, HubCode as ChatHubCode, T as ChatOutboundT, chatState, clientMessage } from '#features/chat/wire.ts';
import { CODEC_PREFERENCE, guiStatus } from '#features/gui/wire.ts';
import { READ_METHODS, WRITE_METHODS } from '#features/terminals/allowlist.ts';
import { Code as TermCode, FrameKind as TermFrameKind } from '#features/terminals/messages.ts';
import { describedFeatures, hostRoutes } from '#hosts/common/compose.ts';
import { stripComments } from './ownership.ts';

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
  readonly protocols: {
    readonly term: {
      readonly path: string;
      readonly inboundTypes: readonly string[];
      readonly outboundTypes: readonly string[];
      readonly inboundFields: readonly string[];
      readonly readMethods: readonly string[];
      readonly writeMethods: readonly string[];
      readonly binaryFrameKinds: Readonly<Record<string, number>>;
      readonly errorCodes: readonly string[];
    };
    readonly chat: {
      readonly path: string;
      readonly inboundOps: readonly string[];
      readonly commandOps: readonly string[];
      readonly inboundFields: readonly string[];
      readonly outboundTypes: readonly string[];
      readonly stateFields: readonly string[];
      readonly errorCodes: readonly string[];
    };
    readonly gui: {
      readonly path: string;
      readonly viewerCommands: readonly string[];
      readonly viewerCommandFields: readonly string[];
      readonly outboundEvents: readonly string[];
      readonly statusFields: readonly string[];
      readonly codecs: readonly string[];
    };
    readonly hublinkForward: {
      readonly lane: string;
      readonly capability: string;
      readonly openFields: readonly string[];
    };
  };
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

function collectBackendTsFiles(absPath: string): string[] {
  let st;
  try {
    st = statSync(absPath);
  } catch {
    return [];
  }
  if (st.isFile()) return absPath.endsWith('.ts') && !absPath.endsWith('.test.ts') ? [absPath] : [];
  const out: string[] = [];
  for (const name of readdirSync(absPath)) {
    if (name === 'node_modules' || name === 'testdata' || name === 'machine') continue;
    const child = join(absPath, name);
    const cst = statSync(child);
    if (cst.isDirectory()) out.push(...collectBackendTsFiles(child));
    else if (name.endsWith('.ts') && !name.endsWith('.test.ts') && name !== 'testing.ts' && name !== 'machine.ts') out.push(child);
  }
  return out.sort();
}

function scanTermInboundTypes(root: string): string[] {
  const src = stripComments(readFileSync(join(root, 'backend/features/terminals/client.ts'), 'utf8'));
  const m = /private\s+dispatch\([\s\S]*?switch\s*\(m\.t\)\s*\{([\s\S]*?)\n  \}/.exec(src);
  if (!m) throw new Error('hub-api: failed to locate terminal client dispatch switch');
  const out = new Set<string>();
  for (const c of m[1]!.matchAll(/\bcase\s+'([a-z0-9._-]+)'\s*:/g)) out.add(c[1]!);
  return [...out].sort();
}

function scanTermOutboundTypes(root: string): string[] {
  const out = new Set<string>();
  for (const rel of ['backend/features/terminals/client.ts', 'backend/features/terminals/backend.ts']) {
    const src = stripComments(readFileSync(join(root, rel), 'utf8'));
    for (const m of src.matchAll(/\bt:\s*'([a-z0-9._-]+)'/g)) out.add(m[1]!);
  }
  return [...out].sort();
}

function scanTermInboundFields(root: string): string[] {
  const src = stripComments(readFileSync(join(root, 'backend/features/terminals/messages.ts'), 'utf8'));
  const m = /export\s+interface\s+Inbound\s*\{([\s\S]*?)\n\}/.exec(src);
  if (!m) throw new Error('hub-api: failed to locate terminal Inbound interface');
  const out = new Set<string>();
  for (const f of m[1]!.matchAll(/^\s*([a-zA-Z0-9_]+)\s*\??:/gm)) out.add(f[1]!);
  return [...out].sort();
}

function scanTermErrorCodes(root: string): string[] {
  const out = new Set<string>(Object.values(TermCode));
  const src = stripComments(readFileSync(join(root, 'backend/features/terminals/client.ts'), 'utf8'));
  for (const m of src.matchAll(/\bthis\.fail\([^,]+,\s*'([a-z0-9_]+)'/g)) out.add(m[1]!);
  return [...out].sort();
}

function scanChatInboundOps(root: string): string[] {
  const src = stripComments(readFileSync(join(root, 'backend/features/chat/page.ts'), 'utf8'));
  const m = /switch\s*\(m\.op\)\s*\{([\s\S]*?)\n    \}/.exec(src);
  if (!m) throw new Error('hub-api: failed to locate chat page op switch');
  const out = new Set<string>();
  for (const c of m[1]!.matchAll(/\bcase\s+'([a-z0-9._-]+)'\s*:/g)) out.add(c[1]!);
  return [...out].sort();
}

function scanGuiProtocol(root: string): { viewerCommands: string[]; viewerCommandFields: string[]; outboundEvents: string[] } {
  const routerSrc = stripComments(readFileSync(join(root, 'backend/features/gui/router.ts'), 'utf8'));
  const wireSrc = stripComments(readFileSync(join(root, 'backend/features/gui/wire.ts'), 'utf8'));

  const viewerCommands = new Set<string>();
  const inputSet = /const\s+INPUT\s*=\s*new\s+Set\(\[([\s\S]*?)\]\)/.exec(routerSrc);
  if (inputSet) {
    for (const m of inputSet[1]!.matchAll(/'([a-z0-9_]+)'/g)) viewerCommands.add(m[1]!);
  }
  const cmdSwitch = /switch\s*\(c\.cmd\)\s*\{([\s\S]*?)\n    \}/.exec(routerSrc);
  if (cmdSwitch) {
    for (const m of cmdSwitch[1]!.matchAll(/\bcase\s+'([a-z0-9_]+)'\s*:/g)) viewerCommands.add(m[1]!);
  }

  const outboundEvents = new Set<string>(['child']);
  const evSwitch = /switch\s*\(ev\.ev\)\s*\{([\s\S]*?)\n    \}/.exec(routerSrc);
  if (evSwitch) {
    for (const m of evSwitch[1]!.matchAll(/\bcase\s+'([a-z0-9_]+)'\s*:/g)) outboundEvents.add(m[1]!);
  }

  const viewerCommandFields = new Set<string>();
  const vcSchema = /const\s+viewerCommand\s*=\s*z\.object\(\{([\s\S]*?)\}\);/.exec(wireSrc);
  if (vcSchema) {
    for (const m of vcSchema[1]!.matchAll(/^\s*([a-zA-Z0-9_]+)\s*:/gm)) viewerCommandFields.add(m[1]!);
  }

  return {
    viewerCommands: [...viewerCommands].sort(),
    viewerCommandFields: [...viewerCommandFields].sort(),
    outboundEvents: [...outboundEvents].sort(),
  };
}

/** Every .ts source under absPath but tests and their data, the machine
 * side's included. */
function collectAllTsFiles(absPath: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(absPath)) {
    if (name === 'node_modules' || name === 'testdata') continue;
    const child = join(absPath, name);
    if (statSync(child).isDirectory()) out.push(...collectAllTsFiles(child));
    else if (name.endsWith('.ts') && !name.endsWith('.test.ts') && name !== 'testing.ts') out.push(child);
  }
  return out;
}

/** The literal values of the members of exported constant objects
 * (`export const Code = { Offline: 'offline' }`), by object and member
 * name; objects of one name in several modules give each value. */
function codeConstants(sources: readonly string[]): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const src of sources) {
    for (const obj of src.matchAll(/\bexport\s+const\s+(\w+)\s*=\s*\{([\s\S]*?)\n\}/g)) {
      for (const m of obj[2]!.matchAll(/\b(\w+):\s*'([a-z][a-z0-9_]*)'/g)) {
        const k = `${obj[1]}.${m[1]}`;
        out.set(k, (out.get(k) ?? new Set()).add(m[2]!));
      }
    }
  }
  return out;
}

/** The codes the hub's failures carry: what its routes and protocols
 * answer with, and what a machine's agent refuses with, which the hub
 * relays (kernel/agent.ts agentFail). A machine-side module counts its
 * Fails only; the hub's its answers' error and code fields too. The web
 * UI has a text for each (web/src/__tests__/api.test.ts). */
function scanBackendErrorCodes(root: string): string[] {
  const out = new Set<string>([
    'proto_mismatch',
    'api_mismatch',
    'device_unknown',
    'device_revoked',
    'bad_hello',
    'handshake_failed',
    'host_not_allowed',
    'origin_not_allowed',
    'device_class_denied',
    'hub_not_running',
  ]);
  // Fail and its subclasses (ProviderFail, EngineFail, ConfigFail…).
  const fails = [/\bnew\s+\w*Fail\(\s*'([a-z][a-z0-9_]*)'/g];
  const answers = [
    /\bnew\s+VaultError\(\s*'([a-z][a-z0-9_]*)'/g,
    /\bnew\s+OpenError\(\s*'([a-z][a-z0-9_]*)'/g,
    /\berror:\s*'([a-z][a-z0-9_]*)'/g,
    /\bcode:\s*'([a-z][a-z0-9_]*)'/g,
  ];
  const files = ['backend/kernel', 'backend/features', 'backend/machine', 'backend/shared', 'backend/hosts']
    .flatMap((rel) => collectAllTsFiles(join(root, rel)))
    .sort()
    .map((abs) => ({ norm: abs.replaceAll('\\', '/'), src: stripComments(readFileSync(abs, 'utf8')) }))
    // UI-side-only modules: UI routes are outside the backend API contract.
    .filter(({ norm }) => !norm.includes('/kernel/ui/') && !norm.includes('/kernel/webapps/') && !norm.includes('/kernel/config/ui/'));
  const constants = codeConstants(files.map((f) => f.src));
  for (const { norm, src } of files) {
    const hubSide = (norm.includes('/backend/kernel/') || norm.includes('/backend/features/')) && !/\/machine(\/|\.ts$)/.test(norm);
    for (const re of hubSide ? [...fails, ...answers] : fails) {
      for (const m of src.matchAll(re)) out.add(m[1]!);
    }
    // A Fail whose code is a constant's member (Code.Offline, chat.Code.SdkUnavailable).
    for (const m of src.matchAll(/\bnew\s+\w*Fail\(\s*(?:\w+\.)?(\w+\.\w+)\b/g)) {
      for (const v of constants.get(m[1]!) ?? []) out.add(v);
    }
  }
  return [...out].sort();
}

/** Builds the deterministic machine-readable backend API contract snapshot
 * directly from the live composed hub and protocol definitions. */
export function buildHubApiSnapshot(root = REPO_ROOT): HubApiSnapshot {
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
  const stop = hostRoutes(hub, { settings, keybindings: new Keybindings(''), sshLogin: true, web: null });
  stop();

  const liveSet = new Set<string>();
  for (const r of hub.http.app.routes) {
    if (r.method === 'ALL' && r.path === '/*') continue;
    liveSet.add(`${r.method} ${r.path}`);
  }

  const backendRules = routesByOwner('backend');
  for (const rule of backendRules) {
    const k = `${rule.method} ${rule.path}`;
    if (!liveSet.has(k)) {
      throw new Error(`hub-api: backend route '${k}' in ROUTE_OWNERSHIP is not registered on the composed hub`);
    }
  }
  const declaredKeys = new Set(ROUTE_OWNERSHIP.map((r) => `${r.method} ${r.path}`));
  for (const k of liveSet) {
    if (!declaredKeys.has(k)) {
      throw new Error(`hub-api: live route '${k}' is missing from ROUTE_OWNERSHIP`);
    }
  }

  const routes: RouteContract[] = backendRules
    .map(({ method, path, kind }) => ({ method, path, kind }))
    .sort((a, b) => (a.path !== b.path ? (a.path < b.path ? -1 : 1) : a.method < b.method ? -1 : a.method > b.method ? 1 : 0));

  const proxies = routes.filter((r) => r.kind === 'proxy');

  const backendWsEvents = wsEventsByOwner('backend').filter((e) => e.channel === '/ws');
  const wsIn = sortUnique(backendWsEvents.filter((e) => e.direction === 'in').map((e) => e.type));
  const wsOut = sortUnique(backendWsEvents.filter((e) => e.direction === 'out').map((e) => e.type));

  const gui = scanGuiProtocol(root);

  return {
    schemaVersion: 1,
    api: HUBLINK_API_VERSION,
    proto: HUBLINK_PROTO_VERSION,
    capabilities: [...HUBLINK_SERVER_CAPS].sort(),
    routes,
    proxies,
    wsEvents: { in: wsIn, out: wsOut },
    protocols: {
      term: {
        path: '/api/v1/term',
        inboundTypes: scanTermInboundTypes(root),
        outboundTypes: scanTermOutboundTypes(root),
        inboundFields: scanTermInboundFields(root),
        readMethods: [...READ_METHODS].sort(),
        writeMethods: [...WRITE_METHODS].sort(),
        binaryFrameKinds: Object.fromEntries(Object.entries(TermFrameKind).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
        errorCodes: scanTermErrorCodes(root),
      },
      chat: {
        path: '/api/p/chat/ws',
        inboundOps: scanChatInboundOps(root),
        commandOps: [...COMMAND_OPS].sort(),
        inboundFields: Object.keys(clientMessage.shape).sort(),
        outboundTypes: sortUnique(Object.values(ChatOutboundT)),
        stateFields: Object.keys(chatState.shape).sort(),
        errorCodes: sortUnique([...Object.values(ChatHubCode), ...Object.values(ChatProtoCode)]),
      },
      gui: {
        path: '/m/:id/gui/:win/ws',
        viewerCommands: gui.viewerCommands,
        viewerCommandFields: gui.viewerCommandFields,
        outboundEvents: gui.outboundEvents,
        statusFields: Object.keys(guiStatus.shape).sort(),
        codecs: [...CODEC_PREFERENCE],
      },
      hublinkForward: {
        lane: 'bulk',
        capability: FORWARD_CAPABILITY,
        openFields: ['m', 'port'],
      },
    },
    errorCodes: scanBackendErrorCodes(root),
  };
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

  // Terminal protocol
  if (baseline.protocols.term.path !== current.protocols.term.path) {
    breaking.push(`changed term path: ${baseline.protocols.term.path} -> ${current.protocols.term.path}`);
  }
  diffStringList('term inbound type', baseline.protocols.term.inboundTypes, current.protocols.term.inboundTypes, breaking, additive);
  diffStringList('term outbound type', baseline.protocols.term.outboundTypes, current.protocols.term.outboundTypes, breaking, additive);
  diffStringList('term inbound field', baseline.protocols.term.inboundFields, current.protocols.term.inboundFields, breaking, additive);
  diffStringList('term read method', baseline.protocols.term.readMethods, current.protocols.term.readMethods, breaking, additive);
  diffStringList('term write method', baseline.protocols.term.writeMethods, current.protocols.term.writeMethods, breaking, additive);
  diffStringList('term error code', baseline.protocols.term.errorCodes, current.protocols.term.errorCodes, breaking, additive);
  for (const [k, v] of Object.entries(baseline.protocols.term.binaryFrameKinds)) {
    const nv = current.protocols.term.binaryFrameKinds[k];
    if (nv === undefined) breaking.push(`removed term binary frame kind: ${k}`);
    else if (nv !== v) breaking.push(`changed term binary frame kind ${k}: ${v} -> ${nv}`);
  }
  for (const k of Object.keys(current.protocols.term.binaryFrameKinds)) {
    if (!(k in baseline.protocols.term.binaryFrameKinds)) additive.push(`added term binary frame kind: ${k}`);
  }

  // Chat protocol
  if (baseline.protocols.chat.path !== current.protocols.chat.path) {
    breaking.push(`changed chat path: ${baseline.protocols.chat.path} -> ${current.protocols.chat.path}`);
  }
  diffStringList('chat inbound op', baseline.protocols.chat.inboundOps, current.protocols.chat.inboundOps, breaking, additive);
  diffStringList('chat command op', baseline.protocols.chat.commandOps, current.protocols.chat.commandOps, breaking, additive);
  diffStringList('chat inbound field', baseline.protocols.chat.inboundFields, current.protocols.chat.inboundFields, breaking, additive);
  diffStringList('chat outbound type', baseline.protocols.chat.outboundTypes, current.protocols.chat.outboundTypes, breaking, additive);
  diffStringList('chat state field', baseline.protocols.chat.stateFields, current.protocols.chat.stateFields, breaking, additive);
  diffStringList('chat error code', baseline.protocols.chat.errorCodes, current.protocols.chat.errorCodes, breaking, additive);

  // GUI protocol
  if (baseline.protocols.gui.path !== current.protocols.gui.path) {
    breaking.push(`changed gui path: ${baseline.protocols.gui.path} -> ${current.protocols.gui.path}`);
  }
  diffStringList('gui viewer command', baseline.protocols.gui.viewerCommands, current.protocols.gui.viewerCommands, breaking, additive);
  diffStringList(
    'gui viewer command field',
    baseline.protocols.gui.viewerCommandFields,
    current.protocols.gui.viewerCommandFields,
    breaking,
    additive,
  );
  diffStringList('gui outbound event', baseline.protocols.gui.outboundEvents, current.protocols.gui.outboundEvents, breaking, additive);
  diffStringList('gui status field', baseline.protocols.gui.statusFields, current.protocols.gui.statusFields, breaking, additive);
  diffStringList('gui video codec', baseline.protocols.gui.codecs, current.protocols.gui.codecs, breaking, additive);

  // Hublink forward stream
  if (baseline.protocols.hublinkForward.lane !== current.protocols.hublinkForward.lane) {
    breaking.push(`changed hublink forward lane: ${baseline.protocols.hublinkForward.lane} -> ${current.protocols.hublinkForward.lane}`);
  }
  if (baseline.protocols.hublinkForward.capability !== current.protocols.hublinkForward.capability) {
    breaking.push(
      `changed hublink forward capability: ${baseline.protocols.hublinkForward.capability} -> ${current.protocols.hublinkForward.capability}`,
    );
  }
  diffStringList(
    'hublink forward open field',
    baseline.protocols.hublinkForward.openFields,
    current.protocols.hublinkForward.openFields,
    breaking,
    additive,
  );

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
  const path = join(root, SNAPSHOT_REL_PATH);
  let baseline: HubApiSnapshot;
  try {
    baseline = JSON.parse(readFileSync(path, 'utf8')) as HubApiSnapshot;
  } catch (e) {
    return [`${SNAPSHOT_REL_PATH}: missing or unreadable (${(e as Error).message}); run \`cd backend && bun scripts/hub-api.ts --write\``];
  }
  const current = buildHubApiSnapshot(root);
  const diff = diffHubApiSnapshots(baseline, current);
  const errors: string[] = [];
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
        `hub-api: ${SNAPSHOT_REL_PATH} is out of date with additive changes (register a capability if adding a feature, then run \`cd backend && bun scripts/hub-api.ts --write\`):`,
      );
      for (const a of diff.additive) errors.push(`  + ${a}`);
    } else if (!diff.requiresApiBump && !diff.apiDecreased) {
      errors.push(`hub-api: ${SNAPSHOT_REL_PATH} is out of sync; run \`cd backend && bun scripts/hub-api.ts --write\``);
    }
  }
  return errors;
}

if (import.meta.main) {
  const write = process.argv.includes('--write');
  const outPath = join(REPO_ROOT, SNAPSHOT_REL_PATH);
  if (write) {
    const snap = buildHubApiSnapshot(REPO_ROOT);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, formatSnapshot(snap), 'utf8');
    console.log(
      `wrote ${SNAPSHOT_REL_PATH} (api=${snap.api}, proto=${snap.proto}, routes=${snap.routes.length}, errorCodes=${snap.errorCodes.length})`,
    );
    process.exit(0);
  }
  const errors = checkHubApiSnapshot(REPO_ROOT);
  for (const e of errors) console.error(e);
  process.exit(errors.length ? 1 : 0);
}
