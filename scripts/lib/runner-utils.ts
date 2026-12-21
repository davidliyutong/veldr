// Shared utilities for scripts/check-all.ts, scripts/test-all.ts, and scripts/test-changed.ts:
// CLI argument parsing, runner resolution, product brand slug lookup, JUnit XML parsing/merging,
// duration & table formatting, failure digests, GitHub Actions annotations, and $GITHUB_STEP_SUMMARY Markdown generation.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { parseArgs, type ParseArgsOptionsConfig } from 'node:util';

export const REPO_ROOT = resolve(import.meta.dir, '../..');

/** A shared buffer preserves interleaved output when a check has one log. */
export async function readOutput(stream: ReadableStream<Uint8Array>, tee?: NodeJS.WriteStream, combined?: string[]) {
  const chunks = combined ?? [];
  const emit = (chunk: string) => {
    if (!chunk) return;
    chunks.push(chunk);
    tee?.write(chunk);
  };
  const decoder = new TextDecoder();
  for await (const bytes of stream) emit(decoder.decode(bytes, { stream: true }));
  emit(decoder.decode());
  return combined ? '' : chunks.join('');
}

/** Reads the product slug dynamically from backend/shared/lib/brand.ts (AGENTS.md Rule 2). */
export function readBrandSlug(root = REPO_ROOT): string {
  const src = readFileSync(resolve(root, 'backend/shared/lib/brand.ts'), 'utf8');
  const match = src.match(/^export const SLUG = '([^']+)';$/m);
  if (!match) throw new Error('Could not parse SLUG from backend/shared/lib/brand.ts');
  return match[1]!;
}

/** Formats milliseconds cleanly (e.g. "420ms", "3.2s", "1m 14s"). */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0ms';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const secs = ms / 1000;
  if (secs < 60) return `${secs.toFixed(1)}s`;
  const mins = Math.floor(secs / 60);
  const rem = Math.round(secs - mins * 60);
  return rem === 60 ? `${mins + 1}m 0s` : `${mins}m ${rem}s`;
}

/** Strips ANSI escape sequences for clean logs, JSON reports, and Markdown summaries. */
export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
}

export function desktopNameFromFile(file: string): string {
  return file
    .replaceAll('\\', '/')
    .replace(/^(?:desktop\/)?src\//, '')
    .replace(/\.test\.tsx?$/, '');
}

/** Normalizes any absolute or package-relative path to a repo-relative POSIX path when inside root. */
export function toRepoRelPath(filePath: string, pkgDir: string, root = REPO_ROOT): string {
  if (!filePath) return '';
  const cleaned = filePath.replaceAll('\\', '/');
  // Map desktop/test.mjs temporary esbuild bundle path back to desktop/src/<name>.test.ts or plugins/<id>/desktop/...
  const desktopTemp = cleaned.match(/desktop-tests-[^/]+\/(.+)\.test(?:\.(tsx?))?\.cjs$/);
  if (desktopTemp) {
    const stem = desktopTemp[1]!;
    const ext = desktopTemp[2] ?? 'ts';
    return stem.startsWith('plugins/') ? `${stem}.test.${ext}` : `desktop/src/${stem}.test.${ext}`;
  }
  if (!isAbsolute(filePath)) {
    const pkgRel = relative(root, pkgDir).replaceAll('\\', '/');
    if (pkgRel && !pkgRel.startsWith('..') && cleaned.startsWith(`${pkgRel}/`) && !existsSync(resolve(pkgDir, cleaned))) {
      return cleaned;
    }
  }
  const abs = isAbsolute(filePath) ? filePath : resolve(pkgDir, filePath);
  const rel = relative(root, abs).replaceAll('\\', '/');
  if (!rel.startsWith('..') && !isAbsolute(rel)) return rel;
  return cleaned;
}

/** Converts a repo-relative path into a path relative to pkgDir (POSIX). */
export function toPkgRelPath(repoRel: string, pkgDir: string, root = REPO_ROOT): string {
  return relative(pkgDir, resolve(root, repoRel)).replaceAll('\\', '/');
}

export interface ParsedTestCase {
  /** Stable identifier: `<repoRelFile>::<fullName>` */
  key: string;
  file: string;
  name: string;
  classname: string;
  line?: number;
  timeSec: number;
  status: 'passed' | 'failed' | 'skipped';
  failureMessage?: string;
  failureDetail?: string;
}

export interface ParsedJUnit {
  passed: number;
  failed: number;
  skipped: number;
  total: number;
  timeSec: number;
  cases: ParsedTestCase[];
}

export function decodeXmlEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|lt|gt|amp|quot|apos);/g, (_m, ent: string) => {
    if (ent === 'lt') return '<';
    if (ent === 'gt') return '>';
    if (ent === 'amp') return '&';
    if (ent === 'quot') return '"';
    if (ent === 'apos') return "'";
    if (ent.startsWith('#x')) {
      const code = Number.parseInt(ent.slice(2), 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : _m;
    }
    if (ent.startsWith('#')) {
      const code = Number.parseInt(ent.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : _m;
    }
    return _m;
  });
}

export function escapeXml(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function parseXmlAttrs(attrText: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(attrText)) !== null) {
    attrs[m[1]!] = decodeXmlEntities(m[2] ?? m[3] ?? '');
  }
  return attrs;
}

function stripCdata(s: string): string {
  return s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
}

// Quote-aware XML attribute matcher: allows valid XML 1.0 unescaped `>` and `/`
// inside single- or double-quoted attribute values without consuming a closing `/>`.
const XML_ATTRS = `(?:[^>"'/]|/(?!>)|"[^"]*"|'[^']*')*`;

function extractTagContent(body: string, tagName: string): { attrs: Record<string, string>; text: string } | undefined {
  const re = new RegExp(`<${tagName}\\b(${XML_ATTRS})(?:\\/>|>([\\s\\S]*?)<\\/${tagName}>)`, 'i');
  const match = re.exec(body);
  if (!match) return undefined;
  const rawText = stripCdata(match[2] ?? '');
  return {
    attrs: parseXmlAttrs(match[1] ?? ''),
    text: decodeXmlEntities(rawText).trim(),
  };
}

/**
 * Guarantees unique, deterministic `case.key` identifiers across a parsed suite run
 * so merging, retry matching, and repeat aggregation never fold duplicate
 * same-file testcases (e.g. duplicate names in one file, loop-generated tests,
 * or Bun's skipped `(unnamed)` placeholders).
 *
 * Unique base keys stay unchanged (`file::name`). Colliding base keys first
 * disambiguate by source `line` (`@L<line>`) when lines differ (order-independent
 * under concurrent execution), then fall back to 1-based occurrence order (`#1`,
 * `#2`, ...) within the colliding group.
 */
export function disambiguateTestCaseKeys(cases: ParsedTestCase[]): void {
  const byBase = new Map<string, ParsedTestCase[]>();
  for (const c of cases) {
    const group = byBase.get(c.key);
    if (group) group.push(c);
    else byBase.set(c.key, [c]);
  }
  for (const [baseKey, group] of byBase) {
    if (group.length <= 1) continue;
    const byLineKey = new Map<string, ParsedTestCase[]>();
    for (const c of group) {
      const lineKey = c.line !== undefined ? `${baseKey}@L${c.line}` : baseKey;
      const bucket = byLineKey.get(lineKey);
      if (bucket) bucket.push(c);
      else byLineKey.set(lineKey, [c]);
    }
    for (const [lineKey, bucket] of byLineKey) {
      if (bucket.length === 1 && lineKey !== baseKey) {
        bucket[0]!.key = lineKey;
      } else {
        for (let i = 0; i < bucket.length; i++) {
          bucket[i]!.key = `${lineKey}#${i + 1}`;
        }
      }
    }
  }
}

/**
 * Parses JUnit XML emitted by Bun (`bun test --reporter=junit`), Vitest (`--reporter=junit`),
 * and Node (`node --test` / `desktop/junit-reporter.mjs`) without external dependencies.
 */
export function parseJUnitXml(xml: string, pkgDir: string, root = REPO_ROOT): ParsedJUnit {
  const cases: ParsedTestCase[] = [];
  const suiteStack: Array<{ name: string; file: string; isFile: boolean }> = [];

  // Walk tags in document order so nested <testsuite> ancestors pass file/suite context to <testcase>.
  const tagRe = new RegExp(
    `<!--[\\s\\S]*?-->|<\\/testsuite\\s*>|<testsuite\\b(${XML_ATTRS})(\\/)?>|<testcase\\b(${XML_ATTRS})(?:\\/>|>([\\s\\S]*?)<\\/testcase>)`,
    'gi',
  );
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(xml)) !== null) {
    const full = m[0]!;
    if (full.startsWith('<!--')) continue;
    if (/^<\/testsuite/i.test(full)) {
      suiteStack.pop();
      continue;
    }
    if (/^<testsuite\b/i.test(full)) {
      const attrText = m[1] ?? '';
      const selfClosed = Boolean(m[2]);
      if (!selfClosed) {
        const attrs = parseXmlAttrs(attrText);
        const parent = suiteStack.at(-1);
        const rawSuiteName = attrs.name ?? '';
        const isFile = Boolean(rawSuiteName && (/\.[cm]?[jt]sx?$/.test(rawSuiteName) || (attrs.file && rawSuiteName === attrs.file)));
        suiteStack.push({
          name: rawSuiteName,
          file: attrs.file ?? (isFile ? rawSuiteName : (parent?.file ?? '')),
          isFile,
        });
      }
      continue;
    }

    // <testcase .../> or <testcase ...>...</testcase>
    const attrs = parseXmlAttrs(m[3] ?? '');
    const body = m[4] ?? '';
    const parent = suiteStack.at(-1);
    const rawFile =
      attrs.file ||
      parent?.file ||
      (attrs.classname && /\.[cm]?[jt]sx?$/.test(attrs.classname) ? attrs.classname : '') ||
      (parent?.name && /\.[cm]?[jt]sx?$/.test(parent.name) ? parent.name : '');
    const file = toRepoRelPath(rawFile, pkgDir, root);
    const name = attrs.name ?? '';
    const classname = attrs.classname ?? parent?.name ?? '';
    const timeSec = Number.parseFloat(attrs.time ?? '0') || 0;
    const lineNum = attrs.line ? Number.parseInt(attrs.line, 10) : undefined;
    const line = lineNum && Number.isFinite(lineNum) ? lineNum : undefined;

    const failEl = extractTagContent(body, 'failure') ?? extractTagContent(body, 'error');
    const skipEl = extractTagContent(body, 'skipped');

    let status: ParsedTestCase['status'] = 'passed';
    let failureMessage: string | undefined;
    let failureDetail: string | undefined;
    if (failEl || attrs.failure) {
      status = 'failed';
      failureMessage = (failEl?.attrs.message || attrs.failure || failEl?.text.split('\n')[0] || 'Test failed').trim();
      failureDetail = (failEl?.text || failureMessage).trim();
    } else if (skipEl) {
      status = 'skipped';
    }

    const suitePath = suiteStack
      .filter((s) => !s.isFile && s.name && s.name !== 'test' && s.name !== 'bun test')
      .map((s) => s.name)
      .join(' > ');
    const hasMeaningfulClassname = Boolean(classname && classname !== 'test' && classname !== file && !/\.[cm]?[jt]sx?$/.test(classname));
    const fullName = hasMeaningfulClassname && !name.startsWith(classname) ? `${classname} > ${name}` : name;
    // Key keeps the enclosing suite/classname scope even when `classname === "test"`
    // (Node --test nested describes) or `name.startsWith(classname)`.
    const keyScope = suitePath || (hasMeaningfulClassname ? classname : '');
    const baseKey = keyScope ? `${file}::${keyScope} > ${name}` : `${file}::${name}`;

    cases.push({
      key: baseKey,
      file,
      name: fullName,
      classname,
      line,
      timeSec,
      status,
      failureMessage,
      failureDetail,
    });
  }

  disambiguateTestCaseKeys(cases);

  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let totalTime = 0;
  for (const c of cases) {
    if (c.status === 'passed') passed++;
    else if (c.status === 'failed') failed++;
    else skipped++;
    totalTime += c.timeSec;
  }

  return {
    passed,
    failed,
    skipped,
    total: cases.length,
    timeSec: totalTime,
    cases,
  };
}

export interface FlakyRecord {
  suite: string;
  file: string;
  name: string;
  line?: number;
  firstFailure: string;
  firstDetail?: string;
}

export interface FailureRecord {
  suite: string;
  file: string;
  name: string;
  line?: number;
  message: string;
  detail?: string;
}

/**
 * Generates a normalized JUnit XML file for a suite, explicitly annotating flaky tests
 * with `<flakyFailure>` and `<properties><property name="flaky" value="true"/></properties>`
 * so CI artifact consumers never silently hide flakes.
 */
export function buildAnnotatedJUnitXml(
  suiteName: string,
  cases: ParsedTestCase[],
  flakyByKey: ReadonlyMap<string, FlakyRecord>,
  durationSec: number,
): string {
  const failures = cases.filter((c) => c.status === 'failed').length;
  const skipped = cases.filter((c) => c.status === 'skipped').length;
  const lines: string[] = [];
  lines.push('<?xml version="1.0" encoding="UTF-8"?>');
  lines.push(
    `<testsuites name="${escapeXml(suiteName)}" tests="${cases.length}" failures="${failures}" skipped="${skipped}" time="${durationSec.toFixed(3)}">`,
  );
  lines.push(
    `  <testsuite name="${escapeXml(suiteName)}" tests="${cases.length}" failures="${failures}" skipped="${skipped}" time="${durationSec.toFixed(3)}">`,
  );
  for (const c of cases) {
    const flaky = flakyByKey.get(c.key);
    const attrs = [
      `name="${escapeXml(c.name)}"`,
      `classname="${escapeXml(c.classname || c.file || suiteName)}"`,
      `time="${c.timeSec.toFixed(6)}"`,
      ...(c.file ? [`file="${escapeXml(c.file)}"`] : []),
      ...(c.line !== undefined ? [`line="${c.line}"`] : []),
    ].join(' ');
    if (c.status === 'passed' && !flaky) {
      lines.push(`    <testcase ${attrs} />`);
    } else {
      lines.push(`    <testcase ${attrs}>`);
      if (c.status === 'skipped') {
        lines.push('      <skipped />');
      } else if (c.status === 'failed') {
        lines.push(
          `      <failure message="${escapeXml(c.failureMessage ?? 'Test failed')}">${escapeXml(c.failureDetail ?? c.failureMessage ?? '')}</failure>`,
        );
      }
      if (flaky) {
        lines.push('      <properties><property name="flaky" value="true" /></properties>');
        lines.push(
          `      <flakyFailure message="${escapeXml(flaky.firstFailure)}">${escapeXml(flaky.firstDetail ?? flaky.firstFailure)}</flakyFailure>`,
        );
      }
      lines.push('    </testcase>');
    }
  }
  lines.push('  </testsuite>');
  lines.push('</testsuites>');
  return `${lines.join('\n')}\n`;
}

/** Renders a neat aligned ASCII table for terminal output. */
export function renderTable(headers: string[], rows: string[][], alignRight: boolean[] = []): string {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => stripAnsi(r[i] ?? '').length)));
  const pad = (val: string, idx: number) => {
    const visible = stripAnsi(val).length;
    const gap = Math.max(0, widths[idx]! - visible);
    return alignRight[idx] ? `${' '.repeat(gap)}${val}` : `${val}${' '.repeat(gap)}`;
  };
  const sep = '-'.repeat(widths.reduce((a, b) => a + b, 0) + Math.max(0, widths.length - 1) * 3);
  const out: string[] = [sep, headers.map((h, i) => pad(h, i)).join('   '), sep];
  for (const row of rows) {
    if (row.length === 1 && row[0] === '---') {
      out.push(sep);
    } else {
      out.push(headers.map((_, i) => pad(row[i] ?? '', i)).join('   '));
    }
  }
  out.push(sep);
  return out.join('\n');
}

/** Escapes text for GitHub Actions workflow commands (`::warning`, `::error`). */
function escapeGhaData(s: string): string {
  return s.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
}

function escapeGhaProp(s: string): string {
  return escapeGhaData(s).replaceAll(':', '%3A').replaceAll(',', '%2C');
}

/** Emits a GitHub Actions workflow annotation when running under GitHub Actions. */
export function emitGitHubAnnotation(
  level: 'warning' | 'error' | 'notice',
  opts: { title: string; file?: string; line?: number; message: string },
): void {
  if (!process.env.GITHUB_ACTIONS) return;
  const props: string[] = [];
  if (opts.file) props.push(`file=${escapeGhaProp(opts.file)}`);
  if (opts.line) props.push(`line=${opts.line}`);
  if (opts.title) props.push(`title=${escapeGhaProp(opts.title)}`);
  const propPart = props.length > 0 ? ` ${props.join(',')}` : '';
  process.stdout.write(`::${level}${propPart}::${escapeGhaData(opts.message)}\n`);
}

/** Writes or appends a Markdown report to a file (and optionally $GITHUB_STEP_SUMMARY). */
export function writeMarkdownSummary(markdown: string, explicitPath?: string, appendGitHubSummary = true): void {
  if (explicitPath) {
    mkdirSync(dirname(explicitPath), { recursive: true });
    writeFileSync(explicitPath, markdown, 'utf8');
  }
  const ghaPath = appendGitHubSummary ? process.env.GITHUB_STEP_SUMMARY : undefined;
  if (ghaPath && ghaPath !== explicitPath) {
    appendFileSync(ghaPath, `${markdown}\n`, 'utf8');
  }
}

/** Truncates a failure excerpt to keep digests readable while preserving the actionable core. */
export function truncateLines(text: string, maxLines = 25, maxChars = 2000): string {
  const clean = stripAnsi(text).trim();
  if (!clean) return '';
  const lines = clean.split(/\r?\n/);
  let out = lines.slice(0, maxLines).join('\n');
  if (lines.length > maxLines) out += `\n... (${lines.length - maxLines} more lines)`;
  if (out.length > maxChars) out = `${out.slice(0, maxChars)}\n... (truncated)`;
  return out;
}

/** Escapes Markdown table cell values. */
export function mdCell(s: string): string {
  return s.replaceAll('|', '\\|').replaceAll(/\r?\n/g, ' ');
}

/**
 * Resolves the file-level worker count (`bun test --parallel=N`) for backend suites.
 * Local standard runs default to 2 workers (nearly halving wall-clock time without
 * cross-suite contention); CI and extended runs default to 1 unless overridden.
 */
export function resolveBackendParallel(opts: {
  explicit?: string | number;
  extended: boolean;
  env?: Readonly<Record<string, string | undefined>>;
}): number {
  const env = opts.env ?? process.env;
  const raw = opts.explicit !== undefined ? String(opts.explicit) : env.TEST_BACKEND_PARALLEL;
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
  }
  const inCi = env.CI === 'true' || env.CI === '1';
  return !inCi && !opts.extended ? 2 : 1;
}

/** Splits a comma-separated CLI option into trimmed non-empty entries. */
export function parseCsvList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Parses an integer CLI flag with a lower bound and fallback when omitted or non-numeric. */
export function parseIntFlag(raw: string | undefined, opts: { defaultValue: number; min: number }): number {
  if (raw === undefined || raw.trim() === '') return opts.defaultValue;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return opts.defaultValue;
  return Math.max(opts.min, parsed);
}

/** Parses strict flag-only CLI arguments, handling `-h` / `--help` with exit 0. */
export function parseCliOptions<const T extends ParseArgsOptionsConfig>(options: T, usage: string, args: string[] = Bun.argv.slice(2)) {
  const { values } = parseArgs({
    args,
    options: { ...options, help: { type: 'boolean', short: 'h', default: false } },
    strict: true,
    allowPositionals: false,
  });
  if ((values as { help?: boolean }).help) {
    console.log(usage);
    process.exit(0);
  }
  return values;
}

/** Resolves the Node executable path for desktop and Vitest child invocations. */
export function resolveNodeExe(): string {
  return Bun.which('node') ?? 'node';
}

/** Resolves the Vitest command for a package directory, bypassing pnpm wrapper overhead when local. */
export function resolveVitestCmd(pkgDir: string): string[] {
  const vitestMjs = resolve(pkgDir, 'node_modules/vitest/vitest.mjs');
  if (existsSync(vitestMjs)) return [resolveNodeExe(), vitestMjs];
  const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
  return [pnpm, 'exec', 'vitest'];
}

/** Builds a child process environment with EXTENDED_TESTS explicitly set or cleared. */
export function buildTestEnv(
  extended: boolean,
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v !== undefined) env[k] = v;
  }
  if (extended) env.EXTENDED_TESTS = '1';
  else delete env.EXTENDED_TESTS;
  return env;
}

/** Writes pretty-printed JSON with a trailing newline, creating parent directories. */
export function writeJsonFile(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

/** Writes a Markdown summary when requested via CLI path or $GITHUB_STEP_SUMMARY. */
export function maybeWriteMarkdownSummary(markdown: string, opts: { summaryPath?: string; noGitHubSummary?: boolean }): void {
  const appendGitHub = !opts.noGitHubSummary;
  if (!opts.summaryPath && !(appendGitHub && process.env.GITHUB_STEP_SUMMARY)) return;
  writeMarkdownSummary(markdown, opts.summaryPath ? resolve(opts.summaryPath) : undefined, appendGitHub);
}

/** Formats a collapsible Markdown `<details>` block with a truncated plain-text body. */
export function formatMarkdownDetails(summaryHtml: string, body: string, opts: { maxLines?: number; maxChars?: number } = {}): string[] {
  return [
    `<details><summary>${summaryHtml}</summary>`,
    '',
    '```text',
    truncateLines(body || '(no output)', opts.maxLines ?? 45, opts.maxChars ?? 4000),
    '```',
    '',
    '</details>',
  ];
}

export interface FailureDigestItem {
  header: string;
  body: string;
  annotationTitle: string;
  annotationMessage?: string;
  file?: string;
  line?: number;
}

/** Prints a bounded console failure digest to stderr and emits GitHub Actions error annotations. */
export function emitFailureDigest(
  items: readonly FailureDigestItem[],
  opts: {
    heading: string;
    maxItems?: number;
    maxLines?: number;
    maxChars?: number;
    overflowLabel?: string;
  },
): void {
  if (items.length === 0) return;
  const maxItems = opts.maxItems ?? items.length;
  const maxLines = opts.maxLines ?? 35;
  const maxChars = opts.maxChars ?? 3000;
  console.error(`\n${opts.heading}`);
  for (const item of items.slice(0, maxItems)) {
    const truncated = truncateLines(item.body || '(no output)', maxLines, maxChars);
    console.error(`\n--- ${item.header} ---`);
    console.error(truncated);
    const firstLine = truncated.split(/\r?\n/).find((l) => l.trim().length > 0) ?? item.header;
    emitGitHubAnnotation('error', {
      title: item.annotationTitle,
      file: item.file,
      line: item.line,
      message: item.annotationMessage ?? firstLine,
    });
  }
  if (items.length > maxItems) {
    console.error(`\n...and ${items.length - maxItems} more ${opts.overflowLabel ?? 'failure(s)'}.`);
  }
}
