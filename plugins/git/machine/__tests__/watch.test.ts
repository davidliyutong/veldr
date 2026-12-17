import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, renameSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fakeWatch, tempHome } from '../../../../backend/machine/testing.ts';
import { DirWatchError, DirWatches } from '../../../../backend/machine/dirwatch.ts';
import type { TimerHandle, WatchClock } from '../../../../backend/shared/lib/watch-scheduler.ts';
import { GitWatchError, type GitWatchEvent } from '../../protocol.ts';
import { GitWatchSession } from '../watchStream.ts';

function fakeClock() {
  let now = 1_000;
  let seq = 0;
  const timers = new Map<TimerHandle, { id: number; due: number; fn: () => void }>();
  const clock: WatchClock = {
    now: () => now,
    setTimeout(fn, ms) {
      const h: TimerHandle = {};
      timers.set(h, { id: ++seq, due: now + Math.max(0, ms), fn });
      return h;
    },
    clearTimeout(h) {
      timers.delete(h);
    },
    setInterval() {
      throw new Error('unexpected setInterval');
    },
    clearInterval() {},
  };
  const advance = (ms: number) => {
    const target = now + ms;
    for (;;) {
      let next: [TimerHandle, { id: number; due: number; fn: () => void }] | undefined;
      for (const entry of timers) {
        if (entry[1].due <= target && (!next || entry[1].due < next[1].due || (entry[1].due === next[1].due && entry[1].id < next[1].id))) {
          next = entry;
        }
      }
      if (!next) break;
      timers.delete(next[0]);
      now = next[1].due;
      next[1].fn();
    }
    now = target;
  };
  return { clock, advance, pending: () => timers.size };
}

const sessions: GitWatchSession[] = [];
afterEach(() => {
  for (const s of sessions.splice(0)) s.close();
});

function session(platform = 'darwin', maxLinuxWorktreeDirs?: number) {
  const fake = fakeWatch();
  const fc = fakeClock();
  const dirs = new DirWatches({ watch: fake.watch, platform, rewatchMs: 10, throttleMs: 0 });
  const sent: GitWatchEvent[] = [];
  const waiters: Array<() => void> = [];
  const nextEvent = () => new Promise<void>((r) => waiters.push(r));
  const s = new GitWatchSession({
    dirs,
    expand: (p) => p,
    send: (ev) => {
      sent.push(ev);
      const notify = waiters.shift();
      if (notify) queueMicrotask(() => queueMicrotask(notify));
    },
    platform,
    recursiveWatch: fake.watch,
    ...(maxLinuxWorktreeDirs === undefined ? {} : { maxLinuxWorktreeDirs }),
    metaCoalesceMs: 0,
    metaThrottleMs: 0,
    worktreeCoalesceMs: 0,
    worktreeThrottleMs: 0,
    clock: fc.clock,
  });
  sessions.push(s);
  return { s, sent, fake, dirs, clock: fc, nextEvent };
}

const makeRepoDir = () => {
  const root = join(tempHome().home, 'repo');
  mkdirSync(join(root, '.git', 'refs', 'heads'), { recursive: true });
  writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(root, '.git', 'refs', 'heads', 'main'), '1111111111111111111111111111111111111111\n');
  return root;
};

describe.skipIf(process.platform === 'win32')('GitWatchSession (machine)', () => {
  test('emits initial tokens, coalesces .git metadata & working-tree events, filters .git/.lock/node_modules, and closes cleanly', async () => {
    const root = makeRepoDir();
    const { s, sent, fake, dirs, clock, nextEvent } = session();
    await s.add(root);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ repo: root, worktreeRev: 0 });
    expect(sent[0].token).toBeTruthy();

    // Ignored recursive working-tree paths (.git, node_modules) raise no event.
    expect(fake.watching(root)).toBe(1);
    fake.fire(root, '.git/index.lock');
    fake.fire(root, 'node_modules/pkg/index.js');
    expect(clock.pending()).toBe(0);
    expect(sent).toHaveLength(1);

    // Working-tree source edit increments worktreeRev.
    fake.fire(root, 'src/app.ts');
    clock.advance(0);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ repo: root, worktreeRev: 1, token: sent[0].token });

    // .git ref update advances token & refs.
    writeFileSync(join(root, '.git', 'refs', 'heads', 'main'), '2222222222222222222222222222222222222222\n');
    const refEvent = nextEvent();
    fake.fire(join(root, '.git', 'refs', 'heads'), 'main');
    clock.advance(0);
    await refEvent;
    expect(sent).toHaveLength(3);
    expect(sent[2].token).not.toBe(sent[0].token);
    expect(sent[2].refs).not.toBe(sent[0].refs);

    // .git/worktrees addition advances config token.
    const prevConfig = sent[2].config;
    mkdirSync(join(root, '.git', 'worktrees', 'wt1'), { recursive: true });
    const wtEvent = nextEvent();
    fake.fire(join(root, '.git'), 'worktrees');
    clock.advance(0);
    await wtEvent;
    expect(sent).toHaveLength(4);
    expect(sent[3].config).not.toBe(prevConfig);

    s.close();
    expect(fake.watching(root)).toBe(0);
    expect(dirs.size).toBe(0);
    expect(fake.watching()).toBe(0);
  });

  test('marks Linux working tree degraded when directory count exceeds maxLinuxWorktreeDirs while keeping .git watched', async () => {
    const root = makeRepoDir();
    mkdirSync(join(root, 'a'));
    mkdirSync(join(root, 'b'));
    const { s, sent, dirs, fake } = session('linux', 2);
    await s.add(root);
    expect(sent[0]).toMatchObject({ repo: root, degraded: true });
    expect(fake.watching(join(root, '.git'))).toBe(1);
    s.close();
    expect(dirs.size).toBe(0);
  });

  test('reports not_a_repo for non-repository paths', async () => {
    const h = tempHome();
    const { s, sent } = session();
    await s.add(h.home);
    expect(sent).toEqual([{ repo: h.home, error: GitWatchError.NotRepo }]);
    s.close();
  });

  test('a directory refused is told with a code of the git watch protocol', () => {
    expect(DirWatchError).toEqual({ Unsupported: GitWatchError.Unsupported, Limit: GitWatchError.Limit });
  });

  test('keeps meta and worktree timers independent and discards stale in-flight token reads on remove', async () => {
    const root = makeRepoDir();
    const fake = fakeWatch();
    const fc = fakeClock();
    const dirs = new DirWatches({ watch: fake.watch, platform: 'darwin', rewatchMs: 10, throttleMs: 0 });
    const sent: GitWatchEvent[] = [];
    let readCount = 0;
    let release!: () => void;
    let gate: Promise<void> | undefined;
    let onReadFinished: (() => void) | undefined;
    const s = new GitWatchSession({
      dirs,
      expand: (p) => p,
      send: (ev) => sent.push(ev),
      platform: 'darwin',
      recursiveWatch: fake.watch,
      readTokens: async () => {
        readCount++;
        try {
          if (gate) await gate;
          return { token: `t${readCount}`, refs: `r${readCount}`, config: 'c1' };
        } finally {
          onReadFinished?.();
        }
      },
      metaCoalesceMs: 10,
      metaThrottleMs: 10,
      worktreeCoalesceMs: 0,
      worktreeThrottleMs: 0,
      clock: fc.clock,
    });
    sessions.push(s);

    await s.add(root);
    expect(sent).toHaveLength(1);

    // Block meta check while firing a worktree event: worktree still emits independently.
    gate = new Promise<void>((r) => (release = r));
    const readFinished = new Promise<void>((r) => (onReadFinished = r));
    fake.fire(join(root, '.git', 'refs', 'heads'), 'main');
    fc.advance(10);
    expect(readCount).toBe(2);
    fake.fire(root, 'src/index.ts');
    fc.advance(0);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ repo: root, token: 't1', worktreeRev: 1 });

    // Remove the repo while meta read is still pending: stale read emits nothing and closes watchers.
    s.remove(root);
    release();
    await readFinished;
    await Promise.resolve();
    expect(sent).toHaveLength(2);
    expect(fake.watching()).toBe(0);
    expect(dirs.size).toBe(0);
  });

  test('discards in-flight add when closed or removed while resolveGitDirs is pending', async () => {
    const root = makeRepoDir();
    const gitDir = join(root, '.git');

    for (const mode of ['close', 'remove', 'remove-reject'] as const) {
      const fake = fakeWatch();
      const dirs = new DirWatches({ watch: fake.watch, platform: 'darwin', rewatchMs: 10, throttleMs: 0 });
      const sent: GitWatchEvent[] = [];
      let entered!: () => void;
      const inResolve = new Promise<void>((r) => (entered = r));
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const s = new GitWatchSession({
        dirs,
        expand: (p) => p,
        send: (ev) => sent.push(ev),
        platform: 'darwin',
        recursiveWatch: fake.watch,
        resolveGitDirs: async () => {
          entered();
          await gate;
          if (mode === 'remove-reject') throw new Error('resolve failed');
          return { gitDir, common: gitDir };
        },
        metaCoalesceMs: 0,
        metaThrottleMs: 0,
        worktreeCoalesceMs: 0,
        worktreeThrottleMs: 0,
      });
      sessions.push(s);

      const adding = s.add(root);
      await inResolve;
      expect(s.size).toBe(1);

      if (mode === 'close') s.close();
      else s.remove(root);
      expect(s.size).toBe(0);

      release();
      await adding;

      expect(sent).toEqual([]);
      expect(fake.watching()).toBe(0);
      expect(dirs.size).toBe(0);
      expect(s.size).toBe(0);
    }
  });

  test('enforces maxRepos across concurrent add calls while resolveGitDirs is pending', async () => {
    const r1 = makeRepoDir();
    const r2 = makeRepoDir();
    const r3 = makeRepoDir();
    const fake = fakeWatch();
    const dirs = new DirWatches({ watch: fake.watch, platform: 'darwin', rewatchMs: 10, throttleMs: 0 });
    const sent: GitWatchEvent[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let resolveCalls = 0;
    const s = new GitWatchSession({
      dirs,
      expand: (p) => p,
      send: (ev) => sent.push(ev),
      platform: 'darwin',
      recursiveWatch: fake.watch,
      maxRepos: 1,
      resolveGitDirs: async (abs) => {
        resolveCalls++;
        await gate;
        const gitDir = join(abs, '.git');
        return { gitDir, common: gitDir };
      },
      metaCoalesceMs: 0,
      metaThrottleMs: 0,
      worktreeCoalesceMs: 0,
      worktreeThrottleMs: 0,
    });
    sessions.push(s);

    const all = Promise.all([s.add(r1), s.add(r2), s.add(r3)]);
    expect(s.size).toBe(1);
    expect(resolveCalls).toBe(1);
    expect(sent).toEqual([
      { repo: r2, error: GitWatchError.Limit },
      { repo: r3, error: GitWatchError.Limit },
    ]);

    release();
    await all;

    expect(s.size).toBe(1);
    expect(sent).toHaveLength(3);
    expect(sent.filter((ev) => ev.error === GitWatchError.Limit)).toEqual([
      { repo: r2, error: GitWatchError.Limit },
      { repo: r3, error: GitWatchError.Limit },
    ]);
    expect(sent.find((ev) => ev.repo === r1)).toMatchObject({ repo: r1, worktreeRev: 0 });
    expect(sent.find((ev) => ev.repo === r1)?.token).toBeTruthy();

    s.close();
    expect(fake.watching()).toBe(0);
    expect(dirs.size).toBe(0);
    expect(s.size).toBe(0);
  });

  test('detects same-length same-mtime ref/index replacements and metadata-only changes with restored mtime in git watch tokens', async () => {
    const root = makeRepoDir();
    const fixed = new Date(1_700_000_000_000);
    const refPath = join(root, '.git', 'refs', 'heads', 'main');
    const idxPath = join(root, '.git', 'index');
    const cfgPath = join(root, '.git', 'config');
    writeFileSync(idxPath, Buffer.alloc(64, 0x11));
    writeFileSync(cfgPath, '[core]\n\tfilemode = true\n', { mode: 0o644 });
    for (const f of [refPath, idxPath, cfgPath]) utimesSync(f, fixed, fixed);

    const { s, sent, fake, clock, nextEvent } = session();
    await s.add(root);
    expect(sent).toHaveLength(1);
    const initial = sent[0]!;

    // 1. Atomic same-length, same-mtime replacement of a loose branch ref (41 bytes -> 41 bytes).
    const refLock = `${refPath}.new`;
    writeFileSync(refLock, '2222222222222222222222222222222222222222\n');
    utimesSync(refLock, fixed, fixed);
    renameSync(refLock, refPath);
    const refUpdated = nextEvent();
    fake.fire(join(root, '.git', 'refs', 'heads'), 'main');
    clock.advance(0);
    await refUpdated;
    expect(sent[1]!.refs).not.toBe(initial.refs);
    expect(sent[1]!.token).not.toBe(initial.token);

    // 2. Atomic same-length, same-mtime replacement of .git/index (as in `git update-index --chmod=+x` or same-length staged rewrite).
    const idxLock = `${idxPath}.new`;
    writeFileSync(idxLock, Buffer.alloc(64, 0x22));
    utimesSync(idxLock, fixed, fixed);
    renameSync(idxLock, idxPath);
    const idxUpdated = nextEvent();
    fake.fire(join(root, '.git'), 'index');
    clock.advance(0);
    await idxUpdated;
    expect(sent[2]!.token).not.toBe(sent[1]!.token);
    expect(sent[2]!.refs).toBe(sent[1]!.refs);

    // 3. Metadata-only change (chmod, which advances ctime and mode) with restored mtime on .git/config advances config & token.
    chmodSync(cfgPath, 0o600);
    utimesSync(cfgPath, fixed, fixed);
    const cfgUpdated = nextEvent();
    fake.fire(join(root, '.git'), 'config');
    clock.advance(0);
    await cfgUpdated;
    expect(sent[3]!.config).not.toBe(sent[2]!.config);
    expect(sent[3]!.token).not.toBe(sent[2]!.token);

    s.close();
  });
});
