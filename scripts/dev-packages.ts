// Merge only package-owned inputs in a disposable repository. Generate
// derived files from the merged inputs, never from a branch's stale output.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { rendererCatalogs, rendererEntries } from './lib/workspace.mts';
import { checkIsolation, clients, copyInputs, differentFiles, digestTree, indexTree, lazyChunks, linkPackages } from './dev-plugins.ts';

const packages = ['latex', 'statistics'] as const;
const packagePath = (id: string) => 'plugins/' + id;
const commands = [
  ['make', 'tokens'],
  ['bun', 'backend/scripts/contributions.ts', '--check'],
  ['pnpm', '-C', 'backend', 'typecheck'],
  ['pnpm', '-C', 'renderer', 'typecheck'],
  ['bun', 'backend/scripts/build.ts', '--out', 'build/hub'],
  ['pnpm', '-C', 'renderer', 'exec', 'vite', 'build', '--manifest'],
  ...clients.map((pkg) => ['pnpm', '-C', pkg, 'run', 'build']),
];
const outputs = [
  'backend/kernel/ownership.ts',
  'spec/hub-api/snapshot.json',
  'docs/reference.md',
  'spec/generated/registry.json',
  'spec/generated/session.json',
  'backend/hosts/common/builtins.ts',
  'backend/hosts/common/state-workers.ts',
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
  const api = JSON.parse(read('spec/hub-api/snapshot.json')) as { routes: Route[] };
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
    const published = api.routes.filter((route) => route.path.startsWith('/api/m/:id/p/' + id + '/'));
    const operation = present ? (JSON.parse(read('plugins/' + id + '/manifest.json')).operation as string) : undefined;
    const docs = read('docs/reference.md');
    const hasRoutes = declared.length > 0;
    const entries = ['backend/hosts/common/builtins.ts', 'backend/hosts/machine/builtins.ts', 'renderer/src/plugin-host/builtins.ts'];
    if (
      registry.commands.filter((c) => c.id === command).length !== Number(present) ||
      Object.hasOwn(registry.settings, setting) !== present ||
      [command, setting].some((key) => docs.includes('| `' + key + '` |') !== present) ||
      hasRoutes !== present ||
      rendererCatalogs.some(({ path }) => read(path).includes('/plugins/' + id + '/ui/i18n/') !== present) ||
      entries.some((path) => read(path).includes('/plugins/' + id + '/') !== present) ||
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

export async function verifyPackages(root: string, execute: boolean, run: (cmd: string[], cwd: string) => Promise<number>) {
  const orders = [[packages[0]], [packages[1]], [...packages], [...packages].reverse()];
  const plan = { format: 1, packages, orders, commands };
  if (!execute) return { ...plan, status: 'not-run' as const };
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'package-merge-')));
  const results: {
    order: readonly string[];
    tree: string;
    generated: ReturnType<typeof digestTree>;
    artifacts: Record<string, string>;
    inspected: ReturnType<typeof contributions>;
    chunks: string[];
    hub: ReturnType<typeof digestTree>;
    isolated: ReturnType<typeof checkIsolation>[];
    staged: ReturnType<typeof digestTree>;
    bundle: ReturnType<typeof digestTree>;
  }[] = [];
  let phase = 'snapshot';
  try {
    const base = realpathSync(root),
      snapshot = join(temp, 'snapshot'),
      repo = join(temp, 'branches'),
      inputs = join(temp, 'source');
    copyInputs(base, snapshot);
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
      const bundle = JSON.parse(readFileSync(join(dist, '.vite/manifest.json'), 'utf8'));
      const chunks = lazyChunks(
        bundle,
        order.map((id) => '../plugins/' + id + '/ui/index.tsx'),
      );
      for (const id of packages)
        if (!order.includes(id) && Object.keys(bundle).some((key) => key.startsWith('../plugins/' + id + '/')))
          throw Error('Disabled package in bundle ' + id);
      const markers = packages.flatMap((id) => ['view.panel.' + id, 'plugins.' + id + '.enabled', id + '.title']);
      const isolated = clients.map((pkg) => checkIsolation(inputs, pkg, markers));
      const index = indexTree(dist);
      if (order.length === packages.length) mergedBundles.push(index);
      const hub = digestTree(indexTree(join(inputs, 'build')));
      if (!generated || !artifacts || !inspected || !hub.files || !index.has('index.html')) throw Error('Missing package build output');
      results.push({
        order,
        tree,
        generated,
        artifacts,
        inspected,
        chunks,
        hub,
        isolated,
        staged: digestTree(index, true),
        bundle: digestTree(index),
      });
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
      comparison.staged &&
      Object.values(comparison.clients).every(Boolean);
    return { ...plan, status: same ? ('passed' as const) : ('different' as const), comparison, results };
  } catch (error) {
    return { ...plan, status: 'failed' as const, code: 1, phase, error: error instanceof Error ? error.message : String(error), results };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
