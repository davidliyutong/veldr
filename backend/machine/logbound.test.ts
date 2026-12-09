// The logs that processes running for weeks append to stay within their
// bound while they run: past it, the end moves to the old file and the
// file is emptied in place, where whoever appends to it goes on.
import { afterAll, expect, test } from 'bun:test';
import { closeSync, constants, existsSync, openSync, readFileSync, statSync, symlinkSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { dirsOf, makeDirs } from '#shared/host/hostdirs.ts';
import { DATA_DIR_NAME } from '#shared/lib/brand.ts';
import { discard } from '#shared/lib/log.ts';
import { extended } from '#shared/testdata/extended.ts';
import { Agent } from './agent.ts';
import { defineMachine } from './feature.ts';
import { boundLog, oldLog } from './logbound.ts';
import { tempHome, until } from './testing.ts';

const h = tempHome();
afterAll(() => h.remove());

test('past its bound the end of a log moves to its old file, and appending goes on at its start', async () => {
  const log = join(h.home, 'x.log');
  const fd = openSync(log, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND, 0o600);
  try {
    expect(await boundLog(log, 1000)).toBe(false);
    for (let i = 0; i < 200; i++) writeSync(fd, `line ${String(i).padStart(4, '0')}\n`);
    expect(await boundLog(log, 1000)).toBe(true);
    // The last 1000 bytes, from the first whole line.
    const old = readFileSync(oldLog(log), 'utf8');
    expect(old.length).toBeLessThanOrEqual(1000);
    expect(old.startsWith('line ')).toBe(true);
    expect(old.endsWith('line 0199\n')).toBe(true);
    expect(statSync(oldLog(log)).mode & 0o777).toBe(0o600);
    expect(statSync(log).size).toBe(0);
    writeSync(fd, 'after\n');
    expect(readFileSync(log, 'utf8')).toBe('after\n');
  } finally {
    closeSync(fd);
  }
  expect(oldLog('/a/node.log')).toBe('/a/node.old.log');
  // A link is not followed.
  const target = join(h.home, 'target');
  writeFileSync(target, 'x'.repeat(2000));
  symlinkSync(target, join(h.home, 'link.log'));
  expect(await boundLog(join(h.home, 'link.log'), 1000)).toBe(false);
  expect(statSync(target).size).toBe(2000);
  expect(await boundLog(join(h.home, 'none.log'), 1000)).toBe(false);
});

// The node's log and the logs features name are looked at while the
// agent runs, not only when a node starts.
extended(
  'the agent bounds the node’s log and its features’ logs while it runs',
  async () => {
    const dirs = dirsOf(join(h.home, DATA_DIR_NAME));
    makeDirs(dirs);
    const nodeLog = join(dirs.host, 'node.log');
    const featureLog = join(dirs.host, 'program.log');
    const big = 'y'.repeat(99) + '\n';
    writeFileSync(nodeLog, big.repeat(20_000));
    writeFileSync(featureLog, big.repeat(20_000));
    const side = defineMachine({ id: 'logs', actions: {} } as never, () => ({ actions: {}, logs: [featureLog] }));
    const agent = new Agent({ instance: '', dirs, logger: discard, features: [side], logCheckMs: 50 });
    try {
      await until(() => statSync(nodeLog).size <= 1 << 20 && statSync(featureLog).size <= 1 << 20, 'the logs to be bounded');
      expect(existsSync(join(dirs.host, 'node.old.log'))).toBe(true);
      expect(existsSync(join(dirs.host, 'program.old.log'))).toBe(true);
    } finally {
      await agent.close();
    }
  },
  30_000,
);
