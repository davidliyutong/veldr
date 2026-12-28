// @state upload-leases | Host and upload ID or transient note | lease expiry, writer exit or file replacement | match the note to the staged inode before resuming | remove only verified files when inactive | Pending directory and staging files
// Transient uploads belong to their writer. Resumable ones also survive
// writer exit until their lease expires or the host exceeds its quota.
// A note records the open file's identity: an old name alone gives us
// no authority to append, rename or delete, including after an upgrade.
import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, mkdirSync, openSync, renameSync, type BigIntStats } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { posix } from 'node:path';
import { z } from 'zod';
import { SLUG } from '#shared/lib/brand.ts';
import type { Logger } from '#shared/lib/log.ts';
import { fileIdentity, isOwnPath, removeOwn } from './sys/file-identity.ts';
import { startToken } from './sys/proc.ts';
import { tryLock } from './sys/fs.ts';

/** The notes' directory below the host's directory. */
export const PENDING_DIR = 'pending';
export const STAGING_DIR = 'staging';
/** Private fallback uploads interrupted by process death. */
export const STAGING_RETENTION_MS = 7 * 24 * 60 * 60_000;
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

// The two wire shapes must remain disjoint: ignoring even one malformed
// lease field could make a resumable upload look like a dead writer's file.
const transient = z.strictObject({
  path: z.string().min(1),
  fileId: z.string().min(1),
  private: z.literal(true).optional(),
  pid: z.int().positive(),
  start: z.string().nullable(),
});
const lease = transient.extend({
  uploadId: z.string().regex(UPLOAD_ID_RE),
  leaseUntil: z.int().nonnegative(),
  stagedBytes: z.int().nonnegative(),
  commit: z.strictObject({ state: z.enum(['pending', 'committed']), path: z.string().min(1) }).optional(),
  targetPath: z.string().min(1),
  mode: z.enum(['overwrite', 'rename', 'skip', 'fail']),
  totalBytes: z.int().nonnegative().optional(),
  sourceFingerprint: z.string().optional(),
  mtimeMs: z.number().optional(),
});
type TransientNote = z.infer<typeof transient>;
export type LeaseNote = z.infer<typeof lease>;
type PendingNote = TransientNote | LeaseNote;
const isLease = (note: PendingNote): note is LeaseNote => 'uploadId' in note;

export interface SweepPendingOptions {
  /** Override per-host staged resumable upload byte cap (default MAX_STAGED_UPLOAD_BYTES). */
  maxStagedBytes?: number;
  /** Upload IDs currently being streamed by this node (never evicted mid-write). */
  isUploadActive?: (uploadId: string) => boolean;
}

/** Deterministic note path for a leased resumable upload. */
export function leaseNotePath(host: string, uploadId: string): string {
  if (!UPLOAD_ID_RE.test(uploadId)) throw new Error(`invalid uploadId ${JSON.stringify(uploadId)}`);
  return posix.join(host, PENDING_DIR, `${LEASE_NOTE_PREFIX}${uploadId}.json`);
}

// Atomic note replacement changes the inode, so the upload ID needs its own
// lock. The last owner removes the lock name while still holding it. An
// opener racing that unlink must verify the name again after taking flock.
export function claimUpload(host: string, id: string): (() => void) | undefined {
  const name = leaseNotePath(host, id) + '.lock';
  mkdirSync(posix.dirname(name), { recursive: true, mode: 0o700 });
  const fd = openSync(name, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_NOCTTY, 0o600);
  let claimed = false;
  try {
    const file = fstatSync(fd, { bigint: true });
    if (!file.isFile() || file.nlink !== 1n || !tryLock(fd) || !isOwnPath(name, file)) return;
    claimed = true;
    return () => {
      removeOwn(name, file);
      closeSync(fd);
    };
  } finally {
    if (!claimed) closeSync(fd);
  }
}

async function writePending(host: string, note: PendingNote) {
  const dir = posix.join(host, PENDING_DIR);
  const id = randomBytes(8).toString('hex');
  const path = posix.join(dir, `.note-${id}.tmp`);
  const destination = isLease(note) ? leaseNotePath(host, note.uploadId) : posix.join(dir, `${id}.json`);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const handle = await fsp.open(path, 'wx', 0o600);
  try {
    await handle.writeFile(JSON.stringify(note));
    if (isLease(note) && note.commit) await handle.sync();
    const record = fstatSync(handle.fd, { bigint: true });
    if (!isOwnPath(path, record)) throw new Error('upload note replaced');
    renameSync(path, destination);
    return { path: destination, record };
  } catch (e) {
    removeOwn(path, handle.fd);
    throw e;
  } finally {
    await handle.close().catch(() => {});
  }
}

export async function writeLeaseNote(host: string, note: LeaseNote): Promise<void> {
  await writePending(host, note);
}

// Bind each schema to its filename as well. Even a lease stripped of
// every lease-specific field must not become a transient note.
function parsePendingNote(name: string, raw: string): PendingNote | null {
  try {
    const value: unknown = JSON.parse(raw);
    if (/^[a-f0-9]{16}\.json$/.test(name)) return transient.safeParse(value).data ?? null;
    const parsed = lease.safeParse(value).data;
    return parsed && name === `${LEASE_NOTE_PREFIX}${parsed.uploadId}.json` ? parsed : null;
  } catch {
    return null;
  }
}

/** Reads a leased upload's note by uploadId; null when absent or invalid. */
export async function readLeaseNote(host: string, uploadId: string, strict = false): Promise<LeaseNote | null> {
  if (!host || !UPLOAD_ID_RE.test(uploadId)) return null;
  const file = leaseNotePath(host, uploadId);
  try {
    const st = await fsp.lstat(file);
    const note = st.isFile() && parsePendingNote(posix.basename(file), await fsp.readFile(file, 'utf8'));
    if (note && isLease(note)) return note;
    if (strict) throw new Error('invalid upload record');
    return null;
  } catch (error) {
    if (strict && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return null;
  }
}

/** A late cleanup must not retire another upload under a reused id. */
export async function removeLeaseNote(host: string, note: LeaseNote): Promise<void> {
  const file = leaseNotePath(host, note.uploadId);
  const id = await fsp.lstat(file, { bigint: true }).catch(() => null);
  if (!id?.isFile()) return;
  const current = await readLeaseNote(host, note.uploadId);
  if (current?.path === note.path && current.fileId === note.fileId) removeOwn(file, id);
}

export function pendingUpload(path: string, fd: number): TransientNote {
  return { path, fileId: fileIdentity(fstatSync(fd, { bigint: true })), pid: process.pid, start: startToken(process.pid) };
}

/** A transient note is best effort. Losing it never authorizes removal by name. */
export async function notePending(host: string | undefined, note: TransientNote): Promise<(() => void) | undefined> {
  if (!host) return;
  const written = await writePending(host, note).catch(() => null);
  if (written)
    return () => {
      removeOwn(written.path, written.record);
    };
}

export function ownsUploadTemp(note: PendingNote, st: BigIntStats): boolean {
  const uid = process.getuid?.();
  return st.isFile() && st.nlink === 1n && (uid === undefined || st.uid === BigInt(uid)) && note.fileId === fileIdentity(st);
}

export async function uploadTemp(note: PendingNote): Promise<BigIntStats | null> {
  if (!posix.isAbsolute(note.path) || !posix.basename(note.path).startsWith(UPLOAD_TEMP_PREFIX)) return null;
  const st = await fsp.lstat(note.path, { bigint: true }).catch(() => null);
  return st && ownsUploadTemp(note, st) ? st : null;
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
  const maxStagedBytes = opts.maxStagedBytes ?? MAX_STAGED_UPLOAD_BYTES;
  const active = (note: PendingNote) => isLease(note) && opts.isUploadActive?.(note.uploadId);

  interface Item {
    file: string;
    record: BigIntStats;
    note: PendingNote;
    staged: BigIntStats;
    leaseUntil: number;
  }
  const leased: Item[] = [];

  // A lease renewal atomically replaces its record. Recheck that record
  // after looking up the data file and again before evicting from a snapshot.
  function remove(item: Item, reason: string) {
    if (active(item.note)) return false;
    const release = isLease(item.note) ? claimUpload(host, item.note.uploadId) : undefined;
    if (isLease(item.note) && !release) return false;
    try {
      if (!isOwnPath(item.file, item.record)) return false;
      if (removeOwn(item.note.path, item.staged)) logger(`removed ${item.note.path}, ${reason}`);
      else if (isOwnPath(item.note.path, item.staged)) return false;
      removeOwn(item.file, item.record);
      return true;
    } finally {
      release?.();
    }
  }

  for (const name of names) {
    const file = posix.join(dir, name);
    try {
      const record = await fsp.lstat(file, { bigint: true });
      if (!record.isFile()) continue;
      if (name.endsWith('.json.lock')) {
        const id = name.slice(LEASE_NOTE_PREFIX.length, -'.json.lock'.length);
        if (name.startsWith(LEASE_NOTE_PREFIX) && UPLOAD_ID_RE.test(id)) claimUpload(host, id)?.();
        continue;
      }
      const note = name.startsWith('.note-') ? null : parsePendingNote(name, await fsp.readFile(file, 'utf8'));
      if (!note) {
        if (now - Number(record.mtimeMs) > BAD_NOTE_MS) removeOwn(file, record);
        continue;
      }
      if (!isLease(note) && running(note)) continue;
      const staged = await uploadTemp(note);
      if (isLease(note) && note.commit && now < note.leaseUntil) continue;
      if (!staged) {
        if (!isLease(note)) removeOwn(file, record);
        else if (!active(note)) {
          const release = claimUpload(host, note.uploadId);
          if (release) {
            removeOwn(file, record);
            release();
          }
        }
        continue;
      }
      const item = { file, record, note, staged, leaseUntil: isLease(note) ? note.leaseUntil : 0 };
      if (!isLease(note)) {
        if (!note.private || now - Number(staged.mtimeMs) >= STAGING_RETENTION_MS) remove(item, 'upload writer exited');
      } else if (!active(note) && now >= note.leaseUntil) {
        remove(item, 'expired resumable upload');
      } else leased.push(item);
    } catch (e) {
      logger(`pending ${name}: ${(e as Error).message}`);
    }
  }

  // Enforce bounded per-host staged byte quota via oldest leaseUntil LRU eviction.
  let totalBytes = leased.reduce((sum, item) => sum + Number(item.staged.size), 0);
  if (totalBytes > maxStagedBytes) {
    leased.sort((a, b) => a.leaseUntil - b.leaseUntil);
    for (const item of leased) {
      if (totalBytes <= maxStagedBytes) break;
      if (remove(item, 'evicted resumable upload over staged quota')) totalBytes -= Number(item.staged.size);
    }
  }
}
