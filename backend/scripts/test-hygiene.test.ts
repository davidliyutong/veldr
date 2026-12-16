import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { analyzeTestFile, checkTestHygiene } from './test-hygiene.ts';

describe('analyzeTestFile', () => {
  it('flags Bun.which, scripts/build, native/build.sh, subprocesses, sleeps, and real timers in standard tests', () => {
    const src = [
      "import { test } from 'bun:test';",
      "import { spawnSync, execFile } from 'node:child_process';",
      "import * as cp from 'node:child_process';",
      "import { setTimeout as delay } from 'node:timers/promises';",
      "import { build } from '../../scripts/build.ts';",
      "test('bad', async () => {",
      "  const bin = Bun.which('hc');",
      '  await Bun.sleep(10);',
      "  Bun.spawn(['echo', 'hi']);",
      "  spawnSync('bash', ['native/build.sh', 'release', 'pty-holder']);",
      "  execFile('ls', []);",
      "  cp.execSync('pwd');",
      '  await delay(20);',
      '  await new Promise((r) => setTimeout(r, 25));',
      '  setInterval(() => {}, 100);',
      '  await sleep(50);',
      '  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);',
      '  void build; void bin;',
      '});',
    ].join('\n');

    const findings = analyzeTestFile('plugins/demo/hub/__tests__/bad.test.ts', src);
    expect(findings.map((f) => `${f.line}:${f.rule}`)).toEqual([
      '5:no-build-script',
      '7:no-bun-which',
      '8:no-bun-sleep',
      '9:no-subprocess',
      '10:no-build-script',
      '11:no-subprocess',
      '12:no-subprocess',
      '13:no-timers-promises',
      '14:no-real-settimeout',
      '15:no-real-setinterval',
      '16:no-sleep-helper',
      '17:no-atomics-wait',
    ]);
  });

  it('ignores comments, strings, regexes, zero-delay setTimeout, and deterministic fake timers', () => {
    const src = [
      "import { beforeEach, describe, it, vi } from 'vitest';",
      '// Bun.which("hc"); Bun.sleep(10); setTimeout(fn, 50);',
      '/* setInterval(() => {}, 100); Bun.spawn(["ls"]); */',
      "const codeStr = 'scripts/build.ts setTimeout(() => {}, 5000)';",
      'type Timer = ReturnType<typeof setTimeout>;',
      "it('allows macrotask flushes', async () => {",
      '  await new Promise((r) => setTimeout(r, 0));',
      '  await new Promise((r) => setTimeout(r));',
      '  void codeStr;',
      '});',
      "describe('with fake timers', () => {",
      '  beforeEach(() => { vi.useFakeTimers(); });',
      "  it('allows setTimeout and setInterval under fake timers', () => {",
      '    setTimeout(() => {}, 500);',
      '    setInterval(() => {}, 100);',
      '  });',
      '});',
      "it('allows inline vi.useFakeTimers and node mock.timers.enable', (t) => {",
      '  vi.useFakeTimers();',
      '  setTimeout(() => {}, 1000);',
      '  vi.useRealTimers();',
      '  t.mock.timers.enable({ apis: ["setTimeout"] });',
      '  setTimeout(() => {}, 200);',
      '});',
    ].join('\n');

    expect(analyzeTestFile('renderer/src/__tests__/clean.test.ts', src)).toEqual([]);
  });

  it('still flags setTimeout after useRealTimers() or when shouldAdvanceTime: true is set', () => {
    const src = [
      "import { it, vi } from 'vitest';",
      "it('reverts to real timers', () => {",
      '  vi.useFakeTimers();',
      '  setTimeout(() => {}, 50);',
      '  vi.useRealTimers();',
      '  setTimeout(() => {}, 50);',
      '});',
      "it('shouldAdvanceTime still uses real wall-clock', () => {",
      '  vi.useFakeTimers({ shouldAdvanceTime: true });',
      '  setTimeout(() => {}, 25);',
      '});',
    ].join('\n');

    const findings = analyzeTestFile('renderer/src/__tests__/mixed.test.ts', src);
    expect(findings.map((f) => `${f.line}:${f.rule}`)).toEqual(['6:no-real-settimeout', '10:no-real-settimeout']);
  });

  it('exempts extended/extendedDescribe blocks and helpers reachable only from extended blocks', () => {
    const src = [
      "import { test } from 'bun:test';",
      "import { spawnSync } from 'node:child_process';",
      "import { extended, extendedDescribe } from '#shared/testdata/extended.ts';",
      'async function waitExt() { await Bun.sleep(20); }',
      'function runExt() { waitExt(); return spawnSync("echo", ["ok"]); }',
      'async function waitStd() { await Bun.sleep(20); }',
      "extended('real proc', async () => {",
      '  runExt();',
      '  await Bun.sleep(10);',
      '});',
      "extendedDescribe('suite', () => {",
      "  test('nested inside extendedDescribe', async () => {",
      '    await new Promise((r) => setTimeout(r, 50));',
      '  });',
      '});',
      "test('standard calls standard helper', async () => {",
      '  await waitStd();',
      '});',
    ].join('\n');

    const findings = analyzeTestFile('plugins/demo/hub/__tests__/mixed.test.ts', src);
    expect(findings.map((f) => `${f.line}:${f.rule}`)).toEqual(['6:no-bun-sleep']);
  });

  it('requires explicit env gate on backend integration.test.ts and still bans Bun.which', () => {
    const gatedWithWhich = [
      "import { describe, test } from 'bun:test';",
      "import { spawnSync } from 'node:child_process';",
      "const bin = process.env.HC_TEST_BIN || Bun.which('hc') || '';",
      "describe.skipIf(!bin)('it', () => {",
      "  test('runs', () => { spawnSync(bin, ['--version']); });",
      '});',
    ].join('\n');
    expect(analyzeTestFile('plugins/demo/tests/integration/integration.test.ts', gatedWithWhich).map((f) => f.rule)).toEqual([
      'no-bun-which',
    ]);

    const gatedClean = [
      "import { describe, test } from 'bun:test';",
      "import { spawnSync } from 'node:child_process';",
      "const bin = process.env.HC_TEST_BIN || '';",
      "describe.skipIf(!bin)('it', () => {",
      "  test('runs', async () => { await Bun.sleep(10); spawnSync(bin, ['--version']); });",
      '});',
    ].join('\n');
    expect(analyzeTestFile('plugins/demo/tests/integration/integration.test.ts', gatedClean)).toEqual([]);

    const unguarded = [
      "import { test } from 'bun:test';",
      "import { spawnSync } from 'node:child_process';",
      "test('runs always', () => { spawnSync('echo', ['hi']); });",
    ].join('\n');
    expect(analyzeTestFile('plugins/demo/tests/integration/integration.test.ts', unguarded).map((f) => f.rule)).toEqual([
      'unguarded-integration-test',
      'no-subprocess',
    ]);
  });
});

describe('checkTestHygiene shrink-only allowlist', () => {
  const dirs: string[] = [];
  const makeRepo = (files: Record<string, string>): string => {
    const root = mkdtempSync(join(tmpdir(), 'veldr-test-hygiene-'));
    dirs.push(root);
    for (const [rel, content] of Object.entries(files)) {
      const abs = join(root, rel);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content, 'utf8');
    }
    return root;
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('allows listed file-rule pairs, rejects unlisted violations, and fails on stale entries', () => {
    const root = makeRepo({
      'backend/a.test.ts': "import { test } from 'bun:test';\ntest('a', async () => { await Bun.sleep(5); });\n",
      'renderer/src/b.test.ts': "import { it } from 'vitest';\nit('b', async () => { await new Promise((r) => setTimeout(r, 15)); });\n",
      'spec/allowlists/test-hygiene.json': JSON.stringify({
        schema: 1,
        name: 'test-hygiene',
        description: 'test allowlist',
        owner: 'backend/scripts/test-hygiene.ts',
        entries: [
          { key: 'backend/a.test.ts [no-bun-sleep]', reason: 'temp' },
          { key: 'desktop/src/gone.test.ts [no-real-settimeout]', reason: 'fixed' },
        ],
      }),
    });

    const report = checkTestHygiene(root);
    expect(report.files).toBe(2);
    expect(report.allowlistedCount).toBe(1);
    expect(report.violations.map((v) => `${v.file} [${v.rule}]`)).toEqual(['renderer/src/b.test.ts [no-real-settimeout]']);
    expect(report.stale).toEqual(['desktop/src/gone.test.ts [no-real-settimeout]']);
  });
});
