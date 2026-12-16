// Git Commit Description builder: reads ONLY HEAD and staged index contents
// from the target machine via existing gitProtocol actions (status, diffStat,
// blob), computes bounded unified diffs on the Hub host, and never inspects
// unstaged working-tree edits. With ai.commit.historyCommits, the subjects
// of HEAD's latest commits (log) show the repository's style.
import { inspectText, splitLines, lineEdits, patchLines, hunkRanges, MAX_DIFF_LINE_LENGTH } from '../../../../packages/text/src/diff.ts';
import { Fail } from '../../../../backend/kernel/fail.ts';
import type { FeatureContext } from '../../../../backend/kernel/feature.ts';
import { gitProtocol } from '../../../git/protocol.ts';
import type { Machine } from '../../../../backend/kernel/machines/machine.ts';
import { isKnownBinaryPath } from '../../shared/contract.ts';
import { COMMIT_DIFF_KIB, MAX_COMMIT_HISTORY } from '../../shared/settings.ts';

export const MAX_COMMIT_FILES = 24;
export const MAX_COMMIT_DIFF_BYTES = COMMIT_DIFF_KIB.default << 10;
/** A recent commit's subject is cut to this many characters. */
const MAX_SUBJECT_CHARS = 200;
export const MAX_BLOB_FOR_DIFF = 256 << 10;
/** Guardrails so minified or huge line-count files never stall the Hub event loop. */
export const MAX_DIFF_LINES = 8_000;
export { MAX_DIFF_LINE_LENGTH };
const MAX_MYERS_EDITS = 1500;
const CONTEXT_LINES = 3;

const LOCK_OR_GEN_RE =
  /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|go\.sum|Gemfile\.lock|poetry\.lock|composer\.lock|uv\.lock)$|\.(?:min\.js|min\.css|map)$/i;

export interface StagedDiffPayload {
  branch?: string;
  stagedFiles: number;
  statSummary: string;
  diff: string;
  truncated: boolean;
}

interface StagedEntry {
  path: string;
  orig?: string;
  x: string;
  added?: number;
  deleted?: number;
  binary: boolean;
}

/** Slices s to at most maxBytes of UTF-8 without splitting a multi-byte sequence. */
export function truncateUtf8(s: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  const buf = Buffer.from(s, 'utf8');
  if (buf.length <= maxBytes) return s;
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString('utf8');
}

export function buildUnifiedDiff(before: string, after: string, oldLabel: string, newLabel: string): string {
  if (before === after) return '';
  const a = inspectText(before, MAX_DIFF_LINES, MAX_BLOB_FOR_DIFF);
  const b = inspectText(after, MAX_DIFF_LINES, MAX_BLOB_FOR_DIFF);
  if (a.kind === 'binary' || b.kind === 'binary') return `Binary files ${oldLabel} and ${newLabel} differ`;
  if (a.kind === 'large' || b.kind === 'large')
    return `--- ${oldLabel}\n+++ ${newLabel}\n@@ -1,${a.lines} +1,${b.lines} @@\n[diff omitted: large or minified file]`;
  return unifiedPatch(before, after, oldLabel, newLabel);
}

function unifiedPatch(before: string, after: string, oldLabel: string, newLabel: string) {
  const a = splitLines(before);
  const b = splitLines(after);
  const { changes } = lineEdits(a, b, MAX_MYERS_EDITS);
  if (!changes.length) return '';
  const ops = patchLines(a, b, changes);
  const lines = [`--- ${oldLabel}`, `+++ ${newLabel}`];
  let cursor = 0,
    old = 0,
    next = 0;
  for (const [start, end] of hunkRanges(ops, CONTEXT_LINES)) {
    // Only unchanged lines were skipped between the two hunks.
    old += start - cursor;
    next += start - cursor;
    const from = old,
      to = next;
    const header = lines.push('') - 1;
    for (cursor = start; cursor < end; cursor++) {
      const { op, text } = ops[cursor]!;
      if (op !== '+') old++;
      if (op !== '-') next++;
      lines.push(op + text);
    }
    lines[header] = `@@ -${old === from ? from : from + 1},${old - from} +${next === to ? to : to + 1},${next - to} @@`;
  }
  return lines.join('\n');
}

function isStaged(x: string): boolean {
  return x !== '' && x !== '.' && x !== ' ' && x !== '?' && x !== '!' && x !== 'U';
}

function isKnownBinary(
  path: string,
  orig: string | undefined,
  x: string,
  added: number | undefined,
  deleted: number | undefined,
  stagedBinary: ReadonlySet<string> | undefined,
): boolean {
  if (stagedBinary?.has(path)) return true;
  if (isKnownBinaryPath(path, orig)) return true;
  // On older nodes without stagedBinary, git diff --numstat reports [0, 0] for binary modifications.
  if (stagedBinary === undefined && x === 'M' && added === 0 && deleted === 0) return true;
  return false;
}

function entryPriority(e: StagedEntry): number {
  if (e.binary) return 3;
  if (LOCK_OR_GEN_RE.test(e.path)) return 2;
  if ((e.added ?? 0) + (e.deleted ?? 0) > 0) return 0;
  return 1;
}

/** Collects a bounded staged-only diff from machine m via existing git read actions. */
export async function collectStagedDiff(
  ctx: Pick<FeatureContext, 'call'>,
  m: Machine,
  repo: string,
  signal: AbortSignal,
  bounds: { maxFiles?: number; maxDiffBytes?: number } = {},
): Promise<StagedDiffPayload> {
  const maxFiles = bounds.maxFiles ?? MAX_COMMIT_FILES;
  const maxDiffBytes = bounds.maxDiffBytes ?? MAX_COMMIT_DIFF_BYTES;

  const [st, stat] = await Promise.all([
    ctx.call(m, gitProtocol, 'status', { repo }, { signal }),
    ctx.call(m, gitProtocol, 'diffStat', { repo, stagedOnly: true }, { signal }).catch(() => ({
      worktree: null,
      staged: null,
      stagedBinary: undefined as string[] | undefined,
    })),
  ]);

  const stagedCounts = stat.staged ?? {};
  const stagedBinary = Array.isArray(stat.stagedBinary) ? new Set(stat.stagedBinary) : undefined;
  const entries: StagedEntry[] = [];
  for (const f of st.files ?? []) {
    if (f.kind === 'unmerged' || !isStaged(f.x)) continue;
    const pair = stagedCounts[f.path];
    const added = pair?.[0];
    const deleted = pair?.[1];
    entries.push({
      path: f.path,
      orig: f.orig,
      x: f.x,
      added,
      deleted,
      binary: isKnownBinary(f.path, f.orig, f.x, added, deleted, stagedBinary),
    });
  }
  if (entries.length === 0) throw new Fail('nothing_staged', 400, 'no staged changes in repository');

  // Prioritize non-binary source files before applying the maxFiles budget.
  entries.sort((a, b) => entryPriority(a) - entryPriority(b));

  const inspectCount = Math.min(entries.length, maxFiles);
  let truncated = entries.length > maxFiles;

  const statLines = entries.slice(0, inspectCount).map((e) => {
    const label = e.orig ? `${e.orig} -> ${e.path}` : e.path;
    const delta = e.binary ? ' (binary)' : e.added !== undefined && e.deleted !== undefined ? ` (+${e.added} -${e.deleted})` : '';
    return `${e.x} ${label}${delta}`;
  });
  if (entries.length > inspectCount) {
    let extraAdded = 0;
    let extraDeleted = 0;
    for (let i = inspectCount; i < entries.length; i++) {
      extraAdded += entries[i]!.added ?? 0;
      extraDeleted += entries[i]!.deleted ?? 0;
    }
    statLines.push(`... +${entries.length - inspectCount} more files (${extraAdded} added, ${extraDeleted} deleted)`);
  }

  const diffChunks: string[] = [];
  let diffBytes = 0;

  for (let i = 0; i < inspectCount; i++) {
    signal.throwIfAborted();
    const e = entries[i]!;
    const headPath = e.orig ?? e.path;
    let chunk = '';

    // Skip known binary files and huge line-delta files BEFORE fetching blobs.
    if (e.binary) {
      chunk = `diff --git a/${headPath} b/${e.path}\nBinary file changed (${e.x})`;
    } else if ((e.added ?? 0) + (e.deleted ?? 0) > MAX_DIFF_LINES) {
      chunk = `diff --git a/${headPath} b/${e.path}\nLarge file skipped (+${e.added ?? 0} -${e.deleted ?? 0} lines)`;
      truncated = true;
    } else {
      const emptyBlob: { exists: boolean; binary?: boolean; tooLarge?: boolean; text: string; size: number } = {
        exists: false,
        text: '',
        size: 0,
      };
      const [headBlob, indexBlob] = await Promise.all([
        e.x === 'A'
          ? Promise.resolve(emptyBlob)
          : ctx.call(m, gitProtocol, 'blob', { repo, path: headPath, source: 'head', maxBytes: MAX_BLOB_FOR_DIFF }, { signal }),
        e.x === 'D'
          ? Promise.resolve(emptyBlob)
          : ctx.call(m, gitProtocol, 'blob', { repo, path: e.path, source: 'index', maxBytes: MAX_BLOB_FOR_DIFF }, { signal }),
      ]);

      if (headBlob.binary || indexBlob.binary) {
        chunk = `diff --git a/${headPath} b/${e.path}\nBinary file changed (${e.x})`;
      } else if (headBlob.tooLarge || indexBlob.tooLarge || headBlob.size > MAX_BLOB_FOR_DIFF || indexBlob.size > MAX_BLOB_FOR_DIFF) {
        chunk = `diff --git a/${headPath} b/${e.path}\nLarge file omitted from diff (${headBlob.size} -> ${indexBlob.size} bytes)`;
        truncated = true;
      } else {
        const beforeText = headBlob.exists ? headBlob.text : '';
        const afterText = indexBlob.exists ? indexBlob.text : '';
        if (beforeText !== afterText) {
          const beforeInfo = inspectText(beforeText, MAX_DIFF_LINES, MAX_BLOB_FOR_DIFF);
          const afterInfo = inspectText(afterText, MAX_DIFF_LINES, MAX_BLOB_FOR_DIFF);
          if (beforeInfo.kind === 'binary' || afterInfo.kind === 'binary') {
            chunk = `diff --git a/${headPath} b/${e.path}\nBinary file changed (${e.x})`;
          } else if (beforeInfo.kind === 'large' || afterInfo.kind === 'large') {
            chunk = `diff --git a/${headPath} b/${e.path}\nLarge or minified file omitted from diff (${headBlob.size} -> ${indexBlob.size} bytes)`;
            truncated = true;
          } else {
            const body = unifiedPatch(
              beforeText,
              afterText,
              headBlob.exists ? `a/${headPath}` : '/dev/null',
              indexBlob.exists ? `b/${e.path}` : '/dev/null',
            );
            chunk = body ? `diff --git a/${headPath} b/${e.path}\n${body}` : '';
          }
        }
      }
    }
    if (!chunk) continue;

    const bytes = Buffer.byteLength(chunk, 'utf8') + 2;
    if (diffBytes + bytes > maxDiffBytes) {
      const remaining = maxDiffBytes - diffBytes;
      if (remaining > 256) {
        diffChunks.push(truncateUtf8(chunk, remaining - 32) + '\n... [truncated]');
      }
      truncated = true;
      break;
    }
    diffChunks.push(chunk);
    diffBytes += bytes;
  }

  return {
    branch: st.branch,
    stagedFiles: entries.length,
    statSummary: statLines.join('\n'),
    diff: diffChunks.join('\n\n') || statLines.join('\n'),
    truncated,
  };
}

/** The subjects of HEAD's latest count commits (merges left out), newest
 * first: examples of the repository's style. A repository without commits,
 * or a log that fails, gives none; only an abort is thrown. */
export async function collectRecentSubjects(
  ctx: Pick<FeatureContext, 'call'>,
  m: Machine,
  repo: string,
  count: number,
  signal: AbortSignal,
): Promise<string[]> {
  const n = Math.min(Math.max(0, Math.floor(count)), MAX_COMMIT_HISTORY);
  if (n === 0) return [];
  let commits: ReadonlyArray<{ subject: string; parents?: string[] | null }>;
  try {
    // Twice as many, for the merges left out.
    const log = await ctx.call(m, gitProtocol, 'log', { repo, branches: ['HEAD'], limit: n * 2 }, { signal });
    commits = log.commits ?? [];
  } catch (e) {
    if (signal.aborted) throw e;
    return [];
  }
  const out: string[] = [];
  for (const c of commits) {
    if ((c.parents?.length ?? 0) > 1) continue;
    const subject = c.subject.trim();
    if (!subject) continue;
    out.push(subject.length > MAX_SUBJECT_CHARS ? `${subject.slice(0, MAX_SUBJECT_CHARS)}…` : subject);
    if (out.length === n) break;
  }
  return out;
}
