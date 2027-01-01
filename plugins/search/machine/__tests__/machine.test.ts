import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Fail } from '../../../../backend/shared/lib/fail.ts';
import { extended } from '../../../../backend/shared/testdata/extended.ts';
import { Op } from '../../../../backend/shared/proto/agentproto/index.ts';
import { rig, type Rig } from '../../../../backend/machine/testing.ts';
import { call } from '../../../../backend/kernel/agent.ts';
import { machineOf } from '../../../../backend/machine/testing.ts';
import {
  currentNativePlatform,
  isMachineNativePlatform,
  loadPluginNativeAddon,
  extractPluginNativeAddon,
  type MachineNativePlatform,
} from '../../../../backend/shared/plugins/native.ts';
import { machineModule } from '../../../../backend/shared/plugins/machine.ts';
import { readPackage } from '../../../../backend/shared/plugins/archive.ts';
import { packPlugin, checkModule } from '../../../../backend/hosts/bun/plugin-build.ts';
import { REPO_ROOT } from '../../../../backend/shared/lib/repo.ts';
import { runSearch, searchMachine, type SearchMachineOptions } from '../index.ts';
import { SEARCH_NATIVE_ABI_VERSION, type SearchNativeAddon } from '../native.ts';
import { MAX_FILE_SIZE, MAX_LINE, MAX_PREVIEW, splitGlobs } from '../query.ts';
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

describe('search', () => {
  test('native engine: literal, case, whole word, regex, include/exclude globs, ranges, and maxResults', async () => {
    const rr = await start();
    const dir = join(rr.home, 'proj');
    tree(dir, sample);
    const run = (p: Partial<SearchParams>) => search({ dir: '~/proj', ...p });
    const cases: Array<[string, Partial<SearchParams>, string[]]> = [
      [
        'literal, any case',
        { query: 'needle' },
        ['.hidden/h.txt:1:1', 'docs/c.md:1:3', 'src/a.go:3:6', 'src/a.go:4:4', 'src/lib/b.go:1:6'],
      ],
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
      expect(res.engine).toBe('native');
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
    // The limit stops the page, says so, and returns a cursor to resume from.
    res = await run({ query: 'needle', maxResults: 2 });
    expect(res.matchCount).toBe(2);
    expect(res.truncated).toBe(true);
    expect(res.reason).toBe('max_results');
    expect(res.nextCursor).toEqual({ path: 'docs/c.md', line: 1 });
    // Resuming with nextCursor returns the remaining matches in exact order without duplicates.
    const rest = await run({ query: 'needle', maxResults: 10, cursor: res.nextCursor });
    expect(summary(rest)).toEqual(['src/a.go:3:6', 'src/a.go:4:4', 'src/lib/b.go:1:6']);
    expect(rest.nextCursor).toBeUndefined();
    expect(rest.truncated).toBeUndefined();
  });

  test('cursor pagination loads past 2000 matches across multiple pages with zero duplicates or gaps', async () => {
    const rr = await start();
    const dir = join(rr.home, 'many');
    const files: Record<string, string> = {};
    // 25 files * 100 matching lines = 2500 matches (> old 2000 hard limit).
    for (let i = 0; i < 25; i++) {
      files[`f_${String(i).padStart(2, '0')}.txt`] = Array.from({ length: 100 }, (_, n) => `needle line ${n + 1}`).join('\n') + '\n';
    }
    tree(dir, files);

    const seen: string[] = [];
    let totalMatches = 0;
    let cursor: SearchParams['cursor'];
    let pages = 0;
    do {
      pages++;
      const page = await search({ dir, query: 'needle', cursor });
      totalMatches += page.matchCount;
      seen.push(...summary(page));
      cursor = page.nextCursor;
    } while (cursor);

    expect(pages).toBeGreaterThanOrEqual(5);
    expect(totalMatches).toBe(2500);
    expect(seen).toHaveLength(2500);
    expect(new Set(seen).size).toBe(2500);
    expect(seen[0]).toBe('f_00.txt:1:1');
    expect(seen[2499]).toBe('f_24.txt:100:1');
  });

  test('Unicode whole-word, symbol, CRLF, and regex+wholeWord parity matrix', async () => {
    const rr = await start();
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
    for (const [name, p, want] of cases) {
      const got = await extract(p);
      expect([name, got]).toEqual([name, want]);
    }
    // Unbalanced regex must fail with bad_regex even when wholeWord is true.
    expect(await codeOf(search({ dir, query: 'a)(b', regex: true, wholeWord: true }))).toBe('bad_regex');
  });

  test('respects .gitignore (top-level & nested without .git), skips >4 MiB files and symlinks; bad regex is bad_regex', async () => {
    const rr = await start();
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
    expect(res.engine).toBe('native');
    expect(await codeOf(search({ dir, query: '(', regex: true }))).toBe('bad_regex');
  });

  extended('skips FIFOs without blocking', async () => {
    if (process.platform === 'win32') return;
    const rr = await start();
    const dir = join(rr.home, 'p');
    tree(dir, { 'ok.txt': 'needle\n' });
    Bun.spawnSync(['mkfifo', join(dir, 'fifo')]);
    const res = await search({ dir, query: 'needle' });
    expect(summary(res)).toEqual(['ok.txt:1:1']);
    expect(res.engine).toBe('native');
  });

  test('noIgnore includes .gitignore and node_modules while keeping .git skipped and user excludes active', async () => {
    const rr = await start();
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
    expect(summary(await search({ dir, query: 'needle' }))).toEqual(['excluded/skip.txt:1:1', 'src/app.ts:1:1']);
    expect(summary(await search({ dir, query: 'needle', noIgnore: false }))).toEqual(['excluded/skip.txt:1:1', 'src/app.ts:1:1']);

    // noIgnore: true searches .gitignore-ignored files and node_modules, while .git stays skipped.
    expect(summary(await search({ dir, query: 'needle', noIgnore: true }))).toEqual([
      'dist/bundle.js:1:1',
      'excluded/skip.txt:1:1',
      'ignored.log:1:1',
      'node_modules/pkg/index.js:1:1',
      'src/app.ts:1:1',
    ]);
    // Explicit user excludes still apply even when noIgnore is true.
    expect(summary(await search({ dir, query: 'needle', noIgnore: true, exclude: 'excluded' }))).toEqual([
      'dist/bundle.js:1:1',
      'ignored.log:1:1',
      'node_modules/pkg/index.js:1:1',
      'src/app.ts:1:1',
    ]);
  });

  test('linear-time regex semantics: no catastrophic backtracking, lookaround and backreferences are bad_regex', async () => {
    const rr = await start();
    const dir = join(rr.home, 'p');
    tree(dir, {
      'run.txt': 'a'.repeat(200_000) + '\n',
      'crlf.txt': 'one\r\nend needle\r\n',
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
    expect(summary((await timed({ query: 'needle$' })).res)).toEqual(['crlf.txt:2:5']);
    expect(summary((await timed({ query: '^end' })).res)).toEqual(['crlf.txt:2:1']);
    t = await timed({ query: 'ab', include: 'wide.txt', maxResults: MAX_RESULTS });
    expect(t.ms).toBeLessThan(2000);
    expect(t.res.matchCount).toBe(MAX_RESULTS);
    expect(t.res.reason).toBe('max_results');
    for (const query of ['(?=a)', '(?<=a)b', '(a)\\1'])
      expect([query, await codeOf(search({ dir, query, regex: true }))]).toEqual([query, 'bad_regex']);
  });

  test('streams 1–4 MiB files, handles UTF-8/CRLF boundaries, aborts binary, skips >256 KiB lines, and enforces maxFiles', async () => {
    expect(MAX_FILE_SIZE).toBe(4 << 20);
    expect(MAX_LINE).toBe(256 << 10);
    const rr = await start();
    const dir = join(rr.home, 'stream');
    const CHUNK_SIZE = 64 << 10;
    const line64 = 'x'.repeat(63) + '\n';
    const twoMiB = line64.repeat(32_768) + 'found needle near end\n';
    const binTwoMiB = Buffer.concat([Buffer.from('hdr\x00'), Buffer.alloc(2 << 20, 0x61), Buffer.from('\nneedle\n')]);
    const beforeBoundary = 'p'.repeat(CHUNK_SIZE - 2);
    const splitUtf8 = Buffer.from(beforeBoundary + '😀needle\r\n');
    const crlfPad = 'q'.repeat(CHUNK_SIZE - 7);
    const splitCrlf = Buffer.from(crlfPad + 'needle\r\nafter\n');
    const overlong = 'a'.repeat(MAX_LINE + 4096) + 'needle\nsecond line needle\n';
    tree(dir, {
      'big2m.txt': twoMiB,
      'bin2m.dat': binTwoMiB,
      'utf8-boundary.txt': splitUtf8,
      'crlf-boundary.txt': splitCrlf,
      'minified.js': overlong,
      'over4m.txt': 'a'.repeat(MAX_FILE_SIZE) + '\nneedle\n',
    });

    const res = await search({ dir, query: 'needle' });
    expect(res.engine).toBe('native');
    expect(summary(res)).toEqual([
      'big2m.txt:32769:7',
      `crlf-boundary.txt:1:${CHUNK_SIZE - 6}`,
      'minified.js:2:13',
      `utf8-boundary.txt:1:${CHUNK_SIZE + 1}`,
    ]);
    expect(res.truncated).toBe(true);
    expect(res.reason).toBe('long_line');
    expect(res.skippedLongLines).toBe(1);

    const eol = await search({ dir, query: 'needle$', regex: true, include: 'crlf-boundary.txt' });
    expect(summary(eol)).toEqual([`crlf-boundary.txt:1:${CHUNK_SIZE - 6}`]);

    // Enforce maxFiles truncation.
    await rr.close();
    const limited = await start({ maxFiles: 2 });
    const manyDir = join(limited.home, 'many');
    tree(manyDir, { 'a.txt': 'needle\n', 'b.txt': 'needle\n', 'c.txt': 'needle\n' });
    const mf = await search({ dir: manyDir, query: 'needle' });
    expect(mf.truncated).toBe(true);
    expect(mf.reason).toBe('max_files');
    expect(mf.files).toHaveLength(2);
  });

  test('maps invalid UTF-8 bytes 1:1 to U+FFFD, handles surrogate pairs and CJK UTF-16 offsets, and truncates long previews', async () => {
    const rr = await start();
    const dir = join(rr.home, 'utf');
    tree(dir, {
      'bad.txt': Buffer.from([0x61, 0xff, ...Buffer.from('needle 😀needle\n')]),
      'cjk.txt': '文件 😀needle 目标\n',
      'long.txt': 'a'.repeat(500) + 'needle' + 'b'.repeat(500) + 'needle\n',
    });
    const bad = await search({ dir, query: 'needle', include: 'bad.txt' });
    expect(bad.files![0].matches![0]).toEqual({
      line: 1,
      col: 3,
      preview: 'a\uFFFDneedle 😀needle',
      ranges: [
        [2, 8],
        [11, 17],
      ],
    });
    expect(bad.matchCount).toBe(2);

    const cjk = await search({ dir, query: 'needle', include: 'cjk.txt' });
    expect(cjk.files![0].matches![0]).toEqual({
      line: 1,
      col: 6,
      preview: '文件 😀needle 目标',
      ranges: [[5, 11]],
    });

    const long = await search({ dir, query: 'needle', include: 'long.txt' });
    const m = long.files![0].matches![0]!;
    expect(m.col).toBe(501);
    expect(m.preview.startsWith('…')).toBe(true);
    expect(m.preview.endsWith('…')).toBe(true);
    expect([...m.preview].length).toBe(MAX_PREVIEW + 2);
    expect(m.ranges).toHaveLength(1);
    expect(m.preview.slice(m.ranges[0][0], m.ranges[0][1])).toBe('needle');
  });

  test('timeout and cancellation contracts', async () => {
    const rr = await start({ timeoutMs: 0 });
    tree(rr.home, { 'a.txt': 'needle\n' });
    const res = await search({ query: 'needle' });
    expect(res.truncated).toBe(true);
    expect(res.reason).toBe('timeout');

    const addon = loadPluginNativeAddon<SearchNativeAddon>({ pluginId: 'search' });
    const q = { dir: rr.home, query: 'needle', includes: [], excludes: [], limit: 10 };
    await expect(runSearch(q, { addon, timeoutMs: 5000, signal: AbortSignal.abort() })).rejects.toMatchObject({ code: 'cancelled' });
    expect(await runSearch(q, { addon, timeoutMs: 0, signal: new AbortController().signal })).toMatchObject({ reason: 'timeout' });
  });

  test('parameters are checked: codes for what is not a search', async () => {
    const rr = await start();
    tree(rr.home, { 'f.txt': 'x' });
    const cases: Array<[Partial<SearchParams>, string]> = [
      [{ query: '' }, 'bad_params'],
      [{ query: 'x'.repeat(MAX_QUERY + 1) }, 'bad_params'],
      [{ query: 'a\nb' }, 'bad_params'],
      [{ query: 'a\0' }, 'bad_params'],
      [{ dir: '', query: 'a' }, 'bad_params'],
      [{ query: 'a', include: 'x'.repeat(MAX_GLOBS + 1) }, 'bad_params'],
      [{ query: 'a', cursor: { path: '/abs.txt', line: 0 } }, 'bad_params'],
      [{ query: 'a', cursor: { path: '../escape.txt', line: 0 } }, 'bad_params'],
      [{ query: 'a', cursor: { path: 'a\nb.txt', line: 0 } }, 'bad_params'],
      [{ dir: '~/nope', query: 'a' }, 'not_found'],
      [{ dir: '~/f.txt', query: 'a' }, 'not_dir'],
    ];
    for (const [p, code] of cases)
      expect([JSON.stringify(p).slice(0, 60), await codeOf(search(p))]).toEqual([JSON.stringify(p).slice(0, 60), code]);
    tree(rr.home, { 'many.txt': 'x\n'.repeat(MAX_RESULTS + 10) });
    const res = await search({ query: 'x', include: 'many.txt', maxResults: MAX_RESULTS * 10 });
    expect(res.matchCount).toBe(MAX_RESULTS);
  });

  test('splitGlobs handles commas, braces, relative prefixes, and trailing slashes', () => {
    expect(splitGlobs(' *.ts , ./src/, {a,b}/*.go,, /x')).toEqual(['*.ts', 'src', '{a,b}/*.go', '/x']);
  });

  extended('a search that does not end answers what it found at its deadline and keeps its place', async () => {
    const found = { engine: 'native', files: [{ path: 'a.txt', matches: [] }], matchCount: 1, truncated: true, reason: 'timeout' };
    const gate = Promise.withResolvers<typeof found>();
    const stuckAddon: SearchNativeAddon = {
      ping: () => 'pong',
      abiVersion: () => SEARCH_NATIVE_ABI_VERSION,
      SearchCancelToken: class {
        isCancelled = false;
        cancel() {
          this.isCancelled = true;
        }
        expire() {
          this.cancel();
          return found;
        }
      },
      searchProject: () => gate.promise,
    };
    await start({ nativeAddon: stuckAddon, maxSearches: 1, slotWaitMs: 60, timeoutMs: 100 });
    expect(await search({ query: 'a' })).toMatchObject({ files: [{ path: 'a.txt' }], reason: 'timeout' });
    expect(await codeOf(search({ query: 'b' }))).toBe('busy');
    gate.resolve(found);
    expect(await search({ query: 'c' })).toMatchObject({ matchCount: 1 });
  });

  extended('native searches hold their places after their worker is gone', async () => {
    const rr = await start();
    // Each match reads the rest of the line, so a search lasts until its time limit.
    tree(rr.home, { 'slow/a.txt': 'a'.repeat(200_000), 'b.txt': 'needle\n' });
    const native = new URL('../../../../backend/shared/plugins/native.ts', import.meta.url).href;
    const worker = new Worker(
      URL.createObjectURL(
        new Blob([
          `import { loadPluginNativeAddon } from ${JSON.stringify(native)};
          const addon = loadPluginNativeAddon({ pluginId: 'search' });
          for (let i = 0; i < 4; i++)
            void addon.searchProject(
              { dir: ${JSON.stringify(join(rr.home, 'slow'))}, query: 'a.*b|a', regex: true, maxResults: 1e9, timeoutMs: 1500 },
              new addon.SearchCancelToken(),
            );
          postMessage('started');`,
        ]),
      ),
    );
    await new Promise((resolve) => worker.addEventListener('message', resolve, { once: true }));
    worker.terminate();
    const q = { dir: '~', query: 'needle', include: 'b.txt' };
    expect(await codeOf(search(q))).toBe('busy');
    const until = Date.now() + 10_000;
    while ((await codeOf(search(q))) === 'busy' && Date.now() < until) await Bun.sleep(50);
    expect(summary(await search(q))).toEqual(['b.txt:1:1']);
  });

  extended('packaged search.zip runs via the granted native addon and rejects tampering at worker start', async () => {
    const plat = currentNativePlatform();
    if (!plat || !isMachineNativePlatform(plat)) return;
    const nativeDir = join(REPO_ROOT, 'dist', 'native');
    const packed = await packPlugin(join(REPO_ROOT, 'plugins', 'search'), undefined, {
      nativeDir,
      requireAllNative: true,
      requireNativeSums: true,
    });
    const dist = await readPackage(packed.bytes, checkModule);
    expect(dist.manifest.native).toEqual({ rust: 'native', targets: ['machine'] });
    expect(dist.manifest.nativeArtifacts?.[plat]).toBeDefined();
    expect(dist.native?.[plat]?.byteLength).toBeGreaterThan(0);

    const spec = dist.manifest.nativeArtifacts![plat as MachineNativePlatform]!;
    const grant = (target: Rig) => {
      const path = join(target.home, 'granted');
      mkdirSync(join(path, 'cache'), { recursive: true, mode: 0o700 });
      writeFileSync(join(path, 'machine.mjs'), dist.modules.machine!, { mode: 0o600 });
      const addon = extractPluginNativeAddon(dist.native![plat]!, join(path, 'native'), dist.manifest.id, spec.integrity);
      target.agent.liveSessions()[0]!.packages.load(machineModule(dist), path);
      return addon.path;
    };
    r = await rig({ features: [] });
    const dir = join(r.home, 'zip-proj');
    tree(dir, { 'hello.txt': 'needle from packaged zip 😀\n' });
    grant(r);
    const reply = await r.session.request({
      op: Op.Plugin,
      plugin: 'search',
      action: 'search',
      digest: dist.digest,
      params: { dir, query: 'needle' },
    });
    const result = reply.plugin as Result;
    expect(result.engine).toBe('native');
    expect(summary(result)).toEqual(['hello.txt:1:1']);
    expect(result.files![0].matches![0]).toMatchObject({
      line: 1,
      col: 1,
      preview: 'needle from packaged zip 😀',
      ranges: [[0, 6]],
    });

    // Tamper with the extracted native binary on disk; a fresh worker must refuse to load it.
    const fresh = await rig({ features: [] });
    try {
      const freshExtracted = grant(fresh);
      writeFileSync(freshExtracted, Buffer.alloc(spec.size, 0xbb));
      await expect(
        fresh.session.request({
          op: Op.Plugin,
          plugin: 'search',
          action: 'search',
          digest: dist.digest,
          params: { dir, query: 'needle' },
        }),
      ).rejects.toThrow(/SHA-256 verification/);
    } finally {
      await fresh.close();
    }
  });
});
