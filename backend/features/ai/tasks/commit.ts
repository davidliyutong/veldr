// Git Commit Description builder: reads ONLY HEAD and staged index contents
// from the target machine via existing gitProtocol actions (status, diffStat,
// blob), computes bounded unified diffs on the Hub host, and never inspects
// unstaged working-tree edits. With ai.commit.historyCommits, the subjects
// of HEAD's latest commits (log) show the repository's style.
import { Fail } from '#kernel/fail.ts';
import type { FeatureContext } from '#kernel/feature.ts';
import { gitProtocol } from '#features/git/protocol.ts';
import type { Machine } from '#kernel/machines/machine.ts';
import { COMMIT_DIFF_KIB, MAX_COMMIT_HISTORY } from '../settings.ts';

export const MAX_COMMIT_FILES = 24;
export const MAX_COMMIT_DIFF_BYTES = COMMIT_DIFF_KIB.default << 10;
/** A recent commit's subject is cut to this many characters. */
const MAX_SUBJECT_CHARS = 200;
export const MAX_BLOB_FOR_DIFF = 256 << 10;
/** Guardrails so minified or huge line-count files never stall the Hub event loop. */
export const MAX_DIFF_LINES = 8_000;
export const MAX_DIFF_LINE_LENGTH = 16_384;
const MAX_MYERS_EDITS = 1500;
const CONTEXT_LINES = 3;

const BINARY_EXT_RE =
  /\.(?:png|jpe?g|gif|webp|ico|bmp|tiff?|pdf|zip|tar|gz|tgz|bz2|xz|7z|wasm|woff2?|ttf|otf|eot|mp3|wav|ogg|flac|mp4|mov|webm|avi|exe|dll|so|dylib|a|o|obj|class|jar|pyc|onnx|gguf|bin|dat|sqlite|sqlite3|db)$/i;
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

/** Fast zero-allocation scan checking NUL bytes, line count, and single-line length
 * before splitting or running Myers diff. */
function inspectTextForDiff(s: string): { binary: boolean; lines: number; tooManyLines: boolean; lineTooLong: boolean } {
  let lines = s.length > 0 ? 1 : 0;
  let lineLen = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0) return { binary: true, lines, tooManyLines: false, lineTooLong: false };
    if (c === 10) {
      lineLen = 0;
      if (i + 1 < s.length) lines++;
      if (lines > MAX_DIFF_LINES) return { binary: false, lines, tooManyLines: true, lineTooLong: false };
    } else if (c === 13) {
      lineLen = 0;
      if (s.charCodeAt(i + 1) === 10) i++;
      if (i + 1 < s.length) lines++;
      if (lines > MAX_DIFF_LINES) return { binary: false, lines, tooManyLines: true, lineTooLong: false };
    } else {
      lineLen++;
      if (lineLen > MAX_DIFF_LINE_LENGTH) return { binary: false, lines, tooManyLines: false, lineTooLong: true };
    }
  }
  return { binary: false, lines, tooManyLines: false, lineTooLong: false };
}

function splitLines(s: string): string[] {
  if (s === '') return [];
  return s.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n');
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

/** Myers line match: for each line of b, index of matched line in a, or -1. */
function matchLines(a: readonly string[], b: readonly string[], maxD = MAX_MYERS_EDITS): Int32Array | undefined {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  const off = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let done = -1;
  for (let d = 0; d <= Math.min(max, maxD) && done < 0; d++) {
    trace.push(v.slice(off - d - 1, off + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1]! < v[off + k + 1]!) ? v[off + k + 1]! : v[off + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= n && y >= m) {
        done = d;
        break;
      }
    }
  }
  if (done < 0) return undefined;
  const match = new Int32Array(m).fill(-1);
  let x = n;
  let y = m;
  for (let d = done; d > 0; d--) {
    const w = trace[d]!;
    const at = (k: number) => w[k + d + 1]!;
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const px = at(prevK);
    const py = px - prevK;
    const sx = prevK === k + 1 ? px : px + 1;
    while (x > sx && y > sx - k) match[--y] = --x;
    x = px;
    y = py;
  }
  while (x > 0 && y > 0) match[--y] = --x;
  return match;
}

type DiffOp = { kind: 'eq' | 'del' | 'add'; line: string };

/** Builds compact unified diff hunks between before and after. */
export function buildUnifiedDiff(before: string, after: string, oldLabel: string, newLabel: string): string {
  if (before === after) return '';
  const aInfo = inspectTextForDiff(before);
  const bInfo = inspectTextForDiff(after);
  if (aInfo.binary || bInfo.binary) return `Binary files ${oldLabel} and ${newLabel} differ`;
  if (aInfo.tooManyLines || bInfo.tooManyLines || aInfo.lineTooLong || bInfo.lineTooLong) {
    return `--- ${oldLabel}\n+++ ${newLabel}\n@@ -1,${aInfo.lines} +1,${bInfo.lines} @@\n[diff omitted: large or minified file]`;
  }

  const a = splitLines(before);
  const b = splitLines(after);
  if (a.length === b.length && a.every((l, i) => l === b[i])) return '';

  // Trim shared prefix and suffix before running Myers so large files stay fast.
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;

  const midA = a.slice(pre, a.length - suf);
  const midB = b.slice(pre, b.length - suf);
  const ops: DiffOp[] = [];
  for (let i = 0; i < pre; i++) ops.push({ kind: 'eq', line: a[i]! });

  const matched = matchLines(midA, midB);
  if (!matched) {
    for (const l of midA) ops.push({ kind: 'del', line: l });
    for (const l of midB) ops.push({ kind: 'add', line: l });
  } else {
    let ai = 0;
    for (let bi = 0; bi < midB.length; bi++) {
      const m = matched[bi]!;
      if (m < 0) {
        ops.push({ kind: 'add', line: midB[bi]! });
      } else {
        while (ai < m) ops.push({ kind: 'del', line: midA[ai++]! });
        ops.push({ kind: 'eq', line: midB[bi]! });
        ai++;
      }
    }
    while (ai < midA.length) ops.push({ kind: 'del', line: midA[ai++]! });
  }
  for (let i = a.length - suf; i < a.length; i++) ops.push({ kind: 'eq', line: a[i]! });

  // Group non-equal ranges with CONTEXT_LINES into unified hunks.
  const ranges: Array<[number, number]> = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i]!.kind === 'eq') continue;
    const start = Math.max(0, i - CONTEXT_LINES);
    const end = Math.min(ops.length, i + CONTEXT_LINES + 1);
    if (ranges.length > 0 && start <= ranges[ranges.length - 1]![1]) {
      ranges[ranges.length - 1]![1] = end;
    } else {
      ranges.push([start, end]);
    }
  }
  if (ranges.length === 0) return '';

  const lines: string[] = [`--- ${oldLabel}`, `+++ ${newLabel}`];
  // Single O(N) linear cursor across sorted, non-overlapping hunk ranges.
  let cursor = 0;
  let oldPos = 1;
  let newPos = 1;
  for (const [start, end] of ranges) {
    while (cursor < start) {
      const op = ops[cursor++]!;
      if (op.kind !== 'add') oldPos++;
      if (op.kind !== 'del') newPos++;
    }
    const hunkOldPos = oldPos;
    const hunkNewPos = newPos;
    let oldCount = 0;
    let newCount = 0;
    const body: string[] = [];
    while (cursor < end) {
      const op = ops[cursor++]!;
      if (op.kind === 'eq') {
        oldPos++;
        newPos++;
        oldCount++;
        newCount++;
        body.push(' ' + op.line);
      } else if (op.kind === 'del') {
        oldPos++;
        oldCount++;
        body.push('-' + op.line);
      } else {
        newPos++;
        newCount++;
        body.push('+' + op.line);
      }
    }
    lines.push(
      `@@ -${oldCount ? hunkOldPos : Math.max(0, hunkOldPos - 1)},${oldCount} +${newCount ? hunkNewPos : Math.max(0, hunkNewPos - 1)},${newCount} @@`,
    );
    lines.push(...body);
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
  if (BINARY_EXT_RE.test(path) || (orig !== undefined && BINARY_EXT_RE.test(orig))) return true;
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
          const beforeInfo = inspectTextForDiff(beforeText);
          const afterInfo = inspectTextForDiff(afterText);
          if (beforeInfo.binary || afterInfo.binary) {
            chunk = `diff --git a/${headPath} b/${e.path}\nBinary file changed (${e.x})`;
          } else if (beforeInfo.tooManyLines || afterInfo.tooManyLines || beforeInfo.lineTooLong || afterInfo.lineTooLong) {
            chunk = `diff --git a/${headPath} b/${e.path}\nLarge or minified file omitted from diff (${headBlob.size} -> ${indexBlob.size} bytes)`;
            truncated = true;
          } else {
            const body = buildUnifiedDiff(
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
