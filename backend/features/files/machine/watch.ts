// Following files for the hub's clients (protocol.ts watch): a preview of
// an image or a PDF loads it again when a build writes it, an editor when
// another program saves its file. A path is followed through a watch of
// its directory (inotify on Linux, FSEvents on macOS), not of the file
// itself, so that a file replaced (written under another name and renamed
// over it, or removed and written again, as compilers and atomic saves do)
// stays followed; VS Code's non-recursive watcher re-attaches to a file
// for the same reason. An event says only that something in the directory
// changed: the path's stat tells what, and a line goes to the hub only when
// the path's state (there or not, size, modification time) differs from
// the one sent last. Events are coalesced (COALESCE_MS, as VS Code's
// watchers coalesce theirs) and a path is statted at most once per
// THROTTLE_MS while a program keeps writing it. A directory's watch is
// shared by every path and stream of the agent that needs it and closed
// with the last of them. One whose directory is not there (yet, or any
// more: removed, or replaced by another) is looked for again every
// REWATCH_MS while it is needed. A directory followed is also watched
// itself, so that a change of what it holds (an entry added, removed,
// renamed or written) is told too: rev counts them. No watch is made on a
// network file system
// (Linux's statfs types), where what other hosts write raises no event,
// nor past maxDirs directories: those paths are refused with a WatchError
// and the clients poll their stat.
import { watch as fsWatch, type Stats } from 'node:fs';
import { realpath as realpathAsync, stat as statAsync, statfs as statfsAsync } from 'node:fs/promises';
import { posix } from 'node:path';
import { darwinIsWatchableFs } from '#machine/sys/fs.ts';
import { MAX_WATCH, WatchError, type Entry, type WatchEvent } from '../protocol.ts';
import { errCode } from './guard.ts';

/** How long the events of a burst are gathered before a stat. */
export const COALESCE_MS = 75;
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

/** Why a directory is not watched (a WatchError), which the path's event
 * tells; never an answer of its own. */
export class WatchRefused extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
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
    if (this.dirs.size >= this.o.maxDirs) throw new WatchRefused(WatchError.Limit, `more than ${this.o.maxDirs} directories watched`);
    if (this.o.platform === 'linux' && this.o.statfsType) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const type = await Promise.race([
        this.o.statfsType(dir).catch((e) => (errCode(e) === 'ENOENT' || errCode(e) === 'ENOTDIR' ? -1 : -2)),
        new Promise<number>((r) => (timer = setTimeout(() => r(-2), STATFS_MS))),
      ]);
      clearTimeout(timer);
      if (type === -2 || NETWORK_FS_TYPES.has(type))
        throw new WatchRefused(WatchError.Unsupported, `${dir}: no file watch on this file system`);
    } else if (this.o.isWatchableFs) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const ok = await Promise.race([
        this.o.isWatchableFs(dir).catch((e) => errCode(e) === 'ENOENT' || errCode(e) === 'ENOTDIR'),
        new Promise<boolean>((r) => (timer = setTimeout(() => r(false), STATFS_MS))),
      ]);
      clearTimeout(timer);
      if (!ok) throw new WatchRefused(WatchError.Unsupported, `${dir}: no file watch on this file system`);
    }
    const existing = this.dirs.get(dir);
    if (existing) return existing;
    if (this.dirs.size >= this.o.maxDirs) throw new WatchRefused(WatchError.Limit, `more than ${this.o.maxDirs} directories watched`);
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
      throw new WatchRefused(WatchError.Unsupported, `${dir}: ${(e as Error).message}`);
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

export interface WatchSessionOptions {
  dirs: DirWatches;
  /** A path as the client names it made absolute (env.expand). */
  expand: (p: string) => string;
  /** A path's state, as the stat action answers it (its path as given). */
  stat: (p: string) => Promise<Entry>;
  /** Writes an event on the stream. */
  send: (ev: WatchEvent) => void;
  /** Resolves symbolic links so target edits raise events too. */
  realpath?: (p: string) => Promise<string>;
  max?: number;
  coalesceMs?: number;
  throttleMs?: number;
}

interface Watched {
  path: string;
  base: string;
  unsubscribe?: () => void;
  /** Extra parent watch when path resolves through a symbolic link. */
  targetPath?: string;
  targetUnsub?: () => void;
  /** The state sent last, as a key. */
  last?: string;
  timer?: ReturnType<typeof setTimeout>;
  lastStat: number;
  statting: boolean;
  again: boolean;
  closed: boolean;
  /** A directory's own watch, and the changes seen in it. */
  insideDir?: string;
  inside?: () => void;
  rev: number;
  abs: string;
}

const stateKey = (e: Entry, rev: number) => (e.exists ? `${e.size}:${e.mtime}:${e.is_dir ? `d${rev}` : 'f'}` : 'gone');

/** The paths one watch stream follows. */
export class WatchSession {
  private readonly paths = new Map<string, Watched>();
  private readonly o: Required<WatchSessionOptions>;

  constructor(o: WatchSessionOptions) {
    this.o = {
      max: MAX_WATCH,
      coalesceMs: COALESCE_MS,
      throttleMs: THROTTLE_MS,
      realpath: (p) => realpathAsync(p),
      ...o,
    };
  }

  get size(): number {
    return this.paths.size;
  }

  /** Follows p: its state is sent now and when it changes; a path that
   * cannot be followed is answered with its WatchError. */
  async add(p: string): Promise<void> {
    if (this.paths.has(p)) return;
    const refuse = (error: string) => this.o.send({ path: p, exists: false, size: 0, mtime: 0, error });
    if (this.paths.size >= this.o.max) return refuse(WatchError.Limit);
    let abs: string;
    try {
      abs = this.o.expand(p);
    } catch {
      return refuse(WatchError.Unsupported);
    }
    const w: Watched = { path: p, abs, base: posix.basename(abs), lastStat: 0, statting: false, again: false, closed: false, rev: 0 };
    this.paths.set(p, w);
    try {
      const unsubscribe = await this.o.dirs.subscribe(posix.dirname(abs), (name) => {
        if (name === null || name === w.base) this.schedule(w);
      });
      if (w.closed) return unsubscribe();
      w.unsubscribe = unsubscribe;
    } catch (e) {
      if (this.paths.get(p) === w) this.paths.delete(p);
      if (!w.closed) refuse(e instanceof WatchRefused ? e.code : WatchError.Unsupported);
      return;
    }
    await this.check(w, true);
  }

  /** Stops following p. */
  remove(p: string): void {
    const w = this.paths.get(p);
    if (!w) return;
    this.paths.delete(p);
    this.end(w);
  }

  /** Stops following every path (the stream ended). */
  close(): void {
    for (const w of this.paths.values()) this.end(w);
    this.paths.clear();
  }

  private end(w: Watched): void {
    w.closed = true;
    clearTimeout(w.timer);
    w.timer = undefined;
    w.unsubscribe?.();
    w.unsubscribe = undefined;
    w.targetUnsub?.();
    w.targetUnsub = undefined;
    w.targetPath = undefined;
    w.inside?.();
    w.inside = undefined;
    w.insideDir = undefined;
  }

  /** Follows a symbolic link's resolved parent directory so mutations to the
   * link target also wake w. Returns a WatchError code if the target cannot be watched. */
  private async syncTarget(w: Watched, real: string | undefined): Promise<string | undefined> {
    const want = real && real !== w.abs ? real : undefined;
    if (want === w.targetPath) return undefined;
    w.targetUnsub?.();
    w.targetUnsub = undefined;
    w.targetPath = undefined;
    if (!want || w.closed) return undefined;
    const targetBase = posix.basename(want);
    try {
      const off = await this.o.dirs.subscribe(posix.dirname(want), (name) => {
        if (name === null || name === targetBase) this.schedule(w);
      });
      if (w.closed) {
        off();
        return undefined;
      }
      w.targetPath = want;
      w.targetUnsub = off;
      return undefined;
    } catch (e) {
      return e instanceof WatchRefused ? e.code : WatchError.Unsupported;
    }
  }

  /** Watches what directory w holds, or stops when it is no directory.
   * Returns a WatchError code if the directory itself cannot be watched
   * (e.g. MAX_WATCHED_DIRS reached or a sub-mount on an unsupported FS),
   * degrading cleanly to polling instead of silently missing child changes. */
  private async syncInside(w: Watched, dir: boolean, realDir: string): Promise<string | undefined> {
    if (!dir) {
      w.inside?.();
      w.inside = undefined;
      w.insideDir = undefined;
      return undefined;
    }
    if (w.inside && w.insideDir === realDir) return undefined;
    w.inside?.();
    w.inside = undefined;
    w.insideDir = undefined;
    try {
      const off = await this.o.dirs.subscribe(realDir, () => {
        w.rev++;
        this.schedule(w);
      });
      if (w.closed) {
        off();
        return undefined;
      }
      w.inside = off;
      w.insideDir = realDir;
      return undefined;
    } catch (e) {
      return e instanceof WatchRefused ? e.code : WatchError.Unsupported;
    }
  }

  private schedule(w: Watched): void {
    if (w.closed) return;
    if (w.statting) {
      w.again = true;
      return;
    }
    if (w.timer) return;
    const wait = Math.max(this.o.coalesceMs, w.lastStat + this.o.throttleMs - Date.now());
    w.timer = setTimeout(() => {
      w.timer = undefined;
      void this.check(w, false);
    }, wait);
  }

  /** Degrades w when a child/symlink target directory cannot be watched. */
  private degrade(w: Watched, error: string): void {
    if (w.closed) return;
    if (this.paths.get(w.path) === w) this.paths.delete(w.path);
    this.end(w);
    this.o.send({ path: w.path, exists: false, size: 0, mtime: 0, error });
  }

  /** Stats w and sends its state when it changed (always with first). */
  private async check(w: Watched, first: boolean): Promise<void> {
    if (w.closed) return;
    w.statting = true;
    w.lastStat = Date.now();
    let e: Entry;
    let real: string | undefined;
    try {
      [e, real] = await Promise.all([this.o.stat(w.path), this.o.realpath(w.abs).catch(() => undefined)]);
    } catch {
      e = { path: w.path, exists: false, size: 0, mtime: 0, error: 'failed' };
    } finally {
      w.statting = false;
    }
    if (w.closed) return;
    // A state not known (a stat that failed or timed out) is no change.
    if (!e.error) {
      const targetErr = await this.syncTarget(w, e.exists ? real : undefined);
      if (w.closed) return;
      if (targetErr) return this.degrade(w, targetErr);
      const insideErr = await this.syncInside(w, e.exists && !!e.is_dir, real ?? w.abs);
      if (w.closed) return;
      if (insideErr) return this.degrade(w, insideErr);
      const key = stateKey(e, w.rev);
      if (first || key !== w.last) {
        w.last = key;
        this.o.send({ ...e, path: w.path, ...(e.is_dir ? { rev: w.rev } : {}) });
      }
    } else if (first) {
      this.o.send({ ...e, path: w.path });
    }
    if (w.again) {
      w.again = false;
      this.schedule(w);
    }
  }
}
