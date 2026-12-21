import { expect, test } from 'bun:test';
import { sampleProject, escapedProject, readable, escapedVisible } from '../../../../backend/shared/testdata/project.ts';
import { extended } from '../../../../backend/shared/testdata/extended.ts';
import { findFiles } from '../find.ts';

async function files(dir: string) {
  const { matches } = await findFiles({ dir });
  return matches
    .filter((m) => !m.is_dir)
    .map((m) => m.rel)
    .sort();
}

test('completion includes binary names, hides dotfiles and respects nested ignores and escaped names', async () => {
  expect(await files(sampleProject())).toEqual([...readable.slice(1), 'image.bin'].sort());
  expect(await files(escapedProject())).toEqual(escapedVisible);
});

extended('a wide directory respects the visit budget', async () => {
  const dir = sampleProject(1100);
  expect((await findFiles({ dir, query: 'txt', maxVisited: 90 })).truncated).toBe(true);
});
