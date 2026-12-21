// Check Vite's resolved graph so dynamic imports, aliases and workspace
// packages receive the same checks as direct relative imports.
import { isAbsolute, relative } from 'node:path';
import { hostImportAllowed, pluginUiTarget, rendererBuild, workspaceExports } from './lib/workspace.mts';

export const layers: Record<string, readonly string[]> = {
  input: [],
  'desktop-contract': [],
  'hub-contract': [],
  redaction: [],
  services: [],
  text: [],
  'client-core': ['hub-contract'],
  ui: ['input', 'client-core'],
  'session-i18n': ['ui'],
  terminal: ['client-core', 'hub-contract', 'session-i18n'],
  conversation: ['client-core', 'hub-contract'],
  'session-views': ['text', 'client-core', 'conversation', 'input', 'session-i18n', 'terminal', 'ui'],
};

export const clientRoots: Record<string, readonly string[]> = {
  desktop: ['desktop-contract', 'hub-contract', 'input', 'redaction', 'services'],
  'cloud/web': ['client-core', 'ui'],
  'mobile-worker': ['client-core'],
  mobile: ['client-core', 'conversation', 'hub-contract', 'session-i18n', 'session-views', 'terminal', 'ui'],
};

// Vite sees transitive dependencies, including lazy chunks and styles.
// Use the same graph that validates direct package imports in CI.
export function clientPackages(client: 'renderer' | 'desktop' | BrowserClient) {
  if (client === 'renderer') return new Set(Object.keys(layers));
  const allowed = new Set<string>();
  function include(name: string) {
    if (allowed.has(name)) return;
    allowed.add(name);
    for (const dependency of layers[name]!) include(dependency);
  }
  for (const name of clientRoots[client]!) include(name);
  return allowed;
}

type BrowserClient = 'mobile' | 'mobile-worker' | 'cloud/web';

// Package exports serve configuration and tests as well as runtime code.
// Only entries owned by src belong in a window or a shared library.
export function packageRuntime(path: string) {
  return /^packages\/[^/]+\/src\//.test(path) && !testModule(path);
}

// The portal has its own preference namespace. Only window clients can
// reach browser storage. The worker shares the wire reader alone.
export function privateClientImport(client: BrowserClient, path: string) {
  if (client === 'mobile' || !path.startsWith('packages/client-core/')) return false;
  if (client === 'cloud/web' && path === 'packages/client-core/src/preferences.ts') return false;
  return path !== 'packages/client-core/src/cloudRequest.ts';
}

export function blockedClientModule(client: BrowserClient) {
  const allowed = clientPackages(client);
  return (path: string) => {
    if (path === 'spec/generated/registry.json' || /^(renderer|desktop|plugins|scripts)\//.test(path) || testModule(path)) return true;
    if (client === 'mobile-worker' && privateClientImport(client, path)) return true;
    if (path.startsWith('backend/')) {
      if (/^backend\/shared\/lib\/brand(?:\.ts)?$/.test(path)) return false;
      if (client === 'cloud/web') return true;
      return !path.startsWith('backend/shared/');
    }
    if (path.startsWith('spec/') && !path.endsWith('.json')) return true;
    if (client !== 'mobile' && path === 'spec/generated/session.json') return true;
    if (client === 'cloud/web') {
      if (path.startsWith('mobile/') || (path.startsWith('cloud/') && !path.startsWith('cloud/web/'))) return true;
    } else if (path.startsWith('cloud/')) return true;
    const pkg = /^packages\/([^/]+)\//.exec(path);
    return !!pkg && (!allowed.has(pkg[1]!) || !packageRuntime(path));
  };
}

export function clientBoundaries(root: string, client: BrowserClient) {
  const forbidden = blockedClientModule(client);
  const packageEdge = packageBoundary(new Set(workspaceExports(root).values()));
  return {
    name: 'client-boundaries',
    generateBundle(this: BuildGraph) {
      checkGraph(this, root, client, forbidden, (source, target) => {
        if (source.startsWith('packages/') && /^(backend|mobile|cloud)\//.test(target)) return true;
        if (source.startsWith('backend/') && /^(packages|mobile|cloud)\//.test(target))
          return !target.startsWith('packages/hub-contract/') || packageEdge(source, target, clientRoots[client]);
        if (!source.startsWith('packages/') && privateClientImport(client, target)) return true;
        return packageEdge(source, target, clientRoots[client]);
      });
    },
  };
}

// A dependency can stay within its tier or point down. Checking every
// edge also rules out indirect returns via less obvious entry points such
// as a menu, an editor hook or a plugin-facing re-export.
const tiers = [
  ['host'],
  ['platform', 'i18n', 'styles'],
  ['lib'],
  ['core'],
  ['state'],
  ['plugin-host/platform'],
  ['ai', 'conversation'],
  ['actions', 'attention', 'commands', 'editor', 'mentions', 'plugin-host', 'terminal', 'workbench'],
  ['components'],
  ['shell'],
  ['pages'],
  ['app'],
];
const ranks = new Map(tiers.flatMap((dirs, rank) => dirs.map((dir) => [dir, rank] as const)));
export function rankOf(path: string) {
  const [root, child] = path.replace(/\.tsx?$/, '').split('/');
  const rank = ranks.get(root + '/' + child) ?? ranks.get(root!);
  if (rank === undefined) throw Error('Unclassified renderer module: ' + path);
  return rank;
}

// Explicit host exports may expose reusable controls, never window assembly.
export function hostLayer(path: string) {
  return rankOf(path) < rankOf('shell');
}

export function upwardRendererEdge(source: string, target: string) {
  return target.includes('__tests__/') || rankOf(source) < rankOf(target);
}

interface BuildGraph {
  getModuleIds(): Iterable<string>;
  getModuleInfo(id: string): {
    isEntry?: boolean;
    importedIds: readonly string[];
    dynamicallyImportedIds: readonly string[];
  } | null;
}

export function testModule(path: string) {
  return path.includes('/__tests__/') || /\.(test|spec)\.[cm]?[jt]sx?$/.test(path);
}

// Check both the dependency direction and the exact public entry point.
// A package allowed transitively need not be a direct client dependency.
function packageBoundary(exposed: ReadonlySet<string>) {
  return (source: string, target: string, roots?: readonly string[]) => {
    if (!target.startsWith('packages/')) return false;
    const dependency = target.split('/')[1]!;
    if (source.startsWith('packages/')) {
      const owner = source.split('/')[1]!;
      if (owner === dependency) return false;
      if (!layers[owner]?.includes(dependency)) return true;
    } else if (roots && !roots.includes(dependency)) return true;
    return !exposed.has(target);
  };
}

// A resolver or a transform may introduce edges that have no corresponding
// import in the original source. Check their final destinations before emit.
function checkGraph(
  graph: BuildGraph,
  root: string,
  client: string,
  blockedModule: (path: string) => boolean,
  blockedEdge: (source: string, target: string, dynamic: boolean) => boolean,
  catalog?: PluginImports,
) {
  function local(id: string) {
    if (!isAbsolute(id) || id.includes('\0')) return;
    const path = relative(root, id.split('?')[0]!).replaceAll('\\', '/');
    if (!path.startsWith('../') && !path.split('/').includes('node_modules')) return path;
  }
  const blocked = new Set<string>();
  const roots: string[] = [];
  for (const id of graph.getModuleIds()) {
    const source = local(id);
    if (!source) continue;
    if (blockedModule(source)) blocked.add(source);
    const info = graph.getModuleInfo(id);
    if (!info) continue;
    if (catalog && (info.isEntry || Object.hasOwn(catalog, source))) roots.push(id);
    for (const [imports, dynamic] of [
      [info.importedIds, false],
      [info.dynamicallyImportedIds, true],
    ] as const) {
      for (const imported of imports) {
        const target = local(imported);
        if (target && blockedEdge(source, target, dynamic)) blocked.add(source + ' -> ' + target);
      }
    }
  }
  // A lightweight manifest may pull in its own implementation through a
  // helper. Follow static edges from the window and generated bindings,
  // including intermediate virtual modules, without activating lazy roots.
  if (catalog) {
    const lazy = new Set(Object.values(catalog).flatMap((entry) => entry.lazy));
    const parents = new Map<string, string | undefined>(roots.map((id) => [id, undefined]));
    for (const [id] of parents) {
      for (const imported of graph.getModuleInfo(id)?.importedIds ?? []) {
        if (parents.has(imported)) continue;
        parents.set(imported, id);
        const target = local(imported);
        if (!target || !lazy.has(target)) continue;
        const chain = [target];
        for (let from: string | undefined = id; from; from = parents.get(from)) chain.push(local(from) ?? from);
        blocked.add('eager import of lazy plugin: ' + chain.reverse().join(' -> '));
      }
    }
  }
  if (blocked.size) throw Error('Forbidden ' + client + ' dependencies\n' + [...blocked].sort().join('\n'));
}

type PluginImports = Readonly<Record<string, { readonly eager: readonly string[]; readonly lazy: readonly string[] }>>;

export function rendererBoundaries(root: string, pluginImports: PluginImports) {
  const exports = workspaceExports(root);
  const exposed = new Set(exports.values());
  const hostNames = new Map([...exports].filter(([name]) => name.startsWith('@host/')).map(([name, path]) => [path, name]));
  const packageEdge = packageBoundary(exposed);
  const prefix = 'renderer/src/';
  function forbidden(source: string, target: string, dynamic: boolean) {
    if (/^plugins\/[^/]+\/shared\/contract\.ts$/.test(source)) return true;
    if (/^plugins\/[^/]+\/desktop\/contract\.ts$/.test(source)) {
      return !target.startsWith('packages/desktop-contract/') || packageEdge(source, target);
    }
    const catalog = /^plugins\/[^/]+\/ui\/i18n\//.exec(source);
    if (catalog && !target.startsWith(catalog[0])) return true;
    if (target.startsWith(prefix)) {
      if (source.startsWith(prefix)) return upwardRendererEdge(source.slice(prefix.length), target.slice(prefix.length));
      if (source.startsWith('plugins/'))
        return !hostImportAllowed(source.split('/')[1]!, hostNames.get(target) ?? '') || !hostLayer(target.slice(prefix.length));
      return !source.endsWith('.html');
    }
    if (target.startsWith('plugins/')) {
      if (source.startsWith('plugins/')) return !pluginUiTarget(source.split('/')[1]!, target);
      return !pluginImports[source]?.[dynamic ? 'lazy' : 'eager'].includes(target);
    }
    return packageEdge(source, target);
  }
  function blockedModule(source: string) {
    return (
      /^(backend|desktop|mobile|cloud|scripts)\//.test(source) ||
      rendererBuild(source) ||
      (source.startsWith('packages/') && !packageRuntime(source)) ||
      testModule(source) ||
      (source.startsWith('plugins/') && !pluginUiTarget(source.split('/')[1]!, source))
    );
  }
  return {
    name: 'renderer-boundaries',
    generateBundle(this: BuildGraph) {
      checkGraph(this, root, 'renderer', blockedModule, forbidden, pluginImports);
    },
  };
}
