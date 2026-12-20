// Use the package exports used by the build, including named subpaths.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, posix } from 'node:path';
// One explicit map for the compiler, build, change selection and catalog
// validation. No wildcard can expose a new internal module to plugins.
export function hostExports(root: string, scope: 'host' | 'test' = 'host') {
  const paths = new Map<string, string>();
  const config = join(root, 'renderer/tsconfig.json');
  if (!existsSync(config)) return paths;
  const declared = JSON.parse(readFileSync(config, 'utf8')).compilerOptions.paths as Record<string, string[]>;
  const files = new Set<string>();
  for (const [name, targets] of Object.entries(declared)) {
    if (!name.startsWith('@' + scope + '/')) continue;
    const path = posix.join('renderer', targets[0] ?? '');
    if (
      !(scope === 'test' ? /^@test\/[a-z][A-Za-z0-9]*$/ : /^@host\/(?:[a-z][A-Za-z0-9]*|owned\/[a-z][a-z0-9]*)$/).test(name) ||
      files.has(path) ||
      targets.length !== 1 ||
      !localEntry(targets[0] ?? '') ||
      !path.startsWith('renderer/src/') ||
      !/\.tsx?$/.test(path) ||
      (scope === 'test' ? !path.startsWith('renderer/src/__tests__/') || /\.test\.tsx?$/.test(path) : path.includes('__tests__')) ||
      rendererEntries.includes(path)
    )
      throw Error('Invalid host export: ' + name);
    files.add(path);
    paths.set(name, path);
  }
  return paths;
}

// The source scanner and resolved build graph both use the alias owner.
export function hostImportAllowed(plugin: string, name: string) {
  return name.startsWith('@host/') && (!name.startsWith('@host/owned/') || name === '@host/owned/' + plugin);
}

function localEntry(path: string) {
  return (
    typeof path === 'string' &&
    path.startsWith('./') &&
    path
      .slice(2)
      .split('/')
      .every((part) => /^[\w.-]+$/.test(part) && part !== '.' && part !== '..')
  );
}

export function workspaceExports(root: string) {
  const paths = hostExports(root);
  if (!existsSync(join(root, 'packages'))) return paths;
  for (const entry of readdirSync(join(root, 'packages'), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const base = 'packages/' + entry.name;
    const pkg = JSON.parse(readFileSync(join(root, base, 'package.json'), 'utf8')) as { name: string; exports: Record<string, string> };
    if (pkg.name !== '@workspace/' + entry.name) throw Error('Invalid workspace package name in ' + base);
    for (const [key, path] of Object.entries(pkg.exports)) {
      // The same map also resolves test helpers and Vite configuration.
      // No package can publish another owner's files through its name.
      if ((key !== '.' && !localEntry(key)) || !localEntry(path)) throw Error('Invalid workspace export in ' + base + ': ' + key);
      paths.set(key === '.' ? pkg.name : pkg.name + key.slice(1), posix.join(base, path));
    }
  }
  return paths;
}

// Both discovery and the source scanner use repository-relative POSIX paths.
export function pluginUiTarget(id: string, path: string) {
  if (path.startsWith('plugins/' + id + '/ui/')) return 'ui';
  if (path === 'plugins/' + id + '/shared/contract.ts') return 'contract';
  if (path === 'plugins/' + id + '/desktop/contract.ts' || path === 'plugins/' + id + '/desktop/contract') return 'desktopContract';
  return undefined;
}

export const rendererCatalogs = [
  { locale: 'en', name: 'en' },
  { locale: 'zh-CN', name: 'zhCN' },
].map(({ locale, name }) => ({
  locale,
  name,
  path: 'renderer/src/i18n/builtins.' + locale + '.ts',
}));

// Resolve dictionaries before their consumers so a language switch never
// has to load the other language's messages through a shared SDK chunk.
export const lazySdkGroups = [...rendererCatalogs.map(({ name }) => name), 'host', 'session', 'ui', 'shared'];
export const sdkGroups = ['core', ...lazySdkGroups];
export const sdkModule = (group: string) => 'workbenchSdk.' + group + '.gen';

export const buildCatalog = 'renderer/builtins.build.ts';
export const rendererEntries = [
  'renderer/src/core/builtinContracts.ts',
  buildCatalog,
  'renderer/src/plugin-host/coreCommands.ts',
  'renderer/src/plugin-host/extensionCatalog.ts',
  'renderer/src/plugin-host/builtins.ts',
  ...rendererCatalogs.map(({ path }) => path),
];

// Source files outside the applications still belong to a compiler project.
// A dependency-free plugin contract is checked by both sides.
export function pluginScenario(path: string) {
  return /^plugins\/[a-z][a-z0-9]*\/tests\/[a-z][a-z0-9-]*\.spec\.ts$/.test(path);
}

export function pluginE2eHelper(path: string) {
  return /^plugins\/[a-z][a-z0-9]*\/tests\/harness\/[A-Za-z0-9_-]+\.ts$/.test(path);
}

export function backendSource(path: string) {
  if (pluginScenario(path) || pluginE2eHelper(path)) return false;
  return (
    path.startsWith('backend/') ||
    /^packages\/(?:hub-contract|redaction|services|text)\/src\//.test(path) ||
    /^plugins\/[^/]+\/(?:hub\/|shared\/|machine\/|tests\/|manifest\.gen\.ts$|protocol\.ts$)/.test(path)
  );
}

export function pluginBuild(path: string) {
  return /^plugins\/[^/]+\/build\.ts$/.test(path);
}

export function pluginClientSource(path: string) {
  return /^plugins\/[^/]+\/(?:ui|extension)(?:\/|$)/.test(path) || pluginBuild(path);
}

export function pluginDesktopSource(path: string) {
  return /^plugins\/[^/]+\/(?:desktop|extension)(?:\/|$)/.test(path);
}

// Standalone renderer snapshots need the same build helpers as the checkout.
export const clientBuildHelpers = [
  'scripts/lib/workspace.mts',
  'scripts/lib/workbench-manifests.mts',
  'scripts/client-boundaries.mts',
  'scripts/lib/playgroundSample.mjs',
  'scripts/lib/playgroundSample.d.mts',
];
export const rendererBuildFiles = [buildCatalog, 'renderer/build.ts', 'renderer/vite.config.ts'];
export function rendererBuild(path: string) {
  return pluginBuild(path) || path.startsWith('renderer/build/') || rendererBuildFiles.includes(path);
}

export function rendererSource(path: string) {
  return (
    path.startsWith('packages/') ||
    path.startsWith('renderer/src/') ||
    pluginClientSource(path) ||
    rendererBuild(path) ||
    /^plugins\/[^/]+\/(?:shared|desktop)\/contract\.ts$/.test(path)
  );
}

export function sourceProjects(path: string): string[] {
  if (pluginScenario(path) || pluginE2eHelper(path)) return ['e2e'];
  const pkg = /^packages\/[^/]+\//.exec(path);
  if (pkg) return [pkg[0].slice(0, -1)];
  if (path.startsWith('plugins/')) {
    const projects = [];
    if (backendSource(path)) projects.push('backend');
    if (rendererSource(path)) projects.push('renderer');
    if (pluginDesktopSource(path)) projects.push('desktop');
    return projects;
  }
  return [path.startsWith('cloud/web/') ? 'cloud/web' : path.split('/')[0]!];
}
