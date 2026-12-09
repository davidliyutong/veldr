import { build } from 'esbuild';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const dir = await mkdtemp(join(tmpdir(), 'desktop-tests-'));
// The tests, built and run from one list: none is built without running.
const tests = [
  'browserCdp',
  'browserHost',
  'closeGuard',
  'contextMenu',
  'csp',
  'detached',
  'devMode',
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
const filter = process.argv.slice(2);
const selected = filter.length ? tests.filter((name) => filter.some((f) => name.includes(f))) : tests;
try {
  await build({
    entryPoints: selected.map((name) => `src/${name}.test.ts`),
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
  const result = spawnSync(process.execPath, ['--test', ...selected.map((name) => join(dir, `${name}.test.cjs`))], { stdio: 'inherit' });
  process.exitCode = result.status ?? 1;
} finally {
  await rm(dir, { recursive: true, force: true });
}
