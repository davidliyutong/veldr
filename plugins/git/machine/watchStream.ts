// Event-driven repository watcher on the machine side (protocol.ts watchStream):
// follows a repository's .git metadata directories (HEAD, index, refs, logs,
// reftable, worktrees, config) via shared DirWatches so watch(root) runs only
// when .git actually changes on disk, and watches the working tree (a single
// recursive FSEvents stream on macOS; budgeted non-ignored directory watches on
// Linux, marking `degraded: true` past the directory budget or on unsupported
// mounts). Every OS watcher is owned by the stream and closed on remove/end.
import { watch as fsWatch } from 'node:fs';
import { statfs as statfsAsync } from 'node:fs/promises';
import { posix } from 'node:path';
import { Fail } from '../../../backend/shared/lib/fail.ts';
import { DirWatches, NETWORK_FS_TYPES, WatchRefused, type DirWatcher } from '../../../backend/machine/dirwatch.ts';
import { darwinIsWatchableFs } from '../../../backend/machine/sys/fs.ts';
import { folders } from '../../../backend/machine/sys/dirnames.ts';
import { GitWatchError, MAX_GIT_WATCH, type GitWatchEvent } from '../protocol.ts';
import { watch as readWatchTokens } from './read.ts';
import { gitDirs } from './repo.ts';
import { SKIPPED_DIRS } from './repos.ts';

export const GIT_COALESCE_MS = 100;
export const GIT_THROTTLE_MS = 250;
export const WORKTREE_COALESCE_MS = 250;
export const WORKTREE_THROTTLE_MS = 500;
export const MAX_GIT_WATCHED_DIRS = 512;
export const MAX_META_DIRS_PER_REPO = 32;
export const MAX_LINUX_WORKTREE_DIRS = 64;

const EXTRA_IGNORED_DIRS = new Set(['.next', '.nuxt', '.svelte-kit', '.turbo', 'coverage', 'out']);

function isIgnoredSegment(seg: string): boolean {
  return !seg || seg === '.git' || SKIPPED_DIRS.has(seg) || EXTRA_IGNORED_DIRS.has(seg);
}

function hasIgnoredRelPath(rel: string): boolean {
  const clean = rel.replace(/\\/g, '/');
  for (const seg of clean.split('/')) {
    if (seg && (seg === '.git' || SKIPPED_DIRS.has(seg) || EXTRA_IGNORED_DIRS.has(seg))) return true;
  }
  return false;
}

export type RecursiveWatcherFactory = (root: string, onEvent: (relPath: string | null) => void, onError: (e: Error) => void) => DirWatcher;

const defaultRecursiveWatch: RecursiveWatcherFactory = (root, onEvent, onError) => {
  const w = fsWatch(root, { recursive: true, persistent: false }, (_ev, name) => onEvent(typeof name === 'string' && name ? name : null));
  w.on('error', onError);
  return w;
};

export interface GitWatchSessionOptions {
  dirs: DirWatches;
  expand: (p: string) => string;
  send: (ev: GitWatchEvent) => void;
  readTokens?: (absRoot: string) => Promise<{ token: string; refs: string; config: string }>;
  resolveGitDirs?: (absRoot: string) => Promise<{ gitDir: string; common: string }>;
  recursiveWatch?: RecursiveWatcherFactory;
  isRecursiveSupported?: (absRoot: string) => Promise<boolean>;
  platform?: string;
  maxRepos?: number;
  maxLinuxWorktreeDirs?: number;
  metaCoalesceMs?: number;
  metaThrottleMs?: number;
  worktreeCoalesceMs?: number;
  worktreeThrottleMs?: number;
}

interface WatchedRepo {
  repo: string;
  abs: string;
  closed: boolean;
  metaUnsubs: Array<() => void>;
  worktreeUnsubs: Array<() => void>;
  recursiveWatcher?: DirWatcher;
  degraded: boolean;
  worktreeRev: number;
  lastSentKey?: string;
  lastTokens?: { token: string; refs: string; config: string };
  metaTimer?: ReturnType<typeof setTimeout>;
  worktreeTimer?: ReturnType<typeof setTimeout>;
  lastMetaCheck: number;
  lastWorktreeEmit: number;
  checkingMeta: boolean;
  metaAgain: boolean;
}

export class GitWatchSession {
  private readonly repos = new Map<string, WatchedRepo>();
  private readonly o: Required<GitWatchSessionOptions>;

  constructor(o: GitWatchSessionOptions) {
    const platform = o.platform ?? process.platform;
    this.o = {
      maxRepos: MAX_GIT_WATCH,
      maxLinuxWorktreeDirs: MAX_LINUX_WORKTREE_DIRS,
      metaCoalesceMs: GIT_COALESCE_MS,
      metaThrottleMs: GIT_THROTTLE_MS,
      worktreeCoalesceMs: WORKTREE_COALESCE_MS,
      worktreeThrottleMs: WORKTREE_THROTTLE_MS,
      platform,
      readTokens: async (abs) => (await readWatchTokens(abs)) as { token: string; refs: string; config: string },
      resolveGitDirs: (abs) => gitDirs(abs),
      recursiveWatch: defaultRecursiveWatch,
      isRecursiveSupported: async (abs) => {
        if (platform !== 'darwin') return false;
        if (o.recursiveWatch) return true;
        try {
          await statfsAsync(abs);
        } catch {
          return false;
        }
        return darwinIsWatchableFs(abs);
      },
      ...o,
    };
  }

  get size(): number {
    return this.repos.size;
  }

  async add(repo: string): Promise<void> {
    if (this.repos.has(repo)) return;
    const refuse = (error: string) => this.o.send({ repo, error });
    if (this.repos.size >= this.o.maxRepos) return refuse(GitWatchError.Limit);
    let abs: string;
    try {
      abs = this.o.expand(repo);
    } catch {
      return refuse(GitWatchError.Unsupported);
    }
    let gd: { gitDir: string; common: string };
    try {
      gd = await this.o.resolveGitDirs(abs);
    } catch {
      return refuse(GitWatchError.NotRepo);
    }
    if (!gd.gitDir) return refuse(GitWatchError.NotRepo);
    if (this.repos.has(repo)) return;

    const w: WatchedRepo = {
      repo,
      abs,
      closed: false,
      metaUnsubs: [],
      worktreeUnsubs: [],
      degraded: false,
      worktreeRev: 0,
      lastMetaCheck: 0,
      lastWorktreeEmit: 0,
      checkingMeta: false,
      metaAgain: false,
    };
    this.repos.set(repo, w);

    // 1. Attach .git metadata directory watches.
    const metaErr = await this.attachMetaWatches(w, gd.gitDir, gd.common);
    if (w.closed) return;
    if (metaErr) {
      if (this.repos.get(repo) === w) this.repos.delete(repo);
      this.end(w);
      return refuse(metaErr);
    }

    // 2. Attach working-tree watcher (recursive on macOS; budgeted DirWatches on Linux).
    await this.attachWorktreeWatches(w);
    if (w.closed) return;

    // 3. Emit initial tokens snapshot.
    await this.checkMeta(w, true);
  }

  remove(repo: string): void {
    const w = this.repos.get(repo);
    if (!w) return;
    this.repos.delete(repo);
    this.end(w);
  }

  close(): void {
    for (const w of this.repos.values()) this.end(w);
    this.repos.clear();
  }

  private end(w: WatchedRepo): void {
    w.closed = true;
    clearTimeout(w.metaTimer);
    clearTimeout(w.worktreeTimer);
    w.metaTimer = undefined;
    w.worktreeTimer = undefined;
    for (const off of w.metaUnsubs.splice(0)) off();
    for (const off of w.worktreeUnsubs.splice(0)) off();
    w.recursiveWatcher?.close();
    w.recursiveWatcher = undefined;
  }

  private async attachMetaWatches(w: WatchedRepo, gitDir: string, common: string): Promise<string | undefined> {
    const candidates = new Set<string>([
      gitDir,
      common,
      posix.join(gitDir, 'logs'),
      posix.join(common, 'refs'),
      posix.join(common, 'refs/heads'),
      posix.join(common, 'refs/remotes'),
      posix.join(common, 'refs/tags'),
      posix.join(common, 'logs'),
      posix.join(common, 'logs/refs'),
      posix.join(common, 'reftable'),
      posix.join(common, 'worktrees'),
    ]);
    if (gitDir !== common) candidates.add(posix.join(gitDir, 'reftable'));

    // Also include 1 level of ref namespaces (e.g. refs/remotes/origin, refs/heads/feat) within budget.
    for (const sub of [posix.join(common, 'refs/remotes'), posix.join(common, 'refs/heads')]) {
      if (candidates.size >= MAX_META_DIRS_PER_REPO) break;
      try {
        const list = await folders.list(sub, MAX_META_DIRS_PER_REPO - candidates.size);
        for (const e of list) {
          if ((e.kind === 'dir' || e.kind === 'unknown') && candidates.size < MAX_META_DIRS_PER_REPO) {
            candidates.add(posix.join(sub, e.name));
          }
        }
      } catch {
        // missing ref subdir is fine (DirWatches retries on creation for the static ones)
      }
    }

    for (const dir of candidates) {
      if (w.closed) return undefined;
      try {
        const off = await this.o.dirs.subscribe(dir, (name) => {
          // Ignore git's transient read locks unless they replace a ref/index.
          if (name && name.endsWith('.lock')) return;
          this.scheduleMeta(w);
        });
        if (w.closed) {
          off();
          return undefined;
        }
        w.metaUnsubs.push(off);
      } catch (e) {
        return e instanceof WatchRefused ? e.code : GitWatchError.Unsupported;
      }
    }
    return undefined;
  }

  private async attachWorktreeWatches(w: WatchedRepo): Promise<void> {
    if (this.o.platform === 'darwin') {
      const ok = await this.o.isRecursiveSupported(w.abs).catch(() => false);
      if (w.closed) return;
      if (!ok) {
        w.degraded = true;
        return;
      }
      try {
        w.recursiveWatcher = this.o.recursiveWatch(
          w.abs,
          (rel) => {
            if (rel && hasIgnoredRelPath(rel)) return;
            this.scheduleWorktree(w);
          },
          () => {
            if (w.closed) return;
            w.recursiveWatcher?.close();
            w.recursiveWatcher = undefined;
            if (!w.degraded) {
              w.degraded = true;
              this.emitIfChanged(w, true);
            }
          },
        );
      } catch {
        w.degraded = true;
      }
      return;
    }

    // Linux: bounded BFS over non-ignored working-tree directories.
    if (this.o.platform === 'linux') {
      try {
        const fsType = Number((await statfsAsync(w.abs)).type);
        if (NETWORK_FS_TYPES.has(fsType)) {
          w.degraded = true;
          return;
        }
      } catch {
        // If statfs fails on custom/mock environment, proceed to DirWatches.
      }
    }
    const queue: string[] = [w.abs];
    const limit = this.o.maxLinuxWorktreeDirs;
    while (queue.length > 0 && !w.closed) {
      if (w.worktreeUnsubs.length >= limit) {
        w.degraded = true;
        break;
      }
      const cur = queue.shift()!;
      try {
        const off = await this.o.dirs.subscribe(cur, (name) => {
          if (name === '.git' || (name && isIgnoredSegment(name))) return;
          this.scheduleWorktree(w);
        });
        if (w.closed) {
          off();
          return;
        }
        w.worktreeUnsubs.push(off);
      } catch {
        w.degraded = true;
        break;
      }
      const left = limit - w.worktreeUnsubs.length + 1;
      if (left <= 0) {
        w.degraded = true;
        break;
      }
      try {
        const entries = await folders.list(cur, left + 16);
        for (const e of entries) {
          if (e.kind !== 'dir') continue;
          if (isIgnoredSegment(e.name)) continue;
          // Do not descend into nested git repositories.
          queue.push(posix.join(cur, e.name));
          if (w.worktreeUnsubs.length + queue.length > limit) {
            w.degraded = true;
            break;
          }
        }
      } catch {
        // Unreadable subdir skipped.
      }
    }
  }

  private scheduleMeta(w: WatchedRepo): void {
    if (w.closed) return;
    if (w.checkingMeta) {
      w.metaAgain = true;
      return;
    }
    if (w.metaTimer) return;
    const wait = Math.max(this.o.metaCoalesceMs, w.lastMetaCheck + this.o.metaThrottleMs - Date.now());
    w.metaTimer = setTimeout(() => {
      w.metaTimer = undefined;
      void this.checkMeta(w, false);
    }, wait);
  }

  private scheduleWorktree(w: WatchedRepo): void {
    if (w.closed || w.worktreeTimer) return;
    const wait = Math.max(this.o.worktreeCoalesceMs, w.lastWorktreeEmit + this.o.worktreeThrottleMs - Date.now());
    w.worktreeTimer = setTimeout(() => {
      w.worktreeTimer = undefined;
      if (w.closed) return;
      w.lastWorktreeEmit = Date.now();
      w.worktreeRev++;
      this.emitIfChanged(w, false);
    }, wait);
  }

  private async checkMeta(w: WatchedRepo, first: boolean): Promise<void> {
    if (w.closed) return;
    w.checkingMeta = true;
    w.lastMetaCheck = Date.now();
    try {
      const tk = await this.o.readTokens(w.abs);
      if (w.closed) return;
      w.lastTokens = tk;
      this.emitIfChanged(w, first);
    } catch (e) {
      if (w.closed) return;
      if (first) {
        const code = e instanceof Fail ? e.code : GitWatchError.NotRepo;
        if (this.repos.get(w.repo) === w) this.repos.delete(w.repo);
        this.end(w);
        this.o.send({ repo: w.repo, error: code });
        return;
      }
    } finally {
      w.checkingMeta = false;
    }
    if (!w.closed && w.metaAgain) {
      w.metaAgain = false;
      this.scheduleMeta(w);
    }
  }

  private emitIfChanged(w: WatchedRepo, force: boolean): void {
    if (w.closed || !w.lastTokens) return;
    const key = `${w.lastTokens.token}:${w.lastTokens.refs}:${w.lastTokens.config}:${w.worktreeRev}:${w.degraded ? 1 : 0}`;
    if (!force && key === w.lastSentKey) return;
    w.lastSentKey = key;
    this.o.send({
      repo: w.repo,
      token: w.lastTokens.token,
      refs: w.lastTokens.refs,
      config: w.lastTokens.config,
      worktreeRev: w.worktreeRev,
      ...(w.degraded ? { degraded: true } : {}),
    });
  }
}
