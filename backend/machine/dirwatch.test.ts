// The agent's watches of directories (dirwatch.ts): a network file system
// (Linux), one without local events (macOS), one past the limit and one the
// system refuses are not watched. What follows paths through them is tested
// with the features that do (features/files/machine/watch.test.ts, git's
// watch.test.ts).
import { afterEach, describe, expect, test } from 'bun:test';
import type { Stats } from 'node:fs';
import { join } from 'node:path';
import { DirWatchError, DirWatches, NETWORK_FS_TYPES, type WatchDir } from './dirwatch.ts';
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
  test('a network file system is not watched (Linux), nor past the limit', async () => {
    const d = home();
    const nfs = new DirWatches({ watch: quiet, platform: 'linux', statfsType: async () => [...NETWORK_FS_TYPES][0] });
    let code = '';
    await nfs.subscribe(d, () => {}).catch((e: { code: string }) => (code = e.code));
    expect(code).toBe(DirWatchError.Unsupported);
    const local = new DirWatches({ watch: quiet, platform: 'linux', statfsType: async () => 0xef53, maxDirs: 1 });
    await local.subscribe(d, () => {});
    await local.subscribe(join(d, 'sub'), () => {}).catch((e: { code: string }) => (code = e.code));
    expect(code).toBe(DirWatchError.Limit);
    local.close();
    const macRemote = new DirWatches({ watch: quiet, platform: 'darwin', isWatchableFs: async () => false });
    let macCode = '';
    await macRemote.subscribe(d, () => {}).catch((e: { code: string }) => (macCode = e.code));
    expect(macCode).toBe(DirWatchError.Unsupported);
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
