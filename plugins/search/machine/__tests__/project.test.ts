import { expect, test } from 'bun:test';
import { sampleProject, escapedProject, readable, escapedVisible } from '../../../../backend/shared/testdata/project.ts';
import { loadPluginNativeAddon } from '../../../../backend/shared/plugins/native.ts';
import { runSearch } from '../index.ts';
import type { SearchNativeAddon } from '../native.ts';

async function search(dir: string) {
  const addon = loadPluginNativeAddon<SearchNativeAddon>({ pluginId: 'search' });
  const result = await runSearch(
    { dir, query: 'needle', includes: [], excludes: [], limit: 50 },
    { addon, timeoutMs: 5000, signal: new AbortController().signal },
  );
  expect(result.engine).toBe('native');
  expect(result.truncated).toBeFalsy();
  return result.files.map((f) => f.path);
}

test('native search finds hidden text and respects nested ignores and escaped names', async () => {
  expect(await search(sampleProject())).toEqual(readable);
  expect(await search(escapedProject())).toEqual(escapedVisible);
});
