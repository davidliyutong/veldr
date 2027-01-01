// Type-only imports count too. A shared package must be checkable without
// the desktop's command registrations, workspace store or plugin runtime.
import { readdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import {
  blockedClientModule,
  hostLayer,
  layers,
  clientRoots,
  packageRuntime,
  privateClientImport,
  rankOf,
  testModule,
  upwardRendererEdge,
} from '../../scripts/client-boundaries.mts';
import { hostImportAllowed, rendererBuild, workspaceExports } from '../../scripts/lib/workspace.mts';
import { REPO_ROOT } from '#shared/lib/repo.ts';
import { collectTsFiles, extractImports } from './import-graph.ts';

// A new package or loose renderer file must not escape the layer rules.
for (const entry of readdirSync(join(REPO_ROOT, 'packages'), { withFileTypes: true })) {
  if (entry.isDirectory() && !Object.hasOwn(layers, entry.name)) throw Error('Unclassified client package: ' + entry.name);
}
for (const entry of readdirSync(join(REPO_ROOT, 'renderer/src'), { withFileTypes: true })) {
  if (entry.isDirectory() && entry.name !== '__tests__') rankOf(entry.name);
  if (entry.isFile() && /\.(?:[cm]?[jt]sx?|css)$/.test(entry.name))
    throw Error('Place renderer source in its owning module: ' + entry.name);
}

// Check every source, including unreferenced files, against its own manifest.
// The shared layers may use design data but cannot reach a client or a plugin.
// Package manifests declare dependencies. The layer map bounds what a
// manifest may add so a new export cannot pull desktop IPC into both clients.
const exposed = workspaceExports(REPO_ROOT);
const rendererPrefix = 'renderer/src/';
const WORK_INTERNAL = new Set(['renderer/src/lib/workOwner.ts', 'renderer/src/lib/workView.ts', 'renderer/src/lib/workAdapters.ts']);
for (const [name, target] of exposed) {
  if (name.startsWith('@host/') && !hostLayer(target.slice(rendererPrefix.length)))
    throw Error(name + ' exposes an application entry to plugins: ' + target);
  if (name.startsWith('@host/') && WORK_INTERNAL.has(target))
    throw Error(name + ' must not expose internal work module directly (use @host/workOwner): ' + target);
}
// The config consumes a generated catalog, never a hand-picked feature.
for (const file of ['renderer/vite.config.ts', 'renderer/build.ts']) {
  for (const { specifier, line } of extractImports(readFileSync(join(REPO_ROOT, file), 'utf8'))) {
    if (specifier.startsWith('.') && posix.join(posix.dirname(file), specifier).startsWith('plugins/'))
      throw Error(file + ':' + line + ' use the plugin build catalog for ' + specifier);
  }
}
function checkSharedPackageTestFile(source: string, message: string) {
  for (const { specifier, line } of extractImports(readFileSync(join(REPO_ROOT, source), 'utf8'))) {
    const targetPath = specifier.startsWith('.') ? posix.join(posix.dirname(source), specifier) : specifier;
    if (
      specifier.startsWith('@host/') ||
      specifier.startsWith('@test/') ||
      targetPath.startsWith('renderer/') ||
      targetPath.startsWith('plugins/')
    ) {
      console.error(source, line, message, specifier);
      process.exitCode = 1;
    }
  }
}

for (const [name, lower] of Object.entries(layers)) {
  const root = 'packages/' + name;
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, root, 'package.json'), 'utf8'));
  const allowed = new Set(Object.keys({ ...pkg.dependencies, ...pkg.peerDependencies }));
  for (const file of collectTsFiles(join(REPO_ROOT, root, 'src'))) {
    const source = root + '/src/' + file;
    for (const { specifier, line } of extractImports(readFileSync(join(REPO_ROOT, source), 'utf8'))) {
      const path = posix.join(posix.dirname(source), specifier);
      if (
        specifier.startsWith('.') &&
        (path.startsWith(root + '/src/') ||
          path === 'spec/tokens.json' ||
          (name === 'redaction' && path === 'spec/redaction.json') ||
          (name === 'text' && path === 'spec/languages.json') ||
          (name === 'client-core' && path === 'spec/generated/session.json'))
      )
        continue;
      const dependency = specifier
        .split('/')
        .slice(0, specifier.startsWith('@') ? 2 : 1)
        .join('/');
      if (dependency.startsWith('@workspace/')) {
        if (!lower.includes(dependency.slice('@workspace/'.length)) || !packageRuntime(exposed.get(specifier) ?? '')) {
          console.error(source, line, 'private or upward workspace import', specifier);
          process.exitCode = 1;
          continue;
        }
      }
      if (allowed.has(dependency) && !specifier.split('/').includes('..')) continue;
      console.error(source, line, 'undeclared dependency', specifier);
      process.exitCode = 1;
    }
  }
  const testsDir = join(REPO_ROOT, root, '__tests__');
  for (const file of collectTsFiles(testsDir)) {
    checkSharedPackageTestFile(root + '/__tests__/' + file, 'shared package tests cannot import renderer or plugins');
  }
}
checkSharedPackageTestFile('packages/test-setup.ts', 'shared package test setup cannot import renderer or plugins');

// TypeScript paths resolve code outside a client's node_modules. They must
// never grant a client more exports than a normal package import would.
for (const dir of ['renderer', 'mobile', 'desktop', 'cloud/web', 'plugins', 'plugins-desktop']) {
  const isPluginUi = dir === 'plugins';
  const isPluginDesktop = dir === 'plugins-desktop';
  const consumer = isPluginUi ? 'renderer' : isPluginDesktop ? 'desktop' : dir;
  const manifest = JSON.parse(readFileSync(join(REPO_ROOT, consumer, 'package.json'), 'utf8'));
  const allowed = new Set(Object.keys({ ...manifest.dependencies, ...manifest.devDependencies }));
  for (const dependency of allowed) {
    const roots = clientRoots[consumer];
    if (roots && dependency.startsWith('@workspace/') && !roots.includes(dependency.slice('@workspace/'.length)))
      throw Error(consumer + ' cannot directly depend on ' + dependency);
  }
  const blocked = dir === 'mobile' || dir === 'cloud/web' ? blockedClientModule(dir) : undefined;
  const root = isPluginUi || isPluginDesktop ? 'plugins' : dir + '/src';
  for (const file of collectTsFiles(join(REPO_ROOT, root))) {
    if (isPluginUi && !/^[^/]+\/ui\//.test(file)) continue;
    if (isPluginDesktop && !/^[^/]+\/desktop\//.test(file)) continue;
    const source = root + '/' + file;
    const text = readFileSync(join(REPO_ROOT, source), 'utf8');

    for (const { specifier, line } of extractImports(text)) {
      const targetPath = specifier.startsWith('.') ? posix.join(posix.dirname(source), specifier) : specifier;
      // A type-only reference never reaches Vite, but it can still make
      // the client compiler depend on the hub kernel or another window.
      if (blocked && !testModule(source)) {
        const resolved = exposed.get(specifier) ?? targetPath;
        if (blocked(resolved.split('?')[0]!) || (dir === 'cloud/web' && privateClientImport(dir, resolved))) {
          console.error(source, line, 'forbidden browser dependency', resolved);
          process.exitCode = 1;
          continue;
        }
      }
      if (dir === 'renderer' && rendererBuild(targetPath.endsWith('.ts') ? targetPath : targetPath + '.ts')) {
        console.error(source, line, 'build modules cannot run in the window', specifier);
        process.exitCode = 1;
      }
      const resolvedTarget = exposed.get(specifier) ?? targetPath;
      // Pure workOwner core must remain free of React, UI widgets/dialogs/tasks, and components.
      if (
        source === 'renderer/src/lib/workOwner.ts' &&
        (specifier === 'react' ||
          specifier.startsWith('react/') ||
          specifier === 'react-dom' ||
          specifier.startsWith('react-dom/') ||
          specifier === '@workspace/ui' ||
          specifier.startsWith('@workspace/ui/') ||
          resolvedTarget.startsWith('packages/ui/') ||
          resolvedTarget.startsWith('renderer/src/components/'))
      ) {
        console.error(source, line, 'pure workOwner core cannot import React, UI widgets or components', specifier);
        process.exitCode = 1;
        continue;
      }
      if (dir === 'renderer' && !testModule(source) && resolvedTarget.startsWith(rendererPrefix)) {
        const target = resolvedTarget.slice(rendererPrefix.length);
        if (upwardRendererEdge(file, target)) {
          console.error(source, line, 'upward renderer dependency', resolvedTarget);
          process.exitCode = 1;
        }
      }
      // Catalogs are loaded before plugin activation. A dictionary cannot
      // import the feature that owns it, even through a host alias.
      if (dir === 'plugins' && file.split('/')[2] === 'i18n' && !targetPath.startsWith('plugins/' + file.split('/')[0] + '/ui/i18n/')) {
        console.error(source, line, 'plugin catalog escapes its dictionary', specifier);
        process.exitCode = 1;
        continue;
      }
      if (specifier.startsWith('@host/')) {
        if (dir !== 'plugins' || !exposed.has(specifier) || !hostImportAllowed(file.split('/')[0]!, specifier)) {
          console.error(source, line, 'invalid plugin host import', specifier);
          process.exitCode = 1;
        }
        continue;
      }
      if (dir === 'plugins' && !source.includes('/__tests__/') && targetPath.startsWith('renderer/')) {
        console.error(source, line, 'use a public @host entry', specifier);
        process.exitCode = 1;
        continue;
      }
      if (dir !== 'renderer' && !isPluginUi && targetPath.startsWith('renderer/')) {
        console.error(source, line, 'private desktop renderer import', specifier);
        process.exitCode = 1;
        continue;
      }
      if (specifier.startsWith('@workspace/')) {
        const dep = specifier.split('/').slice(0, 2).join('/');
        const target = exposed.get(specifier);
        if (allowed.has(dep) && target && (packageRuntime(target) || (testModule(source) && testModule(target)))) continue;
      } else if (!specifier.startsWith('.') || !posix.join(posix.dirname(source), specifier).startsWith('packages/')) continue;
      console.error(source, line, 'private or undeclared package import', specifier);
      process.exitCode = 1;
    }
  }
}
