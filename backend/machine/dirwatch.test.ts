// The agent's watches of directories (dirwatch.ts): one on a file system
// without local events, one past the limit and one the system refuses are not
// watched. What follows paths through them is tested
// with the features that do (features/files/machine/watch.test.ts, git's
// watch.test.ts).
import { afterEach, describe, expect, test } from 'bun:test';
import type { Stats } from 'node:fs';
import { join } from 'node:path';
import { DirWatchError, DirWatches, type WatchDir } from './dirwatch.ts';
import { tempHome } from './testing.ts';

/** A watch that tells nothing. */
const quiet: WatchDir = () => ({ close() {} });

const homes: Array<{ remove(): void }> = [];
afterEach(() => {
  for (const h of homes.splice(0)) h.remove();
});
const home = () => {
  const h = tempHome();
  homes.push(h);
  return h.home;
};

describe('directory watches', () => {
  test('a file system without local events is not watched, nor directories past the limit', async () => {
    const d = home();
    const remote = new DirWatches({ watch: quiet, probe: async () => 'unsupported' });
    let code = '';
    await remote.subscribe(d, () => {}).catch((e: { code: string }) => (code = e.code));
    expect(code).toBe(DirWatchError.Unsupported);
    const local = new DirWatches({ watch: quiet, maxDirs: 1 });
    await local.subscribe(d, () => {});
    await local.subscribe(join(d, 'sub'), () => {}).catch((e: { code: string }) => (code = e.code));
    expect(code).toBe(DirWatchError.Limit);
    local.close();
  });

  test('a file system that does not answer is asked again, neither watched nor refused meanwhile', async () => {
    const d = home();
    const answers = (last: 'watchable' | 'unsupported') => {
      const left = ['unanswered', 'unanswered', last] as const;
      let asked = 0;
      return async () => left[asked++]!;
    };
    let watched = 0;
    const watch: WatchDir = () => (watched++, { close() {} });
    const back = new DirWatches({ watch, probe: answers('watchable'), rewatchMs: 1, maxDirs: 1 });
    const subscribed = back.subscribe(d, () => {});
    expect(back.size).toBe(0);
    // It takes its place under the limit already.
    let code = '';
    await back.subscribe(join(d, 'sub'), () => {}).catch((e: { code: string }) => (code = e.code));
    expect(code).toBe(DirWatchError.Limit);
    await subscribed;
    expect(watched).toBe(1);
    back.close();

    const remote = new DirWatches({ watch, probe: answers('unsupported'), rewatchMs: 1 });
    await remote.subscribe(d, () => {}).catch((e: { code: string }) => (code = e.code));
    expect(code).toBe(DirWatchError.Unsupported);
    expect(watched).toBe(1);
  });

  test('a watch the system refuses is unsupported', async () => {
    const d = home();
    const dirs = new DirWatches({
      platform: 'darwin',
      watch: () => {
        throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
      },
      stat: async () => ({ ino: 1 }) as Stats,
    });
    let code = '';
    await dirs.subscribe(d, () => {}).catch((e: { code: string }) => (code = e.code));
    expect(code).toBe(DirWatchError.Unsupported);
    expect(dirs.size).toBe(0);
  });
});
