// Offline discovery. No authority is inferred from an HTTP verb, a command
// predicate, an import or a tool name.
import { existsSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { backendSource, hostExports, sourceProjects, workspaceExports } from './lib/workspace.mts';
import { REPO_BACKEND_ALIASES, extractImports, resolveTsSpecifier, parseSource, type SourceNode } from '../backend/scripts/import-graph.ts';
import { inventorySources, inventoryTest } from './dev-sources.ts';
import { manifests } from '../backend/scripts/contributions.ts';
import { enableSetting } from '../backend/kernel/config/toggles.ts';
import { pluginImpact } from './dev-guidance.ts';
import { routes as catalogRoutes } from '../backend/hosts/common/catalog.ts';
import { COLLAB_TOOLS } from '../plugins/collab/hub/mcp.ts';
import { COLLAB_TOOL_NAMES } from '../backend/shared/contracts/managedMcp.ts';
import { ROUTE_OWNERSHIP, WS_EVENTS } from '../backend/kernel/ownership.ts';
import { builtinCommands } from '../backend/kernel/config/keybindings/builtins.ts';
import { inspectionPolicy, inspectionEvents } from '../packages/desktop-contract/src/contract/inspection.ts';
import { desktopLayoutOperations, fixtureLayoutOperations } from '../packages/desktop-contract/src/contract/inspectionRpc.ts';
import { playgroundOperations } from '../e2e/harness/playgroundProtocol.ts';
import { BROWSER_RPC_METHODS } from '../desktop/src/browserRpcMethods.ts';
import { endpointInventory } from '../packages/desktop-contract/src/contract/inventory.ts';
import { HOST_ENDPOINT_LIST, type PluginEndpointRegistry } from '../packages/desktop-contract/src/contract/endpoints.ts';
import { readHubApiSnapshot } from '../backend/scripts/hub-api.ts';
import { COMMANDS } from '../backend/kernel/config/keybindings/commands.ts';
import { REPO_ROOT } from './lib/runner-utils.ts';

// Resolve @workspace/desktop-contract imports inside desktop plugin contracts
// when scripts run under Bun from the repository root (no root node_modules).
const workspaceMap = workspaceExports(REPO_ROOT);
Bun.plugin({
  name: 'dev-inventory-desktop-contract',
  setup(build) {
    build.onLoad({ filter: /(?:^|[\\/])plugins[\\/][^\\/]+[\\/]desktop[\\/]contract\.ts$/ }, ({ path }) => {
      const src = readFileSync(path, 'utf8').replaceAll(/(['"])(@workspace\/desktop-contract(?:\/[^'"]*)?)\1/g, (raw, _q, spec: string) => {
        const target = workspaceMap.get(spec);
        return target ? JSON.stringify(join(REPO_ROOT, target)) : raw;
      });
      return { contents: src, loader: 'ts' };
    });
  },
});
const { builtinDesktopPluginEndpoints } = (await import('../desktop/src/pluginEndpoints.ts')) as {
  builtinDesktopPluginEndpoints: PluginEndpointRegistry;
};

const probes = new Map([
  ['CoalesceCache', 'collection'],
  ['listReader', 'read-owner'],
  ['readOwner', 'read-owner'],
  ['latestLoad', 'read-owner'],
  ['workOwner', 'work-owner'],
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
  ['startKeepAlive', 'timer'],
  ['startPeriodicTask', 'timer'],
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

type ScopeBinding =
  { kind: 'import'; imported: string; source: string; callable: boolean } | { kind: 'module' | 'param' | 'local'; callable: boolean };

const FS_WATCH_MODULES = new Set(['node:fs', 'fs', 'node:fs/promises', 'fs/promises']);
const SKIP_CHILD_KEYS = new Set([
  'loc',
  'start',
  'end',
  'extra',
  'leadingComments',
  'trailingComments',
  'innerComments',
  'typeAnnotation',
  'returnType',
  'typeParameters',
  'superTypeParameters',
  'typeArguments',
]);

function unwrapExpression(node: SourceNode | null | undefined): SourceNode | undefined {
  let current = node ?? undefined;
  while (
    current &&
    (current.type === 'ParenthesizedExpression' ||
      current.type === 'TSNonNullExpression' ||
      current.type === 'TSAsExpression' ||
      current.type === 'TSSatisfiesExpression' ||
      current.type === 'TSTypeAssertion')
  ) {
    current = current.expression;
  }
  return current;
}

function isFunctionType(node: SourceNode | null | undefined): boolean {
  if (!node) return false;
  if (node.type === 'TSTypeAnnotation') return isFunctionType(node.typeAnnotation);
  if (node.type === 'TSParenthesizedType') return isFunctionType(node.typeAnnotation);
  if (node.type === 'TSFunctionType') return true;
  if (node.type === 'TSUnionType') return node.types.some((member) => isFunctionType(member));
  return false;
}

function isCallableExpr(node: SourceNode | null | undefined): boolean {
  const expr = unwrapExpression(node);
  if (!expr) return false;
  if (expr.type === 'ArrowFunctionExpression' || expr.type === 'FunctionExpression') return true;
  if (expr.type === 'CallExpression') {
    if (expr.callee.type === 'Identifier' && expr.callee.name === 'useCallback') return true;
    if (
      (expr.callee.type === 'MemberExpression' || expr.callee.type === 'OptionalMemberExpression') &&
      !expr.callee.computed &&
      expr.callee.property.type === 'Identifier' &&
      expr.callee.property.name === 'bind'
    )
      return true;
  }
  return false;
}

function bindPattern(
  pattern: SourceNode | null | undefined,
  kind: 'module' | 'param' | 'local',
  scope: Map<string, ScopeBinding>,
  callable = false,
) {
  if (!pattern) return;
  switch (pattern.type) {
    case 'Identifier':
      scope.set(pattern.name, {
        kind,
        callable: callable || isFunctionType(pattern.typeAnnotation),
      });
      break;
    case 'AssignmentPattern':
      bindPattern(pattern.left, kind, scope, callable || isCallableExpr(pattern.right));
      break;
    case 'RestElement':
      bindPattern(pattern.argument, kind, scope);
      break;
    case 'ObjectPattern':
      for (const prop of pattern.properties) bindPattern(prop.type === 'RestElement' ? prop.argument : prop.value, kind, scope);
      break;
    case 'ArrayPattern':
      for (const elem of pattern.elements) bindPattern(elem, kind, scope);
      break;
    case 'TSParameterProperty':
      bindPattern(pattern.parameter, kind, scope, callable);
      break;
  }
}

function bindDeclaration(
  stmt: SourceNode,
  kind: 'module' | 'local',
  lexicalScope: Map<string, ScopeBinding>,
  varScope: Map<string, ScopeBinding>,
) {
  const decl = stmt.type === 'ExportNamedDeclaration' || stmt.type === 'ExportDefaultDeclaration' ? (stmt.declaration ?? undefined) : stmt;
  if (!decl) return;
  if (decl.type === 'FunctionDeclaration' && decl.id) {
    lexicalScope.set(decl.id.name, { kind, callable: true });
  } else if (decl.type === 'ClassDeclaration' && decl.id) {
    lexicalScope.set(decl.id.name, { kind, callable: false });
  } else if (decl.type === 'VariableDeclaration') {
    const target = decl.kind === 'var' ? varScope : lexicalScope;
    for (const item of decl.declarations) bindPattern(item.id, kind, target, isCallableExpr(item.init));
  }
}

function isListenerArgument(arg: SourceNode | undefined, lookup: (name: string) => ScopeBinding | undefined): boolean {
  const expr = unwrapExpression(arg);
  if (!expr) return false;
  if (isCallableExpr(expr)) return true;
  if (expr.type === 'Identifier') return lookup(expr.name)?.callable === true;
  return false;
}

function isReturnValueSaved(node: SourceNode, parent: SourceNode | undefined): boolean {
  if (!parent) return false;
  switch (parent.type) {
    case 'VariableDeclarator':
      return parent.init === node;
    case 'AssignmentExpression':
      return parent.right === node;
    case 'ArrayExpression':
      return parent.elements.includes(node as never);
    case 'ObjectProperty':
      return parent.value === node;
    case 'ClassProperty':
    case 'ClassPrivateProperty':
      return parent.value === node;
    case 'CallExpression':
    case 'OptionalCallExpression':
      return parent.arguments.includes(node as never);
    default:
      return false;
  }
}

// A collection type or a locally bound callback does not allocate or subscribe.
// These are review leads. A receiver name alone cannot prove ownership.
function stateSite(
  node: SourceNode,
  parent: SourceNode | undefined,
  lookup: (name: string) => ScopeBinding | undefined,
): StateSite | undefined {
  const call = node.type === 'CallExpression' || node.type === 'OptionalCallExpression' || node.type === 'NewExpression';
  if (
    !call &&
    parent &&
    (parent.type === 'CallExpression' || parent.type === 'OptionalCallExpression' || parent.type === 'NewExpression') &&
    parent.callee === node
  )
    return;
  const target = call ? (unwrapExpression(node.callee) ?? node.callee) : node;
  const member = target.type === 'MemberExpression' || target.type === 'OptionalMemberExpression';
  if (!call && !member) return;
  const key = member ? target.property : target;
  const name =
    key.type === 'Identifier' && (!member || !target.computed) ? key.name : member && key.type === 'StringLiteral' ? key.value : undefined;
  if (!name) return;
  const binding = member ? undefined : lookup(name);
  const localBare = !member && (binding?.kind === 'param' || binding?.kind === 'local');
  const object = member ? unwrapExpression(target.object) : undefined;
  const receiver =
    object?.type === 'ThisExpression'
      ? 'this'
      : object?.type === 'Identifier'
        ? object.name
        : (object?.type === 'MemberExpression' || object?.type === 'OptionalMemberExpression') &&
            !object.computed &&
            object.property.type === 'Identifier'
          ? object.property.name
          : undefined;
  const symbol = member ? name : binding?.kind === 'import' ? binding.imported : name;
  // Only fs.watch imports count for bare imported `watch` calls (e.g. `import { watch as fsWatch } from 'node:fs'`).
  if (!member && binding?.kind === 'import' && symbol === 'watch' && !FS_WATCH_MODULES.has(binding.source)) return;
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
    if (symbol === 'onChange') {
      const listener = node.arguments.length === 1 && isListenerArgument(arg, lookup);
      // Member onChange(...) is only a subscription when passed a listener callback;
      // otherwise it is invoking a callback property (e.g. props.onChange(value)).
      if (member) {
        if (!listener) return;
      } else if (!listener) {
        // Unresolved bare onChange(value) remains visible as an ambiguous callback lead.
        signal = 'change-callback';
      }
    }
  }
  // Ignore bare calls to parameters or function-local helpers/callbacks, except
  // subscription calls whose return value (unsubscribe handle) is saved.
  if (localBare && !(signal === 'subscription' && call && isReturnValueSaved(node, parent))) return;
  if (!signal) return;
  return {
    line: key.loc?.start.line ?? 1,
    signal,
    symbol: receiver ? receiver + '.' + name : name,
  };
}

function collectStateSites(parsed: ReturnType<typeof parseSource>): StateSite[] {
  const calls: StateSite[] = [];
  const moduleScope = new Map<string, ScopeBinding>();
  for (const statement of parsed.program.body) {
    if (statement.type === 'ImportDeclaration' && statement.importKind !== 'type') {
      const source = statement.source.value;
      for (const item of statement.specifiers) {
        if (item.type === 'ImportSpecifier' && item.importKind === 'type') continue;
        const imported =
          item.type === 'ImportSpecifier'
            ? item.imported.type === 'Identifier'
              ? item.imported.name
              : item.imported.value
            : item.type === 'ImportDefaultSpecifier'
              ? 'default'
              : '*';
        moduleScope.set(item.local.name, {
          kind: 'import',
          imported,
          source,
          callable: false,
        });
      }
      continue;
    }
    bindDeclaration(statement, 'module', moduleScope, moduleScope);
  }
  const scopes: Map<string, ScopeBinding>[] = [moduleScope];
  const varScopes: Map<string, ScopeBinding>[] = [moduleScope];
  const lookup = (name: string): ScopeBinding | undefined => {
    for (let i = scopes.length - 1; i >= 0; i--) {
      const found = scopes[i]!.get(name);
      if (found) return found;
    }
    return undefined;
  };
  const visit = (node: SourceNode, parent: SourceNode | undefined) => {
    if (
      node.type === 'TSInterfaceDeclaration' ||
      node.type === 'TSTypeAliasDeclaration' ||
      node.type === 'TSImportType' ||
      node.type === 'ImportDeclaration'
    )
      return;
    const site = stateSite(node, parent, lookup);
    if (site) calls.push(site);
    let pushedScope = false;
    let pushedVarScope = false;
    if (
      node.type === 'FunctionDeclaration' ||
      node.type === 'FunctionExpression' ||
      node.type === 'ArrowFunctionExpression' ||
      node.type === 'ObjectMethod' ||
      node.type === 'ClassMethod' ||
      node.type === 'ClassPrivateMethod'
    ) {
      const fnScope = new Map<string, ScopeBinding>();
      if (node.type === 'FunctionExpression' && node.id) fnScope.set(node.id.name, { kind: 'local', callable: true });
      for (const param of node.params) bindPattern(param, 'param', fnScope);
      if (node.body.type === 'BlockStatement') {
        for (const stmt of node.body.body) bindDeclaration(stmt, 'local', fnScope, fnScope);
      }
      scopes.push(fnScope);
      varScopes.push(fnScope);
      pushedScope = true;
      pushedVarScope = true;
    } else if (node.type === 'ClassExpression' && node.id) {
      const clsScope = new Map<string, ScopeBinding>([[node.id.name, { kind: 'local', callable: false }]]);
      scopes.push(clsScope);
      pushedScope = true;
    } else if (node.type === 'BlockStatement') {
      const blockScope = new Map<string, ScopeBinding>();
      const currentVar = varScopes[varScopes.length - 1]!;
      for (const stmt of node.body) bindDeclaration(stmt, 'local', blockScope, currentVar);
      if (blockScope.size) {
        scopes.push(blockScope);
        pushedScope = true;
      }
    } else if (node.type === 'SwitchStatement') {
      const switchScope = new Map<string, ScopeBinding>();
      const currentVar = varScopes[varScopes.length - 1]!;
      for (const item of node.cases) {
        for (const stmt of item.consequent) bindDeclaration(stmt, 'local', switchScope, currentVar);
      }
      if (switchScope.size) {
        scopes.push(switchScope);
        pushedScope = true;
      }
    } else if (node.type === 'CatchClause' && node.param) {
      const catchScope = new Map<string, ScopeBinding>();
      bindPattern(node.param, 'param', catchScope);
      scopes.push(catchScope);
      pushedScope = true;
    } else if (node.type === 'ForStatement' || node.type === 'ForInStatement' || node.type === 'ForOfStatement') {
      const init = node.type === 'ForStatement' ? node.init : node.left;
      if (init?.type === 'VariableDeclaration') {
        const forScope = new Map<string, ScopeBinding>();
        const target = init.kind === 'var' ? varScopes[varScopes.length - 1]! : forScope;
        for (const item of init.declarations) bindPattern(item.id, 'local', target, isCallableExpr(item.init));
        if (forScope.size) {
          scopes.push(forScope);
          pushedScope = true;
        }
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (SKIP_CHILD_KEYS.has(key) || !value || typeof value !== 'object') continue;
      if (Array.isArray(value)) {
        for (const child of value) if (child && typeof child === 'object' && 'type' in child) visit(child as SourceNode, node);
      } else if ('type' in value) {
        visit(value as SourceNode, node);
      }
    }
    if (pushedScope) scopes.pop();
    if (pushedVarScope) varScopes.pop();
  };
  visit(parsed.program, undefined);
  return calls;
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
  const native = ['native/rust/crates/*/src/**/*.rs', 'native/termcore/src/**/*.zig'].flatMap((pattern) =>
    Array.from(new Bun.Glob(pattern).scanSync({ cwd: root }), (path) => path.replaceAll('\\', '/')),
  );
  const files = [...inventorySources(root), ...native].sort();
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
    const parsed = /\.(?:rs|zig)$/.test(file) ? undefined : parseSource(source, file);
    const test = inventoryTest(file);
    const refs = parsed ? extractImports(parsed, undefined, test ? undefined : (line) => computedImports.push({ path: file, line })) : [];
    const calls = test || !parsed ? [] : collectStateSites(parsed);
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
    // Native owners declare their inputs in the leading comment block.
    // Do not treat native source or string literals as TypeScript call sites.
    const comments = parsed
      ? (parsed.comments?.filter((c) => c.type === 'CommentLine' && c.loc?.start.column === 0).map((c) => '//' + c.value) ?? [])
      : (source.match(/^(?:\/\/[^\n]*\n)*/)?.[0] ?? '').split('\n');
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
    else if (calls.length)
      candidates.push({
        path: file,
        signals: [...new Set(calls.map((c) => c.signal))].sort(),
        sites: calls,
      });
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
  const directories = new Map<
    string,
    {
      projects: string[];
      declared: string[];
      unclassified: number;
      computedImports: number;
    }
  >();
  function directory(path: string) {
    const key = posix.dirname(path);
    let entry = directories.get(key);
    if (!entry) {
      entry = {
        projects: sourceProjects(path),
        declared: [],
        unclassified: 0,
        computedImports: 0,
      };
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
  return {
    owners,
    candidates,
    intersections,
    files,
    scanned: files.length,
    computedImports,
    byDirectory,
  };
}

// The ordinary inventory needs no compiler project. Only enforce ownership
// where the project's compiler resolves a direct reader or work-owner construction.
async function collectFactoryCalls(
  root: string,
  owners: ReturnType<typeof stateInventory>['owners'],
  entry: string,
  names: readonly string[],
  ignored: ReadonlySet<string>,
) {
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
        if (kind === 'binding' || inventoryTest(path) || ignored.has(path)) continue;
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
  return { calls, indirect, unresolved };
}

function resolveWorkOwnerSource(root: string, hostEntry: string) {
  const canonical = 'renderer/src/lib/workOwner.ts';
  if (hostEntry === 'renderer/src/plugin-host/workOwner.ts' && existsSync(join(root, canonical))) {
    return { source: canonical, ignored: new Set([hostEntry, canonical]) };
  }
  return { source: hostEntry, ignored: new Set([hostEntry]) };
}

export async function workOwnerInventory(root: string) {
  const hostEntry = workspaceExports(root).get('@host/workOwner');
  if (!hostEntry) throw Error('Missing @host/workOwner export');
  const names = [...probes].filter(([, signal]) => signal === 'work-owner').map(([name]) => name);
  const { owners } = stateInventory(root);
  const { source, ignored } = resolveWorkOwnerSource(root, hostEntry);
  const { calls, indirect, unresolved } = await collectFactoryCalls(root, owners, source, names, ignored);
  return {
    scope:
      'Direct renderer and plugin UI workOwner calls in TypeScript projects. A state declaration describes its file. Indirect references need separate review.',
    entry: hostEntry,
    calls,
    indirect,
    unresolved,
    missing: calls.filter((call) => !call.states.length),
  };
}

export async function readerInventory(root: string) {
  const exports = workspaceExports(root);
  const entry = exports.get('@host/listReader');
  if (!entry) throw Error('Missing @host/listReader export');
  const names = [...probes].filter(([, signal]) => signal === 'read-owner').map(([name]) => name);
  const { owners } = stateInventory(root);
  const readerResult = await collectFactoryCalls(root, owners, entry, names, new Set([entry]));
  const calls = [...readerResult.calls];
  const indirect = [...readerResult.indirect];
  let unresolved = readerResult.unresolved;

  const workEntry = exports.get('@host/workOwner');
  if (workEntry) {
    const workNames = [...probes].filter(([, signal]) => signal === 'work-owner').map(([name]) => name);
    const { source, ignored } = resolveWorkOwnerSource(root, workEntry);
    const workResult = await collectFactoryCalls(root, owners, source, workNames, ignored);
    calls.push(...workResult.calls);
    indirect.push(...workResult.indirect);
    unresolved += workResult.unresolved;
  }

  return {
    scope:
      'Direct renderer and plugin UI calls in TypeScript projects. A state declaration describes its file. Indirect references need separate review.',
    entry,
    ...(workEntry ? { workOwnerEntry: workEntry } : {}),
    calls,
    indirect,
    unresolved,
    missing: calls.filter((call) => !call.states.length),
  };
}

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
  const metadata = new Map(catalogRoutes.map((entry) => [entry.route.method + ' ' + entry.route.path, entry]));
  return ROUTE_OWNERSHIP.map((route) => {
    const entry = metadata.get(route.method + ' ' + route.path)!;
    return {
      ...route,
      mountedBy: entry.plugin?.id ?? null,
      enabledBy: entry.plugin ? (enableSetting(entry.plugin) ?? null) : null,
      defaultAuditEvents: [...(entry.route.events ?? [])],
      handlerChecks: 'not evaluated',
    };
  });
}

export function operationsInventory(root = REPO_ROOT, desktopPluginEndpoints: PluginEndpointRegistry = builtinDesktopPluginEndpoints) {
  const mounted = registrations();
  const owners = new Map<string, string>(builtinCommands.map(({ owner, command }) => [command.id, owner]));
  const routes = new Set(readHubApiSnapshot().routes.map((r) => [r.method, r.path, r.kind].join(' ')));
  const inspectionOwner = Object.entries(desktopPluginEndpoints).find(([, table]) =>
    Object.values(table).some((ep) => ep.name.startsWith('inspection.')),
  )?.[0];
  const catalog = manifests(root);
  const inspectionPlugin = inspectionOwner ? catalog.find((entry) => entry.id === inspectionOwner) : undefined;
  const inspectionUi = inspectionPlugin ? 'plugins/' + inspectionPlugin.id + '/ui/' : null;
  const inspectionDesktop = inspectionPlugin ? 'plugins/' + inspectionPlugin.id + '/desktop/' : null;
  return {
    scope:
      'Static declarations and candidate references. Inputs are static imports. Sites identify syntax, not runtime ownership. Runtime subscriptions, computed imports and handler-level checks require review.',
    externalDebug: 'No delegation granted by this inventory.',
    plugins: Object.fromEntries(
      catalog.map(
        (entry) =>
          [
            entry.id,
            {
              ui: entry.ui ?? null,
              panel: entry.panel ?? null,
              windowEntry: !!entry.windowEntry,
              publicContract: !!entry.publicContract,
              extension: !!entry.extension,
              desktop: !!entry.desktop,
              hub: entry.hub ?? null,
              machine: entry.machine ?? false,
            },
          ] as const,
      ),
    ),
    layoutInspection: {
      executor: inspectionUi,
      scope: 'One workspace in the built-in or paired main window on the launch pipes',
      requires:
        'Explicit launch mode (--layout-stdio or --layout-mcp), one native confirmation, active workspace and original desktop session.',
      effect:
        'Full layout inspection for the shared workspace: layout structure, viewport, visible bounds, focus, pane activity, plugins, plugin switches, frame timing, masked screenshots and sidebar visibility.',
      retention: 'Operation outcomes in the bounded shell diagnostic ring. The parent controls any copy it saves.',
      cancellation: 'Stop sharing, pipe exit, session or workspace change, lock, navigation and loss of the host close sharing.',
      retry: 'No automatic retries. List the window again after a stale revision.',
      operations: inspectionPlugin
        ? desktopLayoutOperations.map((tool) => {
            const policy = inspectionPolicy[tool.op];
            return {
              ...tool,
              ...policy,
              scope: 'Bound main window on the built-in or paired hub',
              requires:
                'Explicit launch mode, active workspace and one native confirmation. Paired windows require the original encrypted session.',
              target: tool.op === 'window.list' ? 'bound window' : 'window and revision',
              executor: policy.executor === 'shell' ? inspectionDesktop! : inspectionUi!,
              audit: inspectionEvents(tool.op),
              automaticallyRetry: false,
              retry: 'list again on stale_target',
              cancellation: 'pending delivery discarded on stop',
            };
          })
        : [],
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
    desktopEndpoints: [...HOST_ENDPOINT_LIST, ...Object.values(desktopPluginEndpoints).flatMap((table) => Object.values(table))].map(
      endpointInventory,
    ),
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
      executor: inspectionUi,
      scope: 'One synthetic local desktop and its selected workspace. No production registration.',
      requires: 'Current desktop and selected workspace',
      effect: 'Read-only window identifiers, revision, layout geometry and panel commands',
      localCapture: 'One fresh test desktop with --capture. Independent of the separately authorized desktop capture.',
      retention: 'No product audit entry. The harness caller receives the result.',
      cancellation: 'Revoking the binding discards outstanding reads. Concurrent calls are refused.',
      retry: 'List the window again after a stale revision. No automatic retries.',
      operations: inspectionPlugin ? fixtureLayoutOperations : [],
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

// A route's plugin may differ from its operation category.
export function pluginInventory(result: ReturnType<typeof operationsInventory>, id: string) {
  if (!Object.hasOwn(result.plugins, id)) throw Error('Unknown built-in plugin');
  const manifest = 'plugins/' + id + '/manifest.json';
  const [impact] = pluginImpact([manifest]);
  return {
    id,
    manifest,
    contributions: result.plugins[id]!,
    commands: result.commands.filter((command) => command.owner === id),
    routes: result.hubRoutes.filter((route) => route.mountedBy === id),
    collaborationInputs: result.collaborationInputs.filter((tool) => tool.executor.startsWith('plugins/' + id + '/')),
    checks: {
      integration: impact?.integration ?? null,
      scenarios: impact?.scenarios ?? [],
    },
    scope: result.scope,
    externalDebug: result.externalDebug,
  };
}
