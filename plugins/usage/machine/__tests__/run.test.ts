// The programs the limits run: each in a private directory where open and
// xdg-open fail (first on its PATH, BROWSER naming one), gone once it ended.
// Only where they are is asked: were the guard missing, nothing opens.
import { afterAll, expect } from 'bun:test';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { extended } from '../../../../backend/shared/testdata/extended.ts';
import { removeHomes, script, tempHome } from '../../tests/fixtures/testdata/machine.ts';
import { run, talk } from '../run.ts';

afterAll(removeHomes);

// Where it runs and where BROWSER is (both resolved: /var is a link on
// macOS), then open, xdg-open and BROWSER, and what open did.
const SHOW = 'pwd -P; (cd "$(dirname "$BROWSER")" && pwd -P); command -v open; command -v xdg-open; echo "$BROWSER"; open; echo "open: $?"';

// Real programs (a shell script): extended.
extended('a program runs where it cannot open a browser, a directory gone once it ended', async () => {
  const prog = script(join(tempHome(), 'prog'), SHOW);
  const r = await run(prog, [], { env: { PATH: '/usr/bin:/bin' }, ms: 10_000 });
  const [cwd, browserDir, open, xdgOpen, browser, status] = r.out.trim().split('\n');
  const dir = dirname(browser!);
  expect([cwd, open, xdgOpen, status]).toEqual([browserDir, join(dir, 'open'), join(dir, 'xdg-open'), 'open: 1']);
  expect(existsSync(dir)).toBe(false);

  // Talked to, the same.
  const out = await talk(prog, [], { env: { PATH: '/usr/bin:/bin' }, ms: 10_000 }, (pipes) => new Response(pipes.stdout).text());
  const [cwd2, browserDir2, open2, , browser2] = out.trim().split('\n');
  expect([cwd2, open2]).toEqual([browserDir2, join(dirname(browser2!), 'open')]);
  expect(existsSync(dirname(browser2!))).toBe(false);
});
