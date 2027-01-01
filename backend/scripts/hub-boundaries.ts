// Check each side independently. A shared source can be reachable from both.
import { readFileSync, realpathSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { join, relative } from 'node:path';
import { REPO_ROOT } from '#shared/lib/repo.ts';
import { workspaceExports } from '../../scripts/lib/workspace.mts';
import { parseSource, collectTsFiles, extractImports, isBackendTest, REPO_BACKEND_ALIASES, resolveTsSpecifier } from './import-graph.ts';
import { discover } from './contributions.ts';

type Side = 'hub' | 'machine';
type Contract = Partial<Record<Side, readonly string[]>>;
interface Plugin {
  id: string;
  hub?: { requires?: readonly string[]; uses?: readonly string[] };
  exports?: Contract;
  contracts?: Contract;
}
// Public modules are checked by resolved path. Only the small portable
// contract surface is shared by a plugin's hub and machine entry points.
const api =
  /^backend\/plugin-api\/(?:plugin|http|settings|machines|store|log|schema|access|async|brand|channels|errors|worker|watches|filesystem|userfile|transfer|network|agents|streams|agentproto|chatproto|chat|terminal|text|layout|loopback|artifacts|downloads|models|ai-runtime|code-server|sdk|perf|environment|owned\/machines)\.ts$/;
const portable =
  /^backend\/shared\/contracts\/(?:oneshot|protocol|agentproto|chat|chatproto|agents|managedMcp|brand|errors|languages|terminal|sdk)\.ts$/;
const vendor = /^backend\/shared\/vendor\/\w+\.ts$/;

export function hubImports(root: string, plugins: readonly Plugin[]) {
  const catalog = new Map(plugins.map((p) => [p.id, p]));
  const { dependencies = {}, devDependencies = {} } = JSON.parse(readFileSync(join(root, 'backend/package.json'), 'utf8'));
  const workspace = workspaceExports(root);
  const sources = collectTsFiles(join(root, 'plugins'), (p) => !isBackendTest(p)).map((p) => 'plugins/' + p);
  const files = new Set(sources);
  const findings = new Set<string>();
  const visited = new Set<string>();
  function walk(source: string, side: Side, pure: boolean) {
    const key = side + ':' + source;
    const visit = key + ':' + pure;
    if (visited.has(visit)) return;
    visited.add(visit);
    const owner = source.startsWith('plugins/') ? catalog.get(source.split('/')[1]!) : undefined;
    const report = (target: string) => findings.add(key + ' -> ' + target);
    const file = parseSource(readFileSync(join(root, source), 'utf8'), source);
    const refs = extractImports(file, undefined, () => report('<computed>'));
    const wrapper = vendor.test(source);
    if (wrapper && file.program.body.some((n) => n.type !== 'ExportNamedDeclaration' || !n.source)) report('invalid vendor export');
    for (const { specifier, typeOnly } of refs) {
      if (isBuiltin(specifier) || specifier === 'bun' || specifier.startsWith('bun:')) continue;
      // Generated resources may be absent before a package build. Only
      // the owner can inline them and the packer resolves symlinks.
      if (owner && /\.(?:vsix\?base64|bin\?gzip)$/.test(specifier)) {
        const asset = join(source, '..', specifier).replaceAll('\\', '/');
        if (pure || !asset.startsWith('plugins/' + owner.id + '/')) report(specifier);
        continue;
      }
      let target = workspace.get(specifier) ?? resolveTsSpecifier(source, specifier, files, REPO_BACKEND_ALIASES, root);
      if (!target) {
        const pkg = specifier
          .split('/')
          .slice(0, specifier.startsWith('@') ? 2 : 1)
          .join('/');
        try {
          const path = Bun.resolveSync(specifier, join(root, source, '..'));
          if (
            (Object.hasOwn(dependencies, pkg) || (typeOnly && Object.hasOwn(devDependencies, pkg))) &&
            /(^|[\\/])node_modules[\\/]/.test(path)
          )
            continue;
          target = relative(root, path).replaceAll('\\', '/');
        } catch {
          report('unresolved ' + specifier);
          continue;
        }
      }
      target = relative(root, realpathSync(join(root, target))).replaceAll('\\', '/');
      if (isBackendTest(target)) {
        report(target);
        continue;
      }
      if (wrapper) {
        report(target);
        continue;
      }
      if (!owner) {
        // Check the full dependency tree, including aliases and re-exports.
        if (target.startsWith('spec/') && target.endsWith('.json')) continue;
        if (
          /^packages\/[\w-]+\/src\//.test(target) ||
          target.startsWith('backend/shared/') ||
          (source.startsWith('backend/machine/') && target.startsWith('backend/machine/'))
        ) {
          if (!target.endsWith('.json')) walk(target, side, true);
        } else report(target);
        continue;
      }
      const match = /^plugins\/([^/]+)\/(.+)$/.exec(target);
      if (match) {
        const id = match[1]!;
        const path = match[2]!;
        const foreign = owner.id !== id;
        const declared =
          owner.contracts?.[side]?.includes(id) || (side === 'hub' && (owner.hub?.uses?.includes(id) || owner.hub?.requires?.includes(id)));
        if (foreign && (!declared || !catalog.get(id)?.exports?.[side]?.includes(path))) {
          report(target);
          continue;
        }
        if (!foreign && path.startsWith(side + '/') && /\.(json|toml)$/.test(path)) continue;
        // Even a private wire protocol can be compiled on either side.
        // It cannot import a declaration or implementation back through shared/.
        const contract = pure || foreign || path === 'protocol.ts';
        if (
          !files.has(target) ||
          !(
            path.startsWith('shared/') ||
            path === 'protocol.ts' ||
            path === 'manifest.gen.ts' ||
            (contract ? side === 'hub' && (path === 'hub/contract.ts' || path === 'hub/settings.ts') : path.startsWith(side + '/'))
          )
        ) {
          report(target);
          continue;
        }
        walk(target, side, contract);
        continue;
      }
      if (
        vendor.test(target) ||
        (portable.test(target) && !source.includes('/hub/')) ||
        (side === 'machine' && (target.startsWith('backend/shared/') || (!pure && target.startsWith('backend/machine/'))))
      ) {
        walk(target, side, true);
        continue;
      }
      if (side === 'hub') {
        if (
          api.test(target) &&
          (!target.includes('/owned/') || target.endsWith('/owned/' + owner.id + '.ts')) &&
          (!pure || typeOnly || /\/(?:plugin|settings|schema|brand|errors|agents|agentproto|chatproto|models)\.ts$/.test(target))
        )
          continue;
        if (target === 'packages/services/src/index.ts' || target === 'packages/services/src/disposable.ts') continue;
      }
      report(target);
    }
  }
  for (const plugin of plugins) {
    const prefix = 'plugins/' + plugin.id + '/';
    for (const side of ['hub', 'machine'] as const) {
      for (const file of sources) {
        if (file.startsWith(prefix + side + '/'))
          walk(file, side, file === prefix + 'hub/declarations.ts' || file === prefix + 'hub/contract.ts');
      }
      for (const path of plugin.exports?.[side] ?? []) {
        if (!files.has(prefix + path)) throw Error('missing export: ' + prefix + path);
        walk(prefix + path, side, true);
      }
    }
  }
  return [...findings].sort();
}

if (import.meta.main) {
  const findings = hubImports(REPO_ROOT, discover(REPO_ROOT));
  for (const entry of findings) console.error('forbidden', entry);
  if (findings.length) process.exitCode = 1;
}
