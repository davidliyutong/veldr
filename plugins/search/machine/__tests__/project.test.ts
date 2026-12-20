import { expect, test } from 'bun:test';
import { sampleProject, escapedProject, readable, escapedVisible } from '../../../../backend/shared/testdata/project.ts';
import { extendedDescribe } from '../../../../backend/shared/testdata/extended.ts';
import { runSearch } from '../index.ts';

async function search(dir: string, rg = '') {
  const result = await runSearch(
    { dir, query: 'needle', includes: [], excludes: [], limit: 50 },
    { rg, environ: {}, timeoutMs: 5000, signal: new AbortController().signal },
  );
  expect(result.truncated).toBeFalsy();
  return result.files.map((f) => f.path);
}

test('the text walker finds hidden text and respects nested ignores and escaped names', async () => {
  expect(await search(sampleProject())).toEqual(readable);
  expect(await search(escapedProject())).toEqual(escapedVisible);
});

extendedDescribe('system search engine', () => {
  const rg = Bun.which('rg');
  test.skipIf(!rg)('ripgrep agrees on the common subset (requires rg)', async () => {
    expect(await search(sampleProject(), rg!)).toEqual(readable);
    expect(await search(escapedProject(), rg!)).toEqual(escapedVisible);
  });
});
