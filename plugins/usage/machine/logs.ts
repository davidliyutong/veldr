// The CLIs' logs as the cost scan and a session's read see them: found by
// walking their directories via Rust `machine-io` (no symbolic link followed),
// opened only as regular files and without blocking (a FIFO at the name fails
// at once), and read line by line in native off-thread batches (with optional
// inline SHA-256 prefix hashing and `.gz` streaming decompression): each
// batch's lines are handed on, then the next batch lets the node's other work
// in, so a scan of gigabytes of logs never holds the thread for more than a
// batch's lines (one line is at most MAX_LINE). Lines longer than MAX_LINE (a
// tool's output) carry no usage and are skipped.
import { type BigIntStats } from 'node:fs';
import { type FileHandle } from 'node:fs/promises';
import { NotRegular, openRegular as openRegularStat } from '../../../backend/shared/host/regular.ts';
import { fileStatProof, type PrefixHash } from '../../../backend/machine/agents/version.ts';
import { openFileLineReader, openGzLineReader, walkDir } from '../../../backend/machine/io.ts';

/** Bounds a log line. */
export const MAX_LINE = 16 << 20;
/** What one read of a log takes. */
const CHUNK = 1 << 20;

/** Whether e says there is nothing at a path. */
export const isGone = (e: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '');

/** A file that is not a regular file. */
export { NotRegular };

// Appends preserve identity but invalidate the observation. Keep nanoseconds
// as decimal strings here, since contemporary timestamps exceed safe integers.
export function logStamp(st: BigIntStats) {
  return fileStatProof(st);
}

/** Opens a regular file for reading without blocking: a FIFO or a device
 * at the name, also one swapped in after it was looked at, is refused
 * (NotRegular) once open. With noFollow, refuses symlinks at the final
 * component; with uid >= 0, refuses files owned by another user. */
export async function openRegular(p: string, o: { noFollow?: boolean; uid?: number } = {}): Promise<FileHandle> {
  return (await openRegularStat(p, o)).fh;
}

/** The files a walk found; not complete when it did not see everything below
 * its root, so that a file not found may still be there. */
export interface Walked {
  files: string[];
  complete: boolean;
}

/** The regular files below root whose path relative to it match, without
 * following symbolic links; none when there is no root. */
export async function walk(root: string, match: (rel: string) => boolean, signal?: AbortSignal): Promise<Walked> {
  try {
    const res = await walkDir({
      dir: root,
      mode: 'parallel',
      respectGitignore: false,
      includeHidden: true,
      filesOnly: true,
      sort: true,
      maxEntries: 500_000,
      timeoutMs: 60_000,
      signal,
    });
    return { files: res.entries.map((e) => e.rel).filter(match), complete: !res.truncated && !res.unreadable };
  } catch (e) {
    return { files: [], complete: isGone(e) };
  }
}

/** Inline SHA-256 prefix-hash state for `readLines`. */
export interface InlinePrefixHash {
  prior?: PrefixHash;
  digest?: string;
  overflowed: boolean;
}

function emitBufferLines(buf: Buffer, fn: (line: string) => void): void {
  let start = 0;
  const len = buf.length;
  while (start < len) {
    const nl = buf.indexOf(10, start);
    const end = nl >= 0 ? nl : len;
    if (end > start) {
      const line = buf.subarray(start, end).toString('utf8').trim();
      if (line) fn(line);
    }
    if (nl < 0) break;
    start = nl + 1;
  }
}

/** Reads fh's lines from byte from up to size, handing each complete one
 * to fn (with final also a last one without a newline); the offset after
 * the last newline. Stops, failing with the signal's reason, once signal
 * ends. When hash is provided (and !final), feeds the exact bytes in
 * [from, from + ended) into Rust SHA-256 unless a single line exceeds 1 MiB
 * (in which case hash.overflowed is set so the caller falls back to streaming). */
export async function readLines(
  fh: FileHandle,
  from: number,
  size: number,
  final: boolean,
  fn: (line: string) => void,
  signal?: AbortSignal,
  hash?: InlinePrefixHash,
): Promise<number> {
  if (from >= size) {
    if (hash && !final && hash.prior) {
      hash.digest = hash.prior.digestHex() ?? undefined;
    }
    return from;
  }
  const reader = openFileLineReader(
    fh.fd,
    {
      fromOff: from,
      size,
      includeFinal: final,
      maxLineBytes: MAX_LINE,
      batchBytes: 4 << 20,
      hashPrefix: Boolean(hash && !final),
    },
    hash?.prior ?? null,
  );
  let endedOff = from;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const batch = await reader.nextBytes();
      endedOff = batch.endedOff;
      if (batch.data.length > 0) emitBufferLines(batch.data, fn);
      if (batch.done) break;
    }
    if (hash && !final) {
      const digest = reader.finishHashHex();
      if (digest) hash.digest = digest;
      else hash.overflowed = true;
    }
  } finally {
    reader.close();
  }
  return endedOff;
}

/** Reads the lines of the gzip-compressed file fh, all of them (a
 * compressed log is never read on from an offset). */
export async function readGzLines(fh: FileHandle, fn: (line: string) => void, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const reader = openGzLineReader(fh.fd, MAX_LINE);
  try {
    for (;;) {
      signal?.throwIfAborted();
      const batch = await reader.nextBytes();
      if (batch.data.length > 0) emitBufferLines(batch.data, fn);
      if (batch.done) break;
    }
  } finally {
    reader.close();
  }
}

/** Hands fn fh's lines between from and size, the last first, until fn
 * returns true; lines longer than MAX_LINE are skipped, and a line cut at
 * from is handed on as it is there. */
export async function eachLineBackward(
  fh: FileHandle,
  from: number,
  size: number,
  fn: (line: string) => boolean,
  signal?: AbortSignal,
): Promise<void> {
  let pos = size;
  // The end of a line whose start is before pos.
  let carry: Buffer = Buffer.alloc(0);
  let long = false;
  const hand = (b: Buffer): boolean => {
    const s = b.length <= MAX_LINE ? b.toString('utf8').trim() : '';
    return s !== '' && fn(s);
  };
  while (pos > from) {
    signal?.throwIfAborted();
    // Reads grow with a long line, so it is copied a few times only.
    const n = Math.min(Math.max(CHUNK, carry.length), pos - from);
    pos -= n;
    let b = Buffer.alloc(n);
    const { bytesRead } = await fh.read(b, 0, n, pos);
    if (bytesRead < n) return;
    if (long) {
      // Still inside a line too long to read: drop up to its start.
      const i = b.lastIndexOf(10);
      if (i < 0) continue;
      b = b.subarray(0, i + 1);
      long = false;
    } else if (carry.length) b = Buffer.concat([b, carry]);
    for (;;) {
      const i = b.lastIndexOf(10);
      if (i < 0) break;
      if (hand(b.subarray(i + 1))) return;
      b = b.subarray(0, i);
    }
    carry = b;
    if (carry.length > MAX_LINE) {
      carry = Buffer.alloc(0);
      long = true;
    }
  }
  if (!long) hand(carry);
}

/** Hands fn the lines of the log at p that contain marker, the last first,
 * until fn returns true. Only a successful read can supply a cache stamp. */
export async function lastLineWith(
  p: string,
  marker: string,
  fn: (line: string) => boolean,
  signal?: AbortSignal,
): Promise<string | undefined> {
  let fh: FileHandle;
  try {
    fh = await openRegular(p, { noFollow: true });
  } catch {
    return;
  }
  try {
    const { size, stamp } = logStamp(await fh.stat({ bigint: true }));
    await eachLineBackward(fh, 0, size, (line) => line.includes(marker) && fn(line), signal);
    return stamp;
  } catch {
    // unreadable
  } finally {
    await fh.close();
  }
}
