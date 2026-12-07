// The hub's side of following Git repositories for its pages (protocol.ts
// watchStream): a page names the repositories of a machine it shows
// (git.watch on /ws, its whole set each time), and the hub follows their
// union through one watchStream per machine, opened while any repository of
// the machine is followed and closed with the last. Older nodes refuse
// watchStream with bad_params ("unknown action") and clients fall back to
// polling.
import { readLine } from '#shared/proto/agentproto/index.ts';
import { writeLine } from '#shared/lib/streamio.ts';
import { closeStream, type AgentStream } from '#kernel/machines/transport/session.ts';
import { GitWatchError, MAX_GIT_WATCH, MAX_GIT_WATCH_PATH, gitWatchEvent, type GitWatchCommand, type GitWatchEvent } from './protocol.ts';

export const MAX_PAGE_GIT_WATCHES = 32;
export const GIT_RETRY_MS = 1000;
export const GIT_MAX_RETRY_MS = 30_000;
const STABLE_MS = 10_000;

export const GitNotWatched = {
  ...GitWatchError,
  Denied: 'denied',
  Offline: 'offline',
} as const;

export type GitWatchMessage =
  | {
      t: 'watch';
      repo: string;
      state: 'watching' | (typeof GitNotWatched)[keyof typeof GitNotWatched];
      degraded?: boolean;
    }
  | {
      t: 'change';
      repo: string;
      token: string;
      refs: string;
      config: string;
      worktreeRev: number;
      degraded?: boolean;
    };

export interface GitWatcher {
  send(m: string, data: GitWatchMessage): void;
  may(m: string, repo?: string): boolean;
}

export class GitWatchUnsupported extends Error {}

export interface GitWatchesOptions {
  ready(id: string): boolean;
  open(id: string, signal: AbortSignal): Promise<AgentStream>;
  maxPerPage?: number;
  maxPerMachine?: number;
  retryMs?: number;
  maxRetryMs?: number;
}

const validRepo = (p: unknown): p is string => typeof p === 'string' && p.length > 0 && p.length <= MAX_GIT_WATCH_PATH;

export class GitWatches {
  private readonly machines = new Map<string, MachineGitWatch>();
  private readonly subs = new Map<GitWatcher, Map<string, Set<string>>>();
  private readonly o: Required<GitWatchesOptions>;

  constructor(o: GitWatchesOptions) {
    this.o = {
      maxPerPage: MAX_PAGE_GIT_WATCHES,
      maxPerMachine: MAX_GIT_WATCH,
      retryMs: GIT_RETRY_MS,
      maxRetryMs: GIT_MAX_RETRY_MS,
      ...o,
    };
  }

  followed(m: string): string[] {
    return [...(this.machines.get(m)?.repos.keys() ?? [])];
  }

  set(w: GitWatcher, m: string, repos: readonly unknown[]): void {
    const want = new Set<string>();
    const refused: Array<[string, GitWatchMessage & { t: 'watch' }]> = [];
    const allowed = w.may(m);
    for (const r of repos) {
      if (!validRepo(r) || want.has(r)) continue;
      if (!allowed) refused.push([r, { t: 'watch', repo: r, state: GitNotWatched.Denied }]);
      else if (want.size >= this.o.maxPerPage) refused.push([r, { t: 'watch', repo: r, state: GitNotWatched.Limit }]);
      else if (!w.may(m, r)) refused.push([r, { t: 'watch', repo: r, state: GitNotWatched.Denied }]);
      else want.add(r);
    }
    let mine = this.subs.get(w);
    const had = mine?.get(m) ?? new Set<string>();
    const mw = this.machine(m);
    for (const r of had) if (!want.has(r)) mw.unsub(w, r);
    const now = new Set<string>();
    for (const r of want) {
      if (had.has(r) || mw.sub(w, r)) now.add(r);
      else refused.push([r, { t: 'watch', repo: r, state: GitNotWatched.Limit }]);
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

  drop(w: GitWatcher): void {
    const mine = this.subs.get(w);
    if (!mine) return;
    this.subs.delete(w);
    for (const [m, repos] of mine) {
      const mw = this.machines.get(m);
      for (const r of repos) mw?.unsub(w, r);
      this.gc(m);
    }
  }

  machineChanged(id: string): void {
    this.machines.get(id)?.wake(true);
  }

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

  close(): void {
    for (const mw of this.machines.values()) mw.close();
    this.machines.clear();
    this.subs.clear();
  }

  private revoke(w: GitWatcher, m: string): void {
    const mine = this.subs.get(w);
    const repos = mine?.get(m);
    if (!mine || !repos) return;
    mine.delete(m);
    if (!mine.size) this.subs.delete(w);
    const mw = this.machines.get(m);
    for (const r of repos) {
      mw?.unsub(w, r);
      w.send(m, { t: 'watch', repo: r, state: GitNotWatched.Denied });
    }
    this.gc(m);
  }

  private machine(m: string): MachineGitWatch {
    let mw = this.machines.get(m);
    if (!mw) {
      mw = new MachineGitWatch(m, this.o, (w) => this.revoke(w, m));
      this.machines.set(m, mw);
    }
    return mw;
  }

  private gc(m: string): void {
    const mw = this.machines.get(m);
    if (mw && mw.repos.size === 0) {
      mw.close();
      this.machines.delete(m);
    }
  }
}

interface FollowedRepo {
  subs: Set<GitWatcher>;
  last?: GitWatchEvent;
  watching: boolean;
  degraded: boolean;
  refused?: string;
}

class MachineGitWatch {
  readonly repos = new Map<string, FollowedRepo>();
  private conn?: AgentStream;
  private running = false;
  private closed = false;
  private unsupported = false;
  private ac?: AbortController;
  private wakeUp?: () => void;
  private readonly id: string;
  private readonly o: Required<GitWatchesOptions>;
  private readonly revoke: (w: GitWatcher) => void;

  constructor(id: string, o: Required<GitWatchesOptions>, revoke: (w: GitWatcher) => void) {
    this.id = id;
    this.o = o;
    this.revoke = revoke;
  }

  sub(w: GitWatcher, r: string): boolean {
    let f = this.repos.get(r);
    if (!f) {
      if (this.repos.size >= this.o.maxPerMachine) return false;
      f = { subs: new Set(), watching: false, degraded: false };
      this.repos.set(r, f);
      this.write({ add: [r] });
    }
    f.subs.add(w);
    if (this.unsupported) w.send(this.id, { t: 'watch', repo: r, state: GitNotWatched.Unsupported });
    else if (f.refused) w.send(this.id, { t: 'watch', repo: r, state: f.refused as typeof GitWatchError.Limit });
    else if (f.watching) {
      w.send(this.id, { t: 'watch', repo: r, state: 'watching', ...(f.degraded ? { degraded: true } : {}) });
      if (f.last && f.last.token) w.send(this.id, toChange(f.last));
    }
    this.run();
    return true;
  }

  unsub(w: GitWatcher, r: string): void {
    const f = this.repos.get(r);
    if (!f) return;
    f.subs.delete(w);
    if (f.subs.size) return;
    this.repos.delete(r);
    this.write({ remove: [r] });
    if (!this.repos.size) this.stop();
  }

  wake(reconnected = false): void {
    if (reconnected) this.unsupported = false;
    const fn = this.wakeUp;
    this.wakeUp = undefined;
    fn?.();
  }

  close(): void {
    this.closed = true;
    this.repos.clear();
    this.stop();
  }

  private stop(): void {
    this.ac?.abort();
    this.wake();
  }

  private write(cmd: GitWatchCommand): void {
    const conn = this.conn;
    if (conn) void writeLine(conn.stream, cmd).catch(() => conn.stream.destroy());
  }

  private tell(f: FollowedRepo, r: string, msg: GitWatchMessage): void {
    for (const w of [...f.subs]) {
      if (!w.may(this.id, r)) this.revoke(w);
      else w.send(this.id, msg);
    }
  }

  private tellAll(state: (typeof GitNotWatched)[keyof typeof GitNotWatched]): void {
    for (const [r, f] of this.repos) {
      f.watching = false;
      f.degraded = false;
      if (!f.refused || state === GitNotWatched.Unsupported) this.tell(f, r, { t: 'watch', repo: r, state });
    }
  }

  private run(): void {
    if (this.running || this.closed) return;
    this.running = true;
    void this.loop().finally(() => {
      this.running = false;
      if (this.repos.size && !this.closed) this.run();
    });
  }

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
    while (this.repos.size && !this.closed) {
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
        if (!this.repos.size || this.closed) return;
        if (e instanceof GitWatchUnsupported) {
          this.unsupported = true;
          this.tellAll(GitNotWatched.Unsupported);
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
        this.write({ add: [...this.repos.keys()] });
        for (;;) {
          const ev = gitWatchEvent.safeParse(await readLine<unknown>(conn.reader));
          if (!ev.success) break;
          this.event(ev.data);
        }
      } catch {
        // Stream ended.
      } finally {
        ac.signal.removeEventListener('abort', end);
        this.conn = undefined;
        conn.reader.release();
        closeStream(conn.stream);
      }
      if (!this.repos.size || this.closed) return;
      for (const f of this.repos.values()) f.refused = undefined;
      this.tellAll(GitNotWatched.Offline);
      if (Date.now() - openedAt >= STABLE_MS) retry = this.o.retryMs;
      await this.sleep(retry);
      retry = Math.min(retry * 2, this.o.maxRetryMs);
    }
  }

  private event(ev: GitWatchEvent): void {
    const f = this.repos.get(ev.repo);
    if (!f) return;
    if (ev.error === GitWatchError.Unsupported || ev.error === GitWatchError.Limit || ev.error === GitWatchError.NotRepo) {
      f.watching = false;
      f.degraded = false;
      f.refused = ev.error;
      this.tell(f, ev.repo, { t: 'watch', repo: ev.repo, state: ev.error });
      return;
    }
    if (ev.error) return;
    const degraded = !!ev.degraded;
    if (!f.watching || f.degraded !== degraded) {
      f.watching = true;
      f.degraded = degraded;
      this.tell(f, ev.repo, { t: 'watch', repo: ev.repo, state: 'watching', ...(degraded ? { degraded: true } : {}) });
    }
    if (!ev.token) return;
    f.last = ev;
    this.tell(f, ev.repo, toChange(ev));
  }
}

const toChange = (e: GitWatchEvent): GitWatchMessage => ({
  t: 'change',
  repo: e.repo,
  token: e.token ?? '',
  refs: e.refs ?? e.token ?? '',
  config: e.config ?? e.token ?? '',
  worktreeRev: e.worktreeRev ?? 0,
  ...(e.degraded ? { degraded: true } : {}),
});
