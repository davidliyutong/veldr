import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { lstat, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pending } from '../../../../backend/shared/lib/wait.ts';
import type { DirEntry, Kind, TypedFolder } from '../../../../backend/machine/sys/dirnames.ts';
import type { FilterMatch } from '../../protocol.ts';
import { filterFiles, findFiles, type FilterOptions } from '../find.ts';

const dirs: string[] = [];
function makeTree(): string {
  const root = mkdtempSync(join(tmpdir(), 'veldr-find-'));
  dirs.push(root);
  mkdirSync(join(root, 'src/components'), { recursive: true });
  mkdirSync(join(root, 'src/utils'), { recursive: true });
  mkdirSync(join(root, 'node_modules/pkg'), { recursive: true });
  mkdirSync(join(root, '.git/objects'), { recursive: true });
  mkdirSync(join(root, 'ignored_dir'), { recursive: true });
  writeFileSync(join(root, '.gitignore'), 'ignored_dir/\n*.log\nsecret.txt\n');
  writeFileSync(join(root, 'README.md'), '# hi\n');
  writeFileSync(join(root, 'debug.log'), 'noise\n');
  writeFileSync(join(root, 'secret.txt'), 'secret\n');
  writeFileSync(join(root, 'src/index.ts'), 'export {}\n');
  writeFileSync(join(root, 'src/components/Button.tsx'), 'export const Button = 1;\n');
  writeFileSync(join(root, 'src/components/ButtonGroup.tsx'), 'export const ButtonGroup = 1;\n');
  writeFileSync(join(root, 'src/utils/btnHelper.ts'), 'export const h = 1;\n');
  writeFileSync(join(root, 'node_modules/pkg/index.js'), '');
  writeFileSync(join(root, '.git/HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(root, 'ignored_dir/foo.ts'), '');
  symlinkSync(join(root, 'README.md'), join(root, 'link.md'));
  return root;
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** What the explorer's filter tells, as one answer. */
async function filter({ dir, ...o }: Omit<FilterOptions, 'found'>) {
  const matches: Array<FilterMatch & { rel: string; name: string }> = [];
  const end = await filterFiles({
    dir,
    ...o,
    found: async (more) => {
      for (const m of more) matches.push({ ...m, rel: m.path.slice(dir.length + 1), name: m.path.slice(m.path.lastIndexOf('/') + 1) });
    },
  });
  return { matches, end };
}

describe('findFiles', () => {
  test('respects .gitignore, skips node_modules/.git/symlinks, and ranks matches', async () => {
    const root = makeTree();
    const all = await findFiles({ dir: root });
    const rels = all.matches.map((m) => m.rel);
    expect(rels).toContain('README.md');
    expect(rels).toContain('src/components/Button.tsx');
    expect(rels).not.toContain('debug.log');
    expect(rels).not.toContain('secret.txt');
    expect(rels).not.toContain('ignored_dir');
    expect(rels).not.toContain('ignored_dir/foo.ts');
    expect(rels).not.toContain('node_modules');
    expect(rels).not.toContain('.git');
    expect(rels).not.toContain('link.md');

    const btn = await findFiles({ dir: root, query: 'Button' });
    expect(btn.matches.map((m) => m.rel)).toEqual(['src/components/Button.tsx', 'src/components/ButtonGroup.tsx']);

    // Subsequence fuzzy match across path.
    const fuzzy = await findFiles({ dir: root, query: 'scb' });
    expect(fuzzy.matches.some((m) => m.rel === 'src/components/Button.tsx')).toBe(true);
  });

  test('bounds visited entries and respects limit', async () => {
    const root = makeTree();
    const limited = await findFiles({ dir: root, limit: 2 });
    expect(limited.matches).toHaveLength(2);
    expect(limited.truncated).toBe(true);

    const capped = await findFiles({ dir: root, maxVisited: 2 });
    expect(capped.truncated).toBe(true);
  });

  test('never follows a symlinked .gitignore', async () => {
    const root = makeTree();
    const outside = mkdtempSync(join(tmpdir(), 'veldr-find-out-'));
    dirs.push(outside);
    writeFileSync(join(outside, 'external-ignore'), 'README.md\n');
    rmSync(join(root, '.gitignore'));
    symlinkSync(join(outside, 'external-ignore'), join(root, '.gitignore'));
    const res = await findFiles({ dir: root });
    // Symlinked .gitignore is ignored (not read), so README.md remains visible.
    expect(res.matches.map((m) => m.rel)).toContain('README.md');
  });

  test('validates dir and query', async () => {
    await expect(findFiles({ dir: '/no-such-dir-veldr-find-xyz' })).rejects.toMatchObject({ code: 'not_found', status: 404 });
    const root = makeTree();
    await expect(findFiles({ dir: join(root, 'README.md') })).rejects.toMatchObject({ code: 'not_dir', status: 400 });
    await expect(findFiles({ dir: root, query: 'bad\nquery' })).rejects.toMatchObject({ code: 'bad_params', status: 400 });
  });

  test('explorer name search traverses the whole project, honors regex/hidden/exclude, and rejects invalid regex', async () => {
    const root = makeTree();
    mkdirSync(join(root, 'a/b/c/deep'), { recursive: true });
    writeFileSync(join(root, 'a/b/c/deep/Widget12.tsx'), '');
    writeFileSync(join(root, 'a/b/c/deep/.env.local'), '');

    // Whole-project substring filename search finds unexpanded deeply nested files,
    // skipping ignored files, .git and hidden files by default.
    const sub = await filter({ dir: root, query: 'widget' });
    expect(sub.matches.map((m) => m.rel)).toEqual(['a/b/c/deep/Widget12.tsx']);

    const gitignored = await filter({ dir: root, query: 'debug.log' });
    expect(gitignored.matches).toEqual([]);
    const included = await filter({ dir: root, query: 'debug.log', noIgnore: true });
    expect(included.matches.map((m) => m.rel)).toEqual(['debug.log']);

    // Regex matching on filenames (case-insensitive) and path patterns (when containing /).
    const rx = await filter({ dir: root, query: '^(button.*|widget\\d+)\\.tsx$', regex: true });
    expect(rx.matches.map((m) => m.rel).sort()).toEqual([
      'a/b/c/deep/Widget12.tsx',
      'src/components/Button.tsx',
      'src/components/ButtonGroup.tsx',
    ]);

    const pathRx = await filter({ dir: root, query: 'components/.*\\.tsx$', regex: true });
    expect(pathRx.matches.map((m) => m.rel).sort()).toEqual(['src/components/Button.tsx', 'src/components/ButtonGroup.tsx']);

    // Hidden files are skipped unless hidden: true, and exclude globs filter both files and folders.
    const noHidden = await filter({ dir: root, query: '^\\.env', regex: true, hidden: false });
    expect(noHidden.matches).toEqual([]);
    const withHidden = await filter({ dir: root, query: '^\\.env', regex: true, hidden: true });
    expect(withHidden.matches.map((m) => m.rel)).toEqual(['a/b/c/deep/.env.local']);

    const excludedRes = await filter({
      dir: root,
      query: '\\.tsx$',

      regex: true,
      exclude: ['.git', 'components'],
    });
    expect(excludedRes.matches.map((m) => m.rel)).toEqual(['a/b/c/deep/Widget12.tsx']);

    // Symlinks are never followed even in name mode.
    const links = await filter({ dir: root, query: 'link.md' });
    expect(links.matches).toEqual([]);

    // Invalid regex fails with 400 bad_regex.
    await expect(filter({ dir: root, query: '[unclosed', regex: true })).rejects.toMatchObject({
      code: 'bad_regex',
      status: 400,
    });
  });

  test('a backtracking pattern matches in linear time, and syntax RE2 lacks is bad_regex', async () => {
    const root = mkdtempSync(join(tmpdir(), 'find-redos-'));
    try {
      writeFileSync(join(root, `${'a'.repeat(64)}b`), '');
      const started = performance.now();
      const res = await filter({ dir: root, query: '(a+)+$', regex: true });
      expect(performance.now() - started).toBeLessThan(1000);
      expect(res.matches).toEqual([]);
      await expect(filter({ dir: root, query: '(?<=a)b', regex: true })).rejects.toMatchObject({
        code: 'bad_regex',
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('exclude globs and .gitignore patterns match in linear time without ReDoS and handle bracket escapes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'find-glob-redos-'));
    dirs.push(root);
    const evilFile = `${'a'.repeat(48)}c`;
    const evilGlob = `${'*a'.repeat(20)}*b`;
    const evilDoubleStar = `${'**a'.repeat(20)}**b`;
    writeFileSync(join(root, evilFile), '');
    writeFileSync(join(root, '.gitignore'), `${evilGlob}\n${evilDoubleStar}\n`);

    // Linear-time matching for both malicious .gitignore (fuzzy mode) and ?exclude= (name mode).
    const t0 = performance.now();
    const fuzzy = await findFiles({ dir: root, query: 'aaa' });
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(fuzzy.matches.map((m) => m.name)).toContain(evilFile);

    const t1 = performance.now();
    const named = await filter({ dir: root, query: 'aaa', exclude: [evilGlob] });
    expect(performance.now() - t1).toBeLessThan(1000);
    expect(named.matches.map((m) => m.name)).toContain(evilFile);

    // Bracket escapes inside files.exclude: [\]] matches literal ], [a\-z] matches a, -, z (not b), [\\] matches \.
    writeFileSync(join(root, 'x]y'), '');
    writeFileSync(join(root, 'x-y'), '');
    writeFileSync(join(root, 'xby'), '');
    writeFileSync(join(root, 'xay'), '');
    writeFileSync(join(root, 'x\\y'), '');
    const res = await filter({
      dir: root,
      query: 'x',

      exclude: ['x[\\]]y', 'x[a\\-z]y', 'x[\\\\]y'],
    });
    expect(res.matches.map((m) => m.name)).toEqual(['xby']);
  });
});

/** A made-up folder whose entries are handed as asked, the sizes asked
 * kept: those given in their order, else endless files. */
function madeUp(asked: number[], given?: Array<[string, Kind]>): TypedFolder {
  let i = 0;
  return {
    entries: async (n) => {
      asked.push(n);
      if (given && i >= given.length) return null;
      const out: DirEntry[] = given
        ? given.slice(i, i + n).map(([name, kind]) => ({ name, kind }))
        : Array.from({ length: n }, (_, k) => ({ name: `f${i + k}`, kind: 'file' }));
      i += out.length;
      return out;
    },
    close: () => {},
  };
}

describe('bounds', () => {
  test('reads a folder no further than the entries it may still visit, and takes them in name order', async () => {
    const root = mkdtempSync(join(tmpdir(), 'veldr-find-'));
    dirs.push(root);
    // A folder of a million names, made up as they are read.
    const asked: number[] = [];
    const huge = madeUp(asked);
    const r = await findFiles({ dir: root, query: 'f', maxVisited: 100, opendir: async () => huge });
    expect(r.truncated).toBe(true);
    // The bound, and the one more name that says there is more.
    expect(asked.reduce((a, b) => a + b, 0)).toBe(101);

    // Handed in another order, the names visited are the first by name.
    const reversed = madeUp(
      [],
      ['e', 'd', 'c', 'b', 'a'].map((n) => [n, 'file']),
    );
    const first = await findFiles({ dir: root, limit: 1, opendir: async () => reversed });
    expect([first.matches.map((m) => m.name), first.truncated]).toEqual([['a'], true]);
  });

  test("the explorer's filter tells everything, in batches it waits for, however much there is", async () => {
    const root = mkdtempSync(join(tmpdir(), 'veldr-find-'));
    dirs.push(root);
    const n = 60_000;
    const names = Array.from({ length: n }, (_, i): [string, Kind] => [`f${i}`, 'file']);
    const batches: number[] = [];
    let telling = false;
    const end = await filterFiles({
      dir: root,
      query: 'f',
      opendir: async () => madeUp([], names),
      found: async (more) => {
        expect(telling).toBe(false);
        telling = true;
        await Promise.resolve();
        telling = false;
        batches.push(more.length);
      },
    });
    expect([end, batches.reduce((a, b) => a + b, 0)]).toEqual(['done', n]);
    expect(Math.max(...batches)).toBeLessThanOrEqual(256);

    // Folders that wait take memory: past the bound the walk ends, saying so.
    const wide = Array.from({ length: 50 }, (_, i): [string, Kind] => [`d${i}`, 'dir']);
    const bounded = await filter({ dir: root, query: 'd', maxBytes: 20 * 400, opendir: async () => madeUp([], wide) });
    expect([bounded.end, bounded.matches.length]).toEqual(['memory', 21]);

    // Its caller leaves: no further folder is opened.
    const left = new AbortController();
    let opened = 0;
    const cut = await filter({
      dir: root,
      query: 'd',
      signal: left.signal,
      opendir: async () => {
        if (++opened === 2) left.abort();
        return madeUp(
          [],
          [
            ['d1', 'dir'],
            ['d2', 'dir'],
          ],
        );
      },
    });
    expect([cut.end, opened]).toEqual(['timeout', 2]);
  });

  test('a file system that does not say what an entry is: lstat tells, links still not followed', async () => {
    const root = makeTree();
    const seen: string[] = [];
    const r = await filter({
      dir: root,
      query: 'm',

      opendir: async (p) =>
        madeUp(
          [],
          p === root
            ? [
                ['README.md', 'unknown'],
                ['link.md', 'unknown'],
                ['gone.md', 'unknown'],
              ]
            : [],
        ),
      lstat: (p) => {
        seen.push(p);
        return lstat(p);
      },
    });
    expect(r.matches.map((m) => m.rel)).toEqual(['README.md']);
    expect(seen.sort()).toEqual([join(root, '.gitignore'), join(root, 'README.md'), join(root, 'gone.md'), join(root, 'link.md')]);
  });

  test('once stopped it starts no call: not for the folder searched, not for another folder', async () => {
    const calls: string[] = [];
    const counted = {
      stat: (p: string) => {
        calls.push(`stat ${p}`);
        return stat(p);
      },
      lstat: (p: string) => {
        calls.push(`lstat ${p}`);
        return lstat(p);
      },
    };
    // The hub had given up before it started: not even the folder's stat
    // (which would say it is not there).
    const gone = new AbortController();
    gone.abort(new Error('gave up'));
    const r = await findFiles({
      dir: '/no-such-dir-veldr-find-xyz',
      query: 'a',
      signal: gone.signal,
      ...counted,
      opendir: async (p) => {
        calls.push(`opendir ${p}`);
        return madeUp([]);
      },
    });
    expect([r, calls]).toEqual([{ matches: [], truncated: true }, []]);

    // It gives up while a folder opens: no other folder, no .gitignore.
    const root = makeTree();
    const ac = new AbortController();
    let opened = 0;
    const res = await findFiles({
      dir: root,
      signal: ac.signal,
      ...counted,
      opendir: async (p) => {
        calls.push(`opendir ${p}`);
        if (++opened === 2) ac.abort(new Error('gave up'));
        return madeUp(
          [],
          ['a', 'b', 'c', 'd'].map((n) => [n, 'dir']),
        );
      },
    });
    expect(res.truncated).toBe(true);
    const at = calls.findIndex((c) => c.startsWith('opendir') && c !== `opendir ${root}`);
    expect(at).toBeGreaterThan(0);
    expect(calls.slice(at + 1)).toEqual([]);
  });

  test('answers in time without a folder a dead mount does not open; counts that call until it returns', async () => {
    const root = makeTree();
    let answer!: (f: TypedFolder) => void;
    const late = new Promise<TypedFolder>((r) => (answer = r));
    const pending = new Pending();
    const t0 = performance.now();
    const r = await filter({
      dir: root,
      query: 'zzz',

      timeoutMs: 100,
      pending,
      opendir: async (p) => (p === join(root, 'src') ? late : madeUp([], p === root ? [['src', 'dir']] : [])),
    });
    expect(performance.now() - t0).toBeLessThan(5_000);
    expect(r).toEqual({ matches: [], end: 'timeout' });
    expect(pending.count).toBe(1);
    answer(madeUp([]));
    await pending.idle();
    expect(pending.count).toBe(0);
    // A native walk is counted past its answer, until its threads ended.
    await findFiles({ dir: root, query: 'zzz', pending });
    expect(pending.count).toBe(1);
    await pending.idle();
  });
});
