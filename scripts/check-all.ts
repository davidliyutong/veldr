#!/usr/bin/env bun
// Runs every repository check, typecheck, format check and import-cycle check
// without stopping at the first failure, then prints a summary table and
// consolidated failure digest (and writes optional JSON / Markdown reports).
//
// Usage:
//   bun scripts/check-all.ts
//   bun scripts/check-all.ts --concurrency 4 --json dist/check-report.json
//   bun scripts/check-all.ts --only web,backend
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  REPO_ROOT,
  emitGitHubAnnotation,
  formatDuration,
  mdCell,
  readBrandSlug,
  renderTable,
  stripAnsi,
  truncateLines,
  writeMarkdownSummary,
} from './lib/runner-utils.ts';

export interface CheckStep {
  id: string;
  label: string;
  cmd: string[];
  cwd: string;
  stream?: boolean;
}

export interface CheckStepResult {
  id: string;
  label: string;
  status: 'pass' | 'fail';
  exitCode: number;
  durationMs: number;
  output: string;
}

export interface CheckReport {
  ok: boolean;
  durationMs: number;
  passed: number;
  failed: number;
  steps: CheckStepResult[];
}

function collectRootScriptTs(root: string): string[] {
  const scriptsDir = resolve(root, 'scripts');
  const backendDir = resolve(root, 'backend');
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === '__pycache__') continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.name.endsWith('.ts') && !e.name.endsWith('.d.ts')) {
        out.push(relative(backendDir, full).replaceAll('\\', '/'));
      }
    }
  };
  walk(scriptsDir);
  return out.sort();
}

function defaultSteps(root: string): CheckStep[] {
  const slug = readBrandSlug(root);
  const extDir = `extensions/${slug}-bridge`;
  const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
  const rootScripts = collectRootScriptTs(root);

  const pkgStep = (pkg: string, script: string, id = `${pkg}:${script}`): CheckStep => ({
    id,
    label: `${pkg} ${script}`,
    cmd: [pnpm, '-C', pkg, script],
    cwd: root,
  });

  const steps: CheckStep[] = [
    {
      id: 'repo-checks',
      label: 'scripts/check.sh',
      cmd: ['bash', 'scripts/check.sh'],
      cwd: root,
      stream: true,
    },
    pkgStep('web', 'typecheck'),
    pkgStep('web', 'format:check'),
    pkgStep('web', 'cycles'),
    pkgStep(extDir, 'typecheck', 'extension:typecheck'),
    pkgStep(extDir, 'format:check', 'extension:format:check'),
    pkgStep('desktop', 'typecheck'),
    pkgStep('desktop', 'format:check'),
    pkgStep('e2e', 'typecheck'),
    pkgStep('e2e', 'format:check'),
    pkgStep('backend', 'typecheck'),
    pkgStep('backend', 'format:check'),
    pkgStep('site', 'typecheck'),
    pkgStep('site', 'format:check'),
    pkgStep('cloud', 'typecheck'),
    pkgStep('cloud', 'format:check'),
    pkgStep('cloud/web', 'typecheck', 'cloud-web:typecheck'),
    pkgStep('cloud/web', 'format:check', 'cloud-web:format:check'),
    pkgStep('mobile', 'typecheck'),
    pkgStep('mobile', 'format:check'),
  ];

  if (rootScripts.length > 0) {
    steps.push(
      {
        id: 'scripts:typecheck',
        label: 'scripts typecheck',
        cmd: [
          pnpm,
          '-C',
          'backend',
          'exec',
          'tsc',
          '--noEmit',
          '--target',
          'ES2023',
          '--lib',
          'ES2023',
          '--module',
          'ESNext',
          '--moduleResolution',
          'Bundler',
          '--allowImportingTsExtensions',
          '--strict',
          '--noUnusedLocals',
          '--noUnusedParameters',
          '--noFallthroughCasesInSwitch',
          '--skipLibCheck',
          '--resolveJsonModule',
          '--verbatimModuleSyntax',
          '--erasableSyntaxOnly',
          '--types',
          'bun',
          ...rootScripts,
        ],
        cwd: root,
      },
      {
        id: 'scripts:format:check',
        label: 'scripts format:check',
        cmd: [pnpm, '-C', 'backend', 'exec', 'prettier', '--config', '.prettierrc.json', '--check', ...rootScripts],
        cwd: root,
      },
    );
  }

  return steps;
}

async function readStream(stream: ReadableStream<Uint8Array> | null, sink: string[], teeTo?: NodeJS.WriteStream): Promise<void> {
  if (!stream) return;
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = decoder.decode(value, { stream: true });
    sink.push(chunk);
    if (teeTo) teeTo.write(chunk);
  }
  const tail = decoder.decode();
  if (tail) {
    sink.push(tail);
    if (teeTo) teeTo.write(tail);
  }
}

async function runStep(step: CheckStep, quiet: boolean): Promise<CheckStepResult> {
  const started = performance.now();
  const proc = Bun.spawn(step.cmd, {
    cwd: step.cwd,
    stdout: 'pipe',
    stderr: 'pipe',
    env: process.env,
  });
  const teeStdout = step.stream && !quiet ? process.stdout : undefined;
  const teeStderr = step.stream && !quiet ? process.stderr : undefined;
  const chunks: string[] = [];
  const [, , exitCode] = await Promise.all([
    readStream(proc.stdout, chunks, teeStdout),
    readStream(proc.stderr, chunks, teeStderr),
    proc.exited,
  ]);
  const durationMs = performance.now() - started;
  const combined = chunks.join('').trimEnd();
  return {
    id: step.id,
    label: step.label,
    status: exitCode === 0 ? 'pass' : 'fail',
    exitCode,
    durationMs,
    output: combined,
  };
}

/** Extracts failing sections from scripts/check.sh output for a focused failure digest. */
function extractCheckShFailures(output: string): string {
  const clean = stripAnsi(output);
  const sections = clean.split(/(?=^==> )/m);
  const bad = sections.filter((sec) => {
    const lines = sec.trim().split(/\r?\n/);
    if (lines.length <= 1) return false;
    // Skip clearly passing summary lines from sub-tools
    const body = lines.slice(1).join('\n');
    if (
      /^\s*(?:layers|plugin-boundaries|reference|ownership|hub-api|tokens|css-tokens|registry|codex-schema|fetch-deps|native|notices|test-hygiene|allowlists?):.*\b0 (?:violation|problem|error)/i.test(
        body,
      )
    ) {
      return /\b(?:violation|error|failed|stale|missing|forbidden|mismatch)\b/i.test(
        body.replace(/\b0 (?:violation|problem|error)s?\b/gi, ''),
      );
    }
    // Check if the section printed anything error-like or multi-line diagnostic
    return /\b(?:fail|error|violation|forbidden|stale|missing|hardcoded|mismatch|out of date|not found|does not match|unlisted|left)\b/i.test(
      body,
    );
  });
  if (bad.length > 0) return bad.join('\n\n');
  return clean;
}

function buildMarkdownReport(report: CheckReport): string {
  const icon = report.ok ? 'PASS' : 'FAIL';
  const lines: string[] = [];
  lines.push(`## Check Summary (${icon})`);
  lines.push('');
  lines.push(
    `Total: **${report.steps.length}** checks (**${report.passed}** passed, **${report.failed}** failed) in **${formatDuration(report.durationMs)}**.`,
  );
  lines.push('');
  lines.push('| Check | Status | Duration |');
  lines.push('| --- | --- | ---: |');
  for (const s of report.steps) {
    lines.push(`| \`${mdCell(s.id)}\` | ${s.status === 'pass' ? 'PASS' : '**FAIL**'} | ${formatDuration(s.durationMs)} |`);
  }
  const failed = report.steps.filter((s) => s.status === 'fail');
  if (failed.length > 0) {
    lines.push('');
    lines.push('### Failed Checks');
    for (const s of failed) {
      const excerpt = s.id === 'repo-checks' ? extractCheckShFailures(s.output) : s.output;
      lines.push('');
      lines.push(`<details><summary><code>${mdCell(s.id)}</code> (exit ${s.exitCode}, ${formatDuration(s.durationMs)})</summary>`);
      lines.push('');
      lines.push('```text');
      lines.push(truncateLines(excerpt || '(no output)', 60, 6000));
      lines.push('```');
      lines.push('');
      lines.push('</details>');
    }
  }
  lines.push('');
  return lines.join('\n');
}

async function runAllChecks(opts: { root: string; only?: string[]; concurrency: number; quiet: boolean }): Promise<CheckReport> {
  const allSteps = defaultSteps(opts.root);
  const steps = opts.only?.length ? allSteps.filter((s) => opts.only!.some((f) => s.id === f || s.id.includes(f))) : allSteps;
  if (steps.length === 0) {
    throw new Error(`No check steps matched --only=${opts.only?.join(',')}`);
  }

  const startedAll = performance.now();
  const results = new Map<string, CheckStepResult>();

  // Run streaming steps (scripts/check.sh) first so their progress and allowlist counts print cleanly.
  const serial = steps.filter((s) => s.stream);
  const parallel = steps.filter((s) => !s.stream);

  for (const step of serial) {
    const res = await runStep(step, opts.quiet);
    results.set(step.id, res);
    if (!opts.quiet) {
      console.log(`[${res.status.toUpperCase()}] ${res.id} (${formatDuration(res.durationMs)})`);
    }
  }

  // Run read-only package typecheck / format / cycle steps with bounded concurrency.
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(opts.concurrency, parallel.length));
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= parallel.length) break;
      const step = parallel[idx]!;
      const res = await runStep(step, opts.quiet);
      results.set(step.id, res);
      if (!opts.quiet) {
        console.log(`[${res.status.toUpperCase()}] ${res.id} (${formatDuration(res.durationMs)})`);
      }
    }
  });
  await Promise.all(workers);

  const ordered = steps.map((s) => results.get(s.id)!);
  const passed = ordered.filter((r) => r.status === 'pass').length;
  const failed = ordered.length - passed;
  return {
    ok: failed === 0,
    durationMs: performance.now() - startedAll,
    passed,
    failed,
    steps: ordered,
  };
}

if (import.meta.main) {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      only: { type: 'string' },
      concurrency: { type: 'string' },
      json: { type: 'string' },
      'summary-md': { type: 'string' },
      'no-github-summary': { type: 'boolean', default: false },
      quiet: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
    strict: true,
    allowPositionals: false,
  });

  if (values.help) {
    console.log(`Usage: bun scripts/check-all.ts [options]

Options:
  --only <list>           Comma-separated check IDs/substrings to run
  --concurrency <n>       Parallelism for package checks (default: min(4, CPUs))
  --json <path>           Write JSON report to path
  --summary-md <path>     Write Markdown summary to path
  --no-github-summary     Do not append to $GITHUB_STEP_SUMMARY
  --quiet                 Suppress per-step progress output
  -h, --help              Show help`);
    process.exit(0);
  }

  const defaultConc = Math.max(1, Math.min(4, availableParallelism()));
  const concurrency = values.concurrency ? Math.max(1, Number.parseInt(values.concurrency, 10) || 1) : defaultConc;
  const only = values.only
    ? values.only
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;

  const report = await runAllChecks({
    root: REPO_ROOT,
    only,
    concurrency,
    quiet: values.quiet,
  });

  const rows: string[][] = report.steps.map((s) => [s.id, s.status.toUpperCase(), formatDuration(s.durationMs)]);
  rows.push(['---']);
  rows.push(['TOTAL', report.ok ? 'PASS' : `FAIL (${report.failed}/${report.steps.length})`, formatDuration(report.durationMs)]);

  console.log('\nCheck Summary');
  console.log(renderTable(['check', 'status', 'duration'], rows, [false, false, true]));

  const failedSteps = report.steps.filter((s) => s.status === 'fail');
  if (failedSteps.length > 0) {
    console.error(`\nFailure Digest (${failedSteps.length} failed check${failedSteps.length === 1 ? '' : 's'}):`);
    for (const s of failedSteps) {
      const excerpt = s.id === 'repo-checks' ? extractCheckShFailures(s.output) : s.output;
      const truncated = truncateLines(excerpt || '(no output)', 35, 3000);
      console.error(`\n--- ${s.id} (exit ${s.exitCode}) ---`);
      console.error(truncated);
      const firstLine = truncated.split(/\r?\n/).find((l) => l.trim().length > 0) ?? `exit ${s.exitCode}`;
      emitGitHubAnnotation('error', {
        title: `Check failed: ${s.id}`,
        message: firstLine,
      });
    }
  }

  if (values.json) {
    const outPath = resolve(values.json);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }

  if (values['summary-md'] || (!values['no-github-summary'] && process.env.GITHUB_STEP_SUMMARY)) {
    const md = buildMarkdownReport(report);
    writeMarkdownSummary(md, values['summary-md'] ? resolve(values['summary-md']) : undefined, !values['no-github-summary']);
  }

  process.exit(report.ok ? 0 : 1);
}
