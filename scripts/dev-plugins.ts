// Exercise the repository's built-in templates in both merge orders. Only
// the package dependencies are shared. Neither build runs in the checkout.
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { clientBuildHelpers } from './lib/workspace.mts';
import { createBuiltin } from '../backend/scripts/create-builtin.ts';
import { nativeMatrix } from '../backend/scripts/native.ts';

const templates = [
  { id: 'samplepanel', kind: 'panel' },
  { id: 'samplecommand', kind: 'command' },
] as const;
export const clients = ['mobile', 'cloud/web'];
const testReport = 'template-tests.json';
const commands = [
  ['make', 'tokens'],
  ['bun', 'backend/scripts/contributions.ts', '--check'],
  ['pnpm', '-C', 'renderer', 'typecheck'],
  [
    'pnpm',
    '-C',
    'renderer',
    'test',
    ...templates.map((t) => '../plugins/' + t.id + '/ui/__tests__'),
    '--reporter=default',
    '--reporter=json',
    '--outputFile.json=' + testReport,
  ],
  ['pnpm', '-C', 'renderer', 'exec', 'vite', 'build', '--manifest'],
  ...clients.map((pkg) => ['pnpm', '-C', pkg, 'run', 'build']),
];
type Manifest = Record<
  string,
  { name?: string; isEntry?: boolean; isDynamicEntry?: boolean; imports?: string[]; dynamicImports?: string[]; file: string }
>;

// Follow imports from the actual HTML entry. A chunk split out of the
// entry may still be loaded eagerly via a shared chunk.
export function lazyTemplateChunks(bundle: Manifest) {
  const files = templates.flatMap(({ kind, id }) =>
    (kind === 'panel' ? ['index.tsx', 'commands.ts'] : ['commands.ts']).map((local) => '../plugins/' + id + '/ui/' + local),
  );
  return lazyChunks(bundle, files);
}

function reachable(bundle: Manifest, dynamic: boolean) {
  if (!bundle['index.html']?.isEntry) throw Error('No renderer entry');
  const found = new Set(['index.html']);
  for (const id of found) {
    const row = bundle[id];
    if (!row) throw Error('Unresolved Vite manifest edge');
    for (const next of row.imports ?? []) found.add(next);
    if (dynamic) for (const next of row.dynamicImports ?? []) found.add(next);
  }
  return found;
}

export function startupScripts(bundle: Manifest) {
  return [...reachable(bundle, false)].map((id) => {
    const { file, name } = bundle[id]!;
    if (name?.startsWith('sdk-')) throw Error('Lazy SDK group reached window startup: ' + name);
    return file;
  });
}

export function lazyChunks(bundle: Manifest, files: string[]) {
  const eager = reachable(bundle, false),
    all = reachable(bundle, true);
  const eagerFiles = new Set([...eager].map((id) => bundle[id]!.file));
  for (const key of files) {
    if (!all.has(key) || !bundle[key]?.isDynamicEntry || !bundle[key]?.file || eagerFiles.has(bundle[key]!.file))
      throw Error('Expected lazy template ' + key);
  }
  return files;
}

export function copyInputs(root: string, dest: string, withHost = false) {
  const listing = Bun.spawnSync(
    [
      'git',
      'ls-files',
      '-z',
      '--cached',
      '--others',
      '--exclude-standard',
      '--',
      'Makefile',
      'LICENSE',
      'licenses/ghostty',
      'scripts/platform.sh',
      'scripts/install-client-packages.sh',
      ...(withHost ? ['scripts/plugin-assets.sh', 'native/build.sh', 'native/scripts', 'native/rust'] : []),
      'backend',
      'desktop/package.json',
      'desktop/src/pluginHost.ts',
      'desktop/src/plugins.ts',
      'renderer',
      'spec',
      'plugins',
      'packages',
      ...clientBuildHelpers,
      'scripts/__tests__',
      'docs/reference.md',
      ...clients,
    ],
    { cwd: root, stdout: 'pipe', stderr: 'inherit' },
  );
  if (listing.exitCode !== 0) throw Error('Could not list build inputs');
  // The verified emulator and its license are build inputs ignored by Git.
  const names = new Set(listing.stdout.toString().split('\0').filter(Boolean));
  for (const asset of ['ghostty-vt.wasm', 'LICENSE']) names.add('packages/terminal/src/vt/' + asset);
  if (withHost) {
    names.add('dist/native/SHA256SUMS');
    for (const { file } of nativeMatrix(root)) names.add('dist/native/' + file);
  }
  for (const name of names) {
    if (name.split('/').some((part) => part === '..' || part === 'node_modules' || part.startsWith('.env')))
      throw Error('Unexpected build input');
    const from = join(root, name),
      to = join(dest, name);
    const st = lstatSync(from, { throwIfNoEntry: false });
    if (!st) continue; // local deletion
    if (!st.isFile() || realpathSync(from) !== from) throw Error('Expected regular build input ' + name);
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
  }
}
export function linkPackages(root: string, dest: string) {
  const packages = readdirSync(join(root, 'packages'))
    .filter((name) => existsSync(join(root, 'packages', name, 'pnpm-lock.yaml')))
    .map((name) => 'packages/' + name);
  for (const pkg of [...packages, 'desktop', 'renderer', 'backend', ...clients]) {
    const installed = join(root, pkg, 'node_modules');
    const modules = join(dest, pkg, 'node_modules');
    mkdirSync(modules);
    for (const entry of readdirSync(installed, { withFileTypes: true })) {
      // pnpm may rewrite shims with absolute paths during generation.
      // Keep those writes inside the temporary checkout.
      if (entry.name === '.bin') cpSync(join(installed, entry.name), join(modules, entry.name), { recursive: true });
      // Executable shims resolve their targets relative to the virtual store.
      if (entry.name.startsWith('.') && entry.name !== '.pnpm') continue;
      if (entry.name === '@workspace') {
        const scope = join(modules, entry.name);
        mkdirSync(scope);
        for (const name of readdirSync(join(installed, entry.name)))
          symlinkSync(join(dest, 'packages', name), join(scope, name), 'junction');
        continue;
      }
      if (entry.isDirectory() || entry.isSymbolicLink())
        symlinkSync(realpathSync(join(installed, entry.name)), join(modules, entry.name), 'junction');
    }
  }
}

export function indexTree(root: string, skipModules = false) {
  const index = new Map<string, string>();
  function walk(prefix: string) {
    for (const local of readdirSync(join(root, prefix)).sort()) {
      if (skipModules && local === 'node_modules') continue;
      const path = prefix + local;
      const entry = join(root, path);
      const st = lstatSync(entry);
      if (st.isDirectory()) walk(path + '/');
      else if (st.isFile()) index.set(path, createHash('sha256').update(readFileSync(entry)).digest('hex'));
      else throw Error('Unexpected build link ' + path);
    }
  }
  walk('');
  return index;
}

// scripts/desktop.sh stages the renderer without source maps. Report
// differences in those debug files even when the shipped bytes match.
export function digestTree(index: ReadonlyMap<string, string>, stage = false) {
  const hash = createHash('sha256');
  let files = 0;
  for (const name of [...index.keys()].sort()) {
    if (stage && name.endsWith('.map')) continue;
    hash.update(name + '\0' + index.get(name) + '\0');
    files++;
  }
  return { files, digest: hash.digest('hex') };
}

export function differentFiles(a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>) {
  return [...new Set([...a.keys(), ...b.keys()])].filter((name) => a.get(name) !== b.get(name)).sort();
}

// Only these checks request --manifest. Vite appends worker entries in
// completion order. Compare them by key and retain the raw bundle digest.
export function rendererOutput(dist: string) {
  const file = '.vite/manifest.json';
  const manifest: Manifest = JSON.parse(readFileSync(join(dist, file), 'utf8'));
  const entries = new Map(Object.entries(manifest).map(([key, entry]) => [key, JSON.stringify(entry)]));
  const index = indexTree(dist);
  const shipped = new Map(index);
  shipped.delete(file);
  return { manifest, index, manifestDigest: digestTree(entries).digest, staged: digestTree(shipped, true), bundle: digestTree(index) };
}

export function verifiedTemplateTests(report: { testResults: { name: string; assertionResults: { status: string }[] }[] }) {
  return templates.map(({ id }) => {
    const path = 'plugins/' + id + '/ui/__tests__/' + id + '.test.ts';
    const file = report.testResults.find((r) => r.name.replaceAll('\\', '/').endsWith('/' + path));
    if (!file?.assertionResults.length || file.assertionResults.some((r) => r.status !== 'passed'))
      throw Error('Missing or failed activation test ' + path);
    return { path, passed: file.assertionResults.length };
  });
}

export function checkIsolation(inputs: string, pkg: string, markers: string[]) {
  const dist = join(inputs, pkg, 'dist');
  const index = indexTree(dist);
  let scripts = 0;
  for (const path of index.keys()) {
    if (!/\.(js|mjs|html|css)$/.test(path)) continue;
    const body = readFileSync(join(dist, path), 'utf8').toLowerCase();
    if (markers.some((marker) => body.includes(marker))) throw Error('Desktop contribution reached ' + pkg + '/' + path);
    if (path.endsWith('.js')) scripts++;
  }
  if (!index.has('index.html') || !scripts) throw Error('Missing client output ' + pkg);
  return { pkg, scripts, runtime: digestTree(index, true) };
}

export async function verifyTemplates(root: string, execute: boolean, run: (cmd: string[], cwd: string) => Promise<number>) {
  const plan = { format: 1, templates, commands };
  if (!execute) return { ...plan, status: 'not-run' as const };
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'builtin-verify-')));
  try {
    const inputs = join(temp, 'source'),
      snapshot = join(temp, 'snapshot');
    const base = realpathSync(root);
    copyInputs(base, snapshot);
    const maps: Map<string, string>[] = [];
    const results = [];
    for (const order of [templates, [...templates].reverse()]) {
      cpSync(snapshot, inputs, { recursive: true });
      linkPackages(base, inputs);
      for (const { id, kind } of order) await createBuiltin(inputs, id, kind, true);
      let generated: ReturnType<typeof digestTree> | undefined;
      for (const cmd of commands) {
        const code = await run(cmd, inputs);
        if (code !== 0) return { ...plan, status: 'failed' as const, order, cmd, code, results };
        if (cmd[0] === 'make') generated = digestTree(indexTree(inputs, true));
      }
      const tests = verifiedTemplateTests(JSON.parse(readFileSync(join(inputs, 'renderer', testReport), 'utf8')));
      const isolated = clients.map((pkg) =>
        checkIsolation(
          inputs,
          pkg,
          templates.map((t) => t.id),
        ),
      );
      const dist = join(inputs, 'renderer/dist');
      const { manifest, index, manifestDigest, staged, bundle } = rendererOutput(dist);
      const chunks = lazyTemplateChunks(manifest);
      maps.push(index);
      if (!generated || !index.has('index.html')) throw Error('Missing template build output');
      results.push({
        order: order.map((t) => t.id),
        generated,
        chunks,
        tests,
        isolated,
        manifestDigest,
        bundle,
        staged,
      });
      rmSync(inputs, { recursive: true, force: true });
    }
    const same =
      results[0]!.generated.digest === results[1]!.generated.digest &&
      results[0]!.manifestDigest === results[1]!.manifestDigest &&
      results[0]!.staged.digest === results[1]!.staged.digest;
    const differences = differentFiles(maps[0]!, maps[1]!);
    return { ...plan, status: same ? ('passed' as const) : ('different' as const), results, differences };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
