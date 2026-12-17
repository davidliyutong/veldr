// Following files (watch.ts): a path's state goes out once when it is
// added and again only when it changes; directory watches are shared and
// closed with their last path; a directory not there is looked for again;
// limits are refused, for the clients to poll (the directory watches'
// own refusals: #machine/dirwatch.test.ts). The fake watch stands
// for inotify/FSEvents; the test with the system's own watch is extended
// (it waits on the kernel's events).
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, renameSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import { extended } from '../../../../backend/shared/testdata/extended.ts';
import { fakeWatch, tempHome, until } from '../../../../backend/machine/testing.ts';
import { DirWatchError, DirWatches } from '../../../../backend/machine/dirwatch.ts';
import type { TimerHandle, WatchClock } from '../../../../backend/shared/lib/watch-scheduler.ts';
import { WatchError, type Entry, type WatchEvent } from '../../protocol.ts';
import { entryOf } from '../stat.ts';
import { WatchSession } from '../watch.ts';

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
  return { clock, advance };
}

const sessions: WatchSession[] = [];
afterEach(() => {
  for (const s of sessions.splice(0)) s.close();
});
const home = () => tempHome().home;

const entry = (p: string, abs = p): Entry => {
  try {
    const fi = statSync(abs);
    return { path: p, exists: true, ...(fi.isDirectory() ? { is_dir: true } : {}), size: fi.size, mtime: Math.floor(fi.mtimeMs) };
  } catch {
    return { path: p, exists: false, size: 0, mtime: 0 };
  }
};

/** A session over the fake watch with immediate timers; sent: its lines. */
function session(o: { dirs?: DirWatches; max?: number; stat?: (p: string) => Promise<Entry>; delayMs?: number; clock?: WatchClock } = {}) {
  const fake = fakeWatch();
  const dirs = o.dirs ?? new DirWatches({ watch: fake.watch, platform: 'darwin', rewatchMs: 5, throttleMs: 0 });
  const sent: WatchEvent[] = [];
  const waiters: Array<() => void> = [];
  const nextSent = () => new Promise<void>((r) => waiters.push(r));
  let stats = 0;
  const s = new WatchSession({
    dirs,
    expand: (p) => p,
    stat:
      o.stat ??
      (async (p) => {
        stats++;
        return entry(p);
      }),
    send: (ev) => {
      sent.push(ev);
      const notify = waiters.shift();
      if (notify) queueMicrotask(() => queueMicrotask(notify));
    },
    max: o.max,
    coalesceMs: o.delayMs ?? 0,
    throttleMs: o.delayMs ?? 0,
    clock: o.clock,
  });
  sessions.push(s);
  return { s, sent, fake, dirs, stats: () => stats, nextSent };
}

describe('watch session', () => {
  test('a path is told once when added, then only when it changes', async () => {
    const d = home();
    const p = join(d, 'paper.pdf');
    writeFileSync(p, 'one');
    const { s, sent, fake, stats } = session();
    await s.add(p);
    expect(sent).toEqual([entry(p)]);
    // Another file of the directory, and an event that changes nothing.
    writeFileSync(join(d, 'paper.aux'), 'x');
    fake.fire(d, 'paper.aux');
    fake.fire(d, 'paper.pdf');
    await until(() => stats() === 2, 'unchanged re-stat');
    await new Promise((r) => setTimeout(r, 0));
    expect(sent.length).toBe(1);
    writeFileSync(p, 'two, longer');
    fake.fire(d, 'paper.pdf');
    await until(() => sent.length === 2, 'the change');
    expect(sent[1]).toEqual(entry(p));
    // Gone, and there again (a compiler's rewrite): each told.
    unlinkSync(p);
    fake.fire(d, 'paper.pdf');
    await until(() => sent.length === 3, 'the removal');
    expect(sent[2]).toMatchObject({ path: p, exists: false });
    writeFileSync(p, 'three');
    fake.fire(d, null);
    await until(() => sent.length === 4, 'the file back');
    expect(sent[3]).toEqual(entry(p));
    s.close();
    expect(fake.watching(d)).toBe(0);
  });

  test('a burst of events is one stat', async () => {
    const d = home();
    const p = join(d, 'a.png');
    writeFileSync(p, 'x');
    const fc = fakeClock();
    const { s, sent, fake, stats, nextSent } = session({ delayMs: 30, clock: fc.clock });
    await s.add(p);
    expect(stats()).toBe(1);
    writeFileSync(p, 'xyz');
    const changed = nextSent();
    for (let i = 0; i < 20; i++) fake.fire(d, 'a.png');
    fc.advance(30);
    await changed;
    expect(sent).toHaveLength(2);
    expect(stats()).toBe(2);
    s.close();
  });

  test('paths of a directory share its watch, closed with the last', async () => {
    const d = home();
    const { s, fake } = session();
    await s.add(join(d, 'a.png'));
    await s.add(join(d, 'b.png'));
    expect(fake.opened).toBe(1);
    s.remove(join(d, 'a.png'));
    expect(fake.watching(d)).toBe(1);
    s.remove(join(d, 'b.png'));
    expect(fake.watching(d)).toBe(0);
  });

  test('two streams share the agent’s watch of a directory', async () => {
    const d = home();
    const fake = fakeWatch();
    const dirs = new DirWatches({ watch: fake.watch, platform: 'darwin' });
    const a = session({ dirs });
    const b = session({ dirs });
    await a.s.add(join(d, 'x.pdf'));
    await b.s.add(join(d, 'x.pdf'));
    expect(fake.opened).toBe(1);
    a.s.close();
    expect(dirs.size).toBe(1);
    b.s.close();
    expect(dirs.size).toBe(0);
  });

  test('a directory is watched inside too: what changes in it is told (rev)', async () => {
    const h = home();
    const d = join(h, 'figures');
    mkdirSync(d);
    const { s, sent, fake } = session();
    await s.add(d);
    await until(() => fake.watching(d) === 1, 'the directory watched inside');
    expect(sent).toEqual([{ ...entry(d), rev: 0 }]);
    // A file written in it changes neither the directory's size nor (on
    // every system) its time: its own watch says so.
    fake.fire(d, 'plot.png');
    await until(() => sent.length === 2, 'the change inside');
    expect(sent[1]).toMatchObject({ path: d, rev: 1 });
    s.close();
    expect(fake.watching(d)).toBe(0);
    expect(fake.watching(h)).toBe(0);
  });

  test('past its limit a path is refused', async () => {
    const d = home();
    const { s, sent } = session({ max: 1 });
    await s.add(join(d, 'a.png'));
    await s.add(join(d, 'b.png'));
    expect(sent.at(-1)).toEqual({ path: join(d, 'b.png'), exists: false, size: 0, mtime: 0, error: WatchError.Limit });
    expect(s.size).toBe(1);
  });

  test('a directory whose own watch hits a limit or unsupported FS degrades instead of claiming watching', async () => {
    const h = home();
    const d = join(h, 'sub');
    mkdirSync(d);
    const fake = fakeWatch();
    const dirs = new DirWatches({ watch: fake.watch, platform: 'darwin', maxDirs: 1 });
    const { s, sent } = session({ dirs });
    // Parent h takes slot 1; inside watch of d exceeds maxDirs=1 and must degrade cleanly.
    await s.add(d);
    expect(sent).toEqual([{ path: d, exists: false, size: 0, mtime: 0, error: WatchError.Limit }]);
    expect(s.size).toBe(0);
    expect(dirs.size).toBe(0);
  });

  test('a symbolic link follows edits to its resolved target too', async () => {
    const h = home();
    const srcDir = join(h, 'src');
    const linkDir = join(h, 'links');
    mkdirSync(srcDir);
    mkdirSync(linkDir);
    const target = join(srcDir, 'real.txt');
    const link = join(linkDir, 'alias.txt');
    writeFileSync(target, 'v1');
    symlinkSync(target, link);
    const { s, sent, fake } = session();
    await s.add(link);
    expect(sent).toEqual([entry(link)]);
    expect(fake.watching(linkDir)).toBe(1);
    expect(fake.watching(srcDir)).toBe(1);
    writeFileSync(target, 'version-2');
    fake.fire(srcDir, 'real.txt');
    await until(() => sent.length === 2, 'symlink target change');
    expect(sent[1]).toEqual(entry(link));
    s.close();
    expect(fake.watching(linkDir)).toBe(0);
    expect(fake.watching(srcDir)).toBe(0);
  });

  test('a stat that fails is no change', async () => {
    const d = home();
    const p = join(d, 'a.png');
    writeFileSync(p, 'x');
    let fail = false;
    let failedStats = 0;
    const { s, sent, fake } = session({
      stat: async (x) => {
        if (fail) {
          failedStats++;
          return { path: x, exists: false, size: 0, mtime: 0, error: 'timeout' };
        }
        return entry(x);
      },
    });
    await s.add(p);
    fail = true;
    fake.fire(d, 'a.png');
    await until(() => failedStats === 1, 'failed stat attempted');
    await new Promise((r) => setTimeout(r, 0));
    expect(sent.length).toBe(1);
    s.close();
  });

  test('events arriving mid-stat coalesce into one follow-up stat, and close discards an in-flight stat', async () => {
    const d = home();
    const p = join(d, 'live.txt');
    writeFileSync(p, 'v1');
    const fc = fakeClock();
    let activeStats = 0;
    let maxConcurrent = 0;
    let statCalls = 0;
    let release!: () => void;
    let gate: Promise<void> | undefined;
    let onStatFinished: (() => void) | undefined;

    const { s, sent, fake, nextSent } = session({
      clock: fc.clock,
      stat: async (x) => {
        const version = ++statCalls;
        activeStats++;
        maxConcurrent = Math.max(maxConcurrent, activeStats);
        try {
          if (gate) await gate;
          return { path: x, exists: true, size: version, mtime: version };
        } finally {
          activeStats--;
          onStatFinished?.();
        }
      },
    });
    await s.add(p);
    expect(sent).toHaveLength(1);

    // Hold the second stat open while firing multiple events mid-stat.
    gate = new Promise<void>((r) => (release = r));
    const secondFinished = new Promise<void>((r) => (onStatFinished = r));
    fake.fire(d, 'live.txt');
    fc.advance(0);
    expect(statCalls).toBe(2);
    fake.fire(d, 'live.txt');
    fake.fire(d, 'live.txt');
    expect(statCalls).toBe(2);

    const secondSent = nextSent();
    const thirdSent = nextSent();
    gate = undefined;
    release();
    await secondFinished;
    await secondSent;
    fc.advance(0);
    await thirdSent;
    expect(statCalls).toBe(3);
    expect(maxConcurrent).toBe(1);
    expect(sent[2]).toEqual({ path: p, exists: true, size: 3, mtime: 3 });

    // Closing while a stat is in flight discards the stale result and releases watchers.
    gate = new Promise<void>((r) => (release = r));
    const fourthFinished = new Promise<void>((r) => (onStatFinished = r));
    fake.fire(d, 'live.txt');
    fc.advance(0);
    expect(statCalls).toBe(4);
    s.close();
    release();
    await fourthFinished;
    await Promise.resolve();
    expect(sent).toHaveLength(3);
    expect(fake.watching(d)).toBe(0);
  });

  test('detects executable-bit-only mode changes with identical timestamps and in-place same-length rewrites via stamp', async () => {
    const d = home();
    const p = join(d, 'script.sh');
    writeFileSync(p, 'AAAA');
    const fixed = new Date(1_700_000_000_000);
    utimesSync(p, fixed, fixed);

    const base = statSync(p);
    let mode = 0o100644;
    let ctimeMs = base.ctimeMs;
    const synthStat = (): Stats =>
      Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
        mode,
        dev: base.dev,
        ino: base.ino,
        ctimeMs,
        mtimeMs: base.mtimeMs,
        size: base.size,
      });
    const fc = fakeClock();
    const { s, sent, fake, nextSent } = session({ clock: fc.clock, stat: async (x) => entryOf(x, synthStat()) });
    await s.add(p);
    expect(sent).toHaveLength(1);
    const stamp644 = sent[0]!.stamp;
    expect(stamp644).toMatch(/^[0-9a-f]{32}$/);

    // Part 1: mode-only change (0644 -> 0755) with identical dev, ino, ctimeMs, mtimeMs, size
    // (simulating a coarse ctime tick on Linux/tmpfs/HFS+).
    mode = 0o100755;
    const modeEvent = nextSent();
    fake.fire(d, 'script.sh');
    fc.advance(0);
    await modeEvent;
    expect(sent[1]).toMatchObject({ path: p, exists: true, size: 4, mtime: fixed.getTime() });
    const stamp755 = sent[1]!.stamp;
    expect(stamp755).not.toBe(stamp644);

    // Part 2: in-place same-length rewrite with restored mtime (same dev, ino, mode, size, mtimeMs; only ctimeMs advances).
    ctimeMs = base.ctimeMs + 1;
    const rewriteEvent = nextSent();
    fake.fire(d, 'script.sh');
    fc.advance(0);
    await rewriteEvent;
    expect(sent[2]).toMatchObject({ path: p, exists: true, size: 4, mtime: fixed.getTime() });
    expect(sent[2]!.stamp).not.toBe(stamp755);
    s.close();
  });
});

describe('directory watches', () => {
  test('a directory refused is told with a code of the watch protocol', () => {
    expect(DirWatchError).toEqual({ Unsupported: WatchError.Unsupported, Limit: WatchError.Limit });
  });

  test('a directory not there yet is looked for again, and its paths told', async () => {
    const d = join(home(), 'build');
    const p = join(d, 'out.pdf');
    const { s, sent, fake } = session();
    await s.add(p);
    expect(sent).toEqual([{ path: p, exists: false, size: 0, mtime: 0 }]);
    expect(fake.watching(d)).toBe(0);
    mkdirSync(d);
    writeFileSync(p, 'pdf');
    await until(() => sent.length === 2, 'the directory found');
    expect(sent[1]).toEqual(entry(p));
    expect(fake.watching(d)).toBe(1);
    s.close();
  });

  test('a directory replaced by another is watched again', async () => {
    const h = home();
    const d = join(h, 'out');
    mkdirSync(d);
    const p = join(d, 'fig.png');
    writeFileSync(p, 'one');
    const { s, sent, fake } = session();
    await s.add(p);
    // Keep the old directory alive under another name so the replacement
    // directory gets a distinct inode instead of reusing the freed one.
    renameSync(d, join(h, 'out-old'));
    mkdirSync(d);
    writeFileSync(p, 'two!');
    // The old watch says something changed; its inode tells it is another.
    fake.fire(d, 'fig.png');
    await until(() => fake.opened === 2, 'the new directory watched');
    await until(() => sent.at(-1)?.size === 4, 'the new file told');
    s.close();
  });
});

describe('the system’s watch', () => {
  // inotify or FSEvents: in-place writes, an atomic replace and a removal
  // and rewrite are each told.
  extended(
    'in place, replaced, removed and written again',
    async () => {
      const d = home();
      const p = join(d, 'paper.pdf');
      writeFileSync(p, 'one');
      const sent: WatchEvent[] = [];
      const dirs = new DirWatches();
      const s = new WatchSession({ dirs, expand: (x) => x, stat: async (x) => entry(x), send: (ev) => void sent.push(ev) });
      sessions.push(s);
      await s.add(p);
      const told = (pred: (e: Entry) => boolean, what: string) => until(() => pred(sent.at(-1)!), what, 5000);
      writeFileSync(p, 'two, longer');
      await told((e) => e.size === 11, 'an in-place write');
      writeFileSync(join(d, '.tmp'), 'three!');
      renameSync(join(d, '.tmp'), p);
      await told((e) => e.size === 6, 'an atomic replace');
      unlinkSync(p);
      await told((e) => !e.exists, 'a removal');
      writeFileSync(p, 'four');
      await told((e) => e.exists && e.size === 4, 'the file written again');
      s.close();
      expect(dirs.size).toBe(0);
    },
    15_000,
  );
});
