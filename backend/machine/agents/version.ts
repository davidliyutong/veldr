// Data-source version verification and cache invalidation policies for
// incremental log readers, mutable metadata files, and external SQLite
// databases (docs/features/29-ai-usage.md, 35-agent-native-view.md).
//
// Each data source selects an explicit validation policy based on how its
// producer mutates files on disk:
//   - append-log: JSONL transcripts and wire logs. Verifies an exact SHA-256
//     over [0, off) up to MAX_FULL_PREFIX_BYTES (16 MiB), catching any 1-byte
//     in-place edit anywhere before `off`. Above that ceiling, verifies a
//     multi-anchor digest (head + evenly distributed interior windows + tail
//     boundary) so multi-hundred-MiB logs stay O(1) while detecting rewrites
//     and compactions across the file.
//   - mutable-file: Small JSON state/record files and compressed archives.
//     Full-content SHA-256 over the read region; never resumed incrementally.
//   - sqlite-db: External SQLite databases (+ -wal, -shm, -journal). Combines
//     stat identity/times with read-only header/WAL/SHM/journal inspection
//     (file change counter, schema cookie, WAL salt + active frame cumulative
//     checksum, SHM WalIndexHdr) without creating files or acquiring locks.
//   - sqlite-rows: Ordered row snapshots (e.g. OpenCode messages + parts),
//     fingerprinted per row so pure appends resume while in-place updates to
//     earlier rows invalidate the cursor.
import { createHash, type Hash } from 'node:crypto';
import { fstatSync, readSync, type BigIntStats } from 'node:fs';
import { type FileHandle } from 'node:fs/promises';
import { NotRegular, openRegular } from '#shared/host/regular.ts';

/** Files up to this consumed offset (16 MiB) use exact full-prefix SHA-256. */
export const MAX_FULL_PREFIX_BYTES = 16 << 20;
/** Default anchor window size (4 KiB) for sampled verification above MAX_FULL_PREFIX_BYTES. */
export const SAMPLE_WINDOW_BYTES = 4096;
/** Default total anchor count (head + interior + tail) for sampled mode. */
export const SAMPLE_ANCHORS = 16;
/** Chunk size for streaming prefix verification (1 MiB). */
const HASH_CHUNK_BYTES = 1 << 20;

/** SQLite binary header inspection sizes. */
const SQLITE_HEADER_BYTES = 100;
const WAL_HEADER_BYTES = 32;
const WAL_FRAME_HEADER_BYTES = 24;
const SHM_HEADER_BYTES = 96;
const JOURNAL_HEADER_BYTES = 28;
const WAL_MAGIC_LE = 0x377f0682;
const WAL_MAGIC_BE = 0x377f0683;

/** Explicit validation policy per data source. */
export type ValidationPolicy =
  | { readonly kind: 'append-log'; readonly maxFullPrefixBytes?: number; readonly requireNewline?: boolean }
  | { readonly kind: 'mutable-file'; readonly maxBytes?: number }
  | { readonly kind: 'sqlite-db' }
  | { readonly kind: 'sqlite-rows' };

/** Stat-level identity and modification observation of a regular file. */
export interface FileStatProof {
  /** Inode identity that survives appends and changes on atomic replacement. */
  identity: string;
  /** Full stat observation: identity + size + mtimeNs + ctimeNs. */
  stamp: string;
  size: number;
  mtime: number;
}

/** Computes a regular file's identity and full nanosecond stat stamp. */
export function fileStatProof(st: BigIntStats): FileStatProof {
  if (!st.isFile()) throw new NotRegular();
  const identity = `${st.dev}:${st.ino}:${st.birthtimeNs}`;
  const stamp = `${identity}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  return { identity, stamp, size: Number(st.size), mtime: Number(st.mtimeNs) };
}

/** Cryptographic proof of the already-consumed prefix [0, off) of an append-mostly log. */
export type PrefixProof =
  | { readonly mode: 'full'; readonly off: number; readonly sha256: string }
  | {
      readonly mode: 'sampled';
      readonly off: number;
      readonly window: number;
      readonly anchors: number;
      readonly sha256: string;
      /** File identity (`dev:ino:birthtimeNs`) recorded when this sampled proof was computed. */
      readonly identity?: string;
      /** Nanosecond ctime recorded when this sampled proof was computed. */
      readonly ctimeNs?: string;
    };

export type PrefixVerification = { readonly ok: true; readonly hash?: Hash } | { readonly ok: false };

export interface PrefixOptions {
  /** Threshold below which full-prefix SHA-256 is used (default MAX_FULL_PREFIX_BYTES). */
  maxFullPrefixBytes?: number;
  /** Anchor window size in sampled mode (default SAMPLE_WINDOW_BYTES). */
  windowBytes?: number;
  /** Number of anchor windows in sampled mode (default SAMPLE_ANCHORS). */
  anchors?: number;
  /** When true, requires byte `off - 1` to be LF (0x0a). */
  requireNewline?: boolean;
  /** Cancellation signal for async reads. */
  signal?: AbortSignal;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

/** Validates a serialized PrefixProof (e.g. from the SQLite usage cache). */
export function parsePrefixProof(v: unknown): PrefixProof | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  if (typeof o.off !== 'number' || !Number.isSafeInteger(o.off) || o.off <= 0) return undefined;
  if (typeof o.sha256 !== 'string' || !SHA256_HEX.test(o.sha256)) return undefined;
  if (o.mode === 'full') return { mode: 'full', off: o.off, sha256: o.sha256 };
  if (o.mode === 'sampled') {
    if (typeof o.window !== 'number' || !Number.isSafeInteger(o.window) || o.window <= 0 || o.window > 65536) return undefined;
    if (typeof o.anchors !== 'number' || !Number.isSafeInteger(o.anchors) || o.anchors < 2 || o.anchors > 64) return undefined;
    if (o.identity !== undefined && (typeof o.identity !== 'string' || o.identity === '')) return undefined;
    if (o.ctimeNs !== undefined && (typeof o.ctimeNs !== 'string' || !/^\d+$/.test(o.ctimeNs))) return undefined;
    return {
      mode: 'sampled',
      off: o.off,
      window: o.window,
      anchors: o.anchors,
      sha256: o.sha256,
      ...(o.identity ? { identity: o.identity } : {}),
      ...(o.ctimeNs ? { ctimeNs: o.ctimeNs } : {}),
    };
  }
  return undefined;
}

/** Deterministic, strictly increasing byte offsets covering [0, off) with
 * head (0), evenly spaced interior anchors, and tail (off - window). */
export function sampleOffsets(off: number, window: number, anchors: number): number[] {
  if (off <= 0) return [];
  const win = Math.min(off, window);
  const last = off - win;
  if (last === 0 || anchors <= 1) return [0];
  const count = Math.max(2, anchors);
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    const pos = i === count - 1 ? last : Math.floor((last * i) / (count - 1));
    if (out.length === 0 || pos > out[out.length - 1]!) out.push(pos);
  }
  return out;
}

async function readExact(fh: FileHandle, buf: Buffer, pos: number, signal?: AbortSignal): Promise<boolean> {
  let got = 0;
  while (got < buf.length) {
    signal?.throwIfAborted();
    const { bytesRead } = await fh.read(buf, got, buf.length - got, pos + got);
    if (bytesRead === 0) return false;
    got += bytesRead;
  }
  return true;
}

function readExactSync(fd: number, buf: Buffer, pos: number): boolean {
  let got = 0;
  while (got < buf.length) {
    const n = readSync(fd, buf, got, buf.length - got, pos + got);
    if (n === 0) return false;
    got += n;
  }
  return true;
}

/** Streams [from, to) from fh into hash; returns the last byte read (-1 when empty or short). */
async function hashRange(fh: FileHandle, from: number, to: number, hash: Hash, signal?: AbortSignal): Promise<number> {
  if (to <= from) return -1;
  const buf = Buffer.allocUnsafe(Math.min(HASH_CHUNK_BYTES, to - from));
  let pos = from;
  let lastByte = -1;
  while (pos < to) {
    signal?.throwIfAborted();
    const want = Math.min(buf.length, to - pos);
    const { bytesRead } = await fh.read(buf, 0, want, pos);
    if (bytesRead === 0) return -1;
    const slice = buf.subarray(0, bytesRead);
    hash.update(slice);
    lastByte = slice[bytesRead - 1]!;
    pos += bytesRead;
  }
  return lastByte;
}

function hashRangeSync(fd: number, from: number, to: number, hash: Hash): number {
  if (to <= from) return -1;
  const buf = Buffer.allocUnsafe(Math.min(HASH_CHUNK_BYTES, to - from));
  let pos = from;
  let lastByte = -1;
  while (pos < to) {
    const want = Math.min(buf.length, to - pos);
    const n = readSync(fd, buf, 0, want, pos);
    if (n === 0) return -1;
    const slice = buf.subarray(0, n);
    hash.update(slice);
    lastByte = slice[n - 1]!;
    pos += n;
  }
  return lastByte;
}

async function computeSampledHash(
  fh: FileHandle,
  off: number,
  window: number,
  anchors: number,
  requireNewline: boolean,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const offsets = sampleOffsets(off, window, anchors);
  if (offsets.length === 0) return undefined;
  const win = Math.min(off, window);
  const buf = Buffer.allocUnsafe(win);
  const h = createHash('sha256');
  h.update(`s:${off}:${win}:${anchors}\0`);
  for (let i = 0; i < offsets.length; i++) {
    const pos = offsets[i]!;
    if (!(await readExact(fh, buf, pos, signal))) return undefined;
    if (requireNewline && i === offsets.length - 1 && buf[win - 1] !== 0x0a) return undefined;
    h.update(`${pos}:`);
    h.update(buf);
  }
  return h.digest('hex');
}

function computeSampledHashSync(fd: number, off: number, window: number, anchors: number, requireNewline: boolean): string | undefined {
  const offsets = sampleOffsets(off, window, anchors);
  if (offsets.length === 0) return undefined;
  const win = Math.min(off, window);
  const buf = Buffer.allocUnsafe(win);
  const h = createHash('sha256');
  h.update(`s:${off}:${win}:${anchors}\0`);
  for (let i = 0; i < offsets.length; i++) {
    const pos = offsets[i]!;
    if (!readExactSync(fd, buf, pos)) return undefined;
    if (requireNewline && i === offsets.length - 1 && buf[win - 1] !== 0x0a) return undefined;
    h.update(`${pos}:`);
    h.update(buf);
  }
  return h.digest('hex');
}

function sampledStatOk(st: BigIntStats, off: number, proof: Extract<PrefixProof, { mode: 'sampled' }>): boolean {
  if (!st.isFile()) return false;
  if (proof.identity !== undefined && fileStatProof(st).identity !== proof.identity) return false;
  // A non-growing file whose ctime changed was modified in place (or had metadata
  // rewritten); sampled anchor windows alone cannot rule out edits between anchors.
  if (proof.ctimeNs !== undefined && Number(st.size) <= off && String(st.ctimeNs) !== proof.ctimeNs) return false;
  return true;
}

/** Verifies that fh[0..off) still matches `proof`. On a `full` match,
 * returns a live `Hash` positioned at `off` so `advancePrefix` can extend
 * the proof over newly appended bytes without re-reading [0, off). */
export async function verifyPrefix(
  fh: FileHandle,
  off: number,
  proof: PrefixProof | undefined,
  opts: PrefixOptions = {},
): Promise<PrefixVerification> {
  if (!proof || off <= 0 || proof.off !== off) return { ok: false };
  const requireNewline = opts.requireNewline ?? false;
  if (proof.mode === 'full') {
    const h = createHash('sha256');
    const lastByte = await hashRange(fh, 0, off, h, opts.signal);
    if (lastByte < 0) return { ok: false };
    if (requireNewline && lastByte !== 0x0a) return { ok: false };
    const digest = h.copy().digest('hex');
    if (digest !== proof.sha256) return { ok: false };
    return { ok: true, hash: h };
  }
  const st = await fh.stat({ bigint: true });
  if (!sampledStatOk(st, off, proof)) return { ok: false };
  const digest = await computeSampledHash(fh, off, proof.window, proof.anchors, requireNewline, opts.signal);
  return digest === proof.sha256 ? { ok: true } : { ok: false };
}

/** Computes a PrefixProof for fh[0..off). */
export async function computePrefix(fh: FileHandle, off: number, opts: PrefixOptions = {}): Promise<PrefixProof | undefined> {
  return advancePrefix(fh, 0, off, undefined, opts);
}

/** Extends an optional verified full-prefix Hash from `fromOff` to `toOff`,
 * transitioning cleanly to `sampled` mode if `toOff` exceeds `maxFullPrefixBytes`. */
export async function advancePrefix(
  fh: FileHandle,
  fromOff: number,
  toOff: number,
  priorHash: Hash | undefined,
  opts: PrefixOptions = {},
): Promise<PrefixProof | undefined> {
  if (toOff <= 0) return undefined;
  const maxFull = opts.maxFullPrefixBytes ?? MAX_FULL_PREFIX_BYTES;
  const requireNewline = opts.requireNewline ?? false;
  if (toOff <= maxFull) {
    const h = priorHash ?? createHash('sha256');
    const start = priorHash ? fromOff : 0;
    if (toOff > start) {
      const lastByte = await hashRange(fh, start, toOff, h, opts.signal);
      if (lastByte < 0) return undefined;
      if (requireNewline && lastByte !== 0x0a) return undefined;
    } else if (requireNewline) {
      const b = Buffer.allocUnsafe(1);
      if (!(await readExact(fh, b, toOff - 1, opts.signal)) || b[0] !== 0x0a) return undefined;
    }
    return { mode: 'full', off: toOff, sha256: h.digest('hex') };
  }
  const st = await fh.stat({ bigint: true });
  if (!st.isFile()) return undefined;
  const identity = fileStatProof(st).identity;
  const ctimeNs = String(st.ctimeNs);
  const window = opts.windowBytes ?? SAMPLE_WINDOW_BYTES;
  const anchors = opts.anchors ?? SAMPLE_ANCHORS;
  const sha256 = await computeSampledHash(fh, toOff, window, anchors, requireNewline, opts.signal);
  return sha256 ? { mode: 'sampled', off: toOff, window, anchors, sha256, identity, ctimeNs } : undefined;
}

/** Synchronous prefix verification for SafeFileTailer. */
export function verifyPrefixSync(
  fd: number,
  off: number,
  proof: PrefixProof | undefined,
  opts: Omit<PrefixOptions, 'signal'> = {},
): PrefixVerification {
  if (!proof || off <= 0 || proof.off !== off) return { ok: false };
  const requireNewline = opts.requireNewline ?? false;
  if (proof.mode === 'full') {
    const h = createHash('sha256');
    const lastByte = hashRangeSync(fd, 0, off, h);
    if (lastByte < 0) return { ok: false };
    if (requireNewline && lastByte !== 0x0a) return { ok: false };
    const digest = h.copy().digest('hex');
    if (digest !== proof.sha256) return { ok: false };
    return { ok: true, hash: h };
  }
  const st = fstatSync(fd, { bigint: true });
  if (!sampledStatOk(st, off, proof)) return { ok: false };
  const digest = computeSampledHashSync(fd, off, proof.window, proof.anchors, requireNewline);
  return digest === proof.sha256 ? { ok: true } : { ok: false };
}

/** Synchronous prefix proof computation/extension for SafeFileTailer. */
export function advancePrefixSync(
  fd: number,
  fromOff: number,
  toOff: number,
  priorHash: Hash | undefined,
  opts: Omit<PrefixOptions, 'signal'> = {},
): PrefixProof | undefined {
  if (toOff <= 0) return undefined;
  const maxFull = opts.maxFullPrefixBytes ?? MAX_FULL_PREFIX_BYTES;
  const requireNewline = opts.requireNewline ?? false;
  if (toOff <= maxFull) {
    const h = priorHash ?? createHash('sha256');
    const start = priorHash ? fromOff : 0;
    if (toOff > start) {
      const lastByte = hashRangeSync(fd, start, toOff, h);
      if (lastByte < 0) return undefined;
      if (requireNewline && lastByte !== 0x0a) return undefined;
    } else if (requireNewline) {
      const b = Buffer.allocUnsafe(1);
      if (!readExactSync(fd, b, toOff - 1) || b[0] !== 0x0a) return undefined;
    }
    return { mode: 'full', off: toOff, sha256: h.digest('hex') };
  }
  const st = fstatSync(fd, { bigint: true });
  if (!st.isFile()) return undefined;
  const identity = fileStatProof(st).identity;
  const ctimeNs = String(st.ctimeNs);
  const window = opts.windowBytes ?? SAMPLE_WINDOW_BYTES;
  const anchors = opts.anchors ?? SAMPLE_ANCHORS;
  const sha256 = computeSampledHashSync(fd, toOff, window, anchors, requireNewline);
  return sha256 ? { mode: 'sampled', off: toOff, window, anchors, sha256, identity, ctimeNs } : undefined;
}

export function computePrefixSync(fd: number, off: number, opts: Omit<PrefixOptions, 'signal'> = {}): PrefixProof | undefined {
  return advancePrefixSync(fd, 0, off, undefined, opts);
}

/** Reads a small mutable file (e.g. state.json) up to maxBytes without
 * following symlinks or blocking on FIFOs, returning a content-addressed
 * stamp; '-' when missing or refused. */
export async function mutableFileStamp(p: string, maxBytes: number, uid = -1): Promise<string> {
  let fh: FileHandle | undefined;
  try {
    ({ fh } = await openRegular(p, { noFollow: true, uid }));
    const st = await fh.stat({ bigint: true });
    const size = Number(st.size);
    const toRead = Math.min(size, maxBytes);
    const buf = Buffer.allocUnsafe(toRead);
    let got = 0;
    while (got < toRead) {
      const { bytesRead } = await fh.read(buf, got, toRead - got, got);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    const digest = createHash('sha256').update(buf.subarray(0, got)).digest('hex').slice(0, 32);
    return `${size}:${digest}`;
  } catch {
    return '-';
  } finally {
    await fh?.close().catch(() => {});
  }
}

/** Checks whether byte `off - 1` of fh is LF (0x0a). */
export async function isNewlineBoundary(fh: FileHandle, off: number, signal?: AbortSignal): Promise<boolean> {
  if (off <= 0) return true;
  const b = Buffer.allocUnsafe(1);
  return (await readExact(fh, b, off - 1, signal)) && b[0] === 0x0a;
}

// --- SQLite database version stamp ---------------------------------------

const SQLITE_SIDE_FILES = ['-wal', '-shm', '-journal'] as const;

/** Result of inspecting a SQLite database and its side files. */
export interface SQLiteStamp {
  wal: boolean;
  stamp: string;
  size: number;
  mtime: number;
}

/** Reads up to `n` bytes at `pos` from fh, returning the exact slice read. */
async function readAtMost(fh: FileHandle, pos: number, n: number): Promise<Buffer> {
  if (n <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(n);
  let got = 0;
  while (got < n) {
    const { bytesRead } = await fh.read(buf, got, n - got, pos + got);
    if (bytesRead === 0) break;
    got += bytesRead;
  }
  return buf.subarray(0, got);
}

/** Fingerprints a SQLite -wal file: its 32-byte header (checkpoint seq, salts,
 * header checksum), the highest active frame matching the WAL header's salts
 * (located in O(log frames) 24-byte reads, whose header carries the cumulative
 * checksum over all active frames), and the physical tail frame header. */
async function fingerprintWal(fh: FileHandle, size: number): Promise<string> {
  if (size <= 0) return '0';
  const hdr = await readAtMost(fh, 0, Math.min(size, WAL_HEADER_BYTES));
  const h = createHash('sha256').update(hdr);
  if (hdr.length < WAL_HEADER_BYTES) return h.digest('hex').slice(0, 32);

  const magic = hdr.readUInt32BE(0);
  const pageSize = hdr.readUInt32BE(8);
  const validPage = pageSize >= 512 && pageSize <= 65536 && (pageSize & (pageSize - 1)) === 0;
  if ((magic !== WAL_MAGIC_LE && magic !== WAL_MAGIC_BE) || !validPage) {
    // Non-standard or partially written WAL: include tail bytes as fallback.
    const tailLen = Math.min(size, WAL_FRAME_HEADER_BYTES);
    h.update(await readAtMost(fh, size - tailLen, tailLen));
    return h.digest('hex').slice(0, 32);
  }

  const frameSize = WAL_FRAME_HEADER_BYTES + pageSize;
  const totalFrames = Math.floor((size - WAL_HEADER_BYTES) / frameSize);
  if (totalFrames <= 0) return h.digest('hex').slice(0, 32);

  const salt = hdr.subarray(16, 24);
  const readFrameHdr = (index1: number) => readAtMost(fh, WAL_HEADER_BYTES + (index1 - 1) * frameSize, WAL_FRAME_HEADER_BYTES);
  const matchesSalt = (fhdr: Buffer) => fhdr.length === WAL_FRAME_HEADER_BYTES && fhdr.subarray(8, 16).equals(salt);

  // Binary search the highest valid frame (1..totalFrames) matching the current
  // WAL salt pair. On WAL restart without truncation, active frames form a
  // prefix 1..k with the new salt while frames k+1..totalFrames hold old salts.
  let lo = 1;
  let hi = totalFrames;
  let activeIdx = 0;
  let activeHdr: Buffer | undefined;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const fhdr = await readFrameHdr(mid);
    if (matchesSalt(fhdr)) {
      activeIdx = mid;
      activeHdr = fhdr;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  h.update(`:${activeIdx}:`);
  if (activeHdr) h.update(activeHdr);
  // Also include the physical last frame header when different from activeIdx.
  if (totalFrames !== activeIdx) {
    h.update(':last:');
    h.update(await readFrameHdr(totalFrames));
  }
  return h.digest('hex').slice(0, 32);
}

/** Inspects a SQLite database `p` and its side files (`-wal`, `-shm`, `-journal`)
 * strictly read-only without creating files or taking SQLite locks.
 * Every existing file must be a regular file owned by `uid` (no links/FIFOs),
 * else throws `NotRegular`.
 *
 * The returned `stamp` combines:
 *   - stat identity + size + mtimeNs + ctimeNs of .db, -wal, -shm, -journal
 *   - .db first 100 bytes (file change counter, page count, schema cookie)
 *   - -wal 32-byte header + active frame header (cumulative checksum) + last frame
 *   - -shm first 96 bytes (both WalIndexHdr copies: iChange, mxFrame, aFrameCksum)
 *   - -journal first 28 bytes (page count + nonce)
 */
export async function sqliteStamp(p: string, uid = -1): Promise<SQLiteStamp> {
  const parts: string[] = [];
  let wal = false;
  let size = 0;
  let mtime = 0;

  for (const suffix of ['', ...SQLITE_SIDE_FILES]) {
    const filePath = p + suffix;
    let fh: FileHandle;
    try {
      ({ fh } = await openRegular(filePath, { noFollow: true, uid }));
    } catch (err) {
      if (suffix !== '' && (err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        parts.push('-');
        continue;
      }
      throw new NotRegular();
    }
    try {
      const fproof = fileStatProof(await fh.stat({ bigint: true }));
      let contentSig = '';
      if (suffix === '') {
        const hdr = await readAtMost(fh, 0, Math.min(fproof.size, SQLITE_HEADER_BYTES));
        contentSig = createHash('sha256').update(hdr).digest('hex').slice(0, 32);
        size += fproof.size;
        mtime = Math.max(mtime, fproof.mtime);
      } else if (suffix === '-wal') {
        wal = true;
        contentSig = await fingerprintWal(fh, fproof.size);
        size += fproof.size;
        mtime = Math.max(mtime, fproof.mtime);
      } else if (suffix === '-shm') {
        const shm = await readAtMost(fh, 0, Math.min(fproof.size, SHM_HEADER_BYTES));
        contentSig = createHash('sha256').update(shm).digest('hex').slice(0, 32);
      } else if (suffix === '-journal') {
        const jrn = await readAtMost(fh, 0, Math.min(fproof.size, JOURNAL_HEADER_BYTES));
        contentSig = createHash('sha256').update(jrn).digest('hex').slice(0, 32);
      }
      parts.push(`${fproof.stamp}#${contentSig}`);
    } finally {
      await fh.close().catch(() => {});
    }
  }

  return { wal, stamp: parts.join('|'), size, mtime };
}

/** Deterministic SHA-256 digest of a structured item (e.g. an OpenCode message
 * and its ordered parts) for `sqlite-rows` prefix comparison. */
export function hashRowSnapshot(parts: readonly string[]): string {
  const h = createHash('sha256');
  for (const part of parts) {
    h.update(String(Buffer.byteLength(part)));
    h.update(':');
    h.update(part);
    h.update('\0');
  }
  return h.digest('hex').slice(0, 32);
}
