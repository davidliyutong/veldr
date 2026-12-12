import { build } from 'esbuild';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

// The tests, built and run from one list: none is built without running.
const tests = [
  'browserCdp',
  'browserHost',
  'closeGuard',
  'contextMenu',
  'csp',
  'detached',
  'devMode',
  'diagnostics',
  'downloads',
  'hub',
  'hubBridge',
  'hublink',
  'hubPairing',
  'hubs',
  'hubSwitch',
  'enclave',
  'folders',
  'follow',
  'frames',
  'haptics',
  'keychain',
  'menu',
  'notifications',
  'platform',
  'policy',
  'preload',
  'privacy',
  'protocol',
  'relay',
  'remoteForwards',
  'remoteRouter',
  'screenshotMode',
  'startup',
  'titlebar',
  'uiAssets',
  'unattended',
  'unlockStore',
  'verify',
  'vscodeHost',
  'webAppIcons',
  'webApps',
  'windowsHello',
];
// One group at a time: pnpm test -- hub runs the files whose name holds hub.
// Pass --exact for exact stem matching (used by scripts/test-all.ts and test-changed.ts).
const rawArgs = process.argv.slice(2);
let exact = false;
const filter = [];
for (const arg of rawArgs) {
  if (arg === '--exact') exact = true;
  else if (arg !== '--') filter.push(arg);
}
const selected = filter.length ? tests.filter((name) => (exact ? filter.includes(name) : filter.some((f) => name.includes(f)))) : tests;
if (selected.length === 0) {
  console.error(`desktop/test.mjs: no tests matched ${exact ? 'exact ' : ''}filter: ${filter.join(', ')}`);
  process.exit(1);
}
const dir = await mkdtemp(join(tmpdir(), 'desktop-tests-'));
try {
  await build({
    entryPoints: selected.map((name) => `src/${name}.test.ts`),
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
  nodeArgs.push(...selected.map((name) => join(dir, `${name}.test.cjs`)));
  const result = spawnSync(process.execPath, nodeArgs, { stdio: 'inherit' });
  process.exitCode = result.status ?? 1;
} finally {
  await rm(dir, { recursive: true, force: true });
}
