#!/usr/bin/env bun
// Non-fail-fast multi-suite unit test orchestrator for local Make targets and CI.
// Runs every selected test suite, captures structured JUnit/JSON results, supports
// retry-once flaky detection (explicitly classifying flaky tests without hiding
// failures), and writes a clean summary table, consolidated failure digest,
// JUnit XML artifacts, JSON report, GitHub Actions annotations, and
// $GITHUB_STEP_SUMMARY Markdown.
//
// Usage:
//   bun scripts/test-all.ts                                     # make test (default preset)
//   bun scripts/test-all.ts --extended                          # make test-extended
//   bun scripts/test-all.ts --preset cloud                      # make test-cloud
//   bun scripts/test-all.ts --preset all --extended --retry 1   # CI Linux
//   bun scripts/test-all.ts --suites backend:hub,web,desktop --extended --retry 1  # CI Windows
//   bun scripts/test-all.ts --suites web --files web:plugins/files/ui/__tests__/filesGone.test.ts --repeat 5 --fail-on-flaky
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pluginTestFiles, pluginUiTestFiles } from '../backend/scripts/hubtests.ts';
import { parseArgs } from 'node:util';
import {
  REPO_ROOT,
  buildAnnotatedJUnitXml,
  desktopNameFromFile,
  disambiguateTestCaseKeys,
  emitGitHubAnnotation,
  formatDuration,
  mdCell,
  parseJUnitXml,
  readOutput,
  renderTable,
  resolveBackendParallel,
  stripAnsi,
  toPkgRelPath,
  toRepoRelPath,
  truncateLines,
  writeMarkdownSummary,
  type FailureRecord,
  type FlakyRecord,
  type ParsedJUnit,
  type ParsedTestCase,
} from './lib/runner-utils.ts';

export type SuiteId = 'backend' | 'backend:hub' | 'web' | 'desktop' | 'site' | 'mobile' | 'cloud' | 'cloud-web' | 'scripts';
type RunnerKind = 'bun' | 'vitest' | 'desktop';

interface SuiteSpec {
  id: SuiteId;
  kind: RunnerKind;
  dir: string; // repo-relative directory
  /** Optional default path argument for bun test (e.g. `test/` for cloud). */
  bunEntry?: string[];
  /** Custom bun runner script for full-suite runs (e.g. `scripts/test-backend.ts`). */
  bunScript?: string[];
  supportsExtended: boolean;
}

export const SUITES: Readonly<Record<SuiteId, SuiteSpec>> = {
  backend: {
    id: 'backend',
    kind: 'bun',
    dir: 'backend',
    bunScript: ['scripts/test-backend.ts'],
    supportsExtended: true,
  },
  'backend:hub': {
    id: 'backend:hub',
    kind: 'bun',
    dir: 'backend',
    bunScript: ['scripts/test-backend.ts', '--hub'],
    supportsExtended: true,
  },
  web: { id: 'web', kind: 'vitest', dir: 'renderer', supportsExtended: true },
  desktop: {
    id: 'desktop',
    kind: 'desktop',
    dir: 'desktop',
    supportsExtended: true,
  },
  site: { id: 'site', kind: 'bun', dir: 'site', supportsExtended: true },
  mobile: {
    id: 'mobile',
    kind: 'vitest',
    dir: 'mobile',
    supportsExtended: true,
  },
  cloud: {
    id: 'cloud',
    kind: 'bun',
    dir: 'cloud',
    bunEntry: ['test/'],
    supportsExtended: true,
  },
  'cloud-web': {
    id: 'cloud-web',
    kind: 'vitest',
    dir: 'cloud/web',
    supportsExtended: false,
  },
  scripts: {
    id: 'scripts',
    kind: 'bun',
    dir: 'scripts',
    bunEntry: ['runner.test.ts', 'dev.test.ts'],
    supportsExtended: false,
  },
};

export const PRESETS: Readonly<Record<string, readonly SuiteId[]>> = {
  default: ['backend', 'web', 'desktop', 'site', 'mobile'],
  cloud: ['cloud', 'cloud-web'],
  all: ['backend', 'web', 'desktop', 'site', 'mobile', 'cloud', 'cloud-web', 'scripts'],
};

interface AttemptOutput {
  exitCode: number;
  durationMs: number;
  stdout: string;
  stderr: string;
  parsed: ParsedJUnit;
  structured: boolean;
}

export interface SuiteResult {
  suite: SuiteId;
  status: 'pass' | 'flaky' | 'fail';
  passed: number;
  failed: number;
  flaky: number;
  skipped: number;
  total: number;
  durationMs: number;
  attempts: number;
  retriedFiles: string[];
  note?: string;
  flakyTests: FlakyRecord[];
  failures: FailureRecord[];
  junitFile?: string;
}

export interface TestAllReport {
  ok: boolean;
  status: 'pass' | 'flaky' | 'fail';
  platform: string;
  arch: string;
  extended: boolean;
  retry: number;
  repeat: number;
  failOnFlaky: boolean;
  durationMs: number;
  totals: {
    passed: number;
    failed: number;
    flaky: number;
    skipped: number;
    total: number;
  };
  suites: SuiteResult[];
  flakyTests: FlakyRecord[];
  failures: FailureRecord[];
}

interface VitestAssertionResult {
  ancestorTitles?: string[];
  fullName?: string;
  title?: string;
  status?: string;
  duration?: number;
  failureMessages?: string[];
  location?: { line?: number; column?: number };
}

interface VitestFileResult {
  name?: string;
  status?: string;
  message?: string;
  assertionResults?: VitestAssertionResult[];
}

interface VitestJsonReport {
  testResults?: VitestFileResult[];
}

function parseVitestJson(jsonPath: string, pkgDir: string, root: string): ParsedJUnit | undefined {
  if (!existsSync(jsonPath)) return undefined;
  let data: VitestJsonReport;
  try {
    data = JSON.parse(readFileSync(jsonPath, 'utf8')) as VitestJsonReport;
  } catch {
    return undefined;
  }
  const cases: ParsedTestCase[] = [];
  for (const fileRes of data.testResults ?? []) {
    const file = toRepoRelPath(fileRes.name ?? '', pkgDir, root);
    const assertions = fileRes.assertionResults ?? [];
    let fileHadFailedAssertion = false;
    for (const a of assertions) {
      const name = a.fullName || [...(a.ancestorTitles ?? []), a.title ?? ''].filter(Boolean).join(' > ') || 'unnamed test';
      const rawStatus = a.status ?? 'passed';
      let status: ParsedTestCase['status'] = 'passed';
      if (rawStatus === 'failed') {
        status = 'failed';
        fileHadFailedAssertion = true;
      } else if (rawStatus === 'skipped' || rawStatus === 'pending' || rawStatus === 'todo') {
        status = 'skipped';
      }
      const msgs = (a.failureMessages ?? []).map((m) => stripAnsi(m).trim()).filter(Boolean);
      const detail = msgs.join('\n\n') || undefined;
      const firstLine = detail?.split(/\r?\n/).find((l) => l.trim().length > 0);
      cases.push({
        key: `${file}::${name}`,
        file,
        name,
        classname: file,
        line: a.location?.line,
        timeSec: (a.duration ?? 0) / 1000,
        status,
        failureMessage: firstLine,
        failureDetail: detail,
      });
    }
    // Capture file-level import/transform/hook crashes where no individual assertion failed.
    if (fileRes.status === 'failed' && !fileHadFailedAssertion) {
      const detail = stripAnsi(fileRes.message ?? '').trim() || 'Test file failed to load or execute';
      const firstLine = detail.split(/\r?\n/).find((l) => l.trim().length > 0) ?? detail;
      const name = '<file error>';
      cases.push({
        key: `${file}::${name}`,
        file,
        name,
        classname: file,
        timeSec: 0,
        status: 'failed',
        failureMessage: firstLine,
        failureDetail: detail,
      });
    }
  }
  disambiguateTestCaseKeys(cases);
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let timeSec = 0;
  for (const c of cases) {
    if (c.status === 'passed') passed++;
    else if (c.status === 'failed') failed++;
    else skipped++;
    timeSec += c.timeSec;
  }
  return { passed, failed, skipped, total: cases.length, timeSec, cases };
}

/** Fallback parser when Node's desktop/test.mjs did not emit JUnit XML. */
function parseNodeTapFallback(output: string): ParsedJUnit {
  const clean = stripAnsi(output);
  const num = (label: string) => {
    const m = clean.match(new RegExp(`^ℹ\\s+${label}\\s+(\\d+)`, 'm'));
    return m ? Number.parseInt(m[1]!, 10) : 0;
  };
  const passed = num('pass');
  const failed = num('fail');
  const skipped = num('skipped') + num('todo') + num('cancelled');
  const total = num('tests') || passed + failed + skipped;
  return { passed, failed, skipped, total, timeSec: 0, cases: [] };
}

function resolveNodeExe(): string {
  return Bun.which('node') ?? 'node';
}

function resolveVitestCmd(pkgDir: string): string[] {
  const vitestMjs = resolve(pkgDir, 'node_modules/vitest/vitest.mjs');
  if (existsSync(vitestMjs)) return [resolveNodeExe(), vitestMjs];
  const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
  return [pnpm, 'exec', 'vitest'];
}

async function runAttempt(opts: {
  spec: SuiteSpec;
  root: string;
  workDir: string;
  attemptTag: string;
  extended: boolean;
  files?: string[]; // repo-relative paths (or desktop test names)
  backendParallel?: number;
  verbose: boolean;
}): Promise<AttemptOutput> {
  const { spec, root, workDir, attemptTag, extended, files, backendParallel = 1, verbose } = opts;
  const pkgDir = resolve(root, spec.dir);
  const junitPath = join(workDir, `${spec.id.replace(':', '-')}-${attemptTag}.junit.xml`);
  const jsonPath = join(workDir, `${spec.id.replace(':', '-')}-${attemptTag}.vitest.json`);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  if (extended) env.EXTENDED_TESTS = '1';
  else delete env.EXTENDED_TESTS;

  let cmd: string[];
  if (spec.kind === 'bun') {
    const bunExe = process.execPath;
    const useParallel = (spec.id === 'backend' || spec.id === 'backend:hub') && backendParallel > 1 && (!files || files.length > 1);
    const parallelArgs = useParallel ? [`--parallel=${backendParallel}`] : [];
    if (files && files.length > 0) {
      const pkgRel = files.map((f) => toPkgRelPath(f, pkgDir, root));
      cmd = [bunExe, 'test', ...parallelArgs, '--reporter=junit', `--reporter-outfile=${junitPath}`, ...pkgRel];
    } else if (spec.bunScript) {
      cmd = [bunExe, ...spec.bunScript, ...parallelArgs, '--reporter=junit', `--reporter-outfile=${junitPath}`];
    } else {
      cmd = [bunExe, 'test', ...parallelArgs, '--reporter=junit', `--reporter-outfile=${junitPath}`, ...(spec.bunEntry ?? [])];
    }
  } else if (spec.kind === 'vitest') {
    const base = resolveVitestCmd(pkgDir);
    const extraFiles = files && files.length > 0 ? files.map((f) => toPkgRelPath(f, pkgDir, root)) : [];
    cmd = [
      ...base,
      'run',
      '--reporter=default',
      '--reporter=json',
      '--reporter=junit',
      `--outputFile.json=${jsonPath}`,
      `--outputFile.junit=${junitPath}`,
      ...extraFiles,
    ];
  } else {
    // desktop: node test.mjs (supports NODE_TEST_JUNIT_OUT + --exact name filters)
    env.NODE_TEST_JUNIT_OUT = junitPath;
    const names = files && files.length > 0 ? [...new Set(files.map(desktopNameFromFile))] : [];
    cmd = names.length > 0 ? [resolveNodeExe(), 'test.mjs', '--exact', ...names] : [resolveNodeExe(), 'test.mjs'];
  }

  const started = performance.now();
  const proc = Bun.spawn(cmd, {
    cwd: pkgDir,
    stdout: 'pipe',
    stderr: 'pipe',
    env,
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    readOutput(proc.stdout, verbose ? process.stdout : undefined),
    readOutput(proc.stderr, verbose ? process.stderr : undefined),
    proc.exited,
  ]);
  const durationMs = performance.now() - started;

  let parsed: ParsedJUnit | undefined;
  let structured = false;

  if (spec.kind === 'vitest') {
    parsed = parseVitestJson(jsonPath, pkgDir, root);
    if (parsed) structured = true;
  }
  if (!parsed && existsSync(junitPath)) {
    try {
      parsed = parseJUnitXml(readFileSync(junitPath, 'utf8'), pkgDir, root);
      structured = true;
    } catch {
      parsed = undefined;
    }
  }
  if (!parsed) {
    parsed =
      spec.kind === 'desktop'
        ? parseNodeTapFallback(`${stdout}\n${stderr}`)
        : { passed: 0, failed: 0, skipped: 0, total: 0, timeSec: 0, cases: [] };
  }

  return { exitCode, durationMs, stdout, stderr, parsed, structured };
}

function crashExcerpt(attempt: AttemptOutput): string {
  const combined = [attempt.stderr.trim(), attempt.stdout.trim()].filter(Boolean).join('\n');
  const lines = stripAnsi(combined).split(/\r?\n/);
  const tail = lines.slice(-45).join('\n');
  return truncateLines(tail || '(no output)', 45, 3500);
}

/** Runs one suite with optional retry-once flaky detection and returns reconciled results. */
export async function runSuiteOnce(opts: {
  spec: SuiteSpec;
  root: string;
  workDir: string;
  reportDir?: string;
  extended: boolean;
  retry: number;
  maxRetryFiles: number;
  files?: string[];
  backendParallel?: number;
  verbose: boolean;
  tagSuffix?: string;
}): Promise<SuiteResult> {
  const { spec, root, workDir, reportDir, extended, retry, maxRetryFiles, files, backendParallel = 1, verbose, tagSuffix = '' } = opts;
  const attempt1 = await runAttempt({
    spec,
    root,
    workDir,
    attemptTag: `a1${tagSuffix}`,
    extended,
    files,
    backendParallel,
    verbose,
  });

  const mergedByKey = new Map<string, ParsedTestCase>();
  for (const c of attempt1.parsed.cases) mergedByKey.set(c.key, { ...c });
  const flakyByKey = new Map<string, FlakyRecord>();
  const failures: FailureRecord[] = [];
  let totalDurationMs = attempt1.durationMs;
  let attempts = 1;
  let retriedFiles: string[] = [];
  let note: string | undefined;

  const attempt1FailedCases = attempt1.parsed.cases.filter((c) => c.status === 'failed');
  const attempt1Failed = attempt1.exitCode !== 0 || attempt1FailedCases.length > 0 || attempt1.parsed.failed > 0;

  if (!attempt1Failed) {
    // Clean pass on first try.
  } else {
    const failedFiles = [...new Set(attempt1FailedCases.map((c) => c.file).filter(Boolean))].sort();

    if (retry > 0 && failedFiles.length > 0 && failedFiles.length <= maxRetryFiles) {
      retriedFiles = failedFiles;
      let remainingFailedKeys = new Set(attempt1FailedCases.map((c) => c.key));
      const firstFailureByKey = new Map(attempt1FailedCases.map((c) => [c.key, c]));
      let retryCrashedWithoutFailure = false;
      let lastRetryAttempt: AttemptOutput | undefined;

      for (let r = 1; r <= retry && remainingFailedKeys.size > 0; r++) {
        const filesToRetry = [...new Set([...remainingFailedKeys].map((k) => firstFailureByKey.get(k)?.file ?? '').filter(Boolean))].sort();
        if (filesToRetry.length === 0) break;
        attempts++;
        const attemptR = await runAttempt({
          spec,
          root,
          workDir,
          attemptTag: `r${r}${tagSuffix}`,
          extended,
          files: filesToRetry,
          backendParallel: 1,
          verbose,
        });
        totalDurationMs += attemptR.durationMs;
        lastRetryAttempt = attemptR;

        const retryByKey = new Map<string, ParsedTestCase>();
        for (const c of attemptR.parsed.cases) retryByKey.set(c.key, c);

        const nextRemaining = new Set<string>();
        for (const key of remainingFailedKeys) {
          const orig = firstFailureByKey.get(key)!;
          const retried = retryByKey.get(key);
          if (retried && retried.status === 'passed') {
            flakyByKey.set(key, {
              suite: spec.id,
              file: orig.file,
              name: orig.name,
              line: orig.line,
              firstFailure: orig.failureMessage ?? 'Failed on attempt 1',
              firstDetail: orig.failureDetail,
            });
            const merged = mergedByKey.get(key);
            if (merged) {
              merged.status = 'passed';
              merged.failureMessage = undefined;
              merged.failureDetail = undefined;
            }
          } else {
            nextRemaining.add(key);
            if (retried && retried.status === 'failed') {
              const merged = mergedByKey.get(key);
              if (merged) {
                merged.failureMessage = retried.failureMessage ?? merged.failureMessage;
                merged.failureDetail = retried.failureDetail ?? merged.failureDetail;
              }
            }
          }
        }

        // Check for newly failing tests on retry (intermittent failure in a retried file).
        for (const c of attemptR.parsed.cases) {
          if (c.status === 'failed' && !firstFailureByKey.has(c.key)) {
            flakyByKey.set(c.key, {
              suite: spec.id,
              file: c.file,
              name: c.name,
              line: c.line,
              firstFailure: `Passed on attempt 1, failed on retry ${r}: ${c.failureMessage ?? 'Test failed'}`,
              firstDetail: c.failureDetail,
            });
            mergedByKey.set(c.key, { ...c });
            firstFailureByKey.set(c.key, c);
            nextRemaining.add(c.key);
          }
        }

        remainingFailedKeys = nextRemaining;
        if (remainingFailedKeys.size === 0 && attemptR.exitCode !== 0) {
          retryCrashedWithoutFailure = true;
        }
      }

      // Collect any genuine failures that persisted across retries.
      for (const c of mergedByKey.values()) {
        if (c.status === 'failed') {
          failures.push({
            suite: spec.id,
            file: c.file,
            name: c.name,
            line: c.line,
            message: c.failureMessage ?? 'Test failed',
            detail: c.failureDetail,
          });
        }
      }
      if (retryCrashedWithoutFailure && lastRetryAttempt && failures.length === 0) {
        failures.push({
          suite: spec.id,
          file: retriedFiles[0] ?? spec.dir,
          name: '<retry process error>',
          message: `Retry process exited with code ${lastRetryAttempt.exitCode} without failing testcases`,
          detail: crashExcerpt(lastRetryAttempt),
        });
      }
    } else {
      if (retry > 0 && failedFiles.length > maxRetryFiles) {
        note = `skipped retry: ${failedFiles.length} failing files exceeds cap (${maxRetryFiles})`;
      } else if (retry > 0 && failedFiles.length === 0) {
        note = 'skipped retry: failure had no attributable test file';
      }
      for (const c of attempt1FailedCases) {
        failures.push({
          suite: spec.id,
          file: c.file,
          name: c.name,
          line: c.line,
          message: c.failureMessage ?? 'Test failed',
          detail: c.failureDetail,
        });
      }
      if (failures.length === 0 && (attempt1.exitCode !== 0 || attempt1.parsed.failed > 0)) {
        failures.push({
          suite: spec.id,
          file: spec.dir,
          name: '<suite error>',
          message:
            attempt1.parsed.failed > 0
              ? `${attempt1.parsed.failed} test(s) failed (no JUnit breakdown available)`
              : `Test runner exited with code ${attempt1.exitCode}`,
          detail: crashExcerpt(attempt1),
        });
      }
    }
  }

  const mergedCases = [...mergedByKey.values()];
  const flakyTests = [...flakyByKey.values()];

  let passed = 0;
  let failed = 0;
  let skipped = 0;
  if (mergedCases.length > 0) {
    for (const c of mergedCases) {
      if (c.status === 'passed') passed++;
      else if (c.status === 'failed') failed++;
      else skipped++;
    }
    // Account for runner-level crashes that produced no failed <testcase>.
    if (failed === 0 && failures.length > 0) failed = failures.length;
  } else {
    passed = attempt1.parsed.passed;
    failed = Math.max(attempt1.parsed.failed, failures.length);
    skipped = attempt1.parsed.skipped;
  }
  const total = Math.max(mergedCases.length, passed + failed + skipped);

  let status: SuiteResult['status'] = 'pass';
  if (failures.length > 0 || failed > 0) status = 'fail';
  else if (flakyTests.length > 0) status = 'flaky';

  let junitFile: string | undefined;
  if (reportDir) {
    mkdirSync(reportDir, { recursive: true });
    junitFile = join(reportDir, `junit-${spec.id.replace(':', '-')}${tagSuffix}.xml`);
    const xmlCases =
      mergedCases.length > 0
        ? mergedCases
        : failures.map((f): ParsedTestCase => ({
            key: `${f.file}::${f.name}`,
            file: f.file,
            name: f.name,
            classname: spec.id,
            timeSec: totalDurationMs / 1000,
            status: 'failed',
            failureMessage: f.message,
            failureDetail: f.detail,
          }));
    writeFileSync(junitFile, buildAnnotatedJUnitXml(spec.id, xmlCases, flakyByKey, totalDurationMs / 1000), 'utf8');
  }

  return {
    suite: spec.id,
    status,
    passed,
    failed,
    flaky: flakyTests.length,
    skipped,
    total,
    durationMs: totalDurationMs,
    attempts,
    retriedFiles,
    note,
    flakyTests,
    failures,
    junitFile,
  };
}

/** Runs a suite N times (for flaky-hunting CI workflows) without retrying individual runs. */
export async function runSuiteRepeated(opts: {
  spec: SuiteSpec;
  root: string;
  workDir: string;
  reportDir?: string;
  extended: boolean;
  repeat: number;
  files?: string[];
  backendParallel?: number;
  verbose: boolean;
}): Promise<SuiteResult> {
  const { spec, root, workDir, reportDir, extended, repeat, files, backendParallel = 1, verbose } = opts;
  const caseStats = new Map<
    string,
    {
      sample: ParsedTestCase;
      passes: number;
      fails: number;
      firstFail?: ParsedTestCase;
      lastFail?: ParsedTestCase;
    }
  >();
  let totalDurationMs = 0;
  let extraFailures: FailureRecord[] = [];
  let maxSkipped = 0;

  for (let i = 1; i <= repeat; i++) {
    const attempt = await runAttempt({
      spec,
      root,
      workDir,
      attemptTag: `iter${i}`,
      extended,
      files,
      backendParallel,
      verbose,
    });
    totalDurationMs += attempt.durationMs;
    maxSkipped = Math.max(maxSkipped, attempt.parsed.skipped);
    for (const c of attempt.parsed.cases) {
      let st = caseStats.get(c.key);
      if (!st) {
        st = { sample: c, passes: 0, fails: 0 };
        caseStats.set(c.key, st);
      }
      if (c.status === 'passed') st.passes++;
      else if (c.status === 'failed') {
        st.fails++;
        if (!st.firstFail) st.firstFail = c;
        st.lastFail = c;
      }
    }
    if (attempt.exitCode !== 0 && attempt.parsed.failed === 0) {
      extraFailures.push({
        suite: spec.id,
        file: files?.[0] ?? spec.dir,
        name: `<repeat ${i}/${repeat} runner error>`,
        message: `Iteration ${i}/${repeat} exited with code ${attempt.exitCode}`,
        detail: crashExcerpt(attempt),
      });
    }
  }

  const flakyTests: FlakyRecord[] = [];
  const failures: FailureRecord[] = [...extraFailures];
  const flakyByKey = new Map<string, FlakyRecord>();
  const finalCases: ParsedTestCase[] = [];
  let passed = 0;
  let failed = 0;

  for (const [key, st] of caseStats) {
    if (st.fails > 0 && st.passes > 0) {
      const f = st.firstFail!;
      const rec: FlakyRecord = {
        suite: spec.id,
        file: f.file,
        name: f.name,
        line: f.line,
        firstFailure: `Failed ${st.fails}/${repeat} runs: ${f.failureMessage ?? 'Test failed'}`,
        firstDetail: f.failureDetail,
      };
      flakyTests.push(rec);
      flakyByKey.set(key, rec);
      passed++;
      finalCases.push({ ...st.sample, status: 'passed' });
    } else if (st.fails > 0) {
      const f = st.lastFail!;
      failures.push({
        suite: spec.id,
        file: f.file,
        name: f.name,
        line: f.line,
        message: `Failed ${st.fails}/${repeat} runs: ${f.failureMessage ?? 'Test failed'}`,
        detail: f.failureDetail,
      });
      failed++;
      finalCases.push({ ...f, status: 'failed' });
    } else if (st.sample.status === 'skipped') {
      finalCases.push({ ...st.sample, status: 'skipped' });
    } else {
      passed++;
      finalCases.push({ ...st.sample, status: 'passed' });
    }
  }

  if (failed === 0 && failures.length > 0) failed = failures.length;
  let status: SuiteResult['status'] = 'pass';
  if (failures.length > 0 || failed > 0) status = 'fail';
  else if (flakyTests.length > 0) status = 'flaky';

  let junitFile: string | undefined;
  if (reportDir) {
    mkdirSync(reportDir, { recursive: true });
    junitFile = join(reportDir, `junit-${spec.id.replace(':', '-')}.xml`);
    writeFileSync(junitFile, buildAnnotatedJUnitXml(spec.id, finalCases, flakyByKey, totalDurationMs / 1000), 'utf8');
  }

  return {
    suite: spec.id,
    status,
    passed,
    failed,
    flaky: flakyTests.length,
    skipped: maxSkipped,
    total: passed + failed + maxSkipped,
    durationMs: totalDurationMs,
    attempts: repeat,
    retriedFiles: [],
    note: `repeated ${repeat}x`,
    flakyTests,
    failures,
    junitFile,
  };
}

function buildMarkdownSummary(report: TestAllReport, title: string): string {
  const lines: string[] = [];
  const badge = report.status.toUpperCase();
  const modeBits = [
    report.extended ? 'extended' : 'standard',
    report.repeat > 1 ? `repeat=${report.repeat}x` : report.retry > 0 ? `retry=${report.retry}` : 'no-retry',
    `${report.platform}/${report.arch}`,
  ];
  lines.push(`## ${title} (${badge})`);
  lines.push('');
  lines.push(
    `Mode: \`${modeBits.join(', ')}\` | Passed: **${report.totals.passed}** | Failed: **${report.totals.failed}** | Flaky: **${report.totals.flaky}** | Skipped: **${report.totals.skipped}** | Duration: **${formatDuration(report.durationMs)}**`,
  );
  lines.push('');
  lines.push('| Suite | Status | Pass | Fail | Flaky | Skip | Duration | Notes |');
  lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |');
  for (const s of report.suites) {
    const statusLabel = s.status === 'pass' ? 'PASS' : s.status === 'flaky' ? '**FLAKY**' : '**FAIL**';
    const noteParts: string[] = [];
    if (s.retriedFiles.length > 0) noteParts.push(`retried ${s.retriedFiles.length} file(s)`);
    if (s.note) noteParts.push(s.note);
    lines.push(
      `| \`${s.suite}\` | ${statusLabel} | ${s.passed} | ${s.failed} | ${s.flaky} | ${s.skipped} | ${formatDuration(s.durationMs)} | ${mdCell(noteParts.join('; '))} |`,
    );
  }
  lines.push(
    `| **TOTAL** | **${badge}** | **${report.totals.passed}** | **${report.totals.failed}** | **${report.totals.flaky}** | **${report.totals.skipped}** | **${formatDuration(report.durationMs)}** | |`,
  );

  if (report.flakyTests.length > 0) {
    lines.push('');
    lines.push(`### Flaky Tests (${report.flakyTests.length})`);
    lines.push('');
    lines.push('> [!WARNING]');
    lines.push('> These tests failed on an earlier attempt and passed on retry. They must be fixed, not ignored.');
    lines.push('');
    for (const f of report.flakyTests) {
      const loc = f.line ? `${f.file}:${f.line}` : f.file;
      lines.push(`<details><summary><code>[${mdCell(f.suite)}]</code> <code>${mdCell(loc)}</code> — ${mdCell(f.name)}</summary>`);
      lines.push('');
      lines.push('```text');
      lines.push(truncateLines(f.firstDetail || f.firstFailure, 35, 3000));
      lines.push('```');
      lines.push('');
      lines.push('</details>');
      lines.push('');
    }
  }

  if (report.failures.length > 0) {
    lines.push('');
    lines.push(`### Failure Digest (${report.failures.length})`);
    lines.push('');
    for (const f of report.failures.slice(0, 50)) {
      const loc = f.line ? `${f.file}:${f.line}` : f.file;
      lines.push(`<details><summary><code>[${mdCell(f.suite)}]</code> <code>${mdCell(loc)}</code> — ${mdCell(f.name)}</summary>`);
      lines.push('');
      lines.push('```text');
      lines.push(truncateLines(f.detail || f.message, 45, 4000));
      lines.push('```');
      lines.push('');
      lines.push('</details>');
      lines.push('');
    }
    if (report.failures.length > 50) {
      lines.push(`_...and ${report.failures.length - 50} more failure(s); see uploaded JSON/JUnit artifacts._`);
    }
  }

  lines.push('');
  return lines.join('\n');
}

function parseSuiteFiles(rawList: string[] | undefined): Map<SuiteId, string[]> {
  const out = new Map<SuiteId, string[]>();
  for (const item of rawList ?? []) {
    const colon = item.indexOf(':');
    if (colon <= 0) throw new Error(`Invalid --files value "${item}" (expected "<suite>:<path1>,<path2>")`);
    let suiteKey = item.slice(0, colon);
    let rest = item.slice(colon + 1);
    // Support `backend:hub:path1,path2`
    if (suiteKey === 'backend' && rest.startsWith('hub:')) {
      suiteKey = 'backend:hub';
      rest = rest.slice(4);
    }
    if (!(suiteKey in SUITES)) throw new Error(`Unknown suite in --files: "${suiteKey}"`);
    const sid = suiteKey as SuiteId;
    const paths = rest
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    out.set(sid, [...(out.get(sid) ?? []), ...paths]);
  }
  return out;
}

if (import.meta.main) {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      preset: { type: 'string', default: 'default' },
      suites: { type: 'string' },
      plugin: { type: 'string' },
      files: { type: 'string', multiple: true },
      extended: { type: 'boolean', default: false },
      retry: { type: 'string' },
      repeat: { type: 'string' },
      'max-retry-files': { type: 'string' },
      'backend-parallel': { type: 'string' },
      'fail-on-flaky': { type: 'boolean', default: false },
      'report-dir': { type: 'string' },
      'summary-md': { type: 'string' },
      'summary-title': { type: 'string', default: 'Test Summary' },
      'no-github-summary': { type: 'boolean', default: false },
      verbose: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
    strict: true,
    allowPositionals: false,
  });

  if (values.help) {
    console.log(`Usage: bun scripts/test-all.ts [options]

Options:
  --preset <name>          Suite preset: default | cloud | all (default: default)
  --suites <list>          Comma-separated suites: backend,backend:hub,web,desktop,site,mobile,cloud,cloud-web,scripts
  --plugin <id>            Select one plugin's backend and UI tests
  --files <suite:a,b>      Limit a suite to specific repo-relative test files (repeatable)
  --extended               Run with EXTENDED_TESTS=1
  --retry <n>              Retry failing test files up to n times and classify passes as FLAKY (default: 0)
  --repeat <n>             Run each suite n times to hunt flakiness (disables retry)
  --max-retry-files <n>    Skip retry if more than n files fail in one suite (default: 15)
  --backend-parallel <n>   File-level worker count for backend bun test (default: 2 locally, 1 in CI/extended)
  --fail-on-flaky          Exit non-zero if any flaky tests are detected
  --report-dir <dir>       Write per-suite JUnit XML, report.json, and summary.md to dir
  --summary-md <path>      Write Markdown summary to path
  --summary-title <title>  Heading for Markdown summary (default: "Test Summary")
  --no-github-summary      Do not append to $GITHUB_STEP_SUMMARY
  --verbose                Stream raw runner stdout/stderr live
  -h, --help               Show help`);
    process.exit(0);
  }

  let selectedSuites: SuiteId[];
  if (values.suites) {
    selectedSuites = values.suites
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => {
        if (!(s in SUITES)) throw new Error(`Unknown suite: "${s}" (valid: ${Object.keys(SUITES).join(', ')})`);
        return s as SuiteId;
      });
  } else {
    const preset = PRESETS[values.preset];
    if (!preset) throw new Error(`Unknown preset: "${values.preset}" (valid: ${Object.keys(PRESETS).join(', ')})`);
    selectedSuites = [...preset];
  }

  const suiteFiles = parseSuiteFiles(values.files);
  if (values.plugin !== undefined) {
    if (values.files || values.suites || values.preset !== 'default') throw new Error('--plugin selects its own suites and files');
    const server = pluginTestFiles(REPO_ROOT, values.plugin);
    const ui = pluginUiTestFiles(REPO_ROOT, values.plugin);
    if (server.length) suiteFiles.set('backend', server);
    if (ui.length) suiteFiles.set('web', ui);
    if (!suiteFiles.size) throw new Error('No tests found for plugin ' + values.plugin);
    selectedSuites = [...suiteFiles.keys()];
  }
  const extended = values.extended || process.env.EXTENDED_TESTS === '1';
  const repeat = values.repeat ? Math.max(1, Number.parseInt(values.repeat, 10) || 1) : 1;
  const retryRaw = values.retry ?? process.env.TEST_RETRY ?? '0';
  const retry = repeat > 1 ? 0 : Math.max(0, Number.parseInt(retryRaw, 10) || 0);
  const maxRetryFiles = values['max-retry-files'] ? Math.max(1, Number.parseInt(values['max-retry-files'], 10) || 15) : 15;
  const backendParallel = resolveBackendParallel({
    explicit: values['backend-parallel'],
    extended,
  });
  const reportDir = values['report-dir'] ? resolve(values['report-dir']) : undefined;

  const workDir = mkdtempSync(join(tmpdir(), 'test-all-'));
  const startedAll = performance.now();
  const suiteResults: SuiteResult[] = [];

  try {
    for (let i = 0; i < selectedSuites.length; i++) {
      const sid = selectedSuites[i]!;
      const spec = SUITES[sid];
      const targetFiles = suiteFiles.get(sid);
      const fileHint = targetFiles ? ` [${targetFiles.length} file(s)]` : '';
      const useParallel = (sid === 'backend' || sid === 'backend:hub') && backendParallel > 1 && (!targetFiles || targetFiles.length > 1);
      const modeParts: string[] = [];
      if (repeat > 1) modeParts.push(`repeat ${repeat}x`);
      else if (extended && spec.supportsExtended) modeParts.push('extended');
      if (useParallel) modeParts.push(`parallel=${backendParallel}`);
      const modeHint = modeParts.length > 0 ? ` (${modeParts.join(', ')})` : '';
      console.log(`==> [${i + 1}/${selectedSuites.length}] ${sid}${modeHint}${fileHint}`);

      const res =
        repeat > 1
          ? await runSuiteRepeated({
              spec,
              root: REPO_ROOT,
              workDir,
              reportDir,
              extended,
              repeat,
              files: targetFiles,
              backendParallel,
              verbose: values.verbose,
            })
          : await runSuiteOnce({
              spec,
              root: REPO_ROOT,
              workDir,
              reportDir,
              extended,
              retry,
              maxRetryFiles,
              files: targetFiles,
              backendParallel,
              verbose: values.verbose,
            });

      suiteResults.push(res);
      const detailBits = [`${res.passed} pass`];
      if (res.failed > 0) detailBits.push(`${res.failed} fail`);
      if (res.flaky > 0) detailBits.push(`${res.flaky} flaky`);
      if (res.skipped > 0) detailBits.push(`${res.skipped} skip`);
      const extra = res.note ? ` — ${res.note}` : '';
      console.log(`[${res.status.toUpperCase()}] ${sid}: ${detailBits.join(', ')} (${formatDuration(res.durationMs)})${extra}`);
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }

  const totals = suiteResults.reduce(
    (acc, r) => ({
      passed: acc.passed + r.passed,
      failed: acc.failed + r.failed,
      flaky: acc.flaky + r.flaky,
      skipped: acc.skipped + r.skipped,
      total: acc.total + r.total,
    }),
    { passed: 0, failed: 0, flaky: 0, skipped: 0, total: 0 },
  );
  const flakyTests = suiteResults.flatMap((r) => r.flakyTests);
  const failures = suiteResults.flatMap((r) => r.failures);

  let overallStatus: TestAllReport['status'] = 'pass';
  if (suiteResults.some((r) => r.status === 'fail')) overallStatus = 'fail';
  else if (suiteResults.some((r) => r.status === 'flaky')) overallStatus = 'flaky';

  const ok = overallStatus === 'pass' || (overallStatus === 'flaky' && !values['fail-on-flaky']);

  const report: TestAllReport = {
    ok,
    status: overallStatus,
    platform: process.platform,
    arch: process.arch,
    extended,
    retry,
    repeat,
    failOnFlaky: values['fail-on-flaky'],
    durationMs: performance.now() - startedAll,
    totals,
    suites: suiteResults,
    flakyTests,
    failures,
  };

  // Print clean console summary table.
  const rows: string[][] = suiteResults.map((r) => [
    r.suite,
    r.status.toUpperCase(),
    `${r.passed}/${r.failed}/${r.flaky}`,
    String(r.skipped),
    formatDuration(r.durationMs),
  ]);
  rows.push(['---']);
  rows.push([
    'TOTAL',
    overallStatus.toUpperCase(),
    `${totals.passed}/${totals.failed}/${totals.flaky}`,
    String(totals.skipped),
    formatDuration(report.durationMs),
  ]);

  console.log(`\n${values['summary-title']}`);
  console.log(renderTable(['suite', 'status', 'pass/fail/flaky', 'skip', 'duration'], rows, [false, false, true, true, true]));

  if (flakyTests.length > 0) {
    console.warn(`\nFlaky Tests (${flakyTests.length} — failed first, passed on retry):`);
    for (const f of flakyTests) {
      const loc = f.line ? `${f.file}:${f.line}` : f.file;
      console.warn(`  [FLAKY] [${f.suite}] ${loc} — ${f.name}`);
      console.warn(`          ${truncateLines(f.firstFailure, 4, 400).replaceAll('\n', '\n          ')}`);
      emitGitHubAnnotation('warning', {
        title: `Flaky test (${f.suite})`,
        file: f.file || undefined,
        line: f.line,
        message: `${f.name}: ${f.firstFailure}`,
      });
    }
  }

  if (failures.length > 0) {
    console.error(`\nFailure Digest (${failures.length} failure${failures.length === 1 ? '' : 's'}):`);
    for (const f of failures.slice(0, 30)) {
      const loc = f.line ? `${f.file}:${f.line}` : f.file;
      console.error(`\n--- [${f.suite}] ${loc} — ${f.name} ---`);
      console.error(truncateLines(f.detail || f.message, 35, 3000));
      emitGitHubAnnotation('error', {
        title: `Test failed (${f.suite})`,
        file: f.file || undefined,
        line: f.line,
        message: `${f.name}: ${f.message}`,
      });
    }
    if (failures.length > 30) {
      console.error(`\n...and ${failures.length - 30} more failure(s).`);
    }
  }

  const md = buildMarkdownSummary(report, values['summary-title']);
  if (reportDir) {
    mkdirSync(reportDir, { recursive: true });
    writeFileSync(join(reportDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    writeFileSync(join(reportDir, 'summary.md'), md, 'utf8');
  }
  if (values['summary-md'] || (!values['no-github-summary'] && process.env.GITHUB_STEP_SUMMARY)) {
    writeMarkdownSummary(md, values['summary-md'] ? resolve(values['summary-md']) : undefined, !values['no-github-summary']);
  }

  process.exit(ok ? 0 : 1);
}
