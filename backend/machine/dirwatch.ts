// The agent's watches of directories (inotify on Linux, FSEvents on macOS),
// shared by what follows paths on the machine (the file explorer's watch
// streams, git's): a directory's watch is shared by every path and stream
// of the agent that needs it and closed with the last of them. One whose
// directory is not there (yet, or any more: removed, or replaced by
// another) is looked for again every REWATCH_MS while it is needed. No
// watch is made on a network file system (Linux's statfs types), where what
// other hosts write raises no event, nor past maxDirs directories: those
// are refused with a WatchRefused, and the clients poll.
import { watch as fsWatch, type Stats } from 'node:fs';
import { stat as statAsync, statfs as statfsAsync } from 'node:fs/promises';
import { errCode } from './guard.ts';
import { darwinIsWatchableFs } from './sys/fs.ts';

/** Why a directory is not watched (WatchRefused's code): the codes the
 * watch protocols that follow paths send for it (files' WatchError, git's
 * GitWatchError). */
export const DirWatchError = { Unsupported: 'unsupported', Limit: 'limit' } as const;
export type DirWatchError = (typeof DirWatchError)[keyof typeof DirWatchError];

/** The least time between two stats of a path a program keeps writing. */
export const THROTTLE_MS = 200;
/** How often a directory not there is looked for again. */
export const REWATCH_MS = 2000;
/** Bounds the directories the agent watches at once. */
export const MAX_WATCHED_DIRS = 1024;
/** How long a statfs may take (a dead network mount): no watch after it. */
export const STATFS_MS = 3000;
/** One-shot post-attach settle window closing macOS async FSEventStreamStart race. */
const FSEVENTS_SETTLE_MS = 80;

/** Linux statfs types of file systems whose changes made elsewhere raise
 * no event here: network file systems, and FUSE (sshfs, rclone…). */
export const NETWORK_FS_TYPES: ReadonlySet<number> = new Set([
  0x6969, // NFS
  0x517b, // SMB
  0xff534d42, // CIFS
  0xfe534d42, // SMB2
  0x65735546, // FUSE
  0x01021997, // 9P
  0x00c36400, // Ceph
  0x5346414f, // AFS
  0x6b414653, // kAFS
  0x0bd00bd0, // Lustre
  0x47504653, // GPFS
  0x73757245, // Coda
]);

/** Why a directory is not watched, which the event of a path in it tells;
 * never an answer of its own. */
export class WatchRefused extends Error {
  readonly code: DirWatchError;

  constructor(code: DirWatchError, message: string) {
    super(message);
    this.code = code;
  }
}

/** A watch of one directory, closed by its owner. */
export interface DirWatcher {
  close(): void;
}

/** Watches dir: onEvent gets the name of what changed in it (null when not
 * known), onError a failure of the watch. Throws when it cannot watch. */
export type WatchDir = (dir: string, onEvent: (name: string | null) => void, onError: (e: Error) => void) => DirWatcher;

export const watchDir: WatchDir = (dir, onEvent, onError) => {
  const w = fsWatch(dir, { persistent: false }, (_ev, name) => onEvent(typeof name === 'string' && name ? name : null));
  w.on('error', onError);
  return w;
};

export interface DirWatchesOptions {
  watch?: WatchDir;
  /** A directory's statfs type (Linux). */
  statfsType?: (dir: string) => Promise<number>;
  /** Whether a directory's file system supports local OS watch events (macOS). */
  isWatchableFs?: (dir: string) => Promise<boolean>;
  /** A directory's inode, which tells a directory replaced by another. */
  stat?: (dir: string) => Promise<Stats>;
  platform?: string;
  maxDirs?: number;
  rewatchMs?: number;
  throttleMs?: number;
}

interface Dir {
  subs: Set<(name: string | null) => void>;
  watcher?: DirWatcher;
  ino?: number;
  retry?: ReturnType<typeof setTimeout>;
  verify?: ReturnType<typeof setTimeout>;
  settle?: ReturnType<typeof setTimeout>;
  lastVerify: number;
}

/** The agent's watches of directories, shared by its watch streams. */
export class DirWatches {
  private readonly dirs = new Map<string, Dir>();
  private readonly opening = new Map<string, Promise<Dir>>();
  private readonly o: Required<Omit<DirWatchesOptions, 'statfsType' | 'isWatchableFs'>> &
    Pick<DirWatchesOptions, 'statfsType' | 'isWatchableFs'>;

  constructor(o: DirWatchesOptions = {}) {
    const platform = o.platform ?? process.platform;
    const defaultDarwinCheck =
      platform === 'darwin' && !o.watch
        ? async (d: string) => {
            try {
              await statfsAsync(d);
            } catch (e) {
              return errCode(e) === 'ENOENT' || errCode(e) === 'ENOTDIR';
            }
            return darwinIsWatchableFs(d);
          }
        : undefined;
    this.o = {
      watch: o.watch ?? watchDir,
      statfsType: o.statfsType ?? (platform === 'linux' && !o.watch ? async (d) => Number((await statfsAsync(d)).type) : undefined),
      isWatchableFs: o.isWatchableFs ?? defaultDarwinCheck,
      stat: o.stat ?? ((d) => statAsync(d)),
      platform,
      maxDirs: o.maxDirs ?? MAX_WATCHED_DIRS,
      rewatchMs: o.rewatchMs ?? REWATCH_MS,
      throttleMs: o.throttleMs ?? THROTTLE_MS,
    };
  }

  /** The directories watched or looked for now. */
  get size(): number {
    return this.dirs.size;
  }

  /** Calls fn with what changes in dir until the returned function is
   * called; fails with a WatchError code when dir cannot be watched. */
  async subscribe(dir: string, fn: (name: string | null) => void): Promise<() => void> {
    let d = this.dirs.get(dir);
    if (!d) {
      let p = this.opening.get(dir);
      if (!p) {
        p = this.open(dir).finally(() => this.opening.delete(dir));
        this.opening.set(dir, p);
      }
      d = await p;
    }
    d.subs.add(fn);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      d.subs.delete(fn);
      if (d.subs.size === 0 && this.dirs.get(dir) === d) this.drop(dir, d);
    };
  }

  /** Closes every watch (the agent ends). */
  close(): void {
    for (const [dir, d] of [...this.dirs]) this.drop(dir, d);
  }

  private async open(dir: string): Promise<Dir> {
    if (this.dirs.size >= this.o.maxDirs) throw new WatchRefused(DirWatchError.Limit, `more than ${this.o.maxDirs} directories watched`);
    if (this.o.platform === 'linux' && this.o.statfsType) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const type = await Promise.race([
        this.o.statfsType(dir).catch((e) => (errCode(e) === 'ENOENT' || errCode(e) === 'ENOTDIR' ? -1 : -2)),
        new Promise<number>((r) => (timer = setTimeout(() => r(-2), STATFS_MS))),
      ]);
      clearTimeout(timer);
      if (type === -2 || NETWORK_FS_TYPES.has(type))
        throw new WatchRefused(DirWatchError.Unsupported, `${dir}: no file watch on this file system`);
    } else if (this.o.isWatchableFs) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const ok = await Promise.race([
        this.o.isWatchableFs(dir).catch((e) => errCode(e) === 'ENOENT' || errCode(e) === 'ENOTDIR'),
        new Promise<boolean>((r) => (timer = setTimeout(() => r(false), STATFS_MS))),
      ]);
      clearTimeout(timer);
      if (!ok) throw new WatchRefused(DirWatchError.Unsupported, `${dir}: no file watch on this file system`);
    }
    const existing = this.dirs.get(dir);
    if (existing) return existing;
    if (this.dirs.size >= this.o.maxDirs) throw new WatchRefused(DirWatchError.Limit, `more than ${this.o.maxDirs} directories watched`);
    const d: Dir = { subs: new Set(), lastVerify: 0 };
    this.dirs.set(dir, d);
    try {
      await this.attach(dir, d);
    } catch (e) {
      this.dirs.delete(dir);
      throw e;
    }
    return d;
  }

  /** Watches dir for d; a directory not there is looked for again later.
   * Throws a WatchError when the system refuses the watch otherwise (no
   * inotify watches left, no permission). */
  private async attach(dir: string, d: Dir): Promise<void> {
    let ino: number | undefined;
    try {
      ino = (await this.o.stat(dir)).ino;
    } catch {
      // not there (yet)
    }
    if (this.dirs.get(dir) !== d) return;
    if (ino === undefined) return this.later(dir, d);
    try {
      d.watcher = this.o.watch(
        dir,
        (name) => this.event(dir, d, name),
        () => this.lost(dir, d),
      );
      d.ino = ino;
      if (this.o.platform === 'darwin' && this.o.watch === watchDir) {
        clearTimeout(d.settle);
        d.settle = setTimeout(() => {
          d.settle = undefined;
          if (this.dirs.get(dir) === d && d.watcher) for (const fn of d.subs) fn(null);
        }, FSEVENTS_SETTLE_MS);
        d.settle.unref?.();
      }
    } catch (e) {
      const code = errCode(e);
      if (code === 'ENOENT' || code === 'ENOTDIR') return this.later(dir, d);
      throw new WatchRefused(DirWatchError.Unsupported, `${dir}: ${(e as Error).message}`);
    }
  }

  private later(dir: string, d: Dir): void {
    clearTimeout(d.retry);
    d.retry = setTimeout(() => {
      d.retry = undefined;
      if (this.dirs.get(dir) !== d) return;
      void this.attach(dir, d)
        .then(() => {
          // Found again: what is in it may have changed meanwhile.
          if (d.watcher) for (const fn of d.subs) fn(null);
        })
        .catch(() => this.later(dir, d));
    }, this.o.rewatchMs);
  }

  private event(dir: string, d: Dir, name: string | null): void {
    if (this.dirs.get(dir) !== d) return;
    if (d.settle) {
      clearTimeout(d.settle);
      d.settle = undefined;
    }
    for (const fn of d.subs) fn(name);
    // The directory itself may be gone or replaced, which a watch of it
    // does not always say: its inode is checked, at most once per
    // throttleMs.
    if (d.verify) return;
    const wait = Math.max(0, d.lastVerify + this.o.throttleMs - Date.now());
    d.verify = setTimeout(() => {
      d.verify = undefined;
      d.lastVerify = Date.now();
      void this.o.stat(dir).then(
        (st) => st.ino !== d.ino && this.lost(dir, d),
        () => this.lost(dir, d),
      );
    }, wait);
  }

  /** The watch of d no longer follows dir: closed, and dir looked for again. */
  private lost(dir: string, d: Dir): void {
    if (this.dirs.get(dir) !== d || !d.watcher) return;
    clearTimeout(d.settle);
    d.settle = undefined;
    d.watcher.close();
    d.watcher = undefined;
    d.ino = undefined;
    for (const fn of d.subs) fn(null);
    this.later(dir, d);
  }

  private drop(dir: string, d: Dir): void {
    this.dirs.delete(dir);
    clearTimeout(d.retry);
    clearTimeout(d.verify);
    clearTimeout(d.settle);
    d.watcher?.close();
    d.watcher = undefined;
  }
}
