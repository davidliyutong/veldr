// @state host-file-versions | Hub namespace and file path | replacement, local save or external edit | read one descriptor and its version | discard observations with the store or watcher | Files edited on the hub host
// Reads and writes the hand-editable JSON files of the hub host
// (settings, keybindings, machines, the vault): atomic, durable
// replacement with private permissions, and a signature that tells whether
// someone else changed the file since it was last read or written.
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { FileTooLarge, NotRegular, openRegularSync, sameFile, type FileId } from './regular.ts';
import { lockPathFor, withFileLock, type FileLockOptions } from './filelock.ts';
import { WatchScope, type DebouncedTask } from '../lib/watch-scheduler.ts';

export const missing = Object.freeze({ exists: false } as const);
export type FileSig = FileId & { readonly exists: true; readonly mtimeNs: bigint; readonly ctimeNs: bigint; readonly size: number };
export type Sig = typeof missing | FileSig;

function signature({ dev, ino, mtimeNs, ctimeNs, size }: fs.BigIntStats): FileSig {
  return { exists: true, dev, ino, mtimeNs, ctimeNs, size: Number(size) };
}

function eloopError(path: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`ELOOP: too many symbolic links encountered, lstat '${path}'`), { code: 'ELOOP' });
}

export function sameSig(a: Sig, b: Sig): boolean {
  if (!a.exists || !b.exists) return a.exists === b.exists;
  return sameFile(a, b) && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.size === b.size;
}

/** Only an absent file can authorize creation. Other failures are unknown.
 * With private: true, refuses symbolic links (ELOOP) and non-regular files. */
export function stat(path: string, opts?: { private?: boolean }): Sig {
  try {
    const st = opts?.private ? fs.lstatSync(path, { bigint: true }) : fs.statSync(path, { bigint: true });
    if (opts?.private) {
      if (st.isSymbolicLink()) throw eloopError(path);
      if (st.isDirectory()) throw new NotRegular('not a regular file', { isDir: true, reason: 'dir' });
      if (!st.isFile()) throw new NotRegular('not a regular file', { reason: 'not_regular' });
    }
    return signature(st);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return missing;
    throw e;
  }
}

// A failed probe calls for a fresh read. Only a successful read can
// establish a baseline for the next write.
export function changedOnDisk(path: string, sig: Sig | undefined, opts?: { private?: boolean }): boolean {
  if (!path) return false;
  if (!sig) return true;
  const current = sample(path, opts);
  return !current || !sameSig(current, sig);
}

function readFdBounded(fd: number, maxBytes: number): Buffer {
  if (maxBytes < 0) throw new FileTooLarge(maxBytes);
  const parts: Buffer[] = [];
  let total = 0;
  for (;;) {
    const want = Math.min(256 << 10, maxBytes + 1 - total);
    const chunk = Buffer.allocUnsafe(want);
    const bytesRead = fs.readSync(fd, chunk, 0, want, null);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > maxBytes) throw new FileTooLarge(maxBytes);
    parts.push(chunk.subarray(0, bytesRead));
  }
  return Buffer.concat(parts, total);
}

/** Ordinary configuration may be a symlink. A private record requires the
 * final path component itself to be a regular file. */
export function read(path: string, opts?: { private?: boolean; uid?: number; maxBytes?: number }): { data: Buffer | null; sig: Sig } {
  const file = openRegularSync(path, { bigint: true, noFollow: opts?.private, uid: opts?.uid });
  if (!file) return { data: null, sig: missing };
  const { fd } = file;
  try {
    let st = file.stat;
    if (opts?.private && process.platform !== 'win32' && st.mode & 0o077n) {
      fs.fchmodSync(fd, 0o600);
      st = fs.fstatSync(fd, { bigint: true });
    }
    if (opts?.maxBytes !== undefined && st.size > BigInt(opts.maxBytes)) {
      throw new FileTooLarge(opts.maxBytes);
    }
    const sig = signature(st);
    const data = opts?.maxBytes !== undefined ? readFdBounded(fd, opts.maxBytes) : fs.readFileSync(fd);
    if (data.length !== sig.size || !sameSig(sig, signature(fs.fstatSync(fd, { bigint: true }))))
      throw new Error('file changed during read');
    return { data, sig };
  } finally {
    fs.closeSync(fd);
  }
}

/** Missing is distinct from invalid JSON, including a persisted null.
 * Parse errors must not echo key material. */
export function readPrivateJson(path: string, version?: (sig: Sig) => void): unknown {
  let file;
  try {
    file = read(path, { private: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') throw new Error(`${path}: not a regular file`);
    throw error;
  }
  version?.(file.sig);
  if (file.data === null) return undefined;
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(file.data));
  } catch {
    throw new Error(`${path}: invalid JSON`);
  }
}

/** How a file's content, rename and a directory's entries are flushed to disk,
 * and how a directory is watched (tests replace them). */
export const hooks = {
  syncFile(fd: number, _path: string): void {
    fs.fsyncSync(fd);
  },
  renameFile(from: string, to: string): void {
    fs.renameSync(from, to);
  },
  syncDir,
  watch(dir: string, options: { persistent?: boolean }, listener: (event: string, filename: string | Buffer | null) => void): fs.FSWatcher {
    return fs.watch(dir, options, listener);
  },
};

export interface WriteOptions {
  /** Default replace. Create requires hard links and fails with EEXIST if the name is taken. */
  mode?: 'create' | 'replace';
  /** Refuse overwriting a symlink or non-regular file at the target path, and
   * check expected versions without following symlinks. */
  private?: boolean;
  /** A shared profile directory may also hold files managed by Electron. */
  preserveDirectoryMode?: boolean;
  /** Revalidate the source after staging (under the commit lock), before publication. */
  beforeCommit?: (staged: FileId) => void;
  /** Check the observed version under the commit lock right before publication. */
  expected?: Sig;
  changed?: () => Error;
  /** Advisory commit lock options, or false when the caller already holds a covering lock. */
  lock?: false | FileLockOptions;
}

/** Publishes the file atomically (permissions 0600) and returns its new
 * signature. The new content is flushed to disk before it replaces the
 * old file (a failure leaves the old file), and the directory after, so a
 * crash or a power loss leaves the old file or the new one, never an empty
 * or partial one (the vault's file holds the only copy of its values). Its
 * directory is created with 0700; one that exists, is a directory (not a
 * link) and belongs to this user is made 0700 when others may access it.
 * An advisory commit lock serializes check-then-rename across cooperating
 * writers without blocking unrelated external editors. */
export function write(path: string, data: string | Uint8Array, opts?: WriteOptions): FileSig {
  const dir = dirname(path);
  const changed = opts?.changed ?? (() => new Error('file changed'));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!opts?.preserveDirectoryMode) makePrivate(dir);
  const { fd, tmp } = createTemp(dir, '.' + basename(path) + '-');
  let staged: FileId | undefined;
  let published: FileSig;
  try {
    try {
      staged = fs.fstatSync(fd, { bigint: true });
      fs.writeFileSync(fd, data);
      hooks.syncFile(fd, tmp);
    } finally {
      fs.closeSync(fd);
    }
    const commit = (): FileSig => {
      opts?.beforeCommit?.(staged!);
      if (!sameFile(staged!, fs.lstatSync(tmp, { bigint: true }))) throw new Error('staged file changed');
      if (opts?.private) {
        const existing = fs.lstatSync(path, { throwIfNoEntry: false });
        if (existing && !existing.isFile()) {
          throw new Error(`${path}: refusing to overwrite non-regular file`);
        }
      }
      const expected = opts?.expected;
      if (expected && !sameSig(expected, stat(path, { private: opts?.private }))) throw changed();
      // Validation cannot reserve an absent name.
      if (opts?.mode === 'create' || expected?.exists === false) {
        try {
          fs.linkSync(tmp, path);
        } catch (e) {
          if (expected && (e as NodeJS.ErrnoException).code === 'EEXIST') throw changed();
          throw e;
        }
        // Unlink the staging name before capturing stat(path): dropping nlink
        // from 2 to 1 updates ctime on POSIX.
        try {
          if (sameFile(staged!, fs.lstatSync(tmp, { bigint: true }))) fs.unlinkSync(tmp);
        } catch {
          // ignore
        }
      } else hooks.renameFile(tmp, path);
      // Capture the installed version under the commit lock before releasing it
      // or flushing the directory.
      const installed = stat(path, { private: opts?.private });
      if (!installed.exists || !sameFile(staged!, installed)) throw changed();
      return installed;
    };
    published = opts?.lock === false ? commit() : withFileLock(lockPathFor(path), commit, opts?.lock);
  } finally {
    try {
      if (!staged || sameFile(staged, fs.lstatSync(tmp, { bigint: true }))) fs.unlinkSync(tmp);
    } catch {
      // renamed, or never written
    }
  }
  try {
    hooks.syncDir(dir);
  } catch {
    // A failed directory flush affects durability. Publication already succeeded.
  }
  return published;
}

/** Removes path under its advisory commit lock, optionally requiring it to be
 * a regular file (private: true) and/or match expected Sig. Returns whether a
 * file was removed. */
export function remove(
  path: string,
  opts?: {
    private?: boolean;
    expected?: Sig;
    changed?: () => Error;
    lock?: false | FileLockOptions;
  },
): boolean {
  const dir = dirname(path);
  const changed = opts?.changed ?? (() => new Error('file changed'));
  const exec = (): boolean => {
    const existing = fs.lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!existing) {
      if (opts?.expected && opts.expected.exists) throw changed();
      return false;
    }
    if (opts?.private && !existing.isFile()) {
      throw new Error(`${path}: refusing to remove non-regular file`);
    }
    if (opts?.expected && !sameSig(opts.expected, stat(path, { private: opts?.private }))) {
      throw changed();
    }
    fs.unlinkSync(path);
    return true;
  };
  const removed = opts?.lock === false ? exec() : withFileLock(lockPathFor(path), exec, opts?.lock);
  if (removed) {
    try {
      hooks.syncDir(dir);
    } catch {
      // Removal already succeeded.
    }
  }
  return removed;
}

/** A new file of this user only (0600) in dir, named prefix and a random
 * suffix, created exclusively (another name when it exists). */
export function createTemp(dir: string, prefix: string): { fd: number; tmp: string } {
  for (let i = 0; ; i++) {
    const tmp = join(dir, prefix + randomBytes(6).toString('hex'));
    try {
      return { fd: fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600), tmp };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || i >= 100) throw e;
    }
  }
}

/** Takes group and other access away from dir when it is a directory of
 * this user; a link or another user's directory is left as it is. On
 * Windows it leaves dir as it is: the data directory in the user's profile
 * is the user's own by its access control list, and Windows has no group
 * and other mode bits. */
export function makePrivate(dir: string): void {
  if (process.platform === 'win32') return;
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid!() || (st.mode & 0o077) === 0) return;
  fs.chmodSync(dir, st.mode & 0o700);
}

/** Makes a rename in dir durable: the directory's entry is flushed to disk
 * as the file's content was. Nothing on Windows, whose directories cannot
 * be flushed through a handle; NTFS journals the rename itself. */
function syncDir(dir: string): void {
  if (process.platform === 'win32') return;
  const fd = fs.openSync(dir, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Calls check every everyMs until signal aborts; resolves then. Stores use
 * it as a fallback when filesystem watching is unavailable: check compares
 * the file's Sig with the one it last read or wrote, and reloads when they
 * differ. */
export function poll(signal: AbortSignal, everyMs: number, check: () => void): Promise<void> {
  return new Promise((resolve) => {
    const scope = new WatchScope();
    scope.watchAbort(signal, () => {
      scope.close();
      resolve();
    });
    if (scope.active) scope.setInterval(check, everyMs);
  });
}

export interface WatchFilesOptions {
  /** Coalesce bursty filesystem events before calling check (default 75 ms;
   * capped at fallbackPollMs when a smaller fallback interval is passed). */
  debounceMs?: number;
  /** Fallback polling interval used only when a parent directory does not
   * exist yet, fs.watch fails/errors, or forcePoll is true (default 2000 ms). */
  fallbackPollMs?: number;
  /** Skip fs.watch and fall back directly to poll(). */
  forcePoll?: boolean;
}

const DEFAULT_DEBOUNCE_MS = 75;
const DEFAULT_FALLBACK_POLL_MS = 2000;
const CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin';

// Sampling is only a hint. Let each store handle an unreadable source.
function sample(path: string, opts?: { private?: boolean }): Sig | undefined {
  try {
    return stat(path, opts);
  } catch {
    return undefined;
  }
}

/** Watches paths for external edits (including atomic-rename saves) by
 * watching each unique parent directory with fs.watch({ persistent: false })
 * and coalescing bursts via debounceMs. Automatically falls back to poll()
 * only when a parent directory does not exist yet, fs.watch throws or emits
 * an error, or forcePoll is set. Always closes all watchers and clears timers
 * on signal abort. */
export function watchFiles(signal: AbortSignal, paths: readonly string[], check: () => void, opts: WatchFilesOptions = {}): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  const targets = paths.filter((p) => p.length > 0);
  if (targets.length === 0) {
    return new Promise<void>((resolve) => {
      const scope = new WatchScope();
      scope.watchAbort(signal, () => {
        scope.close();
        resolve();
      });
    });
  }
  const fallbackPollMs = Math.max(1, opts.fallbackPollMs ?? DEFAULT_FALLBACK_POLL_MS);
  const debounceMs = opts.debounceMs !== undefined ? Math.max(0, opts.debounceMs) : Math.min(DEFAULT_DEBOUNCE_MS, fallbackPollMs);
  if (opts.forcePoll) return poll(signal, fallbackPollMs, check);

  // Group target basenames by unique parent directory so sibling files share
  // one watcher and atomic renames replacing the file's inode are always seen.
  const byDir = new Map<string, Set<string>>();
  for (const p of targets) {
    const dir = dirname(p);
    const name = basename(p);
    const key = CASE_INSENSITIVE_FS ? name.toLowerCase() : name;
    let names = byDir.get(dir);
    if (!names) byDir.set(dir, (names = new Set()));
    names.add(key);
  }

  return new Promise<void>((resolve) => {
    const root = new WatchScope();
    type WatchMode =
      | { readonly kind: 'watching'; readonly scope: WatchScope }
      | { readonly kind: 'polling'; readonly scope: WatchScope; readonly retryWatchOnDir: boolean }
      | { readonly kind: 'closed' };
    let mode: WatchMode | undefined;
    let lastSigs = targets.map((p) => sample(p));

    const closeMode = () => {
      if (mode && mode.kind !== 'closed') mode.scope.close();
    };

    const runCheck = () => {
      if (!root.active) return;
      lastSigs = targets.map((p) => sample(p));
      check();
    };

    const cleanup = () => {
      if (!root.active) return;
      mode = { kind: 'closed' };
      root.close();
      resolve();
    };

    const tryAttachWatchers = (): { ok: true; scope: WatchScope; debounce: DebouncedTask } | { ok: false; reason: 'missing' | 'error' } => {
      const watchScope = root.child();
      const debounce = watchScope.debounce(runCheck, { delayMs: debounceMs });
      try {
        for (const [dir, names] of byDir) {
          let st: fs.Stats;
          try {
            st = fs.statSync(dir);
          } catch (e) {
            watchScope.close();
            return { ok: false, reason: (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'error' };
          }
          if (!st.isDirectory()) {
            watchScope.close();
            return { ok: false, reason: 'error' };
          }
          const w = hooks.watch(
            dir,
            { persistent: false },
            watchScope.guard((_event, filename) => {
              if (filename == null || filename === '') {
                debounce.trigger();
                return;
              }
              const base = basename(typeof filename === 'string' ? filename : filename.toString('utf8'));
              const key = CASE_INSENSITIVE_FS ? base.toLowerCase() : base;
              if (names.has(key)) debounce.trigger();
            }),
          );
          w.on(
            'error',
            watchScope.guard(() => enterPolling(false)),
          );
          watchScope.addDisposer(() => {
            try {
              w.close();
            } catch {
              // already closed
            }
          });
        }
      } catch (e) {
        watchScope.close();
        return { ok: false, reason: (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'error' };
      }
      return { ok: true, scope: watchScope, debounce };
    };

    // On macOS, fs.watch() starts FSEvents asynchronously on a dispatch queue,
    // so a write issued immediately after watchFiles() returns can happen
    // before FSEventStreamStart completes. A single unref'd post-attach stat
    // check closes that startup race with zero steady-state polling.
    const enterWatching = (watchScope: WatchScope, debounce: DebouncedTask) => {
      closeMode();
      mode = { kind: 'watching', scope: watchScope };
      watchScope.setTimeout(
        () => {
          if (debounce.pending) return;
          if (targets.some((p, i) => changedOnDisk(p, lastSigs[i]))) runCheck();
        },
        Math.max(debounceMs, 80),
        { unref: true },
      );
    };

    const enterPolling = (allowUpgrade: boolean) => {
      if (!root.active || mode?.kind === 'polling') return;
      closeMode();
      const pollScope = root.child();
      mode = { kind: 'polling', scope: pollScope, retryWatchOnDir: allowUpgrade };
      pollScope.setInterval(() => {
        runCheck();
        if (!pollScope.active || mode?.kind !== 'polling' || !mode.retryWatchOnDir) return;
        lastSigs = targets.map((p) => sample(p));
        const res = tryAttachWatchers();
        if (res.ok) {
          enterWatching(res.scope, res.debounce);
        } else if (res.reason === 'error') {
          mode = { kind: 'polling', scope: pollScope, retryWatchOnDir: false };
        }
      }, fallbackPollMs);
    };

    root.watchAbort(signal, cleanup);
    if (!root.active) return;
    const initial = tryAttachWatchers();
    if (initial.ok) enterWatching(initial.scope, initial.debounce);
    else enterPolling(initial.reason === 'missing');
  });
}

/** Convenience wrapper over watchFiles for a single file path. */
export function watchFile(signal: AbortSignal, path: string, check: () => void, opts?: WatchFilesOptions): Promise<void> {
  return watchFiles(signal, path ? [path] : [], check, opts);
}
