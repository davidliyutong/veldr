// The agent's watches of directories (Rust `machine-io` `dirWatch`: inotify on
// Linux, dynamic FSEvents on macOS with 80 ms settle window), shared by what
// follows paths on the machine (the file explorer's watch streams, git's): a
// directory's watch is shared by every path and stream of the agent that needs
// it and closed with the last of them. One whose directory is not there (yet,
// or any more: removed, or replaced by another) is looked for again every
// REWATCH_MS while it is needed. No watch is made on a network/FUSE file
// system (`machine-sys::is_watchable_fs`), nor past maxDirs directories: those
// are refused with a WatchRefused, and the clients poll. While a file system
// does not answer which of the two it is (a hung mount), the subscription is
// not settled and the clients, not told of a watch yet, poll too.
import type { Stats } from 'node:fs';
import { stat as statAsync } from 'node:fs/promises';
import { errCode } from './guard.ts';
import { dirWatch } from './io.ts';
import type { NativeWatchableFs } from '#shared/native/index.ts';
import { probeWatchableFs } from './sys/fs.ts';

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
/** How long one question to a file system may take before it is asked again
 * (a dead network mount). */
export const STATFS_MS = 3000;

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

export const watchDir: WatchDir = (dir, onEvent, onError) => dirWatch(dir, onEvent, onError, { checkWatchable: false, recursive: false });

export interface DirWatchesOptions {
  watch?: WatchDir;
  /** Whether a directory's file system tells of its changes here; a
   * directory not there is watchable. */
  probe?: (dir: string) => Promise<NativeWatchableFs>;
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
  lastVerify: number;
}

/** The agent's watches of directories, shared by its watch streams. */
export class DirWatches {
  private readonly dirs = new Map<string, Dir>();
  private readonly opening = new Map<string, Promise<Dir>>();
  /** The directories whose file system has not answered yet. */
  private probing = 0;
  private closed = false;
  private readonly o: Required<DirWatchesOptions>;

  constructor(o: DirWatchesOptions = {}) {
    const platform = o.platform ?? process.platform;
    const probed = !o.watch && (platform === 'linux' || platform === 'darwin');
    this.o = {
      watch: o.watch ?? watchDir,
      probe: o.probe ?? (probed ? (d) => probeWatchableFs(d, STATFS_MS) : async () => 'watchable'),
      platform,
      stat: o.stat ?? ((d) => statAsync(d)),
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
   * called; fails with a WatchError code when dir cannot be watched, and does
   * not settle before its file system told which. */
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
    this.closed = true;
    for (const [dir, d] of [...this.dirs]) this.drop(dir, d);
  }

  /** Settles once dir's file system said that it can be watched, asking until
   * it answers: one that hangs says nothing about later. */
  private async probe(dir: string): Promise<void> {
    for (;;) {
      const fs = await this.o.probe(dir);
      if (fs === 'unsupported' || this.closed)
        throw new WatchRefused(DirWatchError.Unsupported, `${dir}: no file watch on this file system`);
      if (fs === 'watchable') return;
      await new Promise((r) => setTimeout(r, this.o.rewatchMs).unref());
    }
  }

  private async open(dir: string): Promise<Dir> {
    if (this.dirs.size + this.probing >= this.o.maxDirs)
      throw new WatchRefused(DirWatchError.Limit, `more than ${this.o.maxDirs} directories watched`);
    this.probing++;
    try {
      await this.probe(dir);
    } finally {
      this.probing--;
    }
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
    d.watcher?.close();
    d.watcher = undefined;
  }
}
