// What a process gives an agent it is handed to (monitor/context.ts): its
// command line and state, read again when handed; gone, nothing.

import { describe, expect, it, vi } from 'vitest';

const list = vi.hoisted(() => vi.fn());
vi.mock('../api', async (orig) => {
  const real = await orig<typeof import('../api')>();
  return { ...real, monitorApi: { ...real.monitorApi, processes: list } };
});

import { t } from '../../../i18n';
import { processContext, processText } from '../context';
import type { ProcessInfo } from '../api';

const proc: ProcessInfo = {
  pid: 42,
  ppid: 1,
  name: 'node',
  command: 'node server.js --port 3000',
  user: 'u',
  cpuPct: 12.34,
  memPct: 1,
  rssBytes: 64 << 20,
  state: 'S',
  elapsed: '01:02',
  cwd: '/srv',
};

describe('a process handed to an agent', () => {
  it('is its command line and state', () => {
    const text = processText(proc);
    expect(text.split('\n')[0]).toBe(t('monitor.context.process', { pid: 42, name: 'node' }));
    expect(text).toContain(`- ${t('monitor.tm.colCommand')}: \`node server.js --port 3000\``);
    expect(text).toContain(`- ${t('monitor.tm.colState')}: ${t('monitor.tm.state.S')} (S)`);
    expect(text).toContain(`- ${t('monitor.tm.colMem')}: 64 MiB`);
    expect(text).toContain(`- ${t('monitor.context.cwd')}: /srv`);
  });

  it('is read again when handed, and nothing once it is gone', async () => {
    list.mockResolvedValueOnce({ processes: [proc], total: 1, cores: 1, memTotalBytes: 1, timestampMs: 1 });
    const o = { target: 'm', signal: new AbortController().signal };
    expect((await processContext.process!.read({ kind: 'process', m: 'm', pid: 42 }, o))?.text).toContain('node server.js');
    list.mockResolvedValueOnce({ processes: [], total: 0, cores: 1, memTotalBytes: 1, timestampMs: 1 });
    expect(await processContext.process!.read({ kind: 'process', m: 'm', pid: 42 }, o)).toBeUndefined();
  });
});
