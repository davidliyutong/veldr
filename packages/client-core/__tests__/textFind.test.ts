import { describe, expect, it } from 'vitest';
import { buildFindSource, compileFindQuery, findTextMatches, type FindOptions } from '../src/textFind';

const spans = (text: string, query: string, opts: FindOptions = {}) =>
  findTextMatches(text, query, opts).map(({ start, end }) => [start, end, text.slice(start, end)]);

describe('textFind semantics', () => {
  it('applies UAX #18 Unicode word boundaries consistently across scripts and symbols', () => {
    // ASCII identifiers and punctuation separators
    expect(
      spans('foo bar foobar _foo foo_ foo1 1foo foo-bar foo.bar', 'foo', {
        wholeWord: true,
      }),
    ).toEqual([
      [0, 3, 'foo'],
      [35, 38, 'foo'],
      [43, 46, 'foo'],
    ]);

    // Unicode combining marks: base letter must not match inside an accented cluster
    expect(spans('cafe\u0301 cafe', 'cafe', { wholeWord: true })).toEqual([[6, 10, 'cafe']]);
    expect(spans('cafe\u0301 cafe\u0301x', 'cafe\u0301', { wholeWord: true })).toEqual([[0, 5, 'cafe\u0301']]);

    // CJK text and CJK punctuation
    expect(spans('文件 其他文件 文件。', '文件', { wholeWord: true })).toEqual([
      [0, 2, '文件'],
      [8, 10, '文件'],
    ]);
    expect(spans('「文件」、文件，文件！', '文件', { wholeWord: true })).toEqual([
      [1, 3, '文件'],
      [5, 7, '文件'],
      [8, 10, '文件'],
    ]);

    // Unicode connector punctuation (Pc), letter numbers (Nl) vs Other_Number (No), and Join_Control (ZWJ)
    expect(spans('foo\u203fbar foo', 'foo', { wholeWord: true })).toEqual([[8, 11, 'foo']]);
    expect(spans('foo² fooⅢ foo1 foo', 'foo', { wholeWord: true })).toEqual([
      [0, 3, 'foo'],
      [15, 18, 'foo'],
    ]);
    expect(spans('foo\u200dbar foo', 'foo', { wholeWord: true })).toEqual([[8, 11, 'foo']]);

    // Unicode punctuation, NBSP, emoji, and astral word letters
    expect(spans('foo—bar foo\u00a0bar foo😀 😀foo', 'foo', { wholeWord: true })).toEqual([
      [0, 3, 'foo'],
      [8, 11, 'foo'],
      [16, 19, 'foo'],
      [24, 27, 'foo'],
    ]);
    expect(spans('𐐀foo 𐐀 foo', 'foo', { wholeWord: true })).toEqual([[9, 12, 'foo']]);
  });

  it('checks outer word boundaries for symbol-only, mixed-punctuation, and regex queries', () => {
    expect(spans('a++ b++c ++ + ++ +', '++', { wholeWord: true })).toEqual([
      [9, 11, '++'],
      [14, 16, '++'],
    ]);
    expect(spans('a+++', '++', { wholeWord: true })).toEqual([[2, 4, '++']]);
    expect(spans('$foo a$foo $foo1 ($foo)', '$foo', { wholeWord: true })).toEqual([
      [0, 4, '$foo'],
      [18, 22, '$foo'],
    ]);
    expect(spans('a foo b', ' foo ', { wholeWord: true })).toEqual([]);
    expect(spans('a,a,a', 'a', { wholeWord: true })).toEqual([
      [0, 1, 'a'],
      [2, 3, 'a'],
      [4, 5, 'a'],
    ]);

    // Regex alternation and greedy matching respect boundaries without swallowing later valid matches
    expect(spans('foobar foo', 'foo|foobar', { regex: true, wholeWord: true })).toEqual([
      [0, 6, 'foobar'],
      [7, 10, 'foo'],
    ]);
    expect(spans('xfoo foo bar', 'f.*', { regex: true, wholeWord: true })).toEqual([[5, 12, 'foo bar']]);
    expect(spans('aa b a', 'a*', { regex: true, wholeWord: true })).toEqual([
      [0, 2, 'aa'],
      [5, 6, 'a'],
    ]);
  });

  it('always compiles in Unicode multiline mode regardless of wholeWord', () => {
    // Surrogate pairs are matched intact even when wholeWord is false
    expect(spans('😀', '.', { regex: true })).toEqual([[0, 2, '😀']]);
    // Unicode property escapes work whether wholeWord is false or true
    expect(spans('café 123', String.raw`\p{L}+`, { regex: true })).toEqual([[0, 4, 'café']]);
    // Unicode case folding matches Kelvin sign and astral Deseret letters consistently
    expect(spans('K k \u212A', 'k', { caseSensitive: false })).toEqual([
      [0, 1, 'K'],
      [2, 3, 'k'],
      [4, 5, '\u212A'],
    ]);
    expect(spans('𐐀 𐐨', '𐐀', { caseSensitive: false })).toEqual([
      [0, 2, '𐐀'],
      [3, 5, '𐐨'],
    ]);
    // Line-anchored ^ and $ match per line across multi-line strings
    expect(spans('first\nsecond\nthird', '^second$', { regex: true })).toEqual([[6, 12, 'second']]);
  });

  it('validates regex syntax standalone before wrapping wholeWord boundaries', () => {
    // Without standalone validation, `a)(b` would balance `(?:a)(b)` inside the wrapper.
    const unbalanced = buildFindSource('a)(b', {
      regex: true,
      wholeWord: true,
    });
    expect(unbalanced.source).toBeUndefined();
    expect(unbalanced.error).toBeTruthy();

    const compiled = compileFindQuery('a)(b', { regex: true, wholeWord: true });
    expect(compiled.re).toBeUndefined();
    expect(compiled.error).toBeTruthy();
  });
});
