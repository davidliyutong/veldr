import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { expect, test } from 'bun:test';
import { findFiles } from '../../../plugins/files/machine/find.ts';
import { runSearch } from '../../../plugins/search/machine/index.ts';
import { extended, extendedDescribe } from '#shared/testdata/extended.ts';
import { Pending } from '#shared/lib/wait.ts';
import { walkCalls, walkProject, walkQueue } from './project.ts';
import { sampleProject } from '#shared/testdata/project.ts';

async function search(dir: string, rg = '') {
  const result = await runSearch(
    { dir, query: 'needle', includes: [], excludes: [], limit: 50 },
    { rg, environ: {}, timeoutMs: 5000, signal: new AbortController().signal },
  );
  expect(result.truncated).toBeFalsy();
  return result.files.map((f) => f.path);
}

const readable = [
  '.hidden.ts',
  'bundle.js',
  ...(process.getuid?.() === 0 ? ['private/file.ts'] : []),
  'src/keep.log',
  'src/real.js',
  'vendor/lib.ts',
];

test('completion includes binary names and hides dotfiles, text search includes hidden text, both inherit ignore rules', async () => {
  const dir = sampleProject();
  const found = await findFiles({ dir });
  expect(
    found.matches
      .filter((m) => !m.is_dir)
      .map((m) => m.rel)
      .sort(),
  ).toEqual([...readable.slice(1), 'image.bin'].sort());
  expect(await search(dir)).toEqual(readable);
});

function escapedProject() {
  const dir = tempDir('project-ignore-');
  mkdirSync(join(dir, '.git'));
  mkdirSync(join(dir, 'src', 'nested'), { recursive: true });
  writeFileSync(
    join(dir, '.gitignore'),
    ['\\#cache', '\\!local', 'literal\\*', 'src/**/temp', 'src/**/file?.ts', '!src/nested/file1.ts', ''].join('\r\n'),
  );
  for (const name of [
    '#cache',
    '!local',
    'literal*',
    'literalx',
    'src/temp',
    'src/nested/temp',
    'src/file1.ts',
    'src/nested/file1.ts',
    'src/nested/file2.ts',
  ])
    writeFileSync(join(dir, name), 'needle\n');
  return dir;
}

const escapedVisible = ['literalx', 'src/nested/file1.ts'];
test('the finder and text walker agree on escaped names, nested negation and zero directory components', async () => {
  const dir = escapedProject();
  const found = await findFiles({ dir });
  expect(
    found.matches
      .filter((m) => !m.is_dir)
      .map((m) => m.rel)
      .sort(),
  ).toEqual(escapedVisible);
  expect(await search(dir)).toEqual(escapedVisible);
});

extended('a wide directory respects the visit budget', async () => {
  const dir = sampleProject(1100);
  expect((await findFiles({ dir, query: 'txt', maxVisited: 90 })).truncated).toBe(true);
});
extendedDescribe('system search engine', () => {
  const rg = Bun.which('rg');
  test.skipIf(!rg)('ripgrep agrees on the common subset (requires rg)', async () => {
    expect(await search(sampleProject(), rg!)).toEqual(readable);
    expect(await search(escapedProject(), rg!)).toEqual(escapedVisible);
  });
});

test('ignores and links consume the visit budget before inspecting another entry', async () => {
  const pending = new Pending();
  const signal = new AbortController().signal;
  let asked = 0,
    closed = 0,
    visited = 0;
  const result = await walkProject({
    dir: '/fixture',
    pending,
    calls: walkCalls(signal, () => false, pending),
    initial: null,
    ignore: false,
    maxEntries: 2,
    accept: ({ name }) => name !== 'a',
    opendir: async () => ({
      async entries(n) {
        if (asked) return null;
        asked += n;
        return [
          { name: 'a', kind: 'file' },
          { name: 'b', kind: 'link' },
          { name: 'c', kind: 'file' },
        ];
      },
      close() {
        closed++;
      },
    }),
    visit() {
      visited++;
      return true;
    },
  });
  expect([result, asked, visited, closed]).toEqual(['limit', 3, 0, 1]);
});

test('cancellation between asynchronous acquisition and delivery closes exactly once', async () => {
  const pending = new Pending();
  const ac = new AbortController();
  const closing = Promise.withResolvers<void>();
  let closed = 0,
    reads = 0;
  const result = await walkProject({
    dir: '/fixture',
    pending,
    calls: walkCalls(ac.signal, () => false, pending),
    initial: null,
    ignore: false,
    maxEntries: 1,
    accept: () => true,
    visit: () => true,
    opendir: async () => {
      queueMicrotask(() => queueMicrotask(() => ac.abort()));
      return {
        async entries() {
          reads++;
          return null;
        },
        close() {
          closed++;
          return closing.promise;
        },
      };
    },
  });
  expect(pending.count).toBe(1);
  closing.resolve();
  await pending.idle();
  expect([result, reads, closed, pending.count]).toEqual(['stopped', 0, 1, 0]);
});

test('walks keep their place through cleanup and skip cancelled waiters in FIFO order', async () => {
  const run = walkQueue(1, 3000, 429);
  const live = new AbortController().signal;
  const closed = Promise.withResolvers<void>();
  const order: string[] = [];
  await run(live, async (pending) => {
    pending.track(closed.promise);
    return 'partial';
  });
  const enter = (name: string, signal = live) => run(signal, async () => order.push(name));
  const a = enter('a');
  const leaving = new AbortController();
  const skipped = enter('cancelled', leaving.signal);
  const b = enter('b');
  leaving.abort();
  await expect(skipped).rejects.toMatchObject({ code: 'cancelled' });
  expect(order).toEqual([]);
  closed.resolve();
  await Promise.all([a, b]);
  expect(order).toEqual(['a', 'b']);
});

test('cancelling a walk before admission or during handoff never starts it or strands the next caller', async () => {
  const run = walkQueue(1, 3000, 503);
  const signal = new AbortController().signal;
  const stop = new AbortController();
  const hold = Promise.withResolvers<void>();
  const first = run(signal, () => hold.promise);
  let starts = 0;
  const request = () => run(stop.signal, async () => ++starts);
  const queued = request();
  const next = run(signal, async () => 'ok');
  hold.resolve();
  // The first walk grants the place before the new waiter resumes.
  queueMicrotask(() => stop.abort());
  await first;
  await expect(queued).rejects.toMatchObject({ code: 'cancelled' });
  expect(await next).toBe('ok');
  await expect(request()).rejects.toMatchObject({ code: 'cancelled' });
  expect(starts).toBe(0);
});
