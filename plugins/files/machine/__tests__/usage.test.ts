// The explorer's Properties walk (usage.ts) against real files: what it
// counts, what it never follows or enters twice, and its bounds.
import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, linkSync, lstatSync, mkdirSync, readdirSync, statSync, symlinkSync, writeFileSync, type Stats } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { tempHome } from '../../../../backend/machine/testing.ts';
import { DirNames } from '../../../../backend/machine/sys/dirnames.ts';
import { Pending } from '../../../../backend/shared/lib/wait.ts';
import { measure, type Folder, type UsageOptions } from '../usage.ts';

const h = tempHome();
afterAll(() => h.remove());
let n = 0;
const fresh = () => {
  const d = join(h.home, `u${n++}`);
  mkdirSync(d);
  return d;
};
const none = new AbortController().signal;
const run = (paths: string[], o: Partial<UsageOptions> = {}) => measure({ paths, signal: none, ...o });
/** st as another file system's (its device), as a mount point shows. */
const elsewhere = (st: Stats): Stats => Object.assign(Object.create(Object.getPrototypeOf(st) as object) as Stats, st, { dev: st.dev + 1 });
/** p and what is below it as another file system's. */
const mountedAt = (p: string) => async (q: string) => {
  const st = await lstat(q);
  return q === p || q.startsWith(`${p}/`) ? elsewhere(st) : st;
};
/** A real folder's names as the walk reads them, the batches it asked for
 * kept in asked. */
const listing = (p: string, asked: number[] = []): Folder => {
  const names = readdirSync(p);
  let i = 0;
  return {
    read: async (n) => {
      asked.push(n);
      return i < names.length ? names.slice(i, (i += n)) : null;
    },
    close: () => {},
  };
};
const never = <T>() => new Promise<T>(() => {});
const counts = (u: Awaited<ReturnType<typeof measure>>) => ({
  files: u.files,
  dirs: u.dirs,
  links: u.links,
  others: u.others,
  size: u.size,
  skipped: u.skipped,
  unreadable: u.unreadable,
  partial: u.partial,
});

describe('usage', () => {
  test('files, folders and links below the paths, themselves included; links are counted, never followed', async () => {
    const root = fresh();
    const outside = fresh();
    writeFileSync(join(outside, 'big'), 'x'.repeat(1000));
    const tree = join(root, 'tree');
    mkdirSync(join(tree, 'a', 'b'), { recursive: true });
    writeFileSync(join(tree, 'a', 'f1'), 'x'.repeat(10));
    writeFileSync(join(tree, 'a', 'f2'), 'x'.repeat(20));
    writeFileSync(join(tree, 'a', 'b', 'f3'), 'x'.repeat(5));
    symlinkSync(outside, join(tree, 'dirlink'));
    symlinkSync(join(outside, 'big'), join(tree, 'a', 'filelink'));
    const linkBytes = lstatSync(join(tree, 'dirlink')).size + lstatSync(join(tree, 'a', 'filelink')).size;

    const u = await run([tree]);
    expect(counts(u)).toEqual({
      files: 3,
      dirs: 3,
      links: 2,
      others: 0,
      size: 35 + linkBytes,
      skipped: 0,
      unreadable: 0,
      partial: undefined,
    });
    expect(u.disk).toBeGreaterThan(0);
    const st = statSync(tree);
    expect(u.items).toEqual([
      { path: tree, exists: true, is_dir: true, size: st.size, mtime: Math.floor(st.mtimeMs), mode: st.mode & 0o7777 },
    ]);

    // A file and a selected link: as themselves, the link's target not walked.
    const one = await run([join(tree, 'a', 'f1'), join(tree, 'dirlink')]);
    expect(counts(one)).toMatchObject({ files: 1, dirs: 0, links: 1, size: 10 + lstatSync(join(tree, 'dirlink')).size });
    expect(one.items.map((i) => [i.is_dir ?? false, i.is_link ?? false])).toEqual([
      [false, false],
      [false, true],
    ]);
  });

  test('a file with several hard links counts its bytes once; a path also below another selected counts once', async () => {
    const d = fresh();
    writeFileSync(join(d, 'f'), 'x'.repeat(100));
    linkSync(join(d, 'f'), join(d, 'g'));
    mkdirSync(join(d, 'sub'));
    writeFileSync(join(d, 'sub', 'h'), 'x'.repeat(7));

    expect(counts(await run([d]))).toMatchObject({ files: 3, dirs: 2, size: 107 });
    // The folder with what it holds, and the folder twice: each counted once,
    // every path answered in its order.
    const u = await run([join(d, 'sub', 'h'), d, join(d, 'sub'), d]);
    expect(counts(u)).toMatchObject({ files: 3, dirs: 2, size: 107 });
    expect(u.items.map((i) => i.path)).toEqual([join(d, 'sub', 'h'), d, join(d, 'sub'), d]);
    // The same folder by another name (through a link above it) is entered once.
    const alias = join(h.home, `alias${n}`);
    symlinkSync(d, alias);
    expect(counts(await run([d, join(alias, 'sub')]))).toMatchObject({ files: 3, dirs: 2, links: 0, size: 107 });
  });

  test('a path not there is no error; an unreadable folder is counted, not entered', async () => {
    const d = fresh();
    const u = await run([join(d, 'nope')]);
    expect(u.items).toEqual([{ path: join(d, 'nope'), exists: false, size: 0, mtime: 0 }]);
    expect(counts(u)).toMatchObject({ files: 0, dirs: 0 });

    if (process.getuid?.() === 0) return; // root reads everything
    mkdirSync(join(d, 'shut'));
    writeFileSync(join(d, 'shut', 'secret'), 'x');
    chmodSync(join(d, 'shut'), 0);
    try {
      expect(counts(await run([d]))).toMatchObject({ files: 0, dirs: 2, unreadable: 1, partial: undefined });
    } finally {
      chmodSync(join(d, 'shut'), 0o755);
    }
  });

  test('a folder on another file system is counted, not entered', async () => {
    const d = fresh();
    mkdirSync(join(d, 'mnt'));
    writeFileSync(join(d, 'mnt', 'far'), 'x'.repeat(50));
    writeFileSync(join(d, 'near'), 'x'.repeat(5));
    const u = await run([d], { lstat: async (p) => (p === join(d, 'mnt') ? elsewhere(await lstat(p)) : lstat(p)) });
    expect(counts(u)).toMatchObject({ files: 1, dirs: 2, size: 5, skipped: 1 });
  });

  test('a folder selected with the folder it is mounted in is walked, on its own file system', async () => {
    // The parent holds nothing but the mount: the mount's files are its totals.
    const d = fresh();
    const mnt = join(d, 'mnt');
    mkdirSync(join(mnt, 'sub'), { recursive: true });
    writeFileSync(join(mnt, 'far'), 'x'.repeat(50));
    writeFileSync(join(mnt, 'sub', 'deep'), 'x'.repeat(7));
    const fs = { lstat: mountedAt(mnt) };

    const alone = counts(await run([mnt], fs));
    expect(alone).toMatchObject({ files: 2, dirs: 2, size: 57, skipped: 0 });
    // With the parent, in either order: the mount's contents as alone, the parent added.
    for (const paths of [
      [d, mnt],
      [mnt, d],
    ])
      expect(counts(await run(paths, fs))).toEqual({ ...alone, dirs: 3 });
    // The parent alone does not enter it; a folder below it selected is walked.
    expect(counts(await run([d], fs))).toMatchObject({ files: 0, dirs: 2, skipped: 1 });
    expect(counts(await run([d, join(mnt, 'sub')], fs))).toMatchObject({ files: 1, dirs: 3, size: 7, skipped: 1 });
    // A file selected below a selected folder counts once, before or after it.
    expect(counts(await run([join(mnt, 'far'), d, mnt], fs))).toEqual({ ...alone, dirs: 3 });
    expect(counts(await run([d, mnt, join(mnt, 'far')], fs))).toEqual({ ...alone, dirs: 3 });
    // Two hard links of a file selected are two files, their bytes once.
    linkSync(join(mnt, 'far'), join(mnt, 'twin'));
    expect(counts(await run([join(mnt, 'far'), join(mnt, 'twin')]))).toMatchObject({ files: 2, size: 50 });
  });

  test('stops at its entries, its time or when the hub stops waiting, with partial and what it counted', async () => {
    const d = fresh();
    for (let i = 0; i < 50; i++) writeFileSync(join(d, `f${i}`), 'x');
    // Exactly the bound is complete; one more is not.
    let u = await run([d], { maxEntries: 50 });
    expect(counts(u)).toMatchObject({ files: 50, partial: undefined });
    u = await run([d], { maxEntries: 49 });
    expect(counts(u)).toMatchObject({ files: 49, size: 49, partial: 'entries' });
    expect(u.items[0].exists).toBe(true);

    // A mount that does not answer, opening a folder or reading it: in
    // time, the rest left uncounted.
    const dead = join(d, 'dead');
    mkdirSync(dead);
    for (const opendir of [
      (p: string) => (p === dead ? never<Folder>() : Promise.resolve(listing(p))),
      async (p: string) => (p === dead ? { read: () => never<string[]>(), close: () => {} } : listing(p)),
    ]) {
      const t0 = performance.now();
      u = await run([d], { timeoutMs: 25, opendir });
      expect(performance.now() - t0).toBeLessThan(5_000);
      expect(counts(u)).toMatchObject({ files: 50, dirs: 2, partial: 'time' });
    }
    // A path whose own state does not come: unknown, not gone.
    u = await run([join(d, 'f0')], { timeoutMs: 20, lstat: () => never<Stats>() });
    expect([u.items[0], u.partial]).toEqual([{ path: join(d, 'f0'), exists: false, size: 0, mtime: 0, error: 'timeout' }, 'time']);

    // The hub gave up.
    const ac = new AbortController();
    const walking = run([d], {
      signal: ac.signal,
      opendir: async (p) => {
        if (p === dead) {
          setTimeout(() => ac.abort(new Error('gave up')), 0);
          return never<Folder>();
        }
        return listing(p);
      },
    });
    expect((await walking).partial).toBe('cancelled');
  });

  test('a late open owns its descriptor through asynchronous close after the walk answers', async () => {
    const ac = new AbortController();
    const pending = new Pending();
    const opening = Promise.withResolvers<void>();
    const opened = Promise.withResolvers<Folder>();
    const closing = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    let reads = 0,
      closes = 0;
    const walk = run([fresh()], {
      signal: ac.signal,
      pending,
      opendir: () => {
        opening.resolve();
        return opened.promise;
      },
    });
    await opening.promise;
    ac.abort();
    expect((await walk).partial).toBe('cancelled');
    expect(pending.count).toBe(1);
    const drained = pending.idle();
    opened.resolve({
      async read() {
        reads++;
        return null;
      },
      close() {
        closes++;
        closing.resolve();
        return closed.promise;
      },
    });
    await closing.promise;
    expect(pending.count).toBe(1);
    closed.resolve();
    await drained;
    expect([reads, closes, pending.count]).toEqual([0, 1, 0]);
  });

  test('once stopped it starts no call: not for the paths, not for a folder, not for the rest of a batch', async () => {
    const d = fresh();
    for (let i = 0; i < 100; i++) writeFileSync(join(d, `f${i}`), 'x');
    const calls: string[] = [];
    const lstatSeen = (p: string) => {
      calls.push(`lstat ${p}`);
      return lstat(p);
    };
    const opendir = async (p: string) => {
      calls.push(`opendir ${p}`);
      return listing(p);
    };
    // The hub had given up before it started.
    const gone = new AbortController();
    gone.abort(new Error('gave up'));
    const u = await run([d, join(d, 'f0')], { signal: gone.signal, lstat: lstatSeen, opendir });
    expect(calls).toEqual([]);
    expect(u.partial).toBe('cancelled');
    expect(u.items.map((i) => [i.exists, i.error])).toEqual([
      [false, 'cancelled'],
      [false, 'cancelled'],
    ]);

    // It gives up during a batch: the batch's other calls do not start.
    const ac = new AbortController();
    let started = 0;
    let after = 0;
    const r = await run([d], {
      signal: ac.signal,
      opendir,
      lstat: (p) => {
        if (ac.signal.aborted) after++;
        if (++started === 10) ac.abort(new Error('gave up'));
        return lstat(p);
      },
    });
    expect(r.partial).toBe('cancelled');
    expect([started, after]).toEqual([10, 0]);
  });

  test('reads a folder no further than the entries it may look at', async () => {
    // A folder of a million names, made up as they are read.
    let handed = 0;
    const huge: Folder = {
      read: async (n) => {
        expect(n).toBeGreaterThan(0);
        handed += n;
        return Array.from({ length: n }, (_, i) => `n${handed - n + i}`);
      },
      close: () => {},
    };
    const d = fresh();
    const one = join(h.home, `one${n}`);
    writeFileSync(one, 'x');
    const u = await run([d], { maxEntries: 100, opendir: async () => huge, lstat: (p) => lstat(p === d ? d : one) });
    expect(u.partial).toBe('entries');
    // The bound, and the one more name that says the folder holds more.
    expect(handed).toBe(101);

    // A real folder, read by the walk's own reader in batches.
    const many = fresh();
    for (let i = 0; i < 300; i++) writeFileSync(join(many, `f${i}`), '');
    if (!DirNames.supported) return;
    const reader = new DirNames();
    const asked: number[] = [];
    try {
      const v = await run([many], {
        maxEntries: 290,
        opendir: async (p) => {
          const f = await reader.open(p);
          return {
            read: async (n) => {
              asked.push(n);
              return f.read(n);
            },
            close: f.close,
          };
        },
      });
      // 256 at a time, no more than the entries left, then one more.
      expect(counts(v)).toMatchObject({ files: 290, partial: 'entries' });
      expect(asked).toEqual([256, 34, 1]);
    } finally {
      await reader.end();
    }
  });

  test('counts the calls it started until they return, also those it stopped waiting for', async () => {
    const d = fresh();
    for (let i = 0; i < 5; i++) writeFileSync(join(d, `f${i}`), 'x');
    let answer!: () => void;
    const late = new Promise<void>((r) => (answer = r));
    const pending = new Pending();
    const u = await run([d], {
      timeoutMs: 20,
      pending,
      opendir: async (p) => listing(p),
      // One entry's lstat does not return until answered.
      lstat: async (p) => {
        if (p === join(d, 'f3')) await late;
        return lstat(p);
      },
    });
    expect(u.partial).toBe('time');
    expect(pending.count).toBe(1);
    let idle = false;
    void pending.idle().then(() => (idle = true));
    await Promise.resolve();
    expect(idle).toBe(false);
    answer();
    await pending.idle();
    expect(pending.count).toBe(0);
    // A walk's own reader ends with it; its end is counted until its thread ended.
    if (!DirNames.supported) return;
    const own = new Pending();
    expect(counts(await run([d], { pending: own }))).toMatchObject({ files: 5, partial: undefined });
    await own.idle();
    expect(own.count).toBe(0);
  });
});
