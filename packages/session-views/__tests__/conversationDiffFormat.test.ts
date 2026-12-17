// Conversation diffs and tool-call formatting (@workspace/session-views/conversation/{diff,format}).
import { describe, expect, it } from 'vitest';
import { APP_SLUG } from '@workspace/client-core/brand';
import type { ToolItem } from '@workspace/conversation/model';
import { diffStat, hunks, lineDiff, MAX_DIFF_LINES, patchLines, splitLines } from '@workspace/session-views/conversation/diff';
import {
  commandOf,
  displayMath,
  exitCodeOf,
  formatTokens,
  plainOutput,
  spokenText,
  splitPath,
  subjectOf,
} from '@workspace/session-views/conversation/format';

describe('diffs', () => {
  it('compares lines by their longest common subsequence', () => {
    const d = lineDiff('a\nb\nc\nd\n', 'a\nB\nc\nd\ne\n');
    expect(d.lines.map((l) => l.op + l.text)).toEqual([' a', '-b', '+B', ' c', ' d', '+e']);
    expect([d.added, d.removed, d.exact]).toEqual([2, 1, true]);
    expect(lineDiff(null, 'x\ny').lines.map((l) => l.op + l.text)).toEqual(['+x', '+y']);
    expect(lineDiff('same\n', 'same').lines).toEqual([{ op: ' ', text: 'same' }]);
    expect(splitLines('a\r\nb\n')).toEqual(['a', 'b']);
  });

  it('gives what changed as removed and added beyond its limit', () => {
    const many = (p: string) => Array.from({ length: MAX_DIFF_LINES + 1 }, (_, i) => `${p}${i}`).join('\n');
    const d = lineDiff(`head\n${many('a')}\ntail`, `head\n${many('b')}\ntail`);
    expect(d.exact).toBe(false);
    expect([d.added, d.removed]).toEqual([MAX_DIFF_LINES + 1, MAX_DIFF_LINES + 1]);
    expect(d.lines[0]).toEqual({ op: ' ', text: 'head' });
    expect(d.lines[1].op).toBe('-');
    expect(d.lines[d.lines.length - 1]).toEqual({ op: ' ', text: 'tail' });
  });

  it('keeps a few lines around each change', () => {
    const old = Array.from({ length: 20 }, (_, i) => `l${i}`);
    const now = old.map((l, i) => (i === 10 ? 'X' : l));
    const rows = hunks(lineDiff(old.join('\n'), now.join('\n')).lines, 2);
    expect(rows.map((r) => (r.op === 'skip' ? `skip ${r.count}` : r.op + r.text))).toEqual([
      'skip 8',
      ' l8',
      ' l9',
      '-l10',
      '+X',
      ' l11',
      ' l12',
      'skip 7',
    ]);
    expect(hunks(lineDiff('a', 'a').lines)).toEqual([]);
  });

  it('reads a patch’s lines by what they are, in git’s format and apply_patch’s', () => {
    const git = patchLines(
      [
        'diff --git a/x.ts b/x.ts',
        'index 1..2 100644',
        '--- a/x.ts',
        '+++ b/x.ts',
        '@@ -1,3 +1,3 @@',
        ' keep',
        '--- not a header',
        '+new',
        ' end',
        '--- a/y.ts',
        '+++ b/y.ts',
        '@@ -1 +1 @@',
        '-y',
        '+z',
      ].join('\n'),
    );
    expect(git.lines.map((l) => l.kind)).toEqual([
      'meta',
      'meta',
      'meta',
      'meta',
      'hunk',
      'ctx',
      'del',
      'add',
      'ctx',
      'meta',
      'meta',
      'hunk',
      'del',
      'add',
    ]);
    expect([git.added, git.removed]).toEqual([2, 2]);
    expect(git.paths).toEqual(['x.ts', 'y.ts']);
    const ap = patchLines(
      ['*** Begin Patch', '*** Add File: n.txt', '+hi', '*** Update File: src/a.py', '@@ def f', '-a', '+b', '*** End Patch'].join('\n'),
    );
    expect(ap.lines.map((l) => l.kind)).toEqual(['meta', 'meta', 'add', 'meta', 'hunk', 'del', 'add', 'meta']);
    expect(ap.paths).toEqual(['n.txt', 'src/a.py']);
  });

  it('numbers the lines of hunks whose headers say where they are, by the file after the change', () => {
    const p = patchLines(
      ['--- a/x.ts', '+++ b/x.ts', '@@ -10,3 +10,3 @@', ' keep', '-old', '+new', ' end', '+++ b/y.ts', '@@ -1 +5 @@', '-y', '+z'].join(
        '\n',
      ),
    );
    expect(p.lines.map((l) => (l.line ? `${l.kind} ${l.path}:${l.line}` : l.kind))).toEqual([
      'meta',
      'meta',
      'hunk',
      'ctx x.ts:10',
      'del x.ts:11',
      'add x.ts:11',
      'ctx x.ts:12',
      'meta',
      'hunk',
      'del y.ts:5',
      'add y.ts:5',
    ]);
    // apply_patch's hunks name no lines.
    expect(patchLines(['*** Update File: a.py', '@@ def f', '-a', '+b'].join('\n')).lines.some((l) => l.line)).toBe(false);
  });

  it('marks the lines whose first character is a mark: in hunks, and apply_patch’s added lines', () => {
    const p = patchLines(
      ['free text', '*** Add File: n.txt', '+hi', '*** Update File: a.py', '@@ def f', ' keep', '', '-a', '+b'].join('\n'),
    );
    expect(p.lines.map((l) => `${l.kind}${l.marked ? '*' : ''}`)).toEqual([
      'ctx',
      'meta',
      'add*',
      'meta',
      'hunk',
      'ctx*',
      'ctx*',
      'del*',
      'add*',
    ]);
  });

  it('counts a diff’s lines as lineDiff does, within a budget of lines compared', () => {
    const cases: [string | null, string][] = [
      ['a\nb\nc\nd\n', 'a\nB\nc\nd\ne\n'],
      [null, 'x\ny'],
      ['same\n', 'same'],
      ['one\ntwo\nthree\n', 'one\n2\nthree\nfour\n'],
      ['a\nb\nc', ''],
    ];
    for (const [a, b] of cases) {
      const d = lineDiff(a, b);
      expect(diffStat(a, b, 1_000_000)).toEqual({ added: d.added, removed: d.removed });
    }
    // The lines both sides start and end with are not compared.
    const many = (p: string, n: number) => Array.from({ length: n }, (_, i) => `${p}${i}`).join('\n');
    expect(diffStat(`${many('same', 500)}\nx\n${many('end', 500)}`, `${many('same', 500)}\ny\n${many('end', 500)}`, 1)).toEqual({
      added: 1,
      removed: 1,
    });
    // Beyond the budget: not counted.
    expect(diffStat(many('a', 300), many('b', 300), 300 * 300 - 1)).toBeUndefined();
    expect(diffStat(many('a', 300), many('b', 300), 300 * 300)).toEqual({ added: 300, removed: 300 });
    // Beyond what lineDiff compares: what differs is removed, then added.
    expect(diffStat(many('a', MAX_DIFF_LINES + 1), many('b', 3), 0)).toEqual({ added: 3, removed: MAX_DIFF_LINES + 1 });
  });
});

describe('display formulas', () => {
  it('puts a paragraph of one formula between $$ on one line as a formula block', () => {
    expect(displayMath('Roots:\n\n$$x = \\frac{1}{2}$$\n\nDone.')).toBe('Roots:\n\n$$\nx = \\frac{1}{2}\n$$\n\nDone.');
    expect(displayMath('$$a+b$$')).toBe('$$\na+b\n$$');
    expect(displayMath('  $$ a $$  \r\n\nnext')).toBe('  $$\n  a\n  $$\n\nnext');
  });

  it('leaves formulas within text, code blocks and what is no single formula as they are', () => {
    for (const md of [
      'and $$E=mc^2$$ here',
      'Text before\n$$x$$',
      '$$x$$\ntext after',
      '```\n\n$$x$$\n\n```',
      '~~~~tex\n\n$$x$$\n\n~~~\n\n$$y$$\n~~~~',
      '    $$indented code$$',
      '$$a$$ and $$b$$',
      '$$$$',
      '$$ $$',
      '$$x\\$$',
      '`$$x$$`',
      '> $$quoted$$',
    ])
      expect(displayMath(md)).toBe(md);
    // After a code block closes, a formula paragraph is one again.
    expect(displayMath('```\ncode\n```\n\n$$x$$')).toBe('```\ncode\n```\n\n$$\nx\n$$');
  });
});

describe('text of tool calls', () => {
  it('drops terminal escapes from a command’s output and keeps what a carriage return left', () => {
    expect(plainOutput('\x1b[31mred\x1b[0m \x1b]0;title\x07ok\x1b(B\x1b[?25h')).toBe('red ok');
    expect(plainOutput('10%\r50%\r100%\ndone\r\n')).toBe('100%\ndone\n');
    expect(plainOutput('bell\x07 and \x1bPdcs\x1b\\ gone')).toBe('bell and  gone');
  });

  it('names the command, pattern, URL or path a call acts on', () => {
    expect(commandOf({ command: 'ls -la' })).toBe('ls -la');
    expect(commandOf({ command: ['bash', '-lc', 'npm test'] })).toBe('npm test');
    expect(commandOf({ command: ['git', 'commit', '-m', 'a b'] })).toBe(`git commit -m 'a b'`);
    expect(commandOf({ cmd: 'x' })).toBe('x');
    expect(commandOf('ls')).toBeUndefined();
    const t = (toolKind: ToolItem['toolKind'], rawInput: unknown, locations: ToolItem['locations'] = []): ToolItem => ({
      kind: 'tool',
      id: 'x',
      title: '',
      toolKind,
      content: [],
      locations,
      rawInput,
    });
    expect(subjectOf(t('search', { pattern: 'TODO', path: '/p' }))).toBe('TODO');
    expect(subjectOf(t('fetch', { url: 'https://a.example' }))).toBe('https://a.example');
    expect(subjectOf(t('read', { file_path: '/p/a.ts' }))).toBe('/p/a.ts');
    expect(subjectOf(t('read', { file_path: '/p/a.ts' }, [{ path: '/p/a.ts' }]))).toBeUndefined();
    expect(exitCodeOf({ ...t('execute', {}), meta: { [APP_SLUG]: { exitCode: 2 } } })).toBe(2);
    expect(exitCodeOf({ ...t('execute', {}), rawOutput: { exit_code: 1 } })).toBe(1);
  });

  it('counts tokens, splits paths and reads Markdown out for people', () => {
    expect([950, 1000, 12345, 200000, 1234567].map(formatTokens)).toEqual(['950', '1k', '12.3k', '200k', '1.23M']);
    expect(splitPath('/home/u/p/src/lib/a.ts')).toEqual({ name: 'a.ts', dir: '…/src/lib' });
    expect(splitPath('/a/b.ts')).toEqual({ name: 'b.ts', dir: '/a' });
    expect(splitPath('b.ts')).toEqual({ name: 'b.ts', dir: '' });
    expect(spokenText('## Title\n\n**bold** and `code`\n\n| a | b |\n|---|---|\n| 1 | 2 |')).toBe(
      'Title\n\n bold and code \n\n a b \n\n 1 2',
    );
    expect(spokenText('a | b\n:-- | --:\nc | d')).toBe('a b\n\nc d');
  });

  it('reads out the start of a message, in time linear in it', () => {
    // Runs of line breaks, spaces, dashes and pipes that are no table's rule.
    for (const md of ['\n'.repeat(200_000) + 'x', ' '.repeat(200_000) + 'x', '|-'.repeat(100_000) + ' x', `${'-'.repeat(100_000)} x`])
      expect(spokenText(md).length).toBeLessThanOrEqual(4000);
  });
});
