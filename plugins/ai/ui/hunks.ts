// Diff hunk extraction and deterministic SHA-256 hashing for Git hunk-by-hunk
// AI review. One algorithm for the open diff (DiffReview.tsx, from the diff
// editor's models) and for batch review of unopened files (BatchReview.tsx,
// from blobs): Myers line matching with leading/trailing whitespace ignored,
// as Monaco's diff editor shows changes by default (ignoreTrimWhitespace), so
// a whitespace-only edit is no hunk.
//
// A hunk's identity is its file's path and its normalized changed lines
// (line endings as LF, trailing whitespace dropped): staging it, or moving
// it by lines added or removed elsewhere, keeps its contentHash and hunkId
// (and the hub's cached explanation, tasks/review.ts); the same change in
// another file gets another hunkId (the hub keys its cache by path too).
// Identical hunks of one file are told apart by `~2`, `~3`… in their order.
import { sha256Hex, sliceUtf8Head, sliceUtf8Tail } from '@workspace/client-core/bytes';
import { hasBinaryNul, isDiffSafeText, lineEdits, splitLines } from '@workspace/text/diff';
import {
  type ReviewFileInput,
  MAX_REVIEW_HUNK_BYTES,
  MAX_REVIEW_HUNK_LINES,
  MAX_REVIEW_FILES,
  MAX_REVIEW_HUNKS_PER_FILE,
  MAX_REVIEW_TOTAL_HUNKS,
  MAX_SURROUNDING_BYTES,
} from '../shared/contract.ts';
export const MAX_BATCH_JSON_BYTES = 384 << 10;
const CONTEXT_LINES = 5;

/** Fast guard before running synchronous hunk extraction in open and batch reviews. */
export function classifyReviewTexts(left: string, right: string): 'ok' | 'binary' | 'tooLarge' {
  if (hasBinaryNul(left) || hasBinaryNul(right)) return 'binary';
  if (!isDiffSafeText(left) || !isDiffSafeText(right)) return 'tooLarge';
  return 'ok';
}

/** Composite key uniquely identifying a hunk in a diff snapshot. */
export function hunkKey(hunkId: string, contentHash: string): string {
  return `${hunkId}:${contentHash}`;
}

export interface RawLineChange {
  originalStartLineNumber: number;
  originalEndLineNumber: number;
  modifiedStartLineNumber: number;
  modifiedEndLineNumber: number;
}

export interface ReviewHunk {
  /** `h-` and 16 hex digits of sha256(path NUL contentHash), `~n` for the
   * n-th identical hunk of the file. */
  hunkId: string;
  /** sha256 of the normalized changed lines (`-` deleted, then `+` added). */
  contentHash: string;
  /** sha256 of the path and the surrounding lines (prompt context only,
   * not part of the hub's cache key). */
  contextHash: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  /** The modified editor's line the hunk's card follows: its last added
   * line, or the line its deletion follows (0: the top of the file). */
  anchorLine: number;
  /** 1-based first line in the modified editor for glyph/widget placement. */
  startLine: number;
  diffText: string;
  contextBefore?: string;
  contextAfter?: string;
  tooLarge: boolean;
}

export { splitLines };

/** A line as a hunk's identity sees it: no trailing whitespace (nor CR). */
export function normalizeLine(line: string): string {
  return line.trimEnd();
}

/** Computes Monaco-compatible RawLineChange[] from two texts with Myers line
 * matching. Lines equal but for leading/trailing whitespace match (Monaco's
 * diff editor default, ignoreTrimWhitespace), unless `ignoreTrimWhitespace`
 * is false. */
export function computeRawLineChanges(leftText: string, rightText: string, o: { ignoreTrimWhitespace?: boolean } = {}): RawLineChange[] {
  const key = o.ignoreTrimWhitespace === false ? (l: string) => l : (l: string) => l.trim();
  const a = splitLines(leftText).map(key);
  const b = splitLines(rightText).map(key);
  return lineEdits(a, b).changes.map(({ before, after, removed, added }) => ({
    originalStartLineNumber: removed ? before + 1 : before,
    originalEndLineNumber: removed ? before + removed : 0,
    modifiedStartLineNumber: added ? after + 1 : after,
    modifiedEndLineNumber: added ? after + added : 0,
  }));
}

/** A hunk's id: its path and content, `~n` for the n-th identical hunk (n ≥ 2). */
export async function reviewHunkId(path: string, contentHash: string, occurrence = 1): Promise<string> {
  const base = `h-${(await sha256Hex(`${path}\0${contentHash}`)).slice(0, 16)}`;
  return occurrence > 1 ? `${base}~${occurrence}` : base;
}

/** Builds structured, hashed ReviewHunks of a file's two versions: the same
 * for the open diff and for batch review (see the header). */
export async function extractReviewHunks(o: { path: string; leftText: string; rightText: string }): Promise<ReviewHunk[]> {
  const left = splitLines(o.leftText);
  const right = splitLines(o.rightText);
  const changes = computeRawLineChanges(o.leftText, o.rightText);
  const enc = new TextEncoder();
  const hunks: ReviewHunk[] = [];
  const seen = new Map<string, number>();

  for (const ch of changes) {
    const oldLines = ch.originalEndLineNumber === 0 ? 0 : Math.max(0, ch.originalEndLineNumber - ch.originalStartLineNumber + 1);
    const newLines = ch.modifiedEndLineNumber === 0 ? 0 : Math.max(0, ch.modifiedEndLineNumber - ch.modifiedStartLineNumber + 1);
    const oldStart = ch.originalStartLineNumber;
    const newStart = ch.modifiedStartLineNumber;

    const delLines = oldLines > 0 ? left.slice(oldStart - 1, oldStart - 1 + oldLines) : [];
    const addLines = newLines > 0 ? right.slice(newStart - 1, newStart - 1 + newLines) : [];
    // Hashed (and sent) normalized: a CRLF checkout or trailing blanks do not
    // make another hunk of the same change.
    const diffText = [...delLines.map((l) => '-' + normalizeLine(l)), ...addLines.map((l) => '+' + normalizeLine(l))].join('\n');

    // Anchors in the modified model: the hunk's first line, and the line its
    // card follows (its last added line, or the line a deletion follows).
    const newEnd = newLines > 0 ? newStart + newLines - 1 : newStart;
    const startLine = Math.max(1, newStart);
    const anchorLine = Math.max(0, newEnd);
    const beforeEnd = Math.max(0, newLines > 0 ? newStart - 1 : newStart);
    const beforeStart = Math.max(0, beforeEnd - CONTEXT_LINES);
    const afterStart = newLines > 0 ? newEnd : newStart;
    const afterEnd = Math.min(right.length, afterStart + CONTEXT_LINES);

    const contextBefore = sliceUtf8Tail(right.slice(beforeStart, beforeEnd).join('\n'), MAX_SURROUNDING_BYTES) || undefined;
    const contextAfter = sliceUtf8Head(right.slice(afterStart, afterEnd).join('\n'), MAX_SURROUNDING_BYTES) || undefined;

    const tooLarge = enc.encode(diffText).length > MAX_REVIEW_HUNK_BYTES || oldLines + newLines > MAX_REVIEW_HUNK_LINES;
    // The full text is hashed even when only its head is sent.
    const [contentHash, contextHash] = await Promise.all([
      sha256Hex(diffText),
      sha256Hex(JSON.stringify([o.path, contextBefore ?? '', contextAfter ?? ''])),
    ]);
    const occurrence = (seen.get(contentHash) ?? 0) + 1;
    seen.set(contentHash, occurrence);

    hunks.push({
      hunkId: await reviewHunkId(o.path, contentHash, occurrence),
      contentHash,
      contextHash,
      oldStart,
      oldLines,
      newStart,
      newLines,
      startLine,
      anchorLine,
      diffText: tooLarge ? sliceUtf8Head(diffText, 256) : diffText,
      contextBefore,
      contextAfter,
      tooLarge,
    });
  }
  return hunks;
}

/** Splits review file inputs into bounded chunks that stay within Hub protocol
 * limits (<= MAX_REVIEW_FILES files, <= MAX_REVIEW_HUNKS_PER_FILE hunks per file,
 * <= MAX_REVIEW_TOTAL_HUNKS hunks total, <= MAX_BATCH_JSON_BYTES JSON),
 * keeping each file path unique per chunk. Used by both single-file DiffReview
 * (cache hydration & reviewFile) and multi-file BatchReview. */
export function chunkReviewFiles(files: readonly ReviewFileInput[]): ReviewFileInput[][] {
  const enc = new TextEncoder();
  const chunks: ReviewFileInput[][] = [];
  let cur: ReviewFileInput[] = [];
  let curHunks = 0;
  let curBytes = 256;

  const flush = () => {
    if (cur.length > 0) {
      chunks.push(cur);
      cur = [];
      curHunks = 0;
      curBytes = 256;
    }
  };

  for (const f of files) {
    if (f.hunks.length === 0) {
      const sz = enc.encode(JSON.stringify(f)).byteLength;
      if (cur.length >= MAX_REVIEW_FILES || curBytes + sz > MAX_BATCH_JSON_BYTES || cur.some((x) => x.path === f.path)) flush();
      cur.push(f);
      curBytes += sz;
      continue;
    }
    let idx = 0;
    while (idx < f.hunks.length) {
      if (cur.some((x) => x.path === f.path)) flush();
      const slice: ReviewFileInput['hunks'] = [];
      let sliceBytes = enc.encode(f.path).byteLength + 96;
      while (idx < f.hunks.length && slice.length < MAX_REVIEW_HUNKS_PER_FILE) {
        const h = f.hunks[idx]!;
        const hb = enc.encode(JSON.stringify(h)).byteLength;
        const wouldExceedHunks = curHunks + slice.length + 1 > MAX_REVIEW_TOTAL_HUNKS;
        const wouldExceedBytes = curBytes + sliceBytes + hb > MAX_BATCH_JSON_BYTES;
        if ((wouldExceedHunks || wouldExceedBytes) && (cur.length > 0 || slice.length > 0)) {
          break;
        }
        slice.push(h);
        sliceBytes += hb;
        idx++;
      }
      if (slice.length === 0) {
        flush();
        continue;
      }
      if (
        cur.length >= MAX_REVIEW_FILES ||
        curHunks + slice.length > MAX_REVIEW_TOTAL_HUNKS ||
        curBytes + sliceBytes > MAX_BATCH_JSON_BYTES
      ) {
        flush();
      }
      cur.push({ ...f, hunks: slice });
      curHunks += slice.length;
      curBytes += sliceBytes;
    }
  }
  flush();
  return chunks;
}
