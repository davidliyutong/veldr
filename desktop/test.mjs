import { build } from 'esbuild';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

// Use the same relative source names for discovery, building and reporting.
// Do not follow links or flatten identically named suites under subdirectories.
async function discover(dir, outPrefix = '', entryPrefix = dir + '/') {
  const found = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') return found;
    throw err;
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const out = outPrefix + entry.name;
    const src = entryPrefix + entry.name;
    if (entry.isDirectory()) found.push(...(await discover(join(dir, entry.name), out + '/', src + '/')));
    else if (entry.isFile() && /\.test\.tsx?$/.test(entry.name))
      found.push({ file: out, entry: src, name: out.replace(/\.test\.tsx?$/, '') });
  }
  return found;
}

async function discoverPluginDesktopTests() {
  const found = [];
  let plugins;
  try {
    plugins = await readdir('../plugins', { withFileTypes: true });
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') return found;
    throw err;
  }
  for (const plugin of plugins) {
    if (!plugin.isDirectory()) continue;
    const dir = `../plugins/${plugin.name}/desktop`;
    found.push(...(await discover(dir, `plugins/${plugin.name}/desktop/`, `${dir}/`)));
  }
  return found;
}

const tests = [...(await discover('src')), ...(await discoverPluginDesktopTests())].sort((a, b) =>
  a.file < b.file ? -1 : a.file > b.file ? 1 : 0,
);
// One group at a time: pnpm test -- hub runs the files whose name holds hub.
// Pass --exact for exact stem matching (used by scripts/test-all.ts and test-changed.ts).
const rawArgs = process.argv.slice(2);
let exact = false;
const filter = [];
for (const arg of rawArgs) {
  if (arg === '--exact') exact = true;
  else if (arg !== '--') filter.push(arg);
}
const selected = filter.length ? tests.filter(({ name }) => (exact ? filter.includes(name) : filter.some((f) => name.includes(f)))) : tests;
if (exact) {
  const missing = filter.filter((name) => !selected.some((t) => t.name === name));
  if (missing.length) {
    console.error('desktop/test.mjs: unknown exact test names: ' + missing.join(', '));
    process.exit(1);
  }
}
if (selected.length === 0) {
  console.error(`desktop/test.mjs: no tests matched ${exact ? 'exact ' : ''}filter: ${filter.join(', ')}`);
  process.exit(1);
}
// The hub in process has a value that Bun computes when it compiles the hub
// (a macro), which esbuild cannot: it gets the module computed here.
const bunMacros = {
  name: 'bun-macros',
  setup(b) {
    // Keep the source location used to find the native transport when
    // esbuild emits the in-process hub as a temporary CommonJS bundle.
    b.onLoad({ filter: /[\\/]nativedev\.ts$/ }, async ({ path }) => ({
      contents: (await readFile(path, 'utf8')).replaceAll('import.meta.url', JSON.stringify(pathToFileURL(path).href)),
      loader: 'ts',
    }));
    b.onLoad({ filter: /pins[\\/]claude-sdk-tested\.ts$/ }, async ({ path }) => {
      const { testedSdk } = await import(pathToFileURL(path).href);
      return { contents: `export const testedSdk = () => (${JSON.stringify(testedSdk())});` };
    });
  },
};
const dir = await mkdtemp(join(tmpdir(), 'desktop-tests-'));
try {
  await build({
    entryPoints: Object.fromEntries(selected.map(({ file, entry }) => [file, entry])),
    inject: ['src/testConsoleGuard.ts'],
    outdir: dir,
    bundle: true,
    nodePaths: ['node_modules'],
    alias: {
      // The preload's test runs it against a stand-in for Electron.
      electron: './src/fakeElectron.ts',
      // The hub in process (hubPairing's tests) reads JSONC with jsonc-parser,
      // whose main build (UMD) requires its parts at run time; its ES build bundles.
      'jsonc-parser': fileURLToPath(new URL('../backend/node_modules/jsonc-parser/lib/esm/main.js', import.meta.url)),
    },
    plugins: [bunMacros],
    platform: 'node',
    format: 'cjs',
    outExtension: { '.js': '.cjs' },
  });
  const junitOut = process.env.NODE_TEST_JUNIT_OUT?.trim();
  const nodeArgs = ['--test'];
  if (junitOut) {
    await mkdir(dirname(junitOut), { recursive: true });
    const junitReporter = new URL('./junit-reporter.mjs', import.meta.url).href;
    nodeArgs.push(
      '--test-reporter=spec',
      '--test-reporter-destination=stdout',
      `--test-reporter=${junitReporter}`,
      `--test-reporter-destination=${junitOut}`,
    );
  }
  nodeArgs.push(...selected.map(({ file }) => join(dir, file + '.cjs')));
  const result = spawnSync(process.execPath, nodeArgs, { stdio: 'inherit' });
  process.exitCode = result.status ?? 1;
} finally {
  await rm(dir, { recursive: true, force: true });
}
