import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR_NAME } from '../../../../backend/shared/lib/brand.ts';
import { Fail } from '../../../../backend/shared/lib/fail.ts';
import { extended, extendedDescribe } from '../../../../backend/shared/testdata/extended.ts';
import { call } from '../../../../backend/kernel/agent.ts';
import { rig, machineOf, type Rig } from '../../../../backend/machine/testing.ts';
import { runSearch, searchMachine, type SearchMachineOptions } from '../index.ts';
import { Collector } from '../collector.ts';
import { MAX_PREVIEW, excerpt } from '../excerpt.ts';
import { DEFAULT_IGNORED_DIRS, Matcher, SKIPPED, VCS_DIRS, rgGlobs, splitGlobs } from '../glob.ts';
import { MAX_FILE_SIZE } from '../query.ts';
import { CHUNK_SIZE, MAX_WALK_LINE } from '../walk.ts';
import { MAX_RG_LINE, RgParser, bundledRg, lookPath, rgArgs, rgEnviron, rgPlatform } from '../rg.ts';
import { MAX_GLOBS, MAX_QUERY, MAX_RESULTS, searchProtocol, type SearchParams } from '../../protocol.ts';

let r: Rig | undefined;
afterEach(async () => {
  await r?.close();
  r = undefined;
});

/** Writes files (path: contents) below dir. */
function tree(dir: string, files: Record<string, string | Buffer>) {
  for (const [p, s] of Object.entries(files)) {
    mkdirSync(join(dir, p, '..'), { recursive: true });
    writeFileSync(join(dir, p), s);
  }
}

type Result = Awaited<ReturnType<typeof search>>;

async function start(o: SearchMachineOptions = {}) {
  r = await rig({ features: [searchMachine(o)] });
  return r;
}

const search = (p: Partial<SearchParams>) =>
  call(machineOf(r!.session), searchProtocol, 'search', { dir: '~', query: '', ...p } as SearchParams);

/** A result as "path:line:col" per match line. */
const summary = (res: Result) => (res.files ?? []).flatMap((f) => (f.matches ?? []).map((m) => `${f.path}:${m.line}:${m.col}`));

const codeOf = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return (e as Fail).code;
  }
  return 'ok';
};

const sample = {
  'src/a.go': 'package a\n\nfunc Needle() {}\n// needle and NEEDLE\n',
  'src/lib/b.go': 'x := needles\n',
  'docs/c.md': 'A needle in docs.\r\n',
  'node_modules/m/i.js': 'needle\n',
  '.git/config': 'needle\n',
  '.hidden/h.txt': 'needle\n',
  'bin.dat': 'needle\x00\x01\x02',
};

/** The searches both engines must agree on. */
async function engineCases(rg: string) {
  const rr = await start({ findRg: () => rg });
  const dir = join(rr.home, 'proj');
  tree(dir, sample);
  const run = (p: Partial<SearchParams>) => search({ dir: '~/proj', ...p });
  const cases: Array<[string, Partial<SearchParams>, string[]]> = [
    ['literal, any case', { query: 'needle' }, ['.hidden/h.txt:1:1', 'docs/c.md:1:3', 'src/a.go:3:6', 'src/a.go:4:4', 'src/lib/b.go:1:6']],
    ['case', { query: 'NEEDLE', caseSensitive: true }, ['src/a.go:4:15']],
    ['whole word', { query: 'needle', wholeWord: true }, ['.hidden/h.txt:1:1', 'docs/c.md:1:3', 'src/a.go:3:6', 'src/a.go:4:4']],
    ['regex', { query: 'Need(le)?\\(\\)', regex: true, caseSensitive: true }, ['src/a.go:3:6']],
    ['literal is not a regex', { query: 'needle.*' }, []],
    ['include by name', { query: 'needle', include: '*.md' }, ['docs/c.md:1:3']],
    ['include a folder', { query: 'needle', include: 'lib' }, ['src/lib/b.go:1:6']],
    ['include a path', { query: 'needle', include: './src, docs/*.txt' }, ['src/a.go:3:6', 'src/a.go:4:4', 'src/lib/b.go:1:6']],
    ['braces', { query: 'needle', include: '*.{md,txt}' }, ['.hidden/h.txt:1:1', 'docs/c.md:1:3']],
    ['exclude', { query: 'needle', exclude: 'lib, docs/**, .hidden' }, ['src/a.go:3:6', 'src/a.go:4:4']],
  ];
  for (const [name, p, want] of cases) {
    const res = await run(p);
    expect([name, summary(res)]).toEqual([name, want]);
    expect(res.truncated).toBeUndefined();
    expect(res.dir).toBe(dir);
    expect(res.engine).toBe(rg ? 'rg' : 'builtin');
  }
  // Matches on a line count each; the preview drops leading blanks.
  let res = await run({ query: 'needle', include: 'src/a.go' });
  expect(res.matchCount).toBe(3);
  expect(res.files).toHaveLength(1);
  expect(res.files![0].matches![1]).toEqual({
    line: 4,
    col: 4,
    preview: '// needle and NEEDLE',
    ranges: [
      [3, 9],
      [14, 20],
    ],
  });
  // The limit stops the search and says so.
  res = await run({ query: 'needle', maxResults: 2 });
  expect(res.matchCount).toBe(2);
  expect(res.truncated).toBe(true);
  expect(res.reason).toBe('max_results');
}

/** Shared word-boundary, Unicode, CRLF, and regex+wholeWord parity matrix. */
async function semanticsCases(rg: string) {
  const rr = await start({ findRg: () => rg });
  const dir = join(rr.home, 'sem');
  tree(dir, {
    'unicode.txt':
      [
        'foo bar foobar _foo foo_ foo1 1foo',
        'cafe\u0301 cafe cafe\u0301x',
        '文件 其他文件 文件。「文件」、文件！',
        'foo\u203fbar foo² fooⅢ foo\u200dbar foo',
        'foo—bar foo\u00a0bar foo😀 😀foo 𐐀foo 𐐀',
        'a++ b++c ++ a+++ a,a,a $foo a$foo ($foo)',
        'foobar foo xfoo foo bar aa b a',
        'K k \u212A 𐐀 𐐨',
      ].join('\n') + '\n',
    'crlf.txt': 'one\r\nend needle\r\n',
  });
  const extract = async (p: Partial<SearchParams>) => {
    const res = await search({ dir, ...p });
    return (res.files ?? []).flatMap((f) =>
      (f.matches ?? []).map((m) => ({
        path: f.path,
        line: m.line,
        col: m.col,
        texts: m.ranges.map(([s, e]) => m.preview.slice(s, e)),
      })),
    );
  };
  const cases: Array<[string, Partial<SearchParams>, Array<{ path: string; line: number; col: number; texts: string[] }>]> = [
    [
      'ASCII wholeWord',
      { query: 'foo', wholeWord: true, include: 'unicode.txt' },
      [
        { path: 'unicode.txt', line: 1, col: 1, texts: ['foo'] },
        { path: 'unicode.txt', line: 4, col: 9, texts: ['foo', 'foo'] },
        { path: 'unicode.txt', line: 5, col: 1, texts: ['foo', 'foo', 'foo', 'foo'] },
        { path: 'unicode.txt', line: 6, col: 25, texts: ['foo', 'foo', 'foo'] },
        { path: 'unicode.txt', line: 7, col: 8, texts: ['foo', 'foo'] },
      ],
    ],
    [
      'combining mark base excluded',
      { query: 'cafe', wholeWord: true, include: 'unicode.txt' },
      [{ path: 'unicode.txt', line: 2, col: 7, texts: ['cafe'] }],
    ],
    [
      'combining mark full',
      { query: 'cafe\u0301', wholeWord: true, include: 'unicode.txt' },
      [{ path: 'unicode.txt', line: 2, col: 1, texts: ['cafe\u0301'] }],
    ],
    [
      'CJK with punctuation',
      { query: '文件', wholeWord: true, include: 'unicode.txt' },
      [{ path: 'unicode.txt', line: 3, col: 1, texts: ['文件', '文件', '文件', '文件'] }],
    ],
    [
      'symbol ++ wholeWord incl a+++',
      { query: '++', wholeWord: true, include: 'unicode.txt' },
      [{ path: 'unicode.txt', line: 6, col: 10, texts: ['++', '++'] }],
    ],
    [
      'adjacent comma-separated wholeWord',
      { query: 'a', wholeWord: true, include: 'unicode.txt' },
      [
        { path: 'unicode.txt', line: 6, col: 1, texts: ['a', 'a', 'a', 'a', 'a', 'a'] },
        { path: 'unicode.txt', line: 7, col: 30, texts: ['a'] },
      ],
    ],
    [
      'leading symbol $foo wholeWord',
      { query: '$foo', wholeWord: true, include: 'unicode.txt' },
      [{ path: 'unicode.txt', line: 6, col: 24, texts: ['$foo', '$foo'] }],
    ],
    [
      'regex alternation + wholeWord',
      { query: 'foo|foobar', regex: true, wholeWord: true, include: 'unicode.txt' },
      [
        { path: 'unicode.txt', line: 1, col: 1, texts: ['foo', 'foobar'] },
        { path: 'unicode.txt', line: 4, col: 9, texts: ['foo', 'foo'] },
        { path: 'unicode.txt', line: 5, col: 1, texts: ['foo', 'foo', 'foo', 'foo'] },
        { path: 'unicode.txt', line: 6, col: 25, texts: ['foo', 'foo', 'foo'] },
        { path: 'unicode.txt', line: 7, col: 1, texts: ['foobar', 'foo', 'foo'] },
      ],
    ],
    [
      'regex greedy + wholeWord',
      { query: 'f.*', regex: true, wholeWord: true, include: 'unicode.txt' },
      [
        { path: 'unicode.txt', line: 1, col: 1, texts: ['foo bar foobar _foo foo_ foo1 1foo'] },
        { path: 'unicode.txt', line: 4, col: 1, texts: ['foo\u203fbar foo² fooⅢ foo\u200dbar foo'] },
        { path: 'unicode.txt', line: 5, col: 1, texts: ['foo—bar foo\u00a0bar foo😀 😀foo 𐐀foo 𐐀'] },
        { path: 'unicode.txt', line: 6, col: 25, texts: ['foo a$foo ($foo)'] },
        { path: 'unicode.txt', line: 7, col: 1, texts: ['foobar foo xfoo foo bar aa b a'] },
      ],
    ],
    [
      'regex a* + wholeWord skips zero-length',
      { query: 'a*', regex: true, wholeWord: true, include: 'unicode.txt' },
      [
        { path: 'unicode.txt', line: 6, col: 1, texts: ['a', 'a', 'a', 'a', 'a', 'a'] },
        { path: 'unicode.txt', line: 7, col: 25, texts: ['aa', 'a'] },
      ],
    ],
    [
      'Unicode case folding Kelvin',
      { query: 'k', caseSensitive: false, wholeWord: true, include: 'unicode.txt' },
      [{ path: 'unicode.txt', line: 8, col: 1, texts: ['K', 'k', '\u212A'] }],
    ],
    [
      'astral case folding Deseret',
      { query: '𐐀', caseSensitive: false, wholeWord: true, include: 'unicode.txt' },
      [
        { path: 'unicode.txt', line: 5, col: 35, texts: ['𐐀'] },
        { path: 'unicode.txt', line: 8, col: 7, texts: ['𐐀', '𐐨'] },
      ],
    ],
    [
      'CRLF line-end anchor $',
      { query: 'needle$', regex: true, include: 'crlf.txt' },
      [{ path: 'crlf.txt', line: 2, col: 5, texts: ['needle'] }],
    ],
  ];
  const observed: Record<string, unknown> = {};
  for (const [name, p, want] of cases) {
    const got = await extract(p);
    expect([name, got]).toEqual([name, want]);
    observed[name] = got;
  }
  // Unbalanced regex must fail with bad_regex even when wholeWord is true (walker).
  if (!rg) expect(await codeOf(search({ dir, query: 'a)(b', regex: true, wholeWord: true }))).toBe('bad_regex');
  await rr.close();
  r = undefined;
  return observed;
}

describe('search', () => {
  test('the walker', () => engineCases(''));

  test('the walker leaves out the top-level .gitignore, large files and links; a bad expression is bad_regex', async () => {
    const rr = await start({ findRg: () => '' });
    const dir = join(rr.home, 'p');
    tree(dir, {
      '.gitignore': '# built\nout/\n/top.log\n!keep\n',
      'out/x.txt': 'needle\n',
      'sub/.gitignore': '*.tmp\n!keep.tmp\n',
      'sub/drop.tmp': 'needle\n',
      'sub/keep.tmp': 'needle\n',
      'sub/top.log': 'needle\n',
      'top.log': 'needle\n',
      'big.txt': 'a'.repeat(MAX_FILE_SIZE) + 'needle',
      'ok.txt': 'needle\n',
    });
    symlinkSync(join(dir, 'ok.txt'), join(dir, 'link.txt'));
    const res = await search({ dir, query: 'needle' });
    expect(summary(res)).toEqual(['ok.txt:1:1', 'sub/keep.tmp:1:1', 'sub/top.log:1:1']);
    expect(res.engine).toBe('builtin');
    expect(await codeOf(search({ dir, query: '(', regex: true }))).toBe('bad_regex');
  });

  extended('the walker skips FIFOs', async () => {
    if (process.platform === 'win32') return;
    const rr = await start({ findRg: () => '' });
    const dir = join(rr.home, 'p');
    tree(dir, { 'ok.txt': 'needle\n' });
    Bun.spawnSync(['mkfifo', join(dir, 'fifo')]);
    const res = await search({ dir, query: 'needle' });
    expect(summary(res)).toEqual(['ok.txt:1:1']);
    expect(res.engine).toBe('builtin');
  });

  async function noIgnoreCases(rg: string) {
    const rr = await start({ findRg: () => rg });
    const dir = join(rr.home, 'repo');
    tree(dir, {
      '.git/HEAD': 'ref: refs/heads/main\n',
      '.git/config': 'needle\n',
      '.gitignore': 'dist/\nignored.log\n',
      'src/app.ts': 'needle\n',
      'dist/bundle.js': 'needle\n',
      'ignored.log': 'needle\n',
      'node_modules/pkg/index.js': 'needle\n',
      'excluded/skip.txt': 'needle\n',
    });
    // Default (noIgnore omitted or false): .gitignore, node_modules and .git are skipped.
    const def = await search({ dir, query: 'needle' });
    expect(summary(def)).toEqual(['excluded/skip.txt:1:1', 'src/app.ts:1:1']);
    expect(summary(await search({ dir, query: 'needle', noIgnore: false }))).toEqual(['excluded/skip.txt:1:1', 'src/app.ts:1:1']);

    // noIgnore: true searches .gitignore-ignored files and node_modules, while .git stays skipped.
    const all = await search({ dir, query: 'needle', noIgnore: true });
    expect(summary(all)).toEqual([
      'dist/bundle.js:1:1',
      'excluded/skip.txt:1:1',
      'ignored.log:1:1',
      'node_modules/pkg/index.js:1:1',
      'src/app.ts:1:1',
    ]);
    // Explicit user excludes still apply even when noIgnore is true.
    const filtered = await search({ dir, query: 'needle', noIgnore: true, exclude: 'excluded' });
    expect(summary(filtered)).toEqual(['dist/bundle.js:1:1', 'ignored.log:1:1', 'node_modules/pkg/index.js:1:1', 'src/app.ts:1:1']);
  }

  test('noIgnore includes .gitignore and node_modules in the walker while keeping .git skipped', () => noIgnoreCases(''));

  test('the walker aligns Unicode whole-word, symbol, and regex+wholeWord semantics with ripgrep', async () => {
    await semanticsCases('');
  });

  extendedDescribe('ripgrep on host', () => {
    const rg = lookPath('rg');
    test.skipIf(!rg)('ripgrep, when the machine running the tests has it', () => engineCases(rg));
    test.skipIf(!rg)('ripgrep and walker agree on Unicode whole-word, symbol, CRLF, and regex parity matrix', async () => {
      const rgResults = await semanticsCases(rg);
      const walkResults = await semanticsCases('');
      expect(rgResults).toEqual(walkResults);
    });
    test.skipIf(!rg)('noIgnore includes .gitignore and node_modules in ripgrep while keeping .git skipped', () => noIgnoreCases(rg));
    test.skipIf(!rg)('ripgrep skips huge minified lines safely and reports long_line truncation', async () => {
      const rr = await start({ findRg: () => rg });
      const dir = join(rr.home, 'minified');
      tree(dir, {
        'src/ok.ts': 'const x = "needle";\n',
        // Exceeds MAX_RG_LINE (256 KiB) on a single line while staying under RG_MAX_FILE_SIZE (4 MiB).
        'dist/bundle.min.js': 'a'.repeat(MAX_RG_LINE + 4096) + 'needle' + 'b'.repeat(1024) + '\n',
      });
      const res = await search({ dir, query: 'needle', noIgnore: true });
      expect(res.engine).toBe('rg');
      expect(summary(res)).toEqual(['src/ok.ts:1:12']);
      expect(res.truncated).toBe(true);
      expect(res.reason).toBe('long_line');
      expect(res.skippedLongLines).toBe(1);
    });
  });

  test('the walker’s expressions are RE2’s: no expression or text holds the node; lookaround and backreferences are bad_regex', async () => {
    const rr = await start({ findRg: () => '' });
    const dir = join(rr.home, 'p');
    tree(dir, {
      // A long run of one letter: a backtracking engine tries exponentially
      // many ways through (a+)+ and (a|aa)* before it fails.
      'run.txt': 'a'.repeat(200_000) + '\n',
      'crlf.txt': 'one\r\nend needle\r\n',
      // One wide line (within MAX_WALK_LINE) with a match every few bytes.
      'wide.txt': 'ab '.repeat(80_000),
    });
    const timed = async (p: Partial<SearchParams>) => {
      const began = performance.now();
      const res = await search({ dir, regex: true, caseSensitive: true, ...p });
      return { res, ms: performance.now() - began };
    };
    let t = await timed({ query: '(a+)+$', include: 'run.txt' });
    expect(t.ms).toBeLessThan(2000);
    expect(summary(t.res)).toEqual(['run.txt:1:1']);
    t = await timed({ query: '(a|aa)*b', include: 'run.txt' });
    expect(t.ms).toBeLessThan(2000);
    expect(summary(t.res)).toEqual([]);
    // Each line is looked at without its "\r", the whole file as well.
    expect(summary((await timed({ query: 'needle$' })).res)).toEqual(['crlf.txt:2:5']);
    expect(summary((await timed({ query: '^end' })).res)).toEqual(['crlf.txt:2:1']);
    // Matches past the limit are not looked for.
    t = await timed({ query: 'ab', include: 'wide.txt', maxResults: MAX_RESULTS });
    expect(t.ms).toBeLessThan(2000);
    expect(t.res.matchCount).toBe(MAX_RESULTS);
    expect(t.res.reason).toBe('max_results');
    for (const query of ['(?=a)', '(?<=a)b', '(a)\\1'])
      expect([query, await codeOf(search({ dir, query, regex: true }))]).toEqual([query, 'bad_regex']);
  });

  test('the walker streams 1–4 MiB files, handles UTF-8/CRLF chunk boundaries, aborts binary early, and skips overlong lines', async () => {
    expect(MAX_FILE_SIZE).toBe(4 << 20);
    const rr = await start({ findRg: () => '' });
    const dir = join(rr.home, 'stream');
    // 1. A 2 MiB text file (between the old 1 MiB cap and the new 4 MiB cap) is searched in chunks.
    const line64 = 'x'.repeat(63) + '\n';
    const twoMiB = line64.repeat(32_768) + 'found needle near end\n';
    // 2. A 2 MiB binary file with NUL inside the first 8 KiB is aborted immediately.
    const binTwoMiB = Buffer.concat([Buffer.from('hdr\x00'), Buffer.alloc(2 << 20, 0x61), Buffer.from('\nneedle\n')]);
    // 3. A 4-byte emoji and CRLF split directly across the 64 KiB chunk boundary.
    const beforeBoundary = 'p'.repeat(CHUNK_SIZE - 2);
    const splitUtf8 = Buffer.from(beforeBoundary + '😀needle\r\n');
    const crlfPad = 'q'.repeat(CHUNK_SIZE - 7);
    const splitCrlf = Buffer.from(crlfPad + 'needle\r\nafter\n');
    // 4. An overlong minified line (> MAX_WALK_LINE = 256 KiB) is dropped in O(1) memory while subsequent lines match.
    const overlong = 'a'.repeat(MAX_WALK_LINE + 4096) + 'needle\nsecond line needle\n';
    tree(dir, {
      'big2m.txt': twoMiB,
      'bin2m.dat': binTwoMiB,
      'utf8-boundary.txt': splitUtf8,
      'crlf-boundary.txt': splitCrlf,
      'minified.js': overlong,
      'over4m.txt': 'a'.repeat(MAX_FILE_SIZE) + '\nneedle\n',
    });

    const res = await search({ dir, query: 'needle' });
    expect(res.engine).toBe('builtin');
    expect(summary(res)).toEqual([
      'big2m.txt:32769:7',
      `crlf-boundary.txt:1:${CHUNK_SIZE - 6}`,
      'minified.js:2:13',
      `utf8-boundary.txt:1:${CHUNK_SIZE + 1}`,
    ]);
    expect(res.truncated).toBe(true);
    expect(res.reason).toBe('long_line');
    expect(res.skippedLongLines).toBe(1);

    // Regex end-of-line anchor matches across the split CRLF boundary without trailing '\r'.
    const eol = await search({ dir, query: 'needle$', regex: true, include: 'crlf-boundary.txt' });
    expect(summary(eol)).toEqual([`crlf-boundary.txt:1:${CHUNK_SIZE - 6}`]);
  });

  test('the walker reads a byte that is not UTF-8 as one replacement character', async () => {
    const rr = await start({ findRg: () => '' });
    tree(rr.home, { 'bad.txt': Buffer.from([0x61, 0xff, ...Buffer.from('needle 😀needle\n')]) });
    const res = await search({ query: 'needle' });
    expect(res.files![0].matches![0]).toEqual({
      line: 1,
      col: 3,
      preview: 'a�needle 😀needle',
      ranges: [
        [2, 8],
        [11, 17],
      ],
    });
    expect(res.matchCount).toBe(2);
  });

  test('a search past its time stops with what it found', async () => {
    const rr = await start({ findRg: () => '', timeoutMs: 0 });
    tree(rr.home, { 'a.txt': 'needle\n' });
    const res = await search({ query: 'needle' });
    expect(res.truncated).toBe(true);
    expect(res.reason).toBe('timeout');

    // A process launch would fail on this absent binary.
    const q = { dir: rr.home, query: 'needle', includes: [], excludes: [], limit: 10 };
    const options = { rg: join(rr.home, 'absent-rg'), environ: {} };
    await expect(runSearch(q, { ...options, timeoutMs: 5000, signal: AbortSignal.abort() })).rejects.toMatchObject({ code: 'cancelled' });
    expect(await runSearch(q, { ...options, timeoutMs: 0, signal: new AbortController().signal })).toMatchObject({ reason: 'timeout' });
  });

  test('parameters are checked: codes for what is not a search', async () => {
    const rr = await start({ findRg: () => '' });
    tree(rr.home, { 'f.txt': 'x' });
    const cases: Array<[Partial<SearchParams>, string]> = [
      [{ query: '' }, 'bad_params'],
      [{ query: 'x'.repeat(MAX_QUERY + 1) }, 'bad_params'],
      [{ query: 'a\nb' }, 'bad_params'],
      [{ query: 'a\0' }, 'bad_params'],
      [{ dir: '', query: 'a' }, 'bad_params'],
      [{ query: 'a', include: 'x'.repeat(MAX_GLOBS + 1) }, 'bad_params'],
      [{ dir: '~/nope', query: 'a' }, 'not_found'],
      [{ dir: '~/f.txt', query: 'a' }, 'not_dir'],
    ];
    for (const [p, code] of cases)
      expect([JSON.stringify(p).slice(0, 60), await codeOf(search(p))]).toEqual([JSON.stringify(p).slice(0, 60), code]);
    // At most MAX_RESULTS, whatever is asked.
    tree(rr.home, { 'many.txt': 'x\n'.repeat(MAX_RESULTS + 10) });
    const res = await search({ query: 'x', include: 'many.txt', maxResults: MAX_RESULTS * 10 });
    expect(res.matchCount).toBe(MAX_RESULTS);
  });

  extended('at most so many searches at once: one more waits, then is busy', async () => {
    // A ripgrep that takes its time: the search holds its place until its
    // time is up, and its process group is killed then.
    const rr = await start({ findRg: () => join(r!.home, 'slow-rg'), maxSearches: 1, slotWaitMs: 100, timeoutMs: 1000 });
    writeFileSync(join(rr.home, 'slow-rg'), '#!/bin/sh\nsleep 30\n', { mode: 0o755 });
    const first = search({ query: 'a' });
    await new Promise((res) => setTimeout(res, 50));
    expect(await codeOf(search({ query: 'b' }))).toBe('busy');
    const res = await first;
    expect(res.reason).toBe('timeout');
  });
});

/** ripgrep's --json output, as recorded from ripgrep 15: text, a line that
 * is not UTF-8 (bytes), messages that are not matches, a broken line. */
const RG_OUTPUT = `{"type":"begin","data":{"path":{"text":"./src/a.go"}}}
{"type":"match","data":{"path":{"text":"./src/a.go"},"lines":{"text":"\\tfunc Needle() {} // needle\\n"},"line_number":3,"absolute_offset":11,"submatches":[{"match":{"text":"Needle"},"start":6,"end":12},{"match":{"text":"needle"},"start":21,"end":27}]}}
{"type":"context","data":{"path":{"text":"./src/a.go"},"lines":{"text":"x\\n"},"line_number":4}}
{"type":"end","data":{"path":{"text":"./src/a.go"},"binary_offset":null,"stats":{}}}
{"type":"begin","data":{"path":{"text":"./bad.txt"}}}
{"type":"match","data":{"path":{"text":"./bad.txt"},"lines":{"bytes":"Yf9uZWVkbGUK"},"line_number":1,"absolute_offset":0,"submatches":[{"match":{"text":"needle"},"start":2,"end":8}]}}
not json
{"type":"match","data":{"path":{"text":"./😀.txt"},"lines":{"text":"😀needle\\r\\n"},"line_number":9,"absolute_offset":0,"submatches":[{"match":{"text":"needle"},"start":4,"end":10},{"match":{"text":""},"start":10,"end":10}]}}
{"type":"summary","data":{"elapsed_total":{"secs":0,"nanos":1},"stats":{}}}
`;

describe('ripgrep', () => {
  const parse = (out: string | Buffer, limit = 100, chunk = 7) => {
    const c = new Collector('rg', limit);
    const p = new RgParser(c);
    const b = Buffer.from(out);
    // In pieces, as a pipe delivers it.
    for (let i = 0; i < b.length && p.push(b.subarray(i, i + chunk)); i += chunk);
    p.end();
    return { c, seen: p.seen };
  };

  test('its output: text, bytes, other messages and a broken line', () => {
    const { c, seen } = parse(RG_OUTPUT);
    expect(seen).toBe(true);
    expect(c.res.files).toEqual([
      {
        path: 'src/a.go',
        matches: [
          {
            line: 3,
            col: 7,
            preview: 'func Needle() {} // needle',
            ranges: [
              [5, 11],
              [20, 26],
            ],
          },
        ],
      },
      { path: 'bad.txt', matches: [{ line: 1, col: 3, preview: 'a�needle', ranges: [[2, 8]] }] },
      { path: '😀.txt', matches: [{ line: 9, col: 3, preview: '😀needle', ranges: [[2, 8]] }] },
    ]);
    expect(c.res.matchCount).toBe(4);
    // The limit stops reading.
    const one = parse(RG_OUTPUT, 1).c;
    expect(one.res.matchCount).toBe(1);
    expect(one.res.files).toHaveLength(1);
    // Nothing searched (a refused regex prints no JSON).
    expect(parse('').seen).toBe(false);
    // A submatch strictly inside stripped trailing CRLF bytes is dropped rather than clamped to a zero-length span.
    const crlfOnly = parse(
      '{"type":"match","data":{"path":{"text":"./crlf.txt"},"lines":{"text":"hello\\r\\n"},"line_number":1,"submatches":[{"match":{"text":"\\r"},"start":5,"end":6}]}}\n',
    ).c;
    expect(crlfOnly.res.matchCount).toBe(0);
    expect(crlfOnly.res.files).toEqual([]);
  });

  test('a line over the limit is skipped', () => {
    const c = new Collector('rg', 100);
    const p = new RgParser(c, 100 << 10);
    p.push(Buffer.from('x'.repeat(200 << 10) + '\n' + RG_OUTPUT.split('\n')[1] + '\n'));
    p.end();
    expect(c.res.matchCount).toBe(2);
    expect(p.skippedLongLines).toBe(0);
  });

  test('overlong ripgrep match JSON lines are dropped before JSON.parse and counted', () => {
    const c = new Collector('rg', 100);
    const p = new RgParser(c, 8 << 10);
    const hugeMatch =
      '{"type":"match","data":{"path":{"text":"./bundle.min.js"},"lines":{"text":"' +
      'z'.repeat(64 << 10) +
      'needle"},"line_number":1,"submatches":[{"match":{"text":"needle"},"start":65536,"end":65542}]}}\n';
    const nextMatch = RG_OUTPUT.split('\n')[1] + '\n';
    const raw = Buffer.from(hugeMatch + nextMatch);
    // Feed in small chunks to verify streaming O(1) discard across chunk boundaries.
    for (let i = 0; i < raw.length; i += 512) p.push(raw.subarray(i, i + 512));
    p.end();
    expect(p.seen).toBe(true);
    expect(p.skippedLongLines).toBe(1);
    expect(c.res.matchCount).toBe(2);
    expect(c.res.files.map((f) => f.path)).toEqual(['src/a.go']);
  });

  test('its arguments: the query after --, no configuration, the globs, and noIgnore', () => {
    const args = rgArgs({ query: '-e', includes: [], excludes: [] });
    expect(args.slice(-3)).toEqual(['--', '-e', '.']);
    for (const a of ['--no-config', '--crlf', '--fixed-strings', '--ignore-case', '--json', '--max-filesize']) expect(args).toContain(a);
    expect(args).not.toContain('--no-ignore');
    for (const d of SKIPPED) expect(args).toContain(`--glob=!${d}`);
    expect(rgEnviron({ A: '1', RIPGREP_CONFIG_PATH: '/x' })).toEqual({ A: '1' });

    const ignoredArgs = rgArgs({ query: '-e', noIgnore: true, includes: [], excludes: ['dist'] });
    expect(ignoredArgs).toContain('--no-ignore');
    expect(ignoredArgs).toContain('--no-config');
    expect(ignoredArgs).toContain('--max-filesize');
    for (const d of VCS_DIRS) expect(ignoredArgs).toContain(`--glob=!${d}`);
    for (const d of DEFAULT_IGNORED_DIRS) expect(ignoredArgs).not.toContain(`--glob=!${d}`);
    expect(ignoredArgs).toContain('--glob=!dist');
    expect(ignoredArgs.slice(-3)).toEqual(['--', '-e', '.']);
  });

  test("the copy of code-server's newest install", async () => {
    const rr = await start();
    expect(bundledRg(rr.home)).toBe('');
    for (const v of ['4.1.0', '4.2.0']) {
      const p = join(
        rr.home,
        DATA_DIR_NAME,
        'code-server',
        v,
        'lib',
        'vscode',
        'node_modules',
        '@vscode',
        'ripgrep-universal',
        'bin',
        rgPlatform(),
        'rg',
      );
      mkdirSync(join(p, '..'), { recursive: true });
      writeFileSync(p, '#!/bin/sh\n', { mode: 0o755 });
    }
    expect(bundledRg(rr.home)).toContain('4.2.0');
  });
});

describe('patterns', () => {
  test('split, matched by name or path, given to ripgrep', () => {
    expect(splitGlobs(' *.ts , ./src/, {a,b}/*.go,, /x')).toEqual(['*.ts', 'src', '{a,b}/*.go', '/x']);
    const m = new Matcher(['*.go', 'docs/**/*.md', '/build']);
    const want: Record<string, boolean> = {
      'a.go': true,
      'x/y/a.go': true,
      'a.gox': false,
      'docs/a.md': true,
      'docs/x/y/a.md': true,
      'x/docs/a.md': false,
      'build/out.txt': true,
      'src/build/out.txt': false,
    };
    for (const [p, w] of Object.entries(want)) expect([p, m.any(p)]).toEqual([p, w]);
    expect(new Matcher(['[!a]?.txt', 'ü*.md']).self('ü1.md')).toBe(true);
    // Stars before a letter that never comes: time linear in the name.
    const began = performance.now();
    expect(new Matcher(['*a*a*a*a*a*a*a*a*a*a*a*a*b', 'x/*a*a*a*a*a*a*a*a*a*a*a*a*b']).any('x/' + 'a'.repeat(250))).toBe(false);
    expect(performance.now() - began).toBeLessThan(2000);
    expect(rgGlobs(['src', 'a/b'], ['*.min.js', '/out']).slice(SKIPPED.length)).toEqual([
      '--glob=src',
      '--glob=**/src/**',
      '--glob=/a/b',
      '--glob=/a/b/**',
      '--glob=!*.min.js',
      '--glob=!/out',
    ]);
    expect(rgGlobs(['src'], ['dist'], true)).toEqual([
      ...VCS_DIRS.map((d) => `--glob=!${d}`),
      '--glob=src',
      '--glob=**/src/**',
      '--glob=!dist',
    ]);
  });
});

describe('previews', () => {
  test('a match far into a long line: the preview starts shortly before it and ends after its length', () => {
    const line = Buffer.from('a'.repeat(500) + 'needle' + 'b'.repeat(500));
    const { preview, col, ranges } = excerpt(line, [[500, 506]]);
    expect(col).toBe(501);
    expect(preview.startsWith('…')).toBe(true);
    expect(preview.endsWith('…')).toBe(true);
    expect([...preview].length).toBe(MAX_PREVIEW + 2);
    expect(preview.slice(ranges[0][0], ranges[0][1])).toBe('needle');
    // A match past the preview's end is not marked.
    expect(
      excerpt(line, [
        [500, 506],
        [990, 995],
      ]).ranges,
    ).toHaveLength(1);
  });
});
