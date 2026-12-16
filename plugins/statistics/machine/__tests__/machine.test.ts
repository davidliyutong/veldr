import { expect, test } from 'bun:test';
import { linkSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { aggregateRoot } from '../../../../backend/kernel/access/hubstate.ts';
import { Pending } from '../../../../backend/shared/lib/wait.ts';
import { sampleProject } from '../../../../backend/shared/testdata/project.ts';
import { tempDir } from '../../../../backend/shared/testdata/tempdir.ts';
import { scan } from '../index.ts';
import { summary } from '../../protocol.ts';

const signal = new AbortController().signal;

test('per-attribute overrides, binary detection and no names or content on the wire', async () => {
  const dir = sampleProject();
  const result = summary.parse(await scan(dir, signal));
  const root = process.getuid?.() === 0;
  expect(result.status).toBe(root ? 'complete' : 'partial');
  expect(result.skipped).toMatchObject({ binary: 1, generated: 1, vendored: 1, link: 1, unreadable: root ? 0 : 1 });
  expect(result.languages.map((l) => [l.id, l.files])).toEqual(
    root
      ? [
          ['typescript', 2],
          ['javascript', 1],
          ['log', 1],
        ]
      : [
          ['javascript', 1],
          ['log', 1],
          ['typescript', 1],
        ],
  );
  expect(JSON.stringify(result)).not.toMatch(/needle|src|private|\.js/);
});

test('local state is excluded, links never contribute', async () => {
  const dir = realpathSync(tempDir('stats-'));
  const state = join(dir, 'state');
  mkdirSync(state);
  const secret = join(state, 'ai-credentials.json');
  writeFileSync(secret, 'private');
  symlinkSync(state, join(dir, 'alias'));
  linkSync(secret, join(dir, 'hard.json'));
  writeFileSync(join(dir, 'empty.ts'), '');
  const machine = { local: true, state: () => ({ info: { data_dir: state, home: dir } }) } as never;
  expect(aggregateRoot({ machine }, join(dir, 'alias'))).toBeUndefined();
  const scope = aggregateRoot({ machine }, dir)!;
  expect(scope.exclude).toEqual([state]);
  const result = await scan(scope.dir, signal, scope);
  expect(result.languages).toEqual([{ id: 'typescript', files: 1, lines: 0, code: 0, comments: 0, blank: 0, bytes: 0 }]);
  expect(result.skipped.link).toBe(2);
  expect(result.walk).toMatchObject({ directories: 1, visited: 4 });
  expect(result.walk!.scanMs).toBeGreaterThanOrEqual(0);
});

test('a cancelled scan releases its worker and all pending calls, budgets report incomplete totals', async () => {
  const dir = sampleProject();
  const pending = new Pending();
  const ctl = new AbortController();
  const done = scan(dir, ctl.signal, { pending });
  ctl.abort();
  await expect(done).rejects.toMatchObject({ code: 'cancelled' });
  await pending.idle();
  expect(pending.count).toBe(0);
  expect((await scan(dir, signal, { timeoutMs: 0 })).status).toBe('timeout');
  expect((await scan(dir, signal, { maxBytes: 0 })).status).toBe('limit');
  expect((await scan(dir, signal, { maxFiles: 1, pending })).status).toBe('limit');
  await pending.idle();
  expect(pending.count).toBe(0);
  writeFileSync(join(dir, '.gitignore'), ' '.repeat((128 << 10) + 1));
  expect((await scan(dir, signal)).status).toBe('limit');
  await expect(scan(join(dir, 'missing'), signal)).rejects.toMatchObject({ code: 'not_found' });
});
