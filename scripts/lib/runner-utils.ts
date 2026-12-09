// Shared utilities for scripts/check-all.ts, scripts/test-all.ts, and scripts/test-changed.ts:
// product brand slug lookup, JUnit XML parsing/merging, duration & table formatting,
// GitHub Actions annotations, and $GITHUB_STEP_SUMMARY Markdown generation.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';

export const REPO_ROOT = resolve(import.meta.dir, '../..');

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

/** Normalizes any absolute or package-relative path to a repo-relative POSIX path when inside root. */
export function toRepoRelPath(filePath: string, pkgDir: string, root = REPO_ROOT): string {
  if (!filePath) return '';
  const cleaned = filePath.replaceAll('\\', '/');
  // Map desktop/test.mjs temporary esbuild bundle path back to desktop/src/<name>.test.ts
  const desktopTemp = cleaned.match(/desktop-tests-[^/]+\/([^/]+)\.test\.cjs$/);
  if (desktopTemp) return `desktop/src/${desktopTemp[1]}.test.ts`;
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
      return Number.isFinite(code) ? String.fromCodePoint(code) : _m;
    }
    if (ent.startsWith('#')) {
      const code = Number.parseInt(ent.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _m;
    }
    return _m;
  });
}

export function escapeXml(s: string): string {
  return s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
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
 * Parses JUnit XML emitted by Bun (`bun test --reporter=junit`), Vitest (`--reporter=junit`),
 * and Node (`node --test --test-reporter=junit`) without external dependencies.
 */
export function parseJUnitXml(xml: string, pkgDir: string, root = REPO_ROOT): ParsedJUnit {
  const cases: ParsedTestCase[] = [];
  const suiteStack: Array<{ name: string; file: string }> = [];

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
        suiteStack.push({
          name: attrs.name ?? parent?.name ?? '',
          file: attrs.file ?? (attrs.name && /\.[cm]?[jt]sx?$/.test(attrs.name) ? attrs.name : (parent?.file ?? '')),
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

    const fullName =
      classname &&
      classname !== 'test' &&
      classname !== file &&
      !classname.endsWith('.test.ts') &&
      !classname.endsWith('.test.tsx') &&
      !name.startsWith(classname)
        ? `${classname} > ${name}`
        : name;

    cases.push({
      key: `${file}::${fullName}`,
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
