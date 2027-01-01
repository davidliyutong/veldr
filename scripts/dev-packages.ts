// Merge only package-owned inputs in a disposable repository. Generate
// derived files from the merged inputs, never from a branch's stale output.
import {
  existsSync,
  writeFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { inDependencyOrder, type PluginRequirement } from '../packages/hub-contract/src/plugins.ts';
import { exportWorkbench, packageLocation } from './dev-sdk.ts';
import { rendererCatalogs, rendererEntries, sdkGroups, sdkModule } from './lib/workspace.mts';
import {
  checkIsolation,
  clients,
  copyInputs,
  differentFiles,
  digestTree,
  indexTree,
  linkPackages,
  rendererOutput,
  startupScripts,
} from './dev-plugins.ts';

const packages = ['latex', 'statistics'] as const;
const packagePath = (id: string) => 'plugins/' + id;
const commands = [
  ['make', 'tokens'],
  ['bun', 'backend/scripts/contributions.ts', '--check'],
  ['pnpm', '-C', 'backend', 'typecheck'],
  ['pnpm', '-C', 'renderer', 'typecheck'],
  ['bash', 'scripts/plugin-assets.sh'],
  ['bun', 'backend/scripts/build.ts', '--all-plugins', '--out', 'build/hub', '--plugins-out', 'build/plugins', '--native', 'dist/native'],
  ['pnpm', '-C', 'renderer', 'exec', 'vite', 'build', '--manifest'],
  ...clients.map((pkg) => ['pnpm', '-C', pkg, 'run', 'build']),
];
const bareCommands = [
  ['make', 'tokens'],
  ['pnpm', '-C', 'backend', 'typecheck'],
  ['pnpm', '-C', 'renderer', 'run', 'build'],
  ['bun', 'backend/scripts/build.ts', '--out', 'build/empty', '--plugins-out', 'build/empty-plugins', '--native', 'dist/native'],
];
const outputs = [
  'backend/kernel/ownership.ts',
  'spec/hub-api/snapshot.json',
  'docs/reference.md',
  'spec/generated/registry.json',
  'spec/generated/session.json',
  'backend/hosts/common/builtins.ts',
  'backend/hosts/common/declarations.ts',
  'backend/hosts/common/extensions.ts',
  'backend/hosts/common/source-fixtures.ts',
  'backend/hosts/common/distributions.ts',
  'backend/hosts/common/native-plugins.ts',
  'backend/hosts/common/workbench-sdk.ts',
  'backend/hosts/machine/workbench-sdk.ts',
  'renderer/src/plugin-host/packageOrder.gen.ts',
  'renderer/src/app/workbenchSdk.gen.ts',
  ...sdkGroups.map((group) => 'renderer/src/app/' + sdkModule(group) + '.ts'),
  'renderer/src/plugin-host/libraries.gen.ts',
  'backend/hosts/bun/workbench-exports.ts',
  'desktop/src/extensionCatalog.ts',
  'backend/hosts/common/machine-state.ts',
  'backend/hosts/common/state-workers.ts',
  'backend/hosts/common/source-state-worker.ts',
  'renderer/src/core/hubPlugins.gen.ts',
  'backend/hosts/machine/builtins.ts',
  ...rendererEntries,
];

function branches(directory: string, snapshot: string) {
  mkdirSync(directory);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  function git(...args: string[]) {
    const result = Bun.spawnSync(
      [
        'git',
        '-c',
        'user.name=Package verification',
        '-c',
        'user.email=packages@example.invalid',
        '-c',
        'core.autocrlf=false',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'core.hooksPath=' + join(directory, '.git', 'empty-hooks'),
        ...args,
      ],
      { cwd: directory, env, stdout: 'pipe', stderr: 'inherit' },
    );
    if (result.exitCode !== 0) throw Error('Package rehearsal failed at git ' + args[0]);
    return result.stdout.toString().trim();
  }
  git('init', '-q', '-b', 'base');
  git('commit', '--allow-empty', '-qm', 'Base');
  for (const id of packages) {
    git('switch', '-qc', id, 'base');
    const path = packagePath(id);
    const target = join(directory, path);
    mkdirSync(dirname(target), { recursive: true });
    renameSync(join(snapshot, path), target);
    git('add', '-f', '--', path);
    git('commit', '-qm', id);
  }
  return (order: readonly string[]) => {
    git('switch', '-q', '--detach', order[0]!);
    if (order.length === 2) git('merge', '-q', '--no-ff', '--no-edit', order[1]!);
    return git('rev-parse', 'HEAD^{tree}');
  };
}

type Route = { method: string; path: string; operation: string; owner: string; machineParam?: string };
function contributions(root: string, order: readonly string[]) {
  const read = (path: string) => readFileSync(join(root, path), 'utf8');
  const registry = JSON.parse(read('spec/generated/registry.json')) as { commands: { id: string }[]; settings: Record<string, boolean> };
  // Each build uses the same path for reproducibility. Load its route table
  // in a fresh module cache, including when the first branch was built alone.
  const table = Bun.spawnSync(
    [process.execPath, '-e', "import {ROUTE_OWNERSHIP} from './backend/kernel/ownership.ts'; console.log(JSON.stringify(ROUTE_OWNERSHIP))"],
    { cwd: root, stdout: 'pipe', stderr: 'inherit' },
  );
  if (table.exitCode !== 0) throw Error('Cannot read generated route ownership');
  const routes = JSON.parse(table.stdout.toString()) as Route[];
  return packages.map((id) => {
    const present = order.includes(id);
    const command = 'view.panel.' + id;
    const setting = 'plugins.' + id + '.enabled';
    const declared = routes.filter((route) => route.path.startsWith('/api/m/:id/p/' + id + '/'));
    const published = present ? (JSON.parse(read(packagePath(id) + '/hub-api.json')) as { routes: Route[] }).routes : [];
    const operation = present ? (JSON.parse(read('plugins/' + id + '/manifest.json')).operation as string) : undefined;
    const docs = read('docs/reference.md');
    const hasRoutes = declared.length > 0;
    const entries = ['backend/hosts/common/builtins.ts', 'backend/hosts/common/extensions.ts', 'backend/hosts/machine/builtins.ts'];
    if (
      registry.commands.filter((c) => c.id === command).length !== Number(present) ||
      Object.hasOwn(registry.settings, setting) !== present ||
      [command, setting].some((key) => docs.includes('| `' + key + '` |') !== present) ||
      hasRoutes !== present ||
      rendererCatalogs.some(({ path }) => read(path).includes('/plugins/' + id + '/ui/i18n/') !== present) ||
      entries.some((path) => read(path).includes('/plugins/' + id + '/')) ||
      read('backend/hosts/common/distributions.ts').includes("'" + id + "'") !== present ||
      read('renderer/src/plugin-host/builtins.ts').includes('/plugins/' + id + '/') !== present ||
      declared.length !== published.length ||
      declared.some(
        (route) =>
          route.operation !== operation ||
          route.owner !== 'backend' ||
          route.machineParam !== 'id' ||
          !published.some((p) => p.path === route.path && p.method === route.method),
      )
    )
      throw Error('Inconsistent package contribution for ' + id);
    return { id, present, operation, routes: declared };
  });
}

// Exercise the installer without any defaults. Repack SDK projects outside
// the workspace and install service and shell archives from the release build.
function installIntoEmptyHost(root: string, kit: string, shipped: string[], archives: Record<string, string>) {
  const home = join(root, 'build', 'home');
  mkdirSync(home);
  const binary = join(root, 'build', process.platform === 'win32' ? 'empty.exe' : 'empty');
  const run = (...args: string[]) => {
    const result = Bun.spawnSync([binary, 'plugin', ...args], {
      cwd: root,
      env: { ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: home, XDG_CACHE_HOME: home },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    if (result.exitCode !== 0) throw Error('plugin ' + args.join(' ') + ': ' + result.stderr.toString());
    return JSON.parse(result.stdout.toString());
  };
  const list = (): { id: string; digest: string }[] => run('list', '--instance', 'dev').plugins;
  if (list().length) throw Error('Unexpected preinstalled package');
  const standalone = (id: string) => existsSync(join(kit, packagePath(id), 'manifest.json'));
  const manifests: PluginRequirement[] = shipped.map((id) =>
    JSON.parse(readFileSync(join(standalone(id) ? kit : root, packagePath(id), 'manifest.json'), 'utf8')),
  );
  for (const { id } of inDependencyOrder(manifests, (m) => Object.keys(m.dependencies ?? {}), true)) {
    if (!standalone(id)) {
      run('install', join(root, 'build/plugins', id + '.zip'), '--allow-unsigned', archives[id + '.zip']!, '--instance', 'dev');
      continue;
    }
    const path = join(kit, id + '.zip');
    const { sha256 } = run('pack', join(kit, 'plugins', id), '--out', path, '--native', join(root, 'dist/native'));
    if (archives[id + '.zip'] !== sha256) throw Error('Standalone build differs for ' + id);
    run('install', path, '--allow-unsigned', sha256, '--instance', 'dev');
  }
  const installed = list();
  if (installed.length !== shipped.length || installed.some(({ id, digest }) => archives[id + '.zip'] !== digest))
    throw Error('Installed ZIP digests differ');
  return installed.map(({ id }) => id);
}

export async function verifyPackages(root: string, execute: boolean, run: (cmd: string[], cwd: string) => Promise<number>) {
  const orders = [[packages[0]], [packages[1]], [...packages], [...packages].reverse()];
  const plan = { format: 1, packages, orders, commands, bareCommands };
  let installed: string[] = [];
  if (!execute) return { ...plan, status: 'not-run' as const };
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'package-merge-')));
  const results: {
    order: readonly string[];
    tree: string;
    generated: ReturnType<typeof digestTree>;
    artifacts: Record<string, string>;
    inspected: ReturnType<typeof contributions>;
    archives: Record<string, string>;
    hub: ReturnType<typeof digestTree>;
    isolated: ReturnType<typeof checkIsolation>[];
    manifestDigest: string;
    staged: ReturnType<typeof digestTree>;
    bundle: ReturnType<typeof digestTree>;
    startup: { scripts: number; bytes: number };
  }[] = [];
  let phase = 'snapshot';
  try {
    const base = realpathSync(root),
      snapshot = join(temp, 'snapshot'),
      repo = join(temp, 'branches'),
      inputs = join(temp, 'source');
    copyInputs(base, snapshot, true);
    const checkout = branches(repo, snapshot);
    const mergedBundles: Map<string, string>[] = [];
    for (const order of orders) {
      phase = 'checkout ' + order.join(' + ');
      const tree = checkout(order);
      cpSync(snapshot, inputs, { recursive: true });
      for (const id of order) cpSync(join(repo, packagePath(id)), join(inputs, packagePath(id)), { recursive: true });
      linkPackages(base, inputs);
      let generated: ReturnType<typeof digestTree> | undefined;
      let artifacts: Record<string, string> | undefined;
      let inspected: ReturnType<typeof contributions> | undefined;
      for (const cmd of commands) {
        phase = '[' + order.join(' + ') + '] ' + cmd.join(' ');
        console.error(phase);
        const code = await run(cmd, inputs);
        if (code !== 0) return { ...plan, status: 'failed' as const, order, cmd, code, results };
        if (cmd[0] === 'make') {
          const index = indexTree(inputs, true);
          generated = digestTree(index);
          artifacts = Object.fromEntries(
            outputs.map((path) => {
              const digest = index.get(path);
              if (!digest) throw Error('Missing generated file ' + path);
              return [path, digest];
            }),
          );
          inspected = contributions(inputs, order);
        }
      }
      phase = 'inspect ' + order.join(' + ');
      const dist = join(inputs, 'renderer/dist');
      const { manifest, index, manifestDigest, staged, bundle } = rendererOutput(dist);
      const startup = startupScripts(manifest);
      const archives = Object.fromEntries(indexTree(join(inputs, 'build/plugins')));
      const shipped = Object.keys(archives)
        .filter((name) => name.endsWith('.zip'))
        .map((name) => name.slice(0, -4));
      for (const id of packages) if (shipped.includes(id) !== order.includes(id)) throw Error('Missing or unexpected ZIP ' + id);
      for (const id of shipped) {
        if (Object.keys(manifest).some((key) => key.startsWith('../plugins/' + id + '/ui/')))
          throw Error('ZIP implementation still linked in renderer ' + id);
      }
      const markers = packages.flatMap((id) => ['view.panel.' + id, 'plugins.' + id + '.enabled', id + '.title']);
      const isolated = clients.map((pkg) => checkIsolation(inputs, pkg, markers));
      if (order.length === packages.length) mergedBundles.push(index);
      const hub = digestTree(indexTree(join(inputs, 'build')));
      if (!generated || !artifacts || !inspected || !hub.files || !index.has('index.html')) throw Error('Missing package build output');
      results.push({
        order,
        tree,
        generated,
        artifacts,
        inspected,
        archives,
        hub,
        isolated,
        manifestDigest,
        staged,
        bundle,
        startup: { scripts: startup.length, bytes: startup.reduce((sum, file) => sum + statSync(join(dist, file)).size, 0) },
      });
      if (order === orders.at(-1)) {
        phase = 'prepare standalone TypeScript projects';
        const kit = join(temp, 'sdk');
        exportWorkbench(inputs, kit);
        // Keep this check offline. Only dependencies listed in the
        // exported package are visible to the standalone projects.
        const installedPackage = packageLocation(inputs);
        for (const dep of Object.keys(JSON.parse(readFileSync(join(kit, 'package.json'), 'utf8')).devDependencies)) {
          const path = join(kit, 'node_modules', dep);
          mkdirSync(dirname(path), { recursive: true });
          symlinkSync(realpathSync(installedPackage(dep)!), path, 'junction');
        }
        const sdk = join(inputs, 'backend/hosts/bun/workbench-exports.ts');
        const publicApi = readFileSync(sdk);
        const selection = join(inputs, 'spec/plugin-distribution.json');
        writeFileSync(selection, JSON.stringify({ ...JSON.parse(readFileSync(selection, 'utf8')), bundled: [] }));
        for (const id of shipped) if (existsSync(join(kit, packagePath(id)))) rmSync(join(inputs, packagePath(id)), { recursive: true });
        for (const cmd of [['pnpm', '-C', 'renderer', 'exec', 'tsc', '-p', kit], ...bareCommands]) {
          phase = '[no default packages] ' + cmd.join(' ');
          console.error(phase);
          const code = await run(cmd, inputs);
          if (code !== 0) return { ...plan, status: 'failed' as const, phase, cmd, code, results };
        }
        phase = 'install ZIPs on a host without default packages';
        if (!publicApi.equals(readFileSync(sdk))) throw Error('Removing default packages changed the public SDK');
        installed = installIntoEmptyHost(inputs, kit, shipped, archives);
      }
      rmSync(inputs, { recursive: true, force: true });
    }
    const a = results[2]!,
      b = results[3]!;
    const clientsByBuild = results.map((result) => result.isolated);
    const comparison = {
      packageTree: a.tree === b.tree,
      generated: a.generated.digest === b.generated.digest,
      changedOutputs: outputs.filter((path) => a.artifacts[path] !== b.artifacts[path]),
      hub: a.hub.digest === b.hub.digest,
      manifest: a.manifestDigest === b.manifestDigest,
      staged: a.staged.digest === b.staged.digest,
      withSourceMaps: a.bundle.digest === b.bundle.digest,
      differences: differentFiles(mergedBundles[0]!, mergedBundles[1]!),
      clients: Object.fromEntries(
        clients.map((pkg, i) => [pkg, clientsByBuild.every((isolated) => isolated[i]!.runtime.digest === a.isolated[i]!.runtime.digest)]),
      ),
    };
    const same =
      comparison.packageTree &&
      comparison.generated &&
      comparison.hub &&
      comparison.manifest &&
      comparison.staged &&
      Object.values(comparison.clients).every(Boolean);
    return { ...plan, status: same ? ('passed' as const) : ('different' as const), comparison, installed, results };
  } catch (error) {
    return { ...plan, status: 'failed' as const, code: 1, phase, error: error instanceof Error ? error.message : String(error), results };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
