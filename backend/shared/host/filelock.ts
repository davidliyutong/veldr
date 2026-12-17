// Exclusive advisory file locks for short host-side commit sections
// (check-then-rename and multi-file bundles). Uses O_CREAT | O_EXCL with
// mode 0600 (atomic on POSIX, NFSv3+, and Windows) and removes the lock file
// on release only while its inode still matches, leaving no persistent lock
// files behind and never holding locks across user think time or external edits.
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import { hostname } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { openRegularSync, sameFile, type FileId } from './regular.ts';

const CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin';
const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_STALE_MS = 30_000;
const MAX_BACKOFF_MS = 25;
const MAX_LOCK_BYTES = 4096;

const SLEEP_VIEW = new Int32Array(new SharedArrayBuffer(4));

/** In-process re-entrancy tracking so a synchronous callback inside a locked
 * commit (e.g. bundle -> inner write, or a test's beforeCommit hook) does not
 * self-deadlock while separate processes remain mutually excluded. */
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
  /** Age in milliseconds after which an unresponsive lock is treated as stale. */
  readonly staleMs?: number;
  /** Clock override (tests). */
  readonly now?: () => number;
}

interface LockPayload {
  readonly pid: number;
  readonly host: string;
  readonly token: string;
  readonly at: number;
}

type LockInspection =
  | { readonly kind: 'gone' }
  | { readonly kind: 'held' }
  | { readonly kind: 'stale'; readonly id: FileId }
  | { readonly kind: 'unsafe'; readonly reason: string };

/** Derives the advisory lock path beside targetPath. */
export function lockPathFor(targetPath: string): string {
  return join(dirname(targetPath), `.${basename(targetPath)}.lock`);
}

function canonicalKey(p: string): string {
  const abs = resolve(p);
  return CASE_INSENSITIVE_FS ? abs.toLowerCase() : abs;
}

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(SLEEP_VIEW, 0, 0, ms);
}

function isPidDead(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  if (pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    // EPERM means the process exists under another privilege level.
    return (e as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

function parsePayload(buf: Buffer): LockPayload | undefined {
  if (buf.length === 0) return undefined;
  try {
    const raw = JSON.parse(buf.toString('utf8')) as Partial<LockPayload>;
    if (
      typeof raw.pid === 'number' &&
      typeof raw.host === 'string' &&
      typeof raw.token === 'string' &&
      typeof raw.at === 'number' &&
      Number.isFinite(raw.at)
    ) {
      return raw as LockPayload;
    }
  } catch {
    // Partially written or foreign payload.
  }
  return undefined;
}

function inspectLock(lockPath: string, staleMs: number, nowMs: number, localHost: string): LockInspection {
  let opened;
  try {
    opened = openRegularSync(lockPath, { bigint: true, noFollow: true });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { kind: 'gone' };
    return { kind: 'unsafe', reason: `${lockPath}: not a regular lock file` };
  }
  if (!opened) return { kind: 'gone' };

  const { fd, stat } = opened;
  const id: FileId = { dev: stat.dev, ino: stat.ino };
  let buf: Buffer;
  try {
    if (stat.size > BigInt(MAX_LOCK_BYTES)) {
      return { kind: 'unsafe', reason: `${lockPath}: oversized lock file` };
    }
    buf = fs.readFileSync(fd);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'gone' };
    return { kind: 'held' };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore
    }
  }

  const mtimeMs = Number(stat.mtimeNs / 1_000_000n);
  const mtimeAge = nowMs - mtimeMs;
  const payload = parsePayload(buf);

  if (payload) {
    const payloadAge = nowMs - payload.at;
    // A dead PID on this same host is provably orphaned. Require a small floor
    // so an unrelated fresh lock is never evicted on clock skew.
    if (payload.host === localHost && isPidDead(payload.pid)) {
      return { kind: 'stale', id };
    }
    if (payloadAge >= staleMs && mtimeAge >= staleMs) {
      return { kind: 'stale', id };
    }
    return { kind: 'held' };
  }

  // Empty or unparseable lock file: a writer may have just created it and not
  // yet written its payload. Reclaim only once its mtime exceeds staleMs.
  if (mtimeAge >= staleMs) {
    return { kind: 'stale', id };
  }
  return { kind: 'held' };
}

/** Unlinks lockPath if it still refers to expected; returns true when removed
 * or already gone, false when still present or inaccessible. */
function unlinkIfSame(lockPath: string, expected: FileId): boolean {
  try {
    const cur = fs.lstatSync(lockPath, { bigint: true });
    if (!cur.isFile() || !sameFile(expected, cur)) return false;
    fs.unlinkSync(lockPath);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

/** Runs fn while holding an exclusive advisory lock at lockPath.
 * Re-entrant within the same process call stack; mutually exclusive across
 * separate processes. Removes the lock file on exit only if still ours. */
export function withFileLock<T>(lockPath: string, fn: () => T, opts?: FileLockOptions): T {
  const key = canonicalKey(lockPath);
  if (heldLocks.has(key)) return fn();

  const now = opts?.now ?? Date.now;
  const timeoutMs = Math.max(0, opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const staleMs = Math.max(1, opts?.staleMs ?? DEFAULT_STALE_MS);
  const localHost = hostname();
  const dir = dirname(lockPath);

  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const deadline = now() + timeoutMs;
  let backoffMs = 1;
  let reclaimed = false;
  let ownId: FileId | undefined;

  for (;;) {
    let fd: number | undefined;
    try {
      fd = fs.openSync(lockPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw e;
    }

    if (fd !== undefined) {
      try {
        const st = fs.fstatSync(fd, { bigint: true });
        ownId = { dev: st.dev, ino: st.ino };
        const payload: LockPayload = {
          pid: process.pid,
          host: localHost,
          token: randomBytes(8).toString('hex'),
          at: now(),
        };
        fs.writeFileSync(fd, JSON.stringify(payload) + '\n');
      } catch (e) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
        if (ownId) unlinkIfSame(lockPath, ownId);
        throw e;
      }
      fs.closeSync(fd);
      break;
    }

    const status = inspectLock(lockPath, staleMs, now(), localHost);
    if (status.kind === 'unsafe') throw new Error(status.reason);

    if (status.kind === 'stale' && unlinkIfSame(lockPath, status.id)) {
      // Allow one immediate acquire attempt after actually removing a stale lock,
      // then enforce deadline on any further retry.
      if (!reclaimed) {
        reclaimed = true;
        continue;
      }
      if (deadline - now() <= 0) throw new LockTimeoutError(lockPath);
      continue;
    }

    // Failed stale unlinks (e.g. read-only dir or replaced inode) fall through
    // to deadline enforcement and backoff like a held lock.
    const remaining = deadline - now();
    if (remaining <= 0) throw new LockTimeoutError(lockPath);
    if (status.kind === 'gone') continue;

    sleepSync(Math.min(backoffMs, remaining));
    backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
  }

  heldLocks.add(key);
  try {
    return fn();
  } finally {
    heldLocks.delete(key);
    unlinkIfSame(lockPath, ownId);
  }
}
