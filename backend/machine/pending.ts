// Temporary files the node writes outside its own directories: uploads
// streamed beside the file they become (uploads.ts, fsops.ts,
// files/machine/save.ts) and removed or renamed into place when the upload
// ends. Each is noted in the host's directory while it exists
// (<host>/pending/<random>.json for non-leased transient uploads;
// <host>/pending/upload-<uploadId>.json for leased resumable uploads).
//
// Housekeeping (at the node's start, then daily) sweeps pending notes:
//   - Transient notes (without leaseUntil): removed as soon as the writer
//     process is gone, preventing orphaned files after crashes.
//   - Leased resumable notes (with leaseUntil): kept across node restarts
//     (even after the 15s idle exit of the writing node) while
//     `now < leaseUntil` and the host's total staged bytes remain within
//     `MAX_STAGED_UPLOAD_BYTES` (32 GiB; overflow evicts oldest `leaseUntil`
//     first). Explicit cancel/abort or expiry deletes both the staged file
//     and its note immediately.
import { randomBytes } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import { posix } from 'node:path';
import { SLUG } from '#shared/lib/brand.ts';
import type { Logger } from '#shared/lib/log.ts';
import { startToken } from './sys/proc.ts';

/** The notes' directory below the host's directory. */
export const PENDING_DIR = 'pending';
/** The name of an upload's temporary file starts so. */
export const UPLOAD_TEMP_PREFIX = `.${SLUG}-upload-`;
/** Valid uploadId format (URL-safe, no path separators). */
export const UPLOAD_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
/** Prefix for leased upload note filenames inside `<host>/pending/`. */
export const LEASE_NOTE_PREFIX = 'upload-';
/** Default resumable upload lease TTL (24 hours). */
export const DEFAULT_UPLOAD_LEASE_MS = 24 * 60 * 60_000;
/** Per-host cap on total staged resumable upload bytes (32 GiB). */
export const MAX_STAGED_UPLOAD_BYTES = 32 * 2 ** 30;
/** A note that cannot be read goes after this long. */
const BAD_NOTE_MS = 24 * 60 * 60_000;
/** The most notes one sweep reads. */
const MAX_NOTES = 4096;

export type UploadConflictMode = 'overwrite' | 'rename' | 'skip' | 'fail';

export interface PendingNote {
  path: string;
  pid: number;
  start: string | null;
  uploadId?: string;
  leaseUntil?: number;
  stagedBytes?: number;
  sourceFingerprint?: string;
  targetPath?: string;
  totalBytes?: number;
  mode?: UploadConflictMode;
  mtimeMs?: number;
}

export interface SweepPendingOptions {
  /** Override per-host staged resumable upload byte cap (default MAX_STAGED_UPLOAD_BYTES). */
  maxStagedBytes?: number;
  /** Upload IDs currently being streamed by this node (never evicted mid-write). */
  activeUploadIds?: ReadonlySet<string>;
}

/** Deterministic note path for a leased resumable upload. */
export function leaseNotePath(host: string, uploadId: string): string {
  if (!UPLOAD_ID_RE.test(uploadId)) throw new Error(`invalid uploadId ${JSON.stringify(uploadId)}`);
  return posix.join(host, PENDING_DIR, `${LEASE_NOTE_PREFIX}${uploadId}.json`);
}

/** Atomically writes or updates a leased upload's note under `<host>/pending/`. */
export async function writeLeaseNote(host: string, note: PendingNote & { uploadId: string; leaseUntil: number }): Promise<string> {
  const dir = posix.join(host, PENDING_DIR);
  const dest = leaseNotePath(host, note.uploadId);
  const tmp = posix.join(dir, `.note-${randomBytes(6).toString('hex')}.tmp`);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  try {
    await fsp.writeFile(tmp, JSON.stringify(note), { mode: 0o600, flag: 'wx' });
    await fsp.rename(tmp, dest);
  } finally {
    await fsp.rm(tmp, { force: true }).catch(() => {});
  }
  return dest;
}

/** Parses and validates a pending note JSON string; null if corrupt or incomplete. */
function parsePendingNote(raw: string): PendingNote | null {
  try {
    const v = JSON.parse(raw) as Partial<PendingNote>;
    if (typeof v.path !== 'string' || typeof v.pid !== 'number' || (typeof v.start !== 'string' && v.start !== null)) {
      return null;
    }
    const note: PendingNote = { path: v.path, pid: v.pid, start: v.start };
    if (typeof v.uploadId === 'string' && UPLOAD_ID_RE.test(v.uploadId)) note.uploadId = v.uploadId;
    if (typeof v.leaseUntil === 'number' && Number.isFinite(v.leaseUntil)) note.leaseUntil = v.leaseUntil;
    if (typeof v.stagedBytes === 'number' && Number.isFinite(v.stagedBytes) && v.stagedBytes >= 0) note.stagedBytes = v.stagedBytes;
    if (typeof v.sourceFingerprint === 'string') note.sourceFingerprint = v.sourceFingerprint;
    if (typeof v.targetPath === 'string') note.targetPath = v.targetPath;
    if (typeof v.totalBytes === 'number' && Number.isFinite(v.totalBytes) && v.totalBytes >= 0) note.totalBytes = v.totalBytes;
    if (v.mode === 'overwrite' || v.mode === 'rename' || v.mode === 'skip' || v.mode === 'fail') note.mode = v.mode;
    if (typeof v.mtimeMs === 'number' && Number.isFinite(v.mtimeMs)) note.mtimeMs = v.mtimeMs;
    return note;
  } catch {
    return null;
  }
}

/** Reads a leased upload's note by uploadId; null when absent or invalid. */
export async function readLeaseNote(host: string, uploadId: string): Promise<PendingNote | null> {
  if (!host || !UPLOAD_ID_RE.test(uploadId)) return null;
  const file = leaseNotePath(host, uploadId);
  try {
    const st = await fsp.lstat(file);
    if (!st.isFile()) return null;
    const note = parsePendingNote(await fsp.readFile(file, 'utf8'));
    if (!note || note.uploadId !== uploadId || typeof note.leaseUntil !== 'number') return null;
    return note;
  } catch {
    return null;
  }
}

/** Removes a leased upload's note file. */
export async function removeLeaseNote(host: string, uploadId: string): Promise<void> {
  if (!host || !UPLOAD_ID_RE.test(uploadId)) return;
  await fsp.rm(leaseNotePath(host, uploadId), { force: true }).catch(() => {});
}

/** Notes path, a transient temporary file this process just created, in the
 * host directory host's notes; the function returned removes the note once
 * the file is gone or renamed into place. Without host, or when the note
 * cannot be written, nothing is noted: the upload goes on. */
export async function notePending(host: string | undefined, path: string): Promise<() => Promise<void>> {
  const none = async () => {};
  if (!host) return none;
  const dir = posix.join(host, PENDING_DIR);
  const file = posix.join(dir, `${randomBytes(8).toString('hex')}.json`);
  try {
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    const note: PendingNote = { path, pid: process.pid, start: startToken(process.pid) };
    await fsp.writeFile(file, JSON.stringify(note), { mode: 0o600, flag: 'wx' });
  } catch {
    return none;
  }
  return () => fsp.rm(file, { force: true }).catch(() => {});
}

/** Whether path is a regular upload temporary file owned by this user. */
export async function isOwnedUploadTemp(path: string, uid = process.getuid?.() ?? -1): Promise<{ ok: boolean; size: number }> {
  if (!posix.isAbsolute(path) || !posix.basename(path).startsWith(UPLOAD_TEMP_PREFIX)) {
    return { ok: false, size: 0 };
  }
  const fi = await fsp.lstat(path).catch(() => null);
  if (!fi || !fi.isFile() || (uid >= 0 && fi.uid !== uid)) return { ok: false, size: 0 };
  return { ok: true, size: fi.size };
}

/** Whether the process a note names may still run: the same number,
 * started when the note says (a note that could not say: any process of
 * that number, and the file stays). */
function running(n: PendingNote): boolean {
  if (!(n.pid > 0)) return false;
  if (n.start !== null) return startToken(n.pid) === n.start;
  try {
    process.kill(n.pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Removes transient temporary files whose writers are gone, expired leased
 * resumable uploads, and (when total staged leased bytes exceed the host cap)
 * the oldest leased uploads by leaseUntil. Valid leased uploads survive
 * writer PID exit (e.g. after the 15s idle exit of veldr node). */
export async function sweepPending(host: string, logger: Logger, now = Date.now(), opts: SweepPendingOptions = {}): Promise<void> {
  const dir = posix.join(host, PENDING_DIR);
  let names: string[];
  try {
    names = (await fsp.readdir(dir)).slice(0, MAX_NOTES);
  } catch {
    return;
  }
  const uid = process.getuid?.() ?? -1;
  const maxStagedBytes = opts.maxStagedBytes ?? MAX_STAGED_UPLOAD_BYTES;
  const active = opts.activeUploadIds;

  const removeTemp = async (path: string, reason: string) => {
    const check = await isOwnedUploadTemp(path, uid);
    if (check.ok) {
      await fsp.rm(path, { force: true });
      logger(`removed ${path}, ${reason}`);
    }
  };

  interface LiveLease {
    file: string;
    note: PendingNote;
    leaseUntil: number;
    bytes: number;
    isActive: boolean;
  }
  const leased: LiveLease[] = [];

  for (const name of names) {
    const file = posix.join(dir, name);
    try {
      const st = await fsp.lstat(file);
      if (!st.isFile()) continue;
      // Orphaned atomic-write temp note files.
      if (name.startsWith('.note-')) {
        if (now - st.mtimeMs > BAD_NOTE_MS) await fsp.rm(file, { force: true });
        continue;
      }
      const n = parsePendingNote(await fsp.readFile(file, 'utf8'));
      if (!n) {
        if (now - st.mtimeMs > BAD_NOTE_MS) await fsp.rm(file, { force: true });
        continue;
      }
      if (typeof n.leaseUntil === 'number') {
        const isActive = Boolean(n.uploadId && active?.has(n.uploadId));
        if (!isActive && now >= n.leaseUntil) {
          await removeTemp(n.path, 'an expired resumable upload temporary file');
          await fsp.rm(file, { force: true });
          continue;
        }
        const check = await isOwnedUploadTemp(n.path, uid);
        if (!check.ok) {
          // Staged file is already gone (or no longer ours): drop the stale note.
          if (!isActive) await fsp.rm(file, { force: true });
          continue;
        }
        leased.push({
          file,
          note: n,
          leaseUntil: n.leaseUntil,
          bytes: check.size || n.stagedBytes || 0,
          isActive,
        });
        continue;
      }
      // Non-leased transient upload: keep while writer runs, delete once gone.
      if (running(n)) continue;
      await removeTemp(n.path, "an upload's temporary file a process that ended left");
      await fsp.rm(file, { force: true });
    } catch (e) {
      logger(`pending ${name}: ${(e as Error).message}`);
    }
  }

  // Enforce bounded per-host staged byte quota via oldest leaseUntil LRU eviction.
  let totalBytes = leased.reduce((sum, item) => sum + item.bytes, 0);
  if (totalBytes > maxStagedBytes) {
    leased.sort((a, b) => a.leaseUntil - b.leaseUntil);
    for (const item of leased) {
      if (totalBytes <= maxStagedBytes) break;
      if (item.isActive) continue;
      try {
        await removeTemp(item.note.path, 'evicted resumable upload over staged quota');
        await fsp.rm(item.file, { force: true });
        totalBytes -= item.bytes;
      } catch (e) {
        logger(`pending quota evict ${item.note.uploadId ?? item.file}: ${(e as Error).message}`);
      }
    }
  }
}
