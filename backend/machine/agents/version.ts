// Data-source version verification and cache invalidation policies for
// incremental log readers, mutable metadata files, and external SQLite
// databases (docs/features/29-ai-usage.md, 35-agent-native-view.md).
//
// Heavy cryptographic hashing, multi-anchor prefix verification, mutable-file
// stamping, and lockless SQLite `.db`/`-wal`/`-shm`/`-journal` fingerprinting
// run natively off-thread in Rust `machine-io`.
import { createHash } from 'node:crypto';
import { fstatSync, type BigIntStats } from 'node:fs';
import { type FileHandle } from 'node:fs/promises';
import { NotRegular } from '#shared/host/regular.ts';
import type { NativePrefixHasher, NativePrefixProof } from '#shared/native/index.ts';
import { sqliteFingerprint, withCancelToken } from '#machine/io.ts';
import { requireNativeAddon, rethrowSysError } from '#machine/sys/libc.ts';

/** Files up to this consumed offset (16 MiB) use exact full-prefix SHA-256. */
export const MAX_FULL_PREFIX_BYTES = 16 << 20;
/** Default anchor window size (4 KiB) for sampled verification above MAX_FULL_PREFIX_BYTES. */
export const SAMPLE_WINDOW_BYTES = 4096;
/** Default total anchor count (head + interior + tail) for sampled mode. */
export const SAMPLE_ANCHORS = 16;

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

/** Live prefix SHA-256 state carried across `verifyPrefix` -> `advancePrefix`. */
export type PrefixHash = NativePrefixHasher;

export type PrefixVerification = { readonly ok: true; readonly hash?: PrefixHash } | { readonly ok: false };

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

function fromNativeProof(p: NativePrefixProof | null | undefined): PrefixProof | undefined {
  if (!p) return undefined;
  if (p.mode === 'full') return { mode: 'full', off: p.off, sha256: p.sha256 };
  if (p.mode === 'sampled') {
    return {
      mode: 'sampled',
      off: p.off,
      window: p.window ?? SAMPLE_WINDOW_BYTES,
      anchors: p.anchors ?? SAMPLE_ANCHORS,
      sha256: p.sha256,
      ...(p.identity ? { identity: p.identity } : {}),
      ...(p.ctimeNs ? { ctimeNs: p.ctimeNs } : {}),
    };
  }
  return undefined;
}

function sampledStatOk(st: BigIntStats, off: number, proof: Extract<PrefixProof, { mode: 'sampled' }>): boolean {
  if (!st.isFile()) return false;
  if (proof.identity !== undefined && fileStatProof(st).identity !== proof.identity) return false;
  if (proof.ctimeNs !== undefined && Number(st.size) <= off && String(st.ctimeNs) !== proof.ctimeNs) return false;
  return true;
}

function toNativePrefixOptions(opts: Omit<PrefixOptions, 'signal'>) {
  return {
    maxFullPrefixBytes: opts.maxFullPrefixBytes ?? MAX_FULL_PREFIX_BYTES,
    windowBytes: opts.windowBytes ?? SAMPLE_WINDOW_BYTES,
    anchors: opts.anchors ?? SAMPLE_ANCHORS,
    requireNewline: opts.requireNewline ?? false,
  };
}

/** Verifies that fh[0..off) still matches `proof`. On a `full` match,
 * returns a live native `PrefixHash` positioned at `off` so `advancePrefix`
 * can extend the proof over newly appended bytes without re-reading [0, off). */
export async function verifyPrefix(
  fh: FileHandle,
  off: number,
  proof: PrefixProof | undefined,
  opts: PrefixOptions = {},
): Promise<PrefixVerification> {
  if (!proof || off <= 0 || proof.off !== off) return { ok: false };
  opts.signal?.throwIfAborted();
  if (proof.mode === 'sampled') {
    const st = await fh.stat({ bigint: true });
    if (!sampledStatOk(st, off, proof)) return { ok: false };
  }
  let res;
  try {
    res = await withCancelToken(opts.signal, (token) =>
      requireNativeAddon().ioVerifyFilePrefixFd(fh.fd, off, proof, opts.requireNewline ?? false, false, token),
    );
  } catch (e) {
    if (opts.signal?.aborted) throw opts.signal.reason ?? new DOMException('Aborted', 'AbortError');
    rethrowSysError(e, 'read', '');
  }
  if (!res.ok) return { ok: false };
  const hash = res.takeHasher() ?? undefined;
  return hash ? { ok: true, hash } : { ok: true };
}

/** Computes a PrefixProof for fh[0..off). */
export async function computePrefix(fh: FileHandle, off: number, opts: PrefixOptions = {}): Promise<PrefixProof | undefined> {
  return advancePrefix(fh, 0, off, undefined, opts);
}

/** Extends an optional verified full-prefix hash from `fromOff` to `toOff`,
 * transitioning cleanly to `sampled` mode if `toOff` exceeds `maxFullPrefixBytes`. */
export async function advancePrefix(
  fh: FileHandle,
  fromOff: number,
  toOff: number,
  priorHash: PrefixHash | undefined,
  opts: PrefixOptions = {},
): Promise<PrefixProof | undefined> {
  if (toOff <= 0) return undefined;
  opts.signal?.throwIfAborted();
  let proof;
  try {
    proof = await withCancelToken(opts.signal, (token) =>
      requireNativeAddon().ioAdvanceFilePrefixFd(fh.fd, fromOff, toOff, priorHash ?? null, toNativePrefixOptions(opts), token),
    );
  } catch (e) {
    if (opts.signal?.aborted) throw opts.signal.reason ?? new DOMException('Aborted', 'AbortError');
    rethrowSysError(e, 'read', '');
  }
  const out = fromNativeProof(proof);
  if (!out || out.mode !== 'sampled') return out;
  // Populate stat identity/ctimeNs via `fh.stat` so any injected stat wrapper matches.
  const st = await fh.stat({ bigint: true });
  if (!st.isFile()) return undefined;
  return {
    ...out,
    identity: fileStatProof(st).identity,
    ctimeNs: String(st.ctimeNs),
  };
}

/** Synchronous prefix verification for SafeFileTailer. */
export function verifyPrefixSync(
  fd: number,
  off: number,
  proof: PrefixProof | undefined,
  opts: Omit<PrefixOptions, 'signal'> = {},
): PrefixVerification {
  if (!proof || off <= 0 || proof.off !== off) return { ok: false };
  if (proof.mode === 'sampled') {
    const st = fstatSync(fd, { bigint: true });
    if (!sampledStatOk(st, off, proof)) return { ok: false };
  }
  const res = requireNativeAddon().ioVerifyFilePrefixFdSync(fd, off, proof, opts.requireNewline ?? false, false);
  if (!res.ok) return { ok: false };
  const hash = res.takeHasher() ?? undefined;
  return hash ? { ok: true, hash } : { ok: true };
}

/** Synchronous prefix proof computation/extension for SafeFileTailer. */
export function advancePrefixSync(
  fd: number,
  fromOff: number,
  toOff: number,
  priorHash: PrefixHash | undefined,
  opts: Omit<PrefixOptions, 'signal'> = {},
): PrefixProof | undefined {
  if (toOff <= 0) return undefined;
  const proof = requireNativeAddon().ioAdvanceFilePrefixFdSync(fd, fromOff, toOff, priorHash ?? null, toNativePrefixOptions(opts));
  const out = fromNativeProof(proof);
  if (!out || out.mode !== 'sampled') return out;
  const st = fstatSync(fd, { bigint: true });
  if (!st.isFile()) return undefined;
  return {
    ...out,
    identity: fileStatProof(st).identity,
    ctimeNs: String(st.ctimeNs),
  };
}

export function computePrefixSync(fd: number, off: number, opts: Omit<PrefixOptions, 'signal'> = {}): PrefixProof | undefined {
  return advancePrefixSync(fd, 0, off, undefined, opts);
}

/** Reads a small mutable file (e.g. state.json) up to maxBytes without
 * following symlinks or blocking on FIFOs, returning a content-addressed
 * stamp; '-' when missing or refused. */
export async function mutableFileStamp(p: string, maxBytes: number, uid = -1): Promise<string> {
  try {
    return await requireNativeAddon().ioMutableFileStamp(p, maxBytes, uid);
  } catch {
    return '-';
  }
}

/** Checks whether byte `off - 1` of fh is LF (0x0a). */
export async function isNewlineBoundary(fh: FileHandle, off: number, signal?: AbortSignal): Promise<boolean> {
  if (off <= 0) return true;
  signal?.throwIfAborted();
  const b = Buffer.allocUnsafe(1);
  const { bytesRead } = await fh.read(b, 0, 1, off - 1);
  return bytesRead === 1 && b[0] === 0x0a;
}

// --- SQLite database version stamp ---------------------------------------

/** Result of inspecting a SQLite database and its side files. */
export interface SQLiteStamp {
  wal: boolean;
  stamp: string;
  size: number;
  mtime: number;
}

/** Inspects a SQLite database `p` and its side files (`-wal`, `-shm`, `-journal`)
 * strictly read-only via Rust `machine-io::sqlite_fingerprint` without creating
 * files or taking SQLite locks. Throws `NotRegular` if any existing file is not
 * a regular file owned by `uid`. */
export async function sqliteStamp(p: string, uid = -1): Promise<SQLiteStamp> {
  try {
    return await sqliteFingerprint(p, uid);
  } catch {
    throw new NotRegular();
  }
}

/** Deterministic SHA-256 digest of a structured item for `sqlite-rows` prefix comparison. */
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
