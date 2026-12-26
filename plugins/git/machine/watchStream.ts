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
import {
  systemWatchClock,
  WatchScope,
  type CoalescedRunContext,
  type CoalescedTask,
  type WatchClock,
  type WatchDisposerSlot,
} from '../../../backend/shared/lib/watch-scheduler.ts';
import { DirWatches, NETWORK_FS_TYPES, WatchRefused, type DirWatcher } from '../../../backend/machine/dirwatch.ts';
import { darwinIsWatchableFs } from '../../../backend/machine/sys/fs.ts';
import { folders } from '../../../backend/machine/sys/dirnames.ts';
import { GitWatchError, MAX_GIT_WATCH, type GitWatchEvent } from '../protocol.ts';
import { hashConfig, hashIndexState, hashRefs, hex12, watch as readWatchTokens } from './read.ts';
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
  clock?: WatchClock;
}

interface WatchedRepo {
  readonly repo: string;
  readonly abs: string;
  readonly scope: WatchScope;
  readonly recursive: WatchDisposerSlot;
  readonly metaTask: CoalescedTask;
  readonly worktreeTask: CoalescedTask;
  gitDirs?: { gitDir: string; common: string };
  lastRefsSum?: Buffer;
  lastConfigSum?: Buffer;
  dirtyRefs: boolean;
  dirtyConfig: boolean;
  dirtyIndex: boolean;
  degraded: boolean;
  worktreeRev: number;
  lastSentKey?: string;
  lastTokens?: { token: string; refs: string; config: string };
}

export class GitWatchSession {
  private readonly repos = new Map<string, WatchedRepo>();
  private readonly o: Required<GitWatchSessionOptions>;
  private readonly customReadTokens: boolean;

  constructor(o: GitWatchSessionOptions) {
    const platform = o.platform ?? process.platform;
    this.customReadTokens = o.readTokens !== undefined;
    this.o = {
      maxRepos: MAX_GIT_WATCH,
      maxLinuxWorktreeDirs: MAX_LINUX_WORKTREE_DIRS,
      metaCoalesceMs: GIT_COALESCE_MS,
      metaThrottleMs: GIT_THROTTLE_MS,
      worktreeCoalesceMs: WORKTREE_COALESCE_MS,
      worktreeThrottleMs: WORKTREE_THROTTLE_MS,
      clock: systemWatchClock,
      platform,
      readTokens: (abs) => readWatchTokens(abs),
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
    if (this.repos.size >= this.o.maxRepos) {
      this.o.send({ repo, error: GitWatchError.Limit });
      return;
    }
    let abs: string;
    try {
      abs = this.o.expand(repo);
    } catch {
      this.o.send({ repo, error: GitWatchError.Unsupported });
      return;
    }

    const scope = new WatchScope(this.o.clock);
    const w: WatchedRepo = {
      repo,
      abs,
      scope,
      recursive: scope.createSlot(),
      metaTask: scope.coalesce((ctx) => this.checkMeta(w, ctx), {
        coalesceMs: this.o.metaCoalesceMs,
        throttleMs: this.o.metaThrottleMs,
      }),
      worktreeTask: scope.coalesce(
        () => {
          w.worktreeRev++;
          this.emitIfChanged(w, false);
        },
        {
          coalesceMs: this.o.worktreeCoalesceMs,
          throttleMs: this.o.worktreeThrottleMs,
        },
      ),
      dirtyRefs: true,
      dirtyConfig: true,
      dirtyIndex: true,
      degraded: false,
      worktreeRev: 0,
    };
    this.repos.set(repo, w);

    let gd: { gitDir: string; common: string };
    try {
      gd = await this.o.resolveGitDirs(abs);
    } catch {
      if (!w.scope.active) return;
      return this.fail(w, GitWatchError.NotRepo);
    }
    if (!w.scope.active) return;
    if (!gd.gitDir) return this.fail(w, GitWatchError.NotRepo);
    w.gitDirs = gd;

    // 1. Attach .git metadata directory watches.
    const metaErr = await this.attachMetaWatches(w, gd.gitDir, gd.common);
    if (!w.scope.active) return;
    if (metaErr) return this.fail(w, metaErr);

    // 2. Attach working-tree watcher (recursive on macOS; budgeted DirWatches on Linux).
    await this.attachWorktreeWatches(w);
    if (!w.scope.active) return;

    // 3. Emit initial tokens snapshot.
    await w.metaTask.runNow();
  }

  remove(repo: string): void {
    const w = this.repos.get(repo);
    if (!w) return;
    this.repos.delete(repo);
    w.scope.close();
  }

  close(): void {
    for (const w of this.repos.values()) w.scope.close();
    this.repos.clear();
  }

  private fail(w: WatchedRepo, error: string): void {
    if (!w.scope.active) return;
    if (this.repos.get(w.repo) === w) this.repos.delete(w.repo);
    w.scope.close();
    this.o.send({ repo: w.repo, error });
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
      if (!w.scope.active) return undefined;
      try {
        const off = await this.o.dirs.subscribe(
          dir,
          w.scope.guard((name) => {
            if (!this.classifyMetaEvent(w, dir, name)) return;
            w.metaTask.trigger();
          }),
        );
        if (!w.scope.addDisposer(off)) return undefined;
      } catch (e) {
        return e instanceof WatchRefused ? e.code : GitWatchError.Unsupported;
      }
    }
    return undefined;
  }

  /** Marks only the affected token components dirty for a .git watcher callback.
   * Returns false for ignored transient lock or unrelated files. */
  private classifyMetaEvent(w: WatchedRepo, dir: string, name: string | null): boolean {
    if (name === null || name === '') {
      // OS overflow / coalesced event: recompute all three components fail-safe.
      w.dirtyRefs = true;
      w.dirtyConfig = true;
      w.dirtyIndex = true;
      return true;
    }
    // Ignore git's transient read locks unless they replace a ref/index.
    if (name.endsWith('.lock')) return false;
    const gd = w.gitDirs;
    if (this.customReadTokens || !gd) {
      w.dirtyRefs = true;
      w.dirtyConfig = true;
      w.dirtyIndex = true;
      return true;
    }
    const { gitDir, common } = gd;
    const top = name.includes('/') ? name.slice(0, name.indexOf('/')) : name;
    if (dir === posix.join(common, 'worktrees')) {
      w.dirtyConfig = true;
      return true;
    }
    if (dir === gitDir || dir === common) {
      if (top === 'FETCH_HEAD') {
        // `git fetch` updates FETCH_HEAD even when remote refs live in unwatched
        // subdirectories (e.g. slashed branches or newly added remotes).
        w.dirtyRefs = true;
        w.dirtyIndex = true;
        return true;
      }
      if (dir === gitDir && (top === 'index' || top.endsWith('_HEAD') || top.startsWith('rebase-'))) {
        w.dirtyIndex = true;
        return true;
      }
      if (top === 'config' || top === 'config.worktree' || top === 'worktrees') {
        w.dirtyConfig = true;
        return true;
      }
      if (top === 'HEAD' || top === 'packed-refs' || top === 'refs' || top === 'logs' || top === 'reftable') {
        w.dirtyRefs = true;
        return true;
      }
      return false;
    }
    w.dirtyRefs = true;
    return true;
  }

  private async attachWorktreeWatches(w: WatchedRepo): Promise<void> {
    if (this.o.platform === 'darwin') {
      const ok = await this.o.isRecursiveSupported(w.abs).catch(() => false);
      if (!w.scope.active) return;
      if (!ok) {
        w.degraded = true;
        return;
      }
      try {
        const watcher = this.o.recursiveWatch(
          w.abs,
          w.scope.guard((rel) => {
            if (rel && hasIgnoredRelPath(rel)) return;
            if (rel === '.gitmodules' || rel === null) {
              w.dirtyConfig = true;
              w.metaTask.trigger();
            }
            w.worktreeTask.trigger();
          }),
          w.scope.guard(() => {
            w.recursive.clear();
            if (!w.degraded) {
              w.degraded = true;
              this.emitIfChanged(w, true);
            }
          }),
        );
        if (w.degraded) watcher.close();
        else w.recursive.replace(() => watcher.close());
      } catch {
        w.degraded = true;
      }
      return;
    }

    // Linux: bounded BFS over non-ignored working-tree directories.
    if (this.o.platform === 'linux') {
      try {
        const fsType = Number((await statfsAsync(w.abs)).type);
        if (!w.scope.active) return;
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
    let watchedDirs = 0;
    while (queue.length > 0 && w.scope.active) {
      if (watchedDirs >= limit) {
        w.degraded = true;
        break;
      }
      const cur = queue.shift()!;
      try {
        const off = await this.o.dirs.subscribe(
          cur,
          w.scope.guard((name) => {
            if (name === '.git' || (name && isIgnoredSegment(name))) return;
            if (cur === w.abs && (name === '.gitmodules' || name === null)) {
              w.dirtyConfig = true;
              w.metaTask.trigger();
            }
            w.worktreeTask.trigger();
          }),
        );
        if (!w.scope.addDisposer(off)) return;
        watchedDirs++;
      } catch {
        w.degraded = true;
        break;
      }
      const left = limit - watchedDirs + 1;
      if (left <= 0) {
        w.degraded = true;
        break;
      }
      try {
        const entries = await folders.list(cur, left + 16);
        if (!w.scope.active) return;
        for (const e of entries) {
          if (e.kind !== 'dir') continue;
          if (isIgnoredSegment(e.name)) continue;
          // Do not descend into nested git repositories.
          queue.push(posix.join(cur, e.name));
          if (watchedDirs + queue.length > limit) {
            w.degraded = true;
            break;
          }
        }
      } catch {
        // Unreadable subdir skipped.
      }
    }
  }

  private async checkMeta(w: WatchedRepo, ctx: CoalescedRunContext): Promise<void> {
    if (!ctx.isCurrent()) return;
    if (this.customReadTokens) {
      try {
        const tk = await this.o.readTokens(w.abs);
        if (!ctx.isCurrent()) return;
        w.lastTokens = tk;
        this.emitIfChanged(w, ctx.immediate);
      } catch (e) {
        if (!ctx.isCurrent()) return;
        if (ctx.immediate) {
          this.fail(w, e instanceof Fail ? e.code : GitWatchError.NotRepo);
        }
      }
      return;
    }
    const gd = w.gitDirs;
    if (!gd) return;
    const needRefs = w.dirtyRefs || !w.lastRefsSum;
    const needConfig = w.dirtyConfig || !w.lastConfigSum;
    const needIndex = w.dirtyIndex || needRefs || needConfig || !w.lastTokens;
    if (!needIndex) return;
    w.dirtyRefs = false;
    w.dirtyConfig = false;
    w.dirtyIndex = false;
    try {
      let refsSum = w.lastRefsSum;
      let configSum = w.lastConfigSum;
      if (needRefs && needConfig) {
        [refsSum, configSum] = await Promise.all([hashRefs(gd.gitDir, gd.common), hashConfig(w.abs, gd.gitDir, gd.common)]);
      } else if (needRefs) {
        refsSum = await hashRefs(gd.gitDir, gd.common);
      } else if (needConfig) {
        configSum = await hashConfig(w.abs, gd.gitDir, gd.common);
      }
      if (!ctx.isCurrent() || !refsSum || !configSum) {
        w.dirtyRefs ||= needRefs;
        w.dirtyConfig ||= needConfig;
        w.dirtyIndex ||= needIndex;
        return;
      }
      const token = await hashIndexState(gd.gitDir, gd.common, refsSum, configSum);
      if (!ctx.isCurrent()) {
        w.dirtyRefs ||= needRefs;
        w.dirtyConfig ||= needConfig;
        w.dirtyIndex ||= needIndex;
        return;
      }
      w.lastRefsSum = refsSum;
      w.lastConfigSum = configSum;
      w.lastTokens = { token, refs: hex12(refsSum), config: hex12(configSum) };
      this.emitIfChanged(w, ctx.immediate);
    } catch (e) {
      w.dirtyRefs ||= needRefs;
      w.dirtyConfig ||= needConfig;
      w.dirtyIndex ||= needIndex;
      if (!ctx.isCurrent()) return;
      if (ctx.immediate) {
        this.fail(w, e instanceof Fail ? e.code : GitWatchError.NotRepo);
      }
    }
  }

  private emitIfChanged(w: WatchedRepo, force: boolean): void {
    if (!w.scope.active || !w.lastTokens) return;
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
