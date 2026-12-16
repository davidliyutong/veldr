import { build } from 'esbuild';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

// Use the same relative source names for discovery, building and reporting.
// Do not follow links or flatten identically named suites under subdirectories.
async function discover(dir = 'src', prefix = '') {
  const found = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const file = prefix + entry.name;
    if (entry.isDirectory()) found.push(...(await discover(join(dir, entry.name), file + '/')));
    else if (entry.isFile() && /\.test\.tsx?$/.test(file)) found.push({ file, name: file.replace(/\.test\.tsx?$/, '') });
  }
  return found;
}
const tests = (await discover()).sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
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
const dir = await mkdtemp(join(tmpdir(), 'desktop-tests-'));
try {
  await build({
    entryPoints: Object.fromEntries(selected.map(({ file }) => [file, 'src/' + file])),
    inject: ['src/testConsoleGuard.ts'],
    outdir: dir,
    bundle: true,
    alias: {
      // The preload's test runs it against a stand-in for Electron.
      electron: './src/fakeElectron.ts',
      // The hub in process (hubPairing's tests) reads JSONC with jsonc-parser,
      // whose main build (UMD) requires its parts at run time; its ES build bundles.
      'jsonc-parser': fileURLToPath(new URL('../backend/node_modules/jsonc-parser/lib/esm/main.js', import.meta.url)),
    },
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
