import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  REPO_ROOT,
  buildAnnotatedJUnitXml,
  formatDuration,
  parseJUnitXml,
  readBrandSlug,
  renderTable,
  toRepoRelPath,
  type FlakyRecord,
} from './lib/runner-utils.ts';
import { runSuiteOnce, runSuiteRepeated } from './test-all.ts';
import { planChangedTests } from './test-changed.ts';

describe('runner-utils', () => {
  test('reads product slug dynamically from brand.ts', () => {
    const slug = readBrandSlug(REPO_ROOT);
    expect(slug.length).toBeGreaterThan(0);
    expect(slug).toMatch(/^[a-z0-9-]+$/);
  });

  test('formats durations across ms, s, and m ranges', () => {
    expect(formatDuration(0)).toBe('0ms');
    expect(formatDuration(452)).toBe('452ms');
    expect(formatDuration(1250)).toBe('1.3s');
    expect(formatDuration(65000)).toBe('1m 5s');
    expect(formatDuration(119600)).toBe('2m 0s');
  });

  test('normalizes desktop temp esbuild test paths back to repo-relative sources', () => {
    const pkgDir = join(REPO_ROOT, 'desktop');
    expect(toRepoRelPath('/var/folders/xx/desktop-tests-abc123/hubPairing.test.cjs', pkgDir, REPO_ROOT)).toBe(
      'desktop/src/hubPairing.test.ts',
    );
  });

  test('parses Bun JUnit XML including failures, skipped tests, and XML entities', () => {
    const backendDir = join(REPO_ROOT, 'backend');
    const samplePath = join(backendDir, 'shared/lib/sample.test.ts');
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="bun test" tests="3" failures="1" skipped="1" time="0.25">
  <testsuite name="${samplePath}" file="${samplePath}" tests="3" failures="1" skipped="1" time="0.20">
    <testcase name="passes cleanly" classname="" time="0.01" file="${samplePath}" line="10" />
    <testcase name="flaky &amp; broken" classname="suite" time="0.02" file="${samplePath}" line="20">
      <failure type="AssertionError" message="Expected &lt;2&gt;&#10;Received &lt;1&gt;">AssertionError: mismatch</failure>
    </testcase>
    <testcase name="skipped case" classname="" time="0" file="${samplePath}" line="30">
      <skipped />
    </testcase>
  </testsuite>
</testsuites>`;
    const parsed = parseJUnitXml(xml, backendDir, REPO_ROOT);
    expect(parsed.total).toBe(3);
    expect(parsed.passed).toBe(1);
    expect(parsed.failed).toBe(1);
    expect(parsed.skipped).toBe(1);
    const failed = parsed.cases.find((c) => c.status === 'failed')!;
    expect(failed.file).toBe('backend/shared/lib/sample.test.ts');
    expect(failed.line).toBe(20);
    expect(failed.name).toBe('suite > flaky & broken');
    expect(failed.failureMessage).toContain('Expected <2>');
  });

  test('parses Node --test JUnit XML and maps temp desktop bundle paths', () => {
    const desktopDir = join(REPO_ROOT, 'desktop');
    const xml = `<?xml version="1.0" encoding="utf-8"?>
<testsuites>
  <testcase name="node pass" time="0.001" classname="test" file="/tmp/desktop-tests-999/hub.test.cjs"/>
  <testcase name="node fail" time="0.002" classname="test" file="/tmp/desktop-tests-999/hub.test.cjs" failure="1 !== 2">
    <failure type="testCodeFailure" message="1 !== 2">AssertionError: 1 !== 2</failure>
  </testcase>
</testsuites>`;
    const parsed = parseJUnitXml(xml, desktopDir, REPO_ROOT);
    expect(parsed.passed).toBe(1);
    expect(parsed.failed).toBe(1);
    expect(parsed.cases[0]!.file).toBe('desktop/src/hub.test.ts');
    expect(parsed.cases[1]!.file).toBe('desktop/src/hub.test.ts');
    expect(parsed.cases[1]!.failureMessage).toBe('1 !== 2');
  });

  test('parses JUnit XML with unescaped > (arrows, >=, >1024) inside quoted attributes', () => {
    const desktopDir = join(REPO_ROOT, 'desktop');
    const xml = `<?xml version="1.0" encoding="utf-8"?>
<testsuites>
  <testsuite name="suite -> nested >= 1" file="/tmp/desktop-tests-999/hub.test.cjs">
    <testcase name="resolveRtcBin follows ENV -> bin" time="0.001" classname="test" file="/tmp/desktop-tests-999/hub.test.cjs"/>
    <testcase name="hubSpawnSpec closes inherited fds >= 3" time="0.002" classname="test" file="/tmp/desktop-tests-999/hub.test.cjs">
      <skipped type="skipped" message="linux only -> skipped" />
    </testcase>
    <testcase name="HublinkStreamPort handles >1024 requests" time="0.003" classname="test" file="/tmp/desktop-tests-999/hubs.test.cjs">
      <failure type="testCodeFailure" message="expected a -> b where n >= 3">AssertionError: n > 1024</failure>
    </testcase>
  </testsuite>
</testsuites>`;
    const parsed = parseJUnitXml(xml, desktopDir, REPO_ROOT);
    expect(parsed.total).toBe(3);
    expect(parsed.passed).toBe(1);
    expect(parsed.skipped).toBe(1);
    expect(parsed.failed).toBe(1);
    expect(parsed.cases[0]!.name).toBe('resolveRtcBin follows ENV -> bin');
    expect(parsed.cases[0]!.file).toBe('desktop/src/hub.test.ts');
    expect(parsed.cases[1]!.name).toBe('hubSpawnSpec closes inherited fds >= 3');
    expect(parsed.cases[1]!.status).toBe('skipped');
    expect(parsed.cases[2]!.name).toBe('HublinkStreamPort handles >1024 requests');
    expect(parsed.cases[2]!.file).toBe('desktop/src/hubs.test.ts');
    expect(parsed.cases[2]!.failureMessage).toBe('expected a -> b where n >= 3');
    expect(new Set(parsed.cases.map((c) => c.key)).size).toBe(3);
  });

  test('annotates flaky tests explicitly in JUnit XML output', () => {
    const flakyKey = 'web/src/__tests__/sample.test.ts::recovers on retry';
    const flakyMap = new Map<string, FlakyRecord>([
      [
        flakyKey,
        {
          suite: 'web',
          file: 'web/src/__tests__/sample.test.ts',
          name: 'recovers on retry',
          firstFailure: 'Timed out waiting for element',
          firstDetail: 'Error: Timed out waiting for element\n  at sample.test.ts:42',
        },
      ],
    ]);
    const xml = buildAnnotatedJUnitXml(
      'web',
      [
        {
          key: flakyKey,
          file: 'web/src/__tests__/sample.test.ts',
          name: 'recovers on retry',
          classname: 'web/src/__tests__/sample.test.ts',
          timeSec: 0.12,
          status: 'passed',
        },
      ],
      flakyMap,
      0.12,
    );
    expect(xml).toContain('<property name="flaky" value="true" />');
    expect(xml).toContain('<flakyFailure message="Timed out waiting for element">');
  });

  test('renders aligned ASCII table with separator rows', () => {
    const table = renderTable(
      ['suite', 'status', 'duration'],
      [['backend', 'PASS', '1.2s'], ['---'], ['TOTAL', 'PASS', '1.2s']],
      [false, false, true],
    );
    expect(table).toContain('backend');
    expect(table).toContain('TOTAL');
  });
});

describe('test-changed selection', () => {
  test('returns no selections for docs-only changes', () => {
    const plan = planChangedTests(['README.md', 'docs/architecture.md'], REPO_ROOT);
    expect(plan.selections).toEqual([]);
  });

  test('maps backend source changes via transitive import graph (including #aliases)', () => {
    const plan = planChangedTests(['backend/machine/guard.ts'], REPO_ROOT);
    const be = plan.selections.find((s) => s.suite === 'backend');
    expect(be).toBeDefined();
    expect(be!.mode).toBe('targeted');
    expect(be!.tests.length).toBeGreaterThan(0);
    expect(be!.tests.every((t) => t.startsWith('backend/') && t.endsWith('.test.ts'))).toBe(true);
    expect(be!.tests.some((t) => t.endsWith('/integration.test.ts'))).toBe(false);
  });

  test('falls back to full suite when test harness setup helpers change', () => {
    expect(planChangedTests(['backend/bunfig.toml'], REPO_ROOT).selections.find((s) => s.suite === 'backend')?.mode).toBe('full');
    expect(planChangedTests(['web/src/__tests__/envShim.ts'], REPO_ROOT).selections.find((s) => s.suite === 'web')?.mode).toBe('full');
    expect(planChangedTests(['web/src/__tests__/consoleGuard.ts'], REPO_ROOT).selections.find((s) => s.suite === 'web')?.mode).toBe('full');
    expect(planChangedTests(['mobile/src/__tests__/testRun.ts'], REPO_ROOT).selections.find((s) => s.suite === 'mobile')?.mode).toBe(
      'full',
    );
    expect(planChangedTests(['desktop/src/testConsoleGuard.ts'], REPO_ROOT).selections.find((s) => s.suite === 'desktop')?.mode).toBe(
      'full',
    );
    expect(planChangedTests(['cloud/test/console-guard.ts'], REPO_ROOT).selections.find((s) => s.suite === 'cloud')?.mode).toBe('full');
  });

  test('maps web source changes to vitest-related and CSS changes to cssOwnership', () => {
    const plan = planChangedTests(['web/src/lib/docViewState.ts', 'web/src/styles/app.css'], REPO_ROOT);
    const web = plan.selections.find((s) => s.suite === 'web');
    expect(web).toBeDefined();
    expect(web!.mode).toBe('vitest-related');
    expect(web!.relatedInputs).toContain('web/src/lib/docViewState.ts');
    expect(web!.extraTests).toContain('web/src/__tests__/cssOwnership.test.ts');
  });

  test('traces cross-package chat protocol changes to backend wire.test.ts', () => {
    const plan = planChangedTests(['web/src/plugins/chat/protocol.ts'], REPO_ROOT);
    const be = plan.selections.find((s) => s.suite === 'backend');
    expect(be?.tests).toContain('backend/features/chat/wire.test.ts');
  });

  test('traces cross-package hublink changes to backend, desktop, and mobile', () => {
    const plan = planChangedTests(['backend/shared/proto/hublink/mux.ts'], REPO_ROOT);
    const suites = plan.selections.map((s) => s.suite);
    expect(suites).toContain('backend');
    expect(suites).toContain('desktop');
    expect(suites).toContain('mobile');
  });

  test('maps scripts/install.sh to site tests and cloud source to cloud tests', () => {
    const plan = planChangedTests(['scripts/install.sh', 'cloud/src/app.ts', 'cloud/web/src/i18n/en.ts'], REPO_ROOT);
    expect(plan.selections.find((s) => s.suite === 'site')?.tests).toContain('site/src/worker.test.ts');
    const cloud = plan.selections.find((s) => s.suite === 'cloud');
    expect(cloud?.mode).toBe('targeted');
    expect(cloud!.tests.length).toBeGreaterThan(0);
    expect(plan.selections.find((s) => s.suite === 'cloud-web')?.mode).toBe('vitest-related');
  });

  test('maps orchestration script edits to scripts/runner.test.ts', () => {
    const plan = planChangedTests(['scripts/test-all.ts'], REPO_ROOT);
    expect(plan.selections.find((s) => s.suite === 'scripts')?.tests).toEqual(['scripts/runner.test.ts']);
  });
});

describe('test-all flaky retry harness', () => {
  test('classifies pass-on-retry as FLAKY with JUnit annotation, and persistent failure as FAIL', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'test-all-harness-'));
    const pkgDir = join(tmp, 'pkg');
    const workDir = join(tmp, 'work');
    const reportDir = join(tmp, 'reports');
    const markerFile = join(tmp, 'attempt-marker');
    try {
      const { mkdirSync } = await import('node:fs');
      mkdirSync(pkgDir, { recursive: true });
      mkdirSync(workDir, { recursive: true });
      mkdirSync(reportDir, { recursive: true });

      // Synthetic Bun test suite: one passing test, one test that fails once then passes.
      writeFileSync(
        join(pkgDir, 'flaky.test.ts'),
        `import { test, expect } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
const marker = ${JSON.stringify(markerFile)};
test('always passes', () => { expect(1).toBe(1); });
test('passes on second try', () => {
  if (!existsSync(marker)) {
    writeFileSync(marker, 'seen');
    expect('attempt1').toBe('attempt2');
  }
  expect(1).toBe(1);
});
`,
      );

      const flakyRes = await runSuiteOnce({
        spec: { id: 'site', kind: 'bun', dir: 'pkg', supportsExtended: false },
        root: tmp,
        workDir,
        reportDir,
        extended: false,
        retry: 1,
        maxRetryFiles: 15,
        verbose: false,
        tagSuffix: '-flaky',
      });

      expect(flakyRes.status).toBe('flaky');
      expect(flakyRes.attempts).toBe(2);
      expect(flakyRes.passed).toBe(2);
      expect(flakyRes.failed).toBe(0);
      expect(flakyRes.flaky).toBe(1);
      expect(flakyRes.flakyTests[0]!.name).toBe('passes on second try');
      expect(flakyRes.flakyTests[0]!.file).toBe('pkg/flaky.test.ts');
      expect(flakyRes.flakyTests[0]!.firstFailure).toContain('Expected');
      expect(flakyRes.junitFile && existsSync(flakyRes.junitFile)).toBe(true);
      const xml = readFileSync(flakyRes.junitFile!, 'utf8');
      expect(xml).toContain('<property name="flaky" value="true" />');
      expect(xml).toContain('<flakyFailure');

      // Now add a genuinely failing test and verify retry still yields FAIL (never hidden).
      writeFileSync(
        join(pkgDir, 'hardfail.test.ts'),
        `import { test, expect } from 'bun:test';
test('always fails', () => { expect(1).toBe(999); });
`,
      );
      rmSync(markerFile, { force: true });

      const failRes = await runSuiteOnce({
        spec: { id: 'site', kind: 'bun', dir: 'pkg', supportsExtended: false },
        root: tmp,
        workDir,
        reportDir,
        extended: false,
        retry: 1,
        maxRetryFiles: 15,
        verbose: false,
        tagSuffix: '-hardfail',
      });

      expect(failRes.status).toBe('fail');
      expect(failRes.attempts).toBe(2);
      expect(failRes.failed).toBe(1);
      expect(failRes.flaky).toBe(1);
      expect(failRes.failures[0]!.name).toBe('always fails');
      expect(failRes.flakyTests[0]!.name).toBe('passes on second try');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('runSuiteRepeated flags intermittent failure across N repetitions as FLAKY', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'test-all-repeat-'));
    const pkgDir = join(tmp, 'pkg');
    const workDir = join(tmp, 'work');
    const reportDir = join(tmp, 'reports');
    const countFile = join(tmp, 'count.txt');
    try {
      const { mkdirSync } = await import('node:fs');
      mkdirSync(pkgDir, { recursive: true });
      mkdirSync(workDir, { recursive: true });
      mkdirSync(reportDir, { recursive: true });

      writeFileSync(
        join(pkgDir, 'intermittent.test.ts'),
        `import { test, expect } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const f = ${JSON.stringify(countFile)};
test('fails on run 2 of 3', () => {
  const n = existsSync(f) ? Number(readFileSync(f, 'utf8')) + 1 : 1;
  writeFileSync(f, String(n));
  expect(n).not.toBe(2);
});
`,
      );

      const res = await runSuiteRepeated({
        spec: { id: 'site', kind: 'bun', dir: 'pkg', supportsExtended: false },
        root: tmp,
        workDir,
        reportDir,
        extended: false,
        repeat: 3,
        verbose: false,
      });

      expect(res.status).toBe('flaky');
      expect(res.attempts).toBe(3);
      expect(res.flaky).toBe(1);
      expect(res.failed).toBe(0);
      expect(res.flakyTests[0]!.firstFailure).toContain('Failed 1/3 runs');
      const xml = readFileSync(res.junitFile!, 'utf8');
      expect(xml).toContain('<flakyFailure');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
