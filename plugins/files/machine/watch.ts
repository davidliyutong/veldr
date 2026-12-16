// Following files for the hub's clients (protocol.ts watch): a preview of
// an image or a PDF loads it again when a build writes it, an editor when
// another program saves its file. A path is followed through a watch of
// its directory (#machine/dirwatch.ts), not of the file itself, so that a
// file replaced (written under another name and renamed over it, or removed
// and written again, as compilers and atomic saves do) stays followed; VS
// Code's non-recursive watcher re-attaches to a file for the same reason.
// An event says only that something in the directory changed: the path's
// stat tells what, and a line goes to the hub only when the path's state
// (there or not, size, modification time) differs from the one sent last.
// Events are coalesced (COALESCE_MS, as VS Code's watchers coalesce theirs)
// and a path is statted at most once per THROTTLE_MS while a program keeps
// writing it. A directory followed is also watched itself, so that a change
// of what it holds (an entry added, removed, renamed or written) is told
// too: rev counts them. A path whose directory is not watched (a network
// file system, too many directories) is refused with a WatchError, and the
// clients poll its stat.
import { realpath as realpathAsync } from 'node:fs/promises';
import { posix } from 'node:path';
import { THROTTLE_MS, WatchRefused, type DirWatches } from '../../../backend/machine/dirwatch.ts';
import { MAX_WATCH, WatchError, type Entry, type WatchEvent } from '../protocol.ts';

/** How long the events of a burst are gathered before a stat. */
export const COALESCE_MS = 75;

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

const stateKey = (e: Entry, rev: number) => (e.exists ? `${e.size}:${e.mtime}:${e.is_dir ? `d${rev}` : 'f' + (e.stamp ?? '')}` : 'gone');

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
