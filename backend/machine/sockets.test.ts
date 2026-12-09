import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discard } from '#shared/lib/log.ts';
import { activeDirWatcherCount, serveSocket, socketWatchHooks } from './sockets.ts';
import { until } from './testing.ts';

describe('serveSocket', () => {
  test('shares one directory watcher per run dir, closes on abort, and falls back when fs.watch throws', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sock-watch-'));
    try {
      const baseline = activeDirWatcherCount();
      const ac = new AbortController();
      const s1 = join(dir, 'a.sock');
      const s2 = join(dir, 'b.sock');
      const p1 = serveSocket('a', s1, (c) => c.destroy(), { signal: ac.signal, logger: discard, everyMs: 60_000 });
      const p2 = serveSocket('b', s2, (c) => c.destroy(), { signal: ac.signal, logger: discard, everyMs: 60_000 });
      await until(() => existsSync(s1) && existsSync(s2), 'both sockets listening');
      // Both sockets in the same directory share one FSWatcher.
      expect(activeDirWatcherCount()).toBe(baseline + 1);
      ac.abort();
      await Promise.all([p1, p2]);
      expect(activeDirWatcherCount()).toBe(baseline);

      // Fallback to polling when fs.watch throws.
      const origWatch = socketWatchHooks.watch;
      socketWatchHooks.watch = () => {
        throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      };
      try {
        const ac2 = new AbortController();
        const s3 = join(dir, 'c.sock');
        const p3 = serveSocket('c', s3, (c) => c.destroy(), { signal: ac2.signal, logger: discard, everyMs: 25 });
        await until(() => existsSync(s3), 'fallback socket listening');
        expect(activeDirWatcherCount()).toBe(baseline);
        rmSync(s3, { force: true });
        await until(() => existsSync(s3), 'fallback poll re-binds after unlink');
        ac2.abort();
        await p3;
      } finally {
        socketWatchHooks.watch = origWatch;
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
