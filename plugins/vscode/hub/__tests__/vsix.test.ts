import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { vsixContentHash } from '../vsix.ts';

// testdata/a.vsix and b.vsix hold the same files with other times (stored,
// deflated, a directory, out of order); the digests are fixed, since they
// name the markers machines keep.
test('the content hash ignores the zip metadata', async () => {
  const a = readFileSync(join(import.meta.dir, '..', '..', 'tests', 'fixtures', 'testdata', 'a.vsix'));
  const b = readFileSync(join(import.meta.dir, '..', '..', 'tests', 'fixtures', 'testdata', 'b.vsix'));
  expect(a.equals(b)).toBe(false);
  expect(await vsixContentHash(a)).toBe('2964ebb14ff1f629');
  expect(await vsixContentHash(b)).toBe('2964ebb14ff1f629');
  // Not a zip: the bytes themselves.
  expect(await vsixContentHash(Buffer.from('not a zip'))).toBe('a3989126344744ef');
});
