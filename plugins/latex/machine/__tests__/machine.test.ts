import { expect, test } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from '../../../../backend/shared/testdata/tempdir.ts';
import { availableTools } from '../index.ts';

test('a tool probe never runs the tools it finds and respects cancellation', async () => {
  const dir = tempDir('tex-');
  const marker = join(dir, 'called');
  writeFileSync(join(dir, 'pdflatex'), '#!/bin/sh\ntouch "' + marker + '"\n', { mode: 0o700 });
  writeFileSync(join(dir, 'bibtex'), 'data', { mode: 0o600 });
  const ctl = new AbortController();
  expect(await availableTools('.:' + dir, ctl.signal)).toEqual({ available: ['pdflatex'] });
  expect(existsSync(marker)).toBe(false);
  ctl.abort();
  await expect(availableTools(dir, ctl.signal)).rejects.toMatchObject({ code: 'cancelled' });
});
