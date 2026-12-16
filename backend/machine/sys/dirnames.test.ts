// The directory reader (dirnames.ts) against real directories: every name
// once with what it is, a batch never larger than asked, failures as fs has
// them, and its worker's end; a walk's chunks in name order; the node's
// shared readers, which read no more than asked and keep a dead mount to
// their places.
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { extended } from '#shared/testdata/extended.ts';
import { tempHome, until } from '../testing.ts';
import { DirNames, DirPool, nextChunk, type DirEntry, type Reader } from './dirnames.ts';

const h = tempHome();
afterAll(() => h.remove());

describe.skipIf(!DirNames.supported)('directory names in batches', () => {
  test('every name once, at most max at a time, then null; one directory after another', async () => {
    const d = join(h.home, 'many');
    mkdirSync(d);
    const want = new Set<string>();
    // Long names and many: several of the worker's buffers (>100 KiB of dirents).
    const pad = 'é'.repeat(40);
    for (let i = 0; i < 700; i++) {
      const n = `f${i}-${pad}-${i % 50}`;
      writeFileSync(join(d, n), '');
      want.add(n);
    }
    mkdirSync(join(h.home, 'two'));
    writeFileSync(join(h.home, 'two', 'x'), '');

    const r = new DirNames();
    try {
      const f = await r.open(d);
      const got: string[] = [];
      for (let names = await f.read(7); names; names = await f.read(7)) {
        expect(names.length).toBeGreaterThan(0);
        expect(names.length).toBeLessThanOrEqual(7);
        got.push(...names);
      }
      expect(got.length).toBe(want.size);
      expect(new Set(got)).toEqual(want);
      expect(await f.read(7)).toBeNull();
      const closing = f.close();
      expect(f.close()).toBe(closing);
      await closing;

      const g = await r.open(join(h.home, 'two'));
      expect(await g.read(100)).toEqual(['x']);
      expect(await g.read(100)).toBeNull();
      await g.close();
      // An empty directory has no names.
      mkdirSync(join(h.home, 'empty'));
      const e = await r.open(join(h.home, 'empty'));
      expect(await e.read(1)).toBeNull();
      await e.close();
    } finally {
      await r.end();
    }
  });

  test('fails as fs does: not there, not a directory, a link; ended, it reads nothing', async () => {
    writeFileSync(join(h.home, 'file'), '');
    symlinkSync(h.home, join(h.home, 'link'));
    const r = new DirNames();
    try {
      await expect(r.open(join(h.home, 'nope'))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(r.open(join(h.home, 'file'))).rejects.toMatchObject({ code: 'ENOTDIR' });
      await expect(r.open(join(h.home, 'link'))).rejects.toHaveProperty('code');
      const f = await r.open(h.home);
      await r.end();
      await expect(f.read(1)).rejects.toMatchObject({ code: 'ECANCELED' });
      await f.close();
      await expect(r.open(h.home)).rejects.toMatchObject({ code: 'ECANCELED' });
    } finally {
      await r.end();
    }
  });

  test('each name with what it is; a link at the last name followed only when asked', async () => {
    const d = join(h.home, 'kinds');
    mkdirSync(join(d, 'sub'), { recursive: true });
    writeFileSync(join(d, 'sub', 'in'), '');
    writeFileSync(join(d, 'file'), '');
    symlinkSync(join(d, 'sub'), join(d, 'link'));
    const srv = createServer();
    await new Promise<void>((res) => srv.listen(join(d, 's.sock'), res));
    const r = new DirNames();
    try {
      const f = await r.open(d);
      const got: DirEntry[] = [];
      for (let es = await f.entries(2); es; es = await f.entries(2)) got.push(...es);
      await f.close();
      expect(Object.fromEntries(got.map((e) => [e.name, e.kind]))).toEqual({ sub: 'dir', file: 'file', link: 'link', 's.sock': 'other' });
      await expect(r.open(join(d, 'link'))).rejects.toHaveProperty('code');
      const l = await r.open(join(d, 'link'), true);
      expect(await l.read(10)).toEqual(['in']);
      await l.close();
    } finally {
      srv.close();
      await r.end();
    }
  });
});

/** A made-up folder's entries as asked, the sizes asked kept: names given,
 * handed in their order, else endless. */
function madeUp(asked: number[], names?: string[]): (n: number) => Promise<DirEntry[] | null> {
  let i = 0;
  return async (n) => {
    asked.push(n);
    if (names && i >= names.length) return null;
    const out = names ? names.slice(i, i + n) : Array.from({ length: n }, (_, k) => `n${i + k}`);
    i += out.length;
    return out.map((name) => ({ name, kind: 'file' as const }));
  };
}

describe("a walk's chunks of a folder", () => {
  test('a folder within the need is one chunk in name order; a larger one comes in chunks of the need, each in name order', async () => {
    const asked: number[] = [];
    const small = madeUp(asked, ['c', 'a', 'b']);
    expect((await nextChunk(small, 5))?.map((e) => e.name)).toEqual(['a', 'b', 'c']);
    expect(await nextChunk(small, 5)).toBeNull();

    const chunks: number[] = [];
    const big = madeUp(
      chunks,
      Array.from({ length: 600 }, (_, i) => `n${String(599 - i).padStart(3, '0')}`),
    );
    const first = (await nextChunk(big, 300))!.map((e) => e.name);
    expect(first).toEqual(Array.from({ length: 300 }, (_, i) => `n${300 + i}`));
    // Never more names than needed.
    expect(chunks).toEqual([256, 44]);
    expect((await nextChunk(big, 1000))?.length).toBe(300);
  });
});

describe("the node's readers", () => {
  test.skipIf(!DirNames.supported)('a folder no further than asked, through a link at its name; failures as fs has them', async () => {
    const d = join(h.home, 'pooled');
    mkdirSync(d);
    for (let i = 0; i < 200; i++) writeFileSync(join(d, `f${i}`), '');
    symlinkSync(d, join(h.home, 'pooled-link'));
    const pool = new DirPool();
    const ten = await pool.list(d, 10);
    expect([ten.length, new Set(ten.map((e) => e.name)).size, ten.every((e) => e.kind === 'file')]).toEqual([10, 10, true]);
    expect(new Set((await pool.list(join(h.home, 'pooled-link'), 5000)).map((e) => e.name)).size).toBe(200);
    await expect(pool.list(join(h.home, 'nope'), 1)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(pool.list(join(d, 'f0'), 1)).rejects.toMatchObject({ code: 'ENOTDIR' });
    // One read at a time: one reader.
    expect(pool.readers).toBe(1);
  });

  test('a failed start consumes no place and a closing folder cannot be reused', async () => {
    const closing = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const signal = new AbortController().signal;
    let attempts = 0;
    const pool = new DirPool({
      size: 1,
      waitMs: 0,
      deadline: () => signal,
      reader() {
        if (++attempts === 1) throw new Error('start failed');
        return {
          open: async () => ({
            entries: async () => null,
            close: () => {
              closing.resolve();
              return closed.promise;
            },
          }),
          end: async () => {},
        };
      },
    });
    await expect(pool.list('one', 1)).rejects.toThrow('start failed');
    expect(pool.readers).toBe(0);
    const first = pool.list('one', 1);
    await closing.promise;
    await expect(pool.list('two', 1)).rejects.toMatchObject({ code: 'EBUSY' });
    closed.resolve();
    await first;
    expect(await pool.list('two', 1)).toEqual([]);
    expect(attempts).toBe(2);
  });

  test("a timed-out read keeps its reader's place through a late call and a failed shutdown", async () => {
    const reading = Promise.withResolvers<void>();
    const hung = Promise.withResolvers<void>();
    let deadline = new AbortController();
    const asked: number[] = [];
    let starts = 0;
    const reader = (): Reader => {
      starts++;
      return {
        open: async (p) => {
          const read = madeUp(asked);
          return {
            entries: async (n) => {
              if (p !== 'dead') return read(n);
              reading.resolve();
              await hung.promise;
              return null;
            },
            close: () => {},
          };
        },
        end: async () => {
          throw new Error('shutdown failed');
        },
      };
    };
    const pool = new DirPool({ size: 1, reader, deadline: () => deadline.signal });
    // A folder of a million names, made up as they are read.
    expect(await pool.list('huge', 300)).toHaveLength(300);
    expect(asked).toEqual([256, 44]);
    const stalled = pool.list('dead', 10);
    await reading.promise;
    deadline.abort();
    await expect(stalled).rejects.toMatchObject({ code: 'ETIMEDOUT' });
    expect(pool.readers).toBe(1);
    deadline = new AbortController();
    const next = pool.list('huge', 1);
    expect(starts).toBe(1);
    hung.resolve();
    expect(await next).toHaveLength(1);
    expect(starts).toBe(2);
  });

  extended('a reader unused for idleMs ends', async () => {
    const pool = new DirPool({
      idleMs: 20,
      reader: () => ({ open: async () => ({ entries: madeUp([]), close: () => {} }), end: async () => {} }),
    });
    await pool.list('x', 1);
    expect(pool.readers).toBe(1);
    await until(() => pool.readers === 0, 'the idle reader to end');
  });
});
