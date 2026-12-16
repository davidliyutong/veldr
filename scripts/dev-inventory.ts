// Offline discovery. No authority is inferred from an HTTP verb, a command
// predicate, an import or a tool name.
import { readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { backendSource, hostExports, sourceProjects, workspaceExports } from './lib/workspace.mts';
import { REPO_BACKEND_ALIASES, extractImports, resolveTsSpecifier, parseSource, type SourceNode } from '../backend/scripts/import-graph.ts';
import { inventorySources, inventoryTest } from './dev-sources.ts';
import { discover } from '../backend/scripts/contributions.ts';
import { enableSetting } from '../backend/kernel/feature.ts';
import { pluginImpact } from './dev-guidance.ts';
import { withHubDescription } from '../backend/scripts/describe-hub.ts';
import { COLLAB_TOOLS } from '../plugins/collab/hub/mcp.ts';
import { COLLAB_TOOL_NAMES } from '../plugins/collab/protocol.ts';
import { ROUTE_OWNERSHIP, WS_EVENTS } from '../backend/kernel/ownership.ts';
import { builtinCommands } from '../backend/kernel/config/keybindings/builtins.ts';
import { inspectionPolicy, inspectionEvents } from '../packages/desktop-contract/src/contract/inspection.ts';
import { desktopLayoutOperations } from '../packages/desktop-contract/src/contract/inspectionRpc.ts';
import { playgroundOperations } from '../e2e/harness/playgroundProtocol.ts';
import { inspectionOperations } from '../e2e/harness/inspectionMcp.ts';
import { BROWSER_RPC_METHODS } from '../desktop/src/browserRpcMethods.ts';
import { endpointInventory } from '../packages/desktop-contract/src/contract/inventory.ts';
import { HOST_ENDPOINT_LIST } from '../packages/desktop-contract/src/contract/endpoints.ts';
import snapshot from '../spec/hub-api/snapshot.json';
import { COMMANDS } from '../backend/kernel/config/keybindings/commands.ts';
import { REPO_ROOT } from './lib/runner-utils.ts';

const probes = new Map([
  ['CoalesceCache', 'collection'],
  ['listReader', 'read-owner'],
  ['readOwner', 'read-owner'],
  ['latestLoad', 'read-owner'],
  ['captureMachine', 'write-guard'],
  ['observeFileConnection', 'subscription'],
  ['onFileScopeChange', 'subscription'],
  ['captureWrite', 'write-guard'],
  ['guardProgram', 'write-guard'],
  ['capturePane', 'write-guard'],
  ['onForgetClientScope', 'subscription'],
  ['writeClaims', 'write-guard'],
  ['Map', 'collection'],
  ['WeakMap', 'collection'],
  ['setInterval', 'timer'],
  ['setTimeout', 'timer'],
  ['watchFiles', 'watch'],
  ['watchFile', 'watch'],
  ['watch', 'watch'],
  ['onChange', 'subscription'],
  ['onVisibilityChange', 'subscription'],
  ['startVisiblePolling', 'timer'],
  ['subscribe', 'subscription'],
  ['onReconnect', 'reconnect'],
  ['addEventListener', 'subscription'],
  ['usePersistentState', 'storage'],
  ['usePersistentChoice', 'storage'],
  ['readPersistent', 'storage'],
  ['writePersistent', 'storage'],
  ['browserStorage', 'storage'],
  ['localStorage', 'storage'],
  ['sessionStorage', 'storage'],
  ['indexedDB', 'storage'],
  ['readPrivateJson', 'file'],
  ['readRegularSync', 'file'],
  ['readFileSync', 'file'],
  ['writeFileSync', 'file'],
  ['readFile', 'file'],
  ['writeFile', 'file'],
  ['createWriteStream', 'file'],
  ['renameSync', 'file'],
  ['unlinkSync', 'file'],
  ['openSharedFeature', 'database'],
  ['sharedFeature', 'database'],
  ['migrateFeature', 'database'],
  ['openShared', 'database'],
  ['DatabaseSync', 'database'],
  ['etag', 'validator'],
  ['ETag', 'validator'],
]);

interface StateSite {
  line: number;
  signal: string;
  symbol: string;
}

// A collection type or an onChange prop does not allocate or subscribe.
// These are review leads. A receiver name alone cannot prove ownership.
function stateSite(node: SourceNode, imports: ReadonlyMap<string, string>): StateSite | undefined {
  const call = node.type === 'CallExpression' || node.type === 'OptionalCallExpression' || node.type === 'NewExpression';
  const target = call ? node.callee : node;
  const member = target.type === 'MemberExpression' || target.type === 'OptionalMemberExpression';
  if (!call && !member) return;
  const key = member ? target.property : target;
  const name =
    key.type === 'Identifier' && (!member || !target.computed) ? key.name : member && key.type === 'StringLiteral' ? key.value : undefined;
  if (!name) return;
  const object = member ? target.object : undefined;
  const receiver =
    object?.type === 'Identifier'
      ? object.name
      : (object?.type === 'MemberExpression' || object?.type === 'OptionalMemberExpression') &&
          !object.computed &&
          object.property.type === 'Identifier'
        ? object.property.name
        : undefined;
  const symbol = member ? name : (imports.get(name) ?? name);
  let signal = probes.get(symbol);
  if (!call && signal !== 'validator' && signal !== 'storage') return;
  if (call && receiver === 'userfile' && (name === 'read' || name === 'write')) signal = 'file';
  if (call && receiver && ['storage', 'localStorage', 'sessionStorage', 'localPreferences', 'indexedDB'].includes(receiver))
    signal = 'storage';
  if (call && node.type !== 'NewExpression' && (name === 'get' || name === 'set' || name === 'has')) {
    const arg = node.arguments[0];
    if (arg?.type === 'StringLiteral' && /^(etag|if-none-match)$/i.test(arg.value)) signal = 'validator';
  }
  if (call && node.type !== 'NewExpression') {
    const arg = node.arguments[0];
    if (symbol === 'addEventListener' && arg?.type === 'StringLiteral') {
      if (arg.value === 'abort') signal = 'cancellation';
      else if (/^(pointer(move|down|up|cancel)|wheel|scroll|composition(start|end|update)|input|blur|focus|keydown|keyup)$/.test(arg.value))
        signal = 'interaction';
    }
    // Bare onChange(value) may be a prop callback. Keep ambiguous sites visible.
    if (symbol === 'onChange' && !member && arg?.type !== 'ArrowFunctionExpression' && arg?.type !== 'FunctionExpression')
      signal = 'change-callback';
  }
  if (!signal) return;
  return { line: key.loc?.start.line ?? 1, signal, symbol: receiver ? receiver + '.' + name : name };
}

interface StateLink {
  id: string;
  trigger: string;
}

// Runtime invalidations can cross the wire or pass through an event bus.
// Only follow links declared by the consumer. Keep the shortest witness
// for each reachable source even if two stores invalidate one another.
function traceStates(start: string, links: ReadonlyMap<string, StateLink[]>, declarations: ReadonlyMap<string, { owner: string }>) {
  const queue = [start];
  const seen = new Set(queue);
  const result: (StateLink & { via: string; owner: string })[] = [];
  for (const via of queue) {
    for (const link of links.get(via) ?? []) {
      if (seen.has(link.id)) continue;
      seen.add(link.id);
      queue.push(link.id);
      result.push({ ...link, via, owner: declarations.get(link.id)!.owner });
    }
  }
  return result;
}

// A static reference can be type-only, a deferred import, a runtime use,
// or a test. Keep these apart and do not execute the inspected modules.
export function stateInventory(root: string) {
  const files = inventorySources(root);
  const workspace = new Map([...workspaceExports(root), ...hostExports(root, 'test')]);
  const hostEntries = new Map([...workspace].filter(([name]) => name.startsWith('@host/')).map(([name, file]) => [file, name]));
  const known = new Set(files);
  const upstream = new Map<string, StateLink[]>();
  const downstream = new Map<string, StateLink[]>();
  const computedImports: { path: string; line: number }[] = [];
  const dependencies = new Map<string, Set<string>>();
  const sites = new Map<string, StateSite[]>();
  const incoming = new Map<
    string,
    {
      path: string;
      line: number;
      kind: 'test' | 'type' | 'dynamic' | 'static';
    }[]
  >();
  const declared = new Map<
    string,
    {
      id: string;
      owner: string;
      authority: string;
      scope: string;
      invalidation: string;
      recovery: string;
      deletion: string;
    }
  >();
  const candidates: { path: string; signals: string[]; sites: StateSite[] }[] = [];
  for (const file of files) {
    const source = readFileSync(join(root, file), 'utf8');
    const parsed = parseSource(source, file);
    const test = inventoryTest(file);
    const calls: StateSite[] = [];
    // Index named imports before walking calls, even for imports below first use.
    const imports = new Map<string, string>();
    for (const statement of parsed.program.body) {
      if (statement.type !== 'ImportDeclaration' || statement.importKind === 'type') continue;
      for (const item of statement.specifiers) {
        if (item.type !== 'ImportSpecifier' || item.importKind === 'type') continue;
        imports.set(item.local.name, item.imported.type === 'Identifier' ? item.imported.name : item.imported.value);
      }
    }
    const refs = extractImports(
      parsed,
      test
        ? undefined
        : (node) => {
            const site = stateSite(node, imports);
            if (site) calls.push(site);
          },
      test ? undefined : (line) => computedImports.push({ path: file, line }),
    );
    for (const ref of refs) {
      const target =
        workspace.get(ref.specifier) ??
        resolveTsSpecifier(file, ref.specifier, known, backendSource(file) ? REPO_BACKEND_ALIASES : undefined);
      if (!target || target === file) continue;
      if (!ref.typeOnly && !ref.dynamic) {
        const inputs = dependencies.get(file) ?? new Set<string>();
        inputs.add(target);
        dependencies.set(file, inputs);
      }
      const edges = incoming.get(target) ?? [];
      edges.push({
        path: file,
        line: ref.line,
        kind: ref.typeOnly ? 'type' : test ? 'test' : ref.dynamic ? 'dynamic' : 'static',
      });
      incoming.set(target, edges);
    }
    if (test) continue;
    // Only standalone line comments can declare ownership.
    const comments = parsed.comments?.filter((c) => c.type === 'CommentLine' && c.loc?.start.column === 0).map((c) => '//' + c.value) ?? [];
    let annotated: string | undefined;
    for (const match of comments.join('\n').matchAll(/^\/\/ @state(-input)?(?: (.*))?$/gm)) {
      const fields = (match[2] ?? '').split('|').map((x) => x.trim());
      if (match[1]) {
        const [sourceId, trigger] = fields;
        if (!annotated || !sourceId || sourceId === annotated || !trigger || fields.length !== 2)
          throw new Error('Invalid state input in ' + file);
        const sources = upstream.get(annotated) ?? [];
        if (sources.some((s) => s.id === sourceId)) throw new Error('Invalid state input in ' + file);
        sources.push({ id: sourceId, trigger });
        upstream.set(annotated, sources);
        continue;
      }
      const [id, scope, invalidation, recovery, deletion, authority] = fields;
      if (fields.length !== 6 || fields.some((v) => !v) || !id || !/^[a-z][a-z0-9-]*$/.test(id) || declared.has(id))
        throw new Error('Invalid state declaration in ' + file);
      declared.set(id, {
        id,
        owner: file,
        authority: authority!,
        scope: scope!,
        invalidation: invalidation!,
        recovery: recovery!,
        deletion: deletion!,
      });
      annotated = id;
    }
    if (annotated) sites.set(file, calls);
    else if (calls.length) candidates.push({ path: file, signals: [...new Set(calls.map((c) => c.signal))].sort(), sites: calls });
  }
  for (const [consumer, sources] of upstream)
    for (const source of sources) {
      if (!declared.has(source.id)) throw new Error('Invalid state input in ' + declared.get(consumer)!.owner);
      const readers = downstream.get(source.id) ?? [];
      readers.push({ id: consumer, trigger: source.trigger });
      downstream.set(source.id, readers);
    }
  const owners = [...declared.values()].map((entry) => {
    const references = incoming.get(entry.owner) ?? [];
    const directImporters = [...new Set(references.filter((e) => e.kind === 'static' || e.kind === 'dynamic').map((e) => e.path))];
    // A public entry can adapt a store (e.g. expose only selectors).
    // Keep both hops visible without assuming that every export reads it.
    const viaHost = directImporters.flatMap((via) => {
      const name = hostEntries.get(via);
      if (!name || !via.startsWith('renderer/src/plugin-host/')) return [];
      return (incoming.get(via) ?? [])
        .filter((ref) => ref.kind !== 'type' && ref.path.startsWith('plugins/') && !inventoryTest(ref.path))
        .map((ref) => ({ ...ref, via, entry: name }));
    });
    const tests = [
      ...new Set(
        [entry.owner, ...directImporters, ...viaHost.map((ref) => ref.path)].flatMap((p) =>
          (incoming.get(p) ?? []).filter((e) => e.kind === 'test').map((e) => e.path),
        ),
      ),
    ].sort();
    return {
      ...entry,
      projects: sourceProjects(entry.owner),
      viaHost,
      upstream: traceStates(entry.id, upstream, declared),
      downstream: traceStates(entry.id, downstream, declared),
      references,
      directImporters,
      tests,
      inputs: [...(dependencies.get(entry.owner) ?? [])].sort(),
      sites: sites.get(entry.owner) ?? [],
    };
  });
  // The project and directory are derivable. A declaration is evidence
  // for its named state only, never a blanket review of a file or folder.
  const directories = new Map<string, { projects: string[]; declared: string[]; unclassified: number; computedImports: number }>();
  function directory(path: string) {
    const key = posix.dirname(path);
    let entry = directories.get(key);
    if (!entry) {
      entry = { projects: sourceProjects(path), declared: [], unclassified: 0, computedImports: 0 };
      directories.set(key, entry);
    }
    return entry;
  }
  for (const owner of owners) directory(owner.owner).declared.push(owner.id);
  for (const candidate of candidates) directory(candidate.path).unclassified++;
  for (const input of computedImports) directory(input.path).computedImports++;
  const byDirectory = Object.fromEntries([...directories.entries()].sort(([a], [b]) => a.localeCompare(b)));
  const intersections = candidates
    .filter(
      ({ signals }) =>
        signals.some((s) => ['file', 'storage', 'write-guard', 'database'].includes(s)) &&
        signals.some((s) => ['subscription', 'watch', 'reconnect'].includes(s)),
    )
    .map(({ path }) => path);
  return { owners, candidates, intersections, files, scanned: files.length, computedImports, byDirectory };
}

// The ordinary inventory needs no compiler project. Only enforce ownership
// where the project's compiler resolves a direct reader construction.
export async function readerInventory(root: string) {
  const entry = workspaceExports(root).get('@host/listReader');
  if (!entry) throw Error('Missing @host/listReader export');
  const names = [...probes].filter(([, signal]) => signal === 'read-owner').map(([name]) => name);
  const { owners } = stateInventory(root);
  const { readerReferences } = await import('../backend/scripts/state-references.ts');
  const projects = await readerReferences(root, entry, names);
  const calls = [];
  const indirect = [];
  let unresolved = 0;
  const seen = new Set<string>();
  for (const { factories } of projects) {
    for (const { name, references, omitted } of factories) {
      unresolved += omitted;
      for (const { path, line, column, kind } of references) {
        if (kind === 'binding' || inventoryTest(path) || path === entry) continue;
        if (!path.startsWith('renderer/src/') && !/^plugins\/[^/]+\/ui\//.test(path)) continue;
        const key = [path, line, column, name, kind].join(':');
        if (seen.has(key)) continue;
        seen.add(key);
        const site = { path, line, column, factory: name };
        if (kind !== 'call') {
          indirect.push({ ...site, kind });
          continue;
        }
        const states = owners.filter((o) => o.owner === path).map((o) => o.id);
        calls.push({ ...site, states });
      }
    }
  }
  return {
    scope:
      'Direct renderer and plugin UI calls in TypeScript projects. A state declaration describes its file. Indirect references need separate review.',
    entry,
    calls,
    indirect,
    unresolved,
    missing: calls.filter((call) => !call.states.length),
  };
}

export const stateOwners = (root: string) => stateInventory(root).owners;

export function stateImpact(files: readonly string[], analysis: ReturnType<typeof stateInventory>) {
  const changed = new Set(files.map((f) => f.replaceAll('\\', '/').replace(/^\.\//, '')));
  const immediate = analysis.owners.filter(
    (o) =>
      changed.has(o.owner) ||
      o.inputs.some((p) => changed.has(p)) ||
      o.directImporters.some((p) => changed.has(p)) ||
      o.viaHost.some((ref) => changed.has(ref.path)) ||
      o.tests.some((p) => changed.has(p)),
  );
  const affected = new Set(immediate.map((o) => o.id));
  // A static importer is a candidate, not proof that it changed the state.
  // Propagate only changes to a declared source owner.
  const roots = analysis.owners.filter((o) => changed.has(o.owner));
  const propagation = roots.flatMap((source) =>
    source.downstream.map((link) => ({
      source: source.id,
      target: link.id,
      via: link.via,
      trigger: link.trigger,
    })),
  );
  for (const link of propagation) affected.add(link.target);
  return {
    owners: analysis.owners.filter((o) => affected.has(o.id)),
    propagation,
    computedImports: analysis.computedImports.filter((s) => changed.has(s.path)),
    unclassified: analysis.candidates.filter((c) => changed.has(c.path)),
  };
}

function registrations() {
  return withHubDescription(({ hub: { http }, features }) => {
    const rows = new Map<string, string[]>();
    for (const route of http.app.routes) {
      const key = route.method + ' ' + route.path;
      const events = rows.get(key) ?? [];
      const event = http.defaultAuditEvent(route.handler);
      if (event) events.push(event);
      rows.set(key, events);
    }
    const switches = new Map(features.map((feature) => [feature.id, enableSetting(feature) ?? null]));
    return ROUTE_OWNERSHIP.map((route) => {
      const feature = http.mountedFeature(route.method, route.path);
      return {
        ...route,
        mountedBy: feature ?? null,
        enabledBy: feature ? (switches.get(feature) ?? null) : null,
        defaultAuditEvents: rows.get(route.method + ' ' + route.path) ?? null,
        handlerChecks: 'not evaluated',
      };
    });
  });
}

export function operationsInventory() {
  const mounted = registrations();
  const owners = new Map<string, string>(builtinCommands.map(({ owner, command }) => [command.id, owner]));
  const routes = new Set(snapshot.routes.map((r) => [r.method, r.path, r.kind].join(' ')));
  return {
    scope:
      'Static declarations and candidate references. Inputs are static imports. Sites identify syntax, not runtime ownership. Runtime subscriptions, computed imports and handler-level checks require review.',
    externalDebug: 'No delegation granted by this inventory.',
    layoutInspection: {
      executor: 'renderer/src/components/LayoutNotice.tsx',
      scope: 'One workspace in the built-in or explicitly selected paired main window on the launch pipes',
      requires: 'Explicit launch mode, native confirmation, active workspace and original desktop session.',
      effect:
        'Layout structure, viewport, visible bounds, focus, plugin view and panel command identifiers. Local pane status requires --layout-activity and separate approval. Plugin status requires --layout-plugins and separate approval. Frame timing and one main-window screenshot require separate native consent. Capture additionally requires --layout-capture. One plugin switch needs --layout-plugin-switch=<id>:on or :off, or <id>:machine:on, :off or :inherit for the selected machine, and separate approval. One local sidebar expansion changes the saved visibility preference and requires --layout-show-sidebar with independent native consent.',
      retention: 'Operation outcomes in the bounded shell diagnostic ring. The parent controls any copy it saves.',
      cancellation: 'Stop sharing, expiry, session or workspace change, lock, navigation and loss of the host close the grant.',
      retry: 'No automatic retries. List the window again after a stale revision.',
      operations: desktopLayoutOperations.map((tool) => {
        const policy = inspectionPolicy[tool.op];
        return {
          ...tool,
          ...policy,
          scope: policy.localOnly ? 'Built-in main window only' : 'Bound main window on the built-in or approved paired hub',
          requires:
            'Explicit launch, active workspace and native consent.' +
            (policy.flag ? ' Requires ' + policy.flag + ' and separate native approval.' : '') +
            (policy.localOnly
              ? policy.effect === 'preference'
                ? ' Foreground window required.'
                : ''
              : ' Paired windows require the original encrypted session.'),
          target: tool.op === 'window.list' ? 'bound window' : 'window and revision',
          executor: policy.executor === 'shell' ? 'desktop/src/inspection.ts' : 'renderer/src/workbench/inspection.ts',
          audit: inspectionEvents(tool.op),
          automaticallyRetry: false,
          retry: policy.once ? 'never automatically retry; reconcile using a new listing and status' : 'list again on stale_target',
          cancellation: policy.once
            ? 'revocation prevents new work but cannot undo a committed action'
            : 'pending delivery discarded on revocation',
        };
      }),
    },
    commands: COMMANDS.map((cmd) => {
      const plugin = owners.get(cmd.id);
      return {
        ...cmd,
        owner: plugin ?? 'core',
        declaration: plugin ? 'plugins/' + plugin + '/manifest.json' : 'backend/kernel/config/keybindings/core.ts',
        executor: plugin ? 'plugins/' + plugin + '/ui/' : 'renderer/src/commands/commands.ts',
        externalExecution: false,
      };
    }),
    hubRoutes: mounted.map((r) => ({
      ...r,
      inApiSnapshot: routes.has([r.method, r.path, r.kind].join(' ')),
    })),
    events: WS_EVENTS,
    collaborationTools: [...COLLAB_TOOL_NAMES],
    collaborationInputs: COLLAB_TOOLS.map((tool) => ({
      name: tool.name,
      parameters: Object.keys(tool.inputSchema.properties ?? {}).sort(),
      required: tool.inputSchema.required ?? [],
      executor: 'plugins/collab/hub/mcp.ts',
      policy: 'plugins/collab/hub/policy.ts',
    })),
    desktopEndpoints: HOST_ENDPOINT_LIST.map(endpointInventory),
    desktopBrowserRpc: Object.values(BROWSER_RPC_METHODS),
    playgroundInspection: {
      executor: 'e2e/harness/playgroundInspection.ts',
      scope: 'One isolated synthetic command sample. No hub or desktop session.',
      requires: 'Explicit Playground mode. Capture and interaction are separate launch choices.',
      retention: 'Memory only. The parent controls any copies of replies.',
      cancellation: 'Closing, navigation, revocation and expiry discard pending replies.',
      retry: 'List again after a stale revision. No automatic interaction retries.',
      operations: playgroundOperations,
    },
    fixtureInspection: {
      executor: 'renderer/src/workbench/fixtureInspection.ts',
      scope: 'One synthetic local desktop and its selected workspace. No production registration.',
      requires: 'Current desktop and selected workspace',
      effect: 'Read-only window identifiers, revision, layout geometry and panel commands',
      localCapture: 'One fresh test desktop with --capture. Independent of the separately authorized desktop capture.',
      retention: 'No product audit entry. The harness caller receives the result.',
      cancellation: 'Revoking the binding discards outstanding reads. Concurrent calls are refused.',
      retry: 'List the window again after a stale revision. No automatic retries.',
      operations: inspectionOperations,
    },
  };
}

export function inventory() {
  const analysis = stateInventory(REPO_ROOT);
  return {
    ...operationsInventory(),
    state: analysis.owners,
    discovery: {
      scanned: analysis.scanned,
      byDirectory: analysis.byDirectory,
      unclassified: analysis.candidates,
      intersections: analysis.intersections,
      computedImports: analysis.computedImports,
    },
  };
}

// Resolve the actual built-in registration, including provided features
// that share an operation category.
export function pluginInventory(result: ReturnType<typeof operationsInventory>, id: string) {
  const entry = discover(REPO_ROOT).find((item) => item.id === id);
  if (!entry) throw Error('Unknown built-in plugin');
  const manifest = 'plugins/' + id + '/manifest.json';
  const [impact] = pluginImpact([manifest]);
  return {
    id,
    manifest,
    contributions: {
      ui: entry.ui ?? null,
      windowEntry: !!entry.windowEntry,
      publicContract: !!entry.publicContract,
      hub: entry.hub ?? (entry.operation ? 'factory' : null),
      machine: entry.machine ?? false,
    },
    commands: result.commands.filter((command) => command.owner === id),
    routes: result.hubRoutes.filter((route) => route.mountedBy === id),
    collaborationInputs: result.collaborationInputs.filter((tool) => tool.executor.startsWith('plugins/' + id + '/')),
    checks: { integration: impact?.integration ?? null, scenarios: impact?.scenarios ?? [] },
    scope: result.scope,
    externalDebug: result.externalDebug,
  };
}
