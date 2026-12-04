// Reads and writes the hand-editable JSON files of the hub host
// (settings, keybindings, machines, the vault): atomic, durable
// replacement with private permissions, and a signature that tells whether
// someone else changed the file since it was last read or written.
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import { basename, dirname, join } from 'node:path';

/** The version of a file: its modification time (nanoseconds since the
 * epoch) and size, or that it does not exist. */
export interface Sig {
  exists: boolean;
  mtimeNs: bigint;
  size: number;
}

const missing: Sig = { exists: false, mtimeNs: 0n, size: 0 };

/** Whether a and b are the same version of a file. */
export function sameSig(a: Sig, b: Sig): boolean {
  return a.exists === b.exists && a.mtimeNs === b.mtimeNs && a.size === b.size;
}

/** The file's signature; a file that cannot be read counts as missing. */
export function stat(path: string): Sig {
  try {
    const st = fs.statSync(path, { bigint: true });
    return { exists: true, mtimeNs: st.mtimeNs, size: Number(st.size) };
  } catch {
    return { ...missing };
  }
}

/** The file's content and signature; a missing file is null content
 * without an error. */
export function read(path: string): { data: Buffer | null; sig: Sig } {
  const sig = stat(path);
  try {
    return { data: fs.readFileSync(path), sig };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { data: null, sig: { ...missing } };
    throw e;
  }
}

/** How a file's content and a directory's entries are flushed to disk, and
 * how a directory is watched (tests replace them). */
export const hooks = {
  syncFile(fd: number, _path: string): void {
    fs.fsyncSync(fd);
  },
  syncDir,
  watch(dir: string, options: { persistent?: boolean }, listener: (event: string, filename: string | Buffer | null) => void): fs.FSWatcher {
    return fs.watch(dir, options, listener);
  },
};

/** Replaces the file atomically (mode 0600) and returns its new
 * signature. The new content is flushed to disk before it replaces the
 * old file (a failure leaves the old file), and the directory after, so a
 * crash or a power loss leaves the old file or the new one, never an empty
 * or partial one (the vault's file holds the only copy of its values). Its
 * directory is created with 0700; one that exists, is a directory (not a
 * link) and belongs to this user is made 0700 when others may access it.
 * The directory is the namespace's data directory (~/.veldr[-<instance>]),
 * which holds nothing for other users. */
export function write(path: string, data: string | Uint8Array): Sig {
  const dir = dirname(path);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  makePrivate(dir);
  const { fd, tmp } = createTemp(dir, '.' + basename(path) + '-');
  try {
    try {
      fs.writeFileSync(fd, data);
      hooks.syncFile(fd, tmp);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, path);
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // renamed, or never written
    }
  }
  // The file is replaced: a failure to flush its directory's entry is not
  // one of the write (callers would take the old content for the current
  // one), only of its durability.
  try {
    hooks.syncDir(dir);
  } catch {
    // only durability
  }
  return stat(path);
}

/** A new file of this user only (0600) in dir, named prefix and a random
 * suffix, created exclusively (another name when it exists). */
function createTemp(dir: string, prefix: string): { fd: number; tmp: string } {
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
function makePrivate(dir: string): void {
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
    if (signal.aborted) return resolve();
    const t = setInterval(check, everyMs);
    const onAbort = () => {
      clearInterval(t);
      signal.removeEventListener('abort', onAbort);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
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
      const onAbort = () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      };
      signal.addEventListener('abort', onAbort, { once: true });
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
    if (signal.aborted) return resolve();
    const watchers: fs.FSWatcher[] = [];
    let debounceTimer: ReturnType<typeof setTimeout> | undefined;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    let pollTimer: ReturnType<typeof setInterval> | undefined;
    let settled = false;
    let polling = false;
    let retryWatchOnDir = false;
    let lastSigs: Sig[] = targets.map(stat);

    const clearDebounce = () => {
      if (debounceTimer !== undefined) {
        clearTimeout(debounceTimer);
        debounceTimer = undefined;
      }
    };

    const clearSettle = () => {
      if (settleTimer !== undefined) {
        clearTimeout(settleTimer);
        settleTimer = undefined;
      }
    };

    const closeAll = (list: fs.FSWatcher[]) => {
      for (const w of list.splice(0)) {
        try {
          w.close();
        } catch {
          // already closed
        }
      }
    };

    const runCheck = () => {
      if (settled || signal.aborted) return;
      lastSigs = targets.map(stat);
      check();
    };

    // On macOS, fs.watch() starts FSEvents asynchronously on a dispatch queue,
    // so a write issued immediately after watchFiles() returns can happen
    // before FSEventStreamStart completes. A single unref'd post-attach stat
    // check closes that startup race with zero steady-state polling.
    const armSettle = () => {
      clearSettle();
      const settleMs = Math.max(debounceMs, 80);
      settleTimer = setTimeout(() => {
        settleTimer = undefined;
        if (settled || signal.aborted || polling || debounceTimer !== undefined) return;
        const drifted = targets.some((p, i) => !sameSig(stat(p), lastSigs[i]!));
        if (drifted) runCheck();
      }, settleMs);
      settleTimer.unref?.();
    };

    const cleanup = () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', cleanup);
      if (pollTimer !== undefined) {
        clearInterval(pollTimer);
        pollTimer = undefined;
      }
      clearDebounce();
      clearSettle();
      closeAll(watchers);
      resolve();
    };

    const scheduleCheck = () => {
      if (settled || signal.aborted || polling) return;
      clearDebounce();
      if (debounceMs === 0) {
        runCheck();
        return;
      }
      debounceTimer = setTimeout(() => {
        debounceTimer = undefined;
        if (!settled && !signal.aborted) runCheck();
      }, debounceMs);
    };

    const tryAttachWatchers = (): 'ok' | 'missing' | 'error' => {
      const opened: fs.FSWatcher[] = [];
      try {
        for (const [dir, names] of byDir) {
          let st: fs.Stats;
          try {
            st = fs.statSync(dir);
          } catch (e) {
            closeAll(opened);
            return (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'error';
          }
          if (!st.isDirectory()) {
            closeAll(opened);
            return 'error';
          }
          const w = hooks.watch(dir, { persistent: false }, (_event, filename) => {
            if (settled || signal.aborted || polling) return;
            if (filename == null || filename === '') {
              scheduleCheck();
              return;
            }
            const base = basename(typeof filename === 'string' ? filename : filename.toString('utf8'));
            const key = CASE_INSENSITIVE_FS ? base.toLowerCase() : base;
            if (names.has(key)) scheduleCheck();
          });
          w.on('error', () => startFallback(false));
          opened.push(w);
        }
      } catch (e) {
        closeAll(opened);
        return (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'error';
      }
      watchers.push(...opened);
      return 'ok';
    };

    const startFallback = (allowUpgrade: boolean) => {
      if (settled || signal.aborted || polling) return;
      polling = true;
      retryWatchOnDir = allowUpgrade;
      clearDebounce();
      clearSettle();
      closeAll(watchers);
      pollTimer = setInterval(() => {
        if (settled || signal.aborted) return;
        runCheck();
        if (settled || signal.aborted || !retryWatchOnDir) return;
        lastSigs = targets.map(stat);
        const res = tryAttachWatchers();
        if (res === 'ok') {
          polling = false;
          retryWatchOnDir = false;
          if (pollTimer !== undefined) {
            clearInterval(pollTimer);
            pollTimer = undefined;
          }
          armSettle();
        } else if (res === 'error') {
          retryWatchOnDir = false;
        }
      }, fallbackPollMs);
    };

    signal.addEventListener('abort', cleanup, { once: true });
    const initial = tryAttachWatchers();
    if (initial === 'ok') armSettle();
    else startFallback(initial === 'missing');
  });
}

/** Convenience wrapper over watchFiles for a single file path. */
export function watchFile(signal: AbortSignal, path: string, check: () => void, opts?: WatchFilesOptions): Promise<void> {
  return watchFiles(signal, path ? [path] : [], check, opts);
}
