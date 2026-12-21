import { describe, expect, it } from 'vitest';
import { isDiffSafeText, lineEdits, MAX_DIFF_BYTES, MAX_DIFF_LINE_LENGTH, MAX_DIFF_LINES } from '@workspace/text/diff';
import { lineChanges } from '../quickDiff';

const lines = (...l: string[]) => l.join('\n') + '\n';

describe('quick diff', () => {
  it('finds nothing in equal texts', () => {
    expect(lineChanges(lines('a', 'b'), lines('a', 'b'))).toEqual([]);
    expect(lineChanges('', '')).toEqual([]);
  });

  it('marks added, changed and removed lines of the current text', () => {
    expect(lineChanges(lines('a', 'b', 'c'), lines('a', 'x', 'b', 'c'))).toEqual([{ kind: 'added', start: 2, end: 2 }]);
    expect(lineChanges(lines('a', 'b', 'c'), lines('a', 'B', 'c'))).toEqual([{ kind: 'modified', start: 2, end: 2 }]);
    expect(lineChanges(lines('a', 'b', 'c'), lines('a', 'c'))).toEqual([{ kind: 'deleted', after: 1 }]);
    expect(lineChanges(lines('a', 'b'), lines('b'))).toEqual([{ kind: 'deleted', after: 0 }]);
    expect(lineChanges('', lines('a', 'b'))).toEqual([{ kind: 'added', start: 1, end: 2 }]);
  });

  it('keeps hunks apart', () => {
    const base = lines('1', '2', '3', '4', '5', '6', '7', '8');
    const text = lines('1', 'two', '3', '4', 'new', '5', '6', '8');
    expect(lineChanges(base, text)).toEqual([
      { kind: 'modified', start: 2, end: 2 },
      { kind: 'added', start: 5, end: 5 },
      { kind: 'deleted', after: 7 },
    ]);
  });

  it('ignores line endings and a missing last newline', () => {
    expect(lineChanges('a\r\nb\r\n', 'a\nb')).toEqual([]);
  });

  it('matches lines as a longest common subsequence', () => {
    const a = ['x', 'a', 'b', 'c', 'y'];
    const b = ['a', 'z', 'b', 'c'];
    expect(lineEdits(a, b).changes).toEqual([
      { before: 0, after: 0, removed: 1, added: 0 },
      { before: 2, after: 1, removed: 0, added: 1 },
      { before: 4, after: 4, removed: 1, added: 0 },
    ]);
    expect(lineEdits(['a', 'b'], ['c', 'd'], 1)).toEqual({ exact: false, changes: [{ before: 0, after: 0, removed: 2, added: 2 }] });
  });

  it('makes one change of a large difference beyond the limit', () => {
    const base = Array.from({ length: 3000 }, (_, i) => `line ${i}`).join('\n');
    const text = Array.from({ length: 3000 }, (_, i) => (i % 2 ? `other ${i}` : `line ${i}`)).join('\n');
    expect(lineChanges(base, text)).toEqual([{ kind: 'modified', start: 2, end: 3000 }]);
  });

  it('guards binary (NUL), oversized byte cap, excessive line count, and minified single-line files', () => {
    const cjk = '中'.repeat(100) + '\n';
    for (const unsafe of [
      'hello\0world',
      'x'.repeat(MAX_DIFF_LINE_LENGTH + 1),
      'a\n'.repeat(MAX_DIFF_LINES + 1),
      cjk.repeat(Math.ceil(MAX_DIFF_BYTES / 301)),
    ]) {
      expect(isDiffSafeText(unsafe)).toBe(false);
      expect(lineChanges(unsafe, 'small')).toEqual([]);
    }
  });
});
