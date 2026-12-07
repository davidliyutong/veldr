// The hub's side of following files for its pages (protocol.ts watch,
// docs/features/28-file-explorer.md): a page names the paths of a machine
// it shows (files.watch on /ws, its whole set each time), and the hub
// follows the union of what its pages name through one watch stream per
// machine, opened while any path of the machine is followed and closed
// with the last. What the node says of a path goes to the pages that
// follow it, each checked again when it is sent (their level on the
// machine, the hub's own files), as {t: 'plugin', plugin: 'files', m,
// data} with data a WatchMessage. A path the hub does not follow (a node
// of an earlier release, a file system without watches, a limit, a
// machine not connected, a page that may not) is told as such: the page
// polls its stat as it did before. A page follows at most MAX_PAGE_WATCHES
// paths of a machine, a machine at most MAX_WATCH; a stream that breaks is
// opened again with backoff while paths are followed, and once the machine
// is connected again.
import { readLine } from '#shared/proto/agentproto/index.ts';
import { closeStream, type AgentStream } from '#kernel/machines/transport/session.ts';
import { MAX_WATCH, MAX_WATCH_PATH, WatchError, watchEvent, type Entry, type WatchCommand, type WatchEvent } from './protocol.ts';
import { writeLine } from '#shared/lib/streamio.ts';

/** Bounds the paths of a machine one page follows. */
export const MAX_PAGE_WATCHES = 256;
/** The first wait before a watch stream is opened again; it doubles up to
 * MAX_RETRY_MS while it keeps failing. */
export const RETRY_MS = 1000;
export const MAX_RETRY_MS = 30_000;
/** A stream open this long counts as working: the next wait starts over. */
const STABLE_MS = 10_000;

/** Why a path is not followed for a page: it polls the path's stat. */
export const NotWatched = {
  ...WatchError,
  /** The page may not read the path (its level, the hub's own files). */
  Denied: 'denied',
  /** No stream to the machine's node now (not connected, or opening). */
  Offline: 'offline',
} as const;

/** What the hub tells a page of a path it follows. */
export type WatchMessage =
  | { t: 'watch'; path: string; state: 'watching' | (typeof NotWatched)[keyof typeof NotWatched] }
  | { t: 'change'; path: string; exists: boolean; size: number; mtime: number; rev?: number };

/** A page, as the watches see it. */
export interface Watcher {
  send(m: string, data: WatchMessage): void;
  /** Whether it may follow paths of machine m now, or path of it. */
  may(m: string, path?: string): boolean;
}

/** A node that does not serve the watch action. */
export class WatchUnsupported extends Error {}

export interface FileWatchesOptions {
  /** Whether machine id is connected to its node. */
  ready(id: string): boolean;
  /** Opens a watch stream on machine id (WatchUnsupported for a node of
   * an earlier release). */
  open(id: string, signal: AbortSignal): Promise<AgentStream>;
  maxPerPage?: number;
  maxPerMachine?: number;
  retryMs?: number;
  maxRetryMs?: number;
}

const validPath = (p: unknown): p is string => typeof p === 'string' && p.length > 0 && p.length <= MAX_WATCH_PATH;

/** The watches of the hub's pages. */
export class FileWatches {
  private readonly machines = new Map<string, MachineWatch>();
  private readonly subs = new Map<Watcher, Map<string, Set<string>>>();
  private readonly o: Required<FileWatchesOptions>;

  constructor(o: FileWatchesOptions) {
    this.o = { maxPerPage: MAX_PAGE_WATCHES, maxPerMachine: MAX_WATCH, retryMs: RETRY_MS, maxRetryMs: MAX_RETRY_MS, ...o };
  }

  /** The paths followed on machine m (tests, diagnostics). */
  followed(m: string): string[] {
    return [...(this.machines.get(m)?.paths.keys() ?? [])];
  }

  /** w follows paths of machine m, and no other path of m. */
  set(w: Watcher, m: string, paths: readonly unknown[]): void {
    const want = new Set<string>();
    const refused: Array<[string, WatchMessage & { t: 'watch' }]> = [];
    const allowed = w.may(m);
    for (const p of paths) {
      if (!validPath(p) || want.has(p)) continue;
      if (!allowed) refused.push([p, { t: 'watch', path: p, state: NotWatched.Denied }]);
      else if (want.size >= this.o.maxPerPage) refused.push([p, { t: 'watch', path: p, state: NotWatched.Limit }]);
      else if (!w.may(m, p)) refused.push([p, { t: 'watch', path: p, state: NotWatched.Denied }]);
      else want.add(p);
    }
    let mine = this.subs.get(w);
    const had = mine?.get(m) ?? new Set<string>();
    const mw = this.machine(m);
    for (const p of had) if (!want.has(p)) mw.unsub(w, p);
    const now = new Set<string>();
    for (const p of want) {
      if (had.has(p) || mw.sub(w, p)) now.add(p);
      else refused.push([p, { t: 'watch', path: p, state: NotWatched.Limit }]);
    }
    if (now.size) {
      if (!mine) this.subs.set(w, (mine = new Map()));
      mine.set(m, now);
    } else if (mine) {
      mine.delete(m);
      if (!mine.size) this.subs.delete(w);
    }
    this.gc(m);
    for (const [, msg] of refused) w.send(m, msg);
  }

  /** w follows nothing any more (the page went). */
  drop(w: Watcher): void {
    const mine = this.subs.get(w);
    if (!mine) return;
    this.subs.delete(w);
    for (const [m, paths] of mine) {
      const mw = this.machines.get(m);
      for (const p of paths) mw?.unsub(w, p);
      this.gc(m);
    }
  }

  /** Machine id connected or went: a watch waiting for it tries now (a node
   * that took over may serve watch where the one before did not). */
  machineChanged(id: string): void {
    this.machines.get(id)?.wake(true);
  }

  /** Machine id was removed: nothing of it is followed any more. */
  forget(id: string): void {
    const mw = this.machines.get(id);
    if (!mw) return;
    for (const [w, mine] of this.subs) {
      mine.delete(id);
      if (!mine.size) this.subs.delete(w);
    }
    mw.close();
    this.machines.delete(id);
  }

  /** Re-stats and pushes updates for subscribed paths on machine id that are
   * not currently live-watched by the node (e.g. network file systems, older
   * nodes, or over-limit paths) when a Hub route mutates candidatePaths. */
  nudgeUnwatched(id: string, candidatePaths: readonly string[], stat: (paths: string[]) => Promise<readonly Entry[]>): void {
    const mw = this.machines.get(id);
    if (!mw) return;
    mw.nudgeUnwatched(candidatePaths, stat);
  }

  /** Stops every watch (the hub ends). */
  close(): void {
    for (const mw of this.machines.values()) mw.close();
    this.machines.clear();
    this.subs.clear();
  }

  /** Called by a machine's watch for a page that may no longer follow it. */
  private revoke(w: Watcher, m: string): void {
    const mine = this.subs.get(w);
    const paths = mine?.get(m);
    if (!mine || !paths) return;
    mine.delete(m);
    if (!mine.size) this.subs.delete(w);
    const mw = this.machines.get(m);
    for (const p of paths) {
      mw?.unsub(w, p);
      w.send(m, { t: 'watch', path: p, state: NotWatched.Denied });
    }
    this.gc(m);
  }

  private machine(m: string): MachineWatch {
    let mw = this.machines.get(m);
    if (!mw) {
      mw = new MachineWatch(m, this.o, (w) => this.revoke(w, m));
      this.machines.set(m, mw);
    }
    return mw;
  }

  private gc(m: string): void {
    const mw = this.machines.get(m);
    if (mw && mw.paths.size === 0) {
      mw.close();
      this.machines.delete(m);
    }
  }
}

interface Followed {
  subs: Set<Watcher>;
  /** The path's state the node told last. */
  last?: WatchEvent;
  watching: boolean;
  /** Why the node does not follow it (WatchError). */
  refused?: string;
}

/** The paths followed on one machine, and its watch stream. */
class MachineWatch {
  readonly paths = new Map<string, Followed>();
  private conn?: AgentStream;
  private running = false;
  private closed = false;
  private unsupported = false;
  private ac?: AbortController;
  private wakeUp?: () => void;
  private readonly id: string;
  private readonly o: Required<FileWatchesOptions>;
  private readonly revoke: (w: Watcher) => void;

  constructor(id: string, o: Required<FileWatchesOptions>, revoke: (w: Watcher) => void) {
    this.id = id;
    this.o = o;
    this.revoke = revoke;
  }

  /** w follows p; false when the machine follows as many paths as it may. */
  sub(w: Watcher, p: string): boolean {
    let f = this.paths.get(p);
    if (!f) {
      if (this.paths.size >= this.o.maxPerMachine) return false;
      f = { subs: new Set(), watching: false };
      this.paths.set(p, f);
      this.write({ add: [p] });
    }
    f.subs.add(w);
    // What is known of it already.
    if (this.unsupported) w.send(this.id, { t: 'watch', path: p, state: NotWatched.Unsupported });
    else if (f.refused) w.send(this.id, { t: 'watch', path: p, state: f.refused as typeof WatchError.Limit });
    else if (f.watching) {
      w.send(this.id, { t: 'watch', path: p, state: 'watching' });
      if (f.last) w.send(this.id, change(f.last));
    }
    this.run();
    return true;
  }

  unsub(w: Watcher, p: string): void {
    const f = this.paths.get(p);
    if (!f) return;
    f.subs.delete(w);
    if (f.subs.size) return;
    this.paths.delete(p);
    this.write({ remove: [p] });
    if (!this.paths.size) this.stop();
  }

  wake(reconnected = false): void {
    if (reconnected) this.unsupported = false;
    const f = this.wakeUp;
    this.wakeUp = undefined;
    f?.();
  }

  close(): void {
    this.closed = true;
    this.paths.clear();
    this.stop();
  }

  nudgeUnwatched(candidatePaths: readonly string[], stat: (paths: string[]) => Promise<readonly Entry[]>): void {
    if (this.closed || !this.paths.size) return;
    const targets = new Set<string>();
    for (const raw of candidatePaths) {
      if (!raw) continue;
      const clean = raw.replace(/\/+$/, '') || '/';
      if (this.paths.get(clean)?.watching === false) targets.add(clean);
      const slash = clean.lastIndexOf('/');
      const parent = slash > 0 ? clean.slice(0, slash) : '/';
      if (this.paths.get(parent)?.watching === false) targets.add(parent);
    }
    if (!targets.size) return;
    void stat([...targets])
      .then((entries) => {
        if (this.closed) return;
        for (const e of entries) {
          if (e.error) continue;
          const f = this.paths.get(e.path);
          if (!f || f.watching) continue;
          const nextRev = e.is_dir ? (f.last?.rev ?? 0) + 1 : undefined;
          const ev: WatchEvent = { ...e, ...(nextRev !== undefined ? { rev: nextRev } : {}) };
          f.last = ev;
          this.tell(f, e.path, change(ev));
        }
      })
      .catch(() => {});
  }

  private stop(): void {
    this.ac?.abort();
    this.wake();
  }

  private write(cmd: WatchCommand): void {
    const conn = this.conn;
    if (conn) void writeLine(conn.stream, cmd).catch(() => conn.stream.destroy());
  }

  private tell(f: Followed, p: string, msg: WatchMessage): void {
    for (const w of [...f.subs]) {
      if (!w.may(this.id, p)) this.revoke(w);
      else w.send(this.id, msg);
    }
  }

  private tellAll(state: (typeof NotWatched)[keyof typeof NotWatched]): void {
    for (const [p, f] of this.paths) {
      f.watching = false;
      if (!f.refused || state === NotWatched.Unsupported) this.tell(f, p, { t: 'watch', path: p, state });
    }
  }

  private run(): void {
    if (this.running || this.closed) return;
    this.running = true;
    void this.loop().finally(() => {
      this.running = false;
      if (this.paths.size && !this.closed) this.run();
    });
  }

  /** Resolves after ms (forever without), or when woken. */
  private sleep(ms?: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = ms === undefined ? undefined : setTimeout(() => done(), ms);
      const done = () => {
        clearTimeout(timer);
        if (this.wakeUp === done) this.wakeUp = undefined;
        resolve();
      };
      this.wakeUp = done;
    });
  }

  private async loop(): Promise<void> {
    let retry = this.o.retryMs;
    while (this.paths.size && !this.closed) {
      if (this.unsupported || !this.o.ready(this.id)) {
        await this.sleep();
        continue;
      }
      const ac = new AbortController();
      this.ac = ac;
      let conn: AgentStream;
      try {
        conn = await this.o.open(this.id, ac.signal);
      } catch (e) {
        if (!this.paths.size || this.closed) return;
        if (e instanceof WatchUnsupported) {
          this.unsupported = true;
          this.tellAll(NotWatched.Unsupported);
          continue;
        }
        await this.sleep(retry);
        retry = Math.min(retry * 2, this.o.maxRetryMs);
        continue;
      }
      const openedAt = Date.now();
      const end = () => conn.stream.destroy();
      ac.signal.addEventListener('abort', end, { once: true });
      this.conn = conn;
      try {
        if (ac.signal.aborted) throw new Error('stopped');
        this.write({ add: [...this.paths.keys()] });
        for (;;) {
          const ev = watchEvent.safeParse(await readLine<unknown>(conn.reader));
          if (!ev.success) break;
          this.event(ev.data);
        }
      } catch {
        // The stream ended.
      } finally {
        ac.signal.removeEventListener('abort', end);
        this.conn = undefined;
        conn.reader.release();
        closeStream(conn.stream);
      }
      if (!this.paths.size || this.closed) return;
      // Polled while the stream is down; a stream opened again tells each
      // path's state anew.
      for (const f of this.paths.values()) f.refused = undefined;
      this.tellAll(NotWatched.Offline);
      if (Date.now() - openedAt >= STABLE_MS) retry = this.o.retryMs;
      await this.sleep(retry);
      retry = Math.min(retry * 2, this.o.maxRetryMs);
    }
  }

  private event(ev: WatchEvent): void {
    const f = this.paths.get(ev.path);
    if (!f) return;
    if (ev.error === WatchError.Unsupported || ev.error === WatchError.Limit) {
      f.watching = false;
      f.refused = ev.error;
      this.tell(f, ev.path, { t: 'watch', path: ev.path, state: ev.error });
      return;
    }
    if (!f.watching) {
      f.watching = true;
      this.tell(f, ev.path, { t: 'watch', path: ev.path, state: 'watching' });
    }
    // A state not known (a stat that failed) changes nothing.
    if (ev.error) return;
    f.last = ev;
    this.tell(f, ev.path, change(ev));
  }
}

const change = (e: WatchEvent): WatchMessage => ({
  t: 'change',
  path: e.path,
  exists: e.exists,
  size: e.size,
  mtime: e.mtime,
  ...(e.rev !== undefined ? { rev: e.rev } : {}),
});
