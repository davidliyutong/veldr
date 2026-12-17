// Exclusive kernel-held file locks backed by SQLite (locking_mode=EXCLUSIVE +
// BEGIN EXCLUSIVE). The OS releases the lock automatically when the holding
// process exits or is killed, so no age/PID/unlink stale-lock heuristics are
// needed. One persistent lock file per data directory (COMMIT_LOCK_NAME)
// serializes short host-side commit sections; hublock.ts reuses
// acquireExclusiveLock for per-host hub locks.
//
// Caveat: on NFS mounts with `nolock` (or without NLM/NFSv4 locking), SQLite's
// fcntl locks do not serialize across hosts (see docs/deployment.md).
import * as fs from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sameFile, type FileId } from './regular.ts';

const CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin';
const DEFAULT_TIMEOUT_MS = 5_000;

/** Persistent per-directory advisory commit lock filename. */
export const COMMIT_LOCK_NAME = '.commit.lock';

/** Lock paths and file identities (dev:ino) currently held by live
 * acquireExclusiveLock handles in this process. Checking this before touching
 * the filesystem ensures a second same-process acquire fails immediately with
 * LockTimeoutError without calling open()/close() on the lock file, which on
 * POSIX would drop the process's fcntl lock held by the first SQLite connection. */
const activePaths = new Set<string>();
const activeFileIds = new Set<string>();

/** In-process re-entrancy tracking for withFileLock so a synchronous callback
 * inside a locked commit (e.g. bundle -> inner write, or a test's beforeCommit
 * hook) does not self-deadlock while separate processes and independent
 * acquireExclusiveLock holders remain mutually excluded. */
const heldLocks = new Set<string>();

export class LockTimeoutError extends Error {
  readonly code = 'ELOCKTIMEOUT';
  readonly lockPath: string;

  constructor(lockPath: string) {
    super(`timed out waiting for file lock: ${lockPath}`);
    this.name = 'LockTimeoutError';
    this.lockPath = lockPath;
  }
}

export interface FileLockOptions {
  /** Maximum milliseconds to wait for contention before throwing LockTimeoutError. */
  readonly timeoutMs?: number;
}

export interface ExclusiveLock {
  release(): void;
}

/** Derives the persistent per-directory commit lock path for targetPath. */
export function lockPathFor(targetPath: string): string {
  return join(dirname(targetPath), COMMIT_LOCK_NAME);
}

function canonicalKey(p: string): string {
  const abs = resolve(p);
  return CASE_INSENSITIVE_FS ? abs.toLowerCase() : abs;
}

function fileIdKey(id: FileId): string {
  return `${id.dev}:${id.ino}`;
}

function isSqliteBusy(e: unknown): boolean {
  if (!e || typeof e !== 'object') return false;
  const errcode = (e as { errcode?: unknown }).errcode;
  if (typeof errcode === 'number') {
    const base = errcode & 0xff;
    if (base === 5 || base === 6) return true;
  }
  const message = (e as { message?: unknown }).message;
  return typeof message === 'string' && /busy|locked/i.test(message);
}

function ensureRegularLockFile(lockPath: string): FileId {
  if (process.platform === 'win32') {
    const existing = fs.lstatSync(lockPath, { throwIfNoEntry: false });
    if (existing && !existing.isFile()) throw new Error(`${lockPath}: not a regular file`);
    const fd = fs.openSync(lockPath, fs.constants.O_RDWR | fs.constants.O_CREAT, 0o600);
    try {
      const st = fs.fstatSync(fd, { bigint: true });
      if (!st.isFile()) throw new Error(`${lockPath}: not a regular file`);
      return { dev: st.dev, ino: st.ino };
    } finally {
      fs.closeSync(fd);
    }
  }
  const flags = fs.constants.O_RDWR | fs.constants.O_CREAT | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(lockPath, flags, 0o600);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ELOOP' || code === 'EISDIR' || code === 'ENXIO' || code === 'EMLINK') {
      throw new Error(`${lockPath}: not a regular file`);
    }
    throw e;
  }
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isFile()) throw new Error(`${lockPath}: not a regular file`);
    if (st.uid === BigInt(process.getuid!()) && (st.mode & 0o077n) !== 0n) {
      fs.fchmodSync(fd, 0o600);
    }
    return { dev: st.dev, ino: st.ino };
  } finally {
    fs.closeSync(fd);
  }
}

/** Acquires an exclusive kernel-held SQLite lock on lockPath. Rejects
 * same-process re-acquisition immediately with LockTimeoutError via in-process
 * tracking (without opening or closing the held lock file, which would drop
 * POSIX fcntl locks), while contending across separate processes via SQLite's
 * busy timeout. Creates its parent directory (0700) and file (0600) when
 * missing, refuses symlinks and non-regular files, and releases automatically on
 * release() or process exit. */
export function acquireExclusiveLock(lockPath: string, opts?: FileLockOptions): ExclusiveLock {
  const key = canonicalKey(lockPath);
  if (activePaths.has(key)) throw new LockTimeoutError(lockPath);
  const existing = fs.lstatSync(lockPath, { bigint: true, throwIfNoEntry: false });
  if (existing && existing.isFile() && activeFileIds.has(fileIdKey(existing))) {
    throw new LockTimeoutError(lockPath);
  }

  const dir = dirname(lockPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const fileId = ensureRegularLockFile(lockPath);
  const idKey = fileIdKey(fileId);
  const timeoutMs = Math.max(0, Math.floor(opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS));

  // Take BEGIN EXCLUSIVE while still in NORMAL locking mode so SQLite drops any
  // transient SHARED lock before retrying under busy_timeout (setting
  // locking_mode=EXCLUSIVE beforehand deadlocks concurrent waiters upgrading
  // SHARED -> EXCLUSIVE). Once exclusive is held, switch to locking_mode=EXCLUSIVE
  // so the OS lock stays pinned until db.close() or process exit.
  const db = new DatabaseSync(lockPath, { timeout: timeoutMs });
  try {
    db.exec('BEGIN EXCLUSIVE');
    db.exec('PRAGMA locking_mode = EXCLUSIVE');
    const after = fs.lstatSync(lockPath, { bigint: true });
    if (!after.isFile() || !sameFile(fileId, after)) {
      throw new Error(`${lockPath}: not a regular file`);
    }
  } catch (e) {
    try {
      db.close();
    } catch {
      // ignore
    }
    if (isSqliteBusy(e)) throw new LockTimeoutError(lockPath);
    throw e;
  }

  activePaths.add(key);
  activeFileIds.add(idKey);
  let open = true;
  return {
    release() {
      if (!open) return;
      open = false;
      try {
        db.close();
      } finally {
        activePaths.delete(key);
        activeFileIds.delete(idKey);
      }
    },
  };
}

/** Runs fn while holding an exclusive kernel-held lock at lockPath.
 * Re-entrant within the same process call stack; mutually exclusive across
 * separate processes and independent acquireExclusiveLock holders. */
export function withFileLock<T>(lockPath: string, fn: () => T, opts?: FileLockOptions): T {
  const key = canonicalKey(lockPath);
  if (heldLocks.has(key)) return fn();

  const lock = acquireExclusiveLock(lockPath, opts);
  heldLocks.add(key);
  try {
    return fn();
  } finally {
    heldLocks.delete(key);
    lock.release();
  }
}
