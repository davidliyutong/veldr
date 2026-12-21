import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, readFileSync, renameSync, statSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { hooks as userfileHooks } from '../../../../backend/shared/host/userfile.ts';
import { tempDir } from '../../../../backend/shared/testdata/tempdir.ts';
import { OverridesStore } from '../overrides.ts';

const origHooks = { ...userfileHooks };
afterEach(() => {
  Object.assign(userfileHooks, origHooks);
});

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

describe('OverridesStore write consistency', () => {
  test('rejects a concurrent override saved during staging with overrides_changed instead of overwriting it', () => {
    const dir = tempDir('deps-overrides-');
    const path = join(dir, 'deps-overrides.json');
    const storeA = new OverridesStore({ path });
    const storeB = new OverridesStore({ path });

    const revA = storeA.snapshot().overrideRevision;
    const revB = storeB.snapshot().overrideRevision;

    let injected = false;
    userfileHooks.syncFile = (fd, p) => {
      origHooks.syncFile(fd, p);
      if (!injected) {
        injected = true;
        // Another writer commits while storeA is staging its file.
        storeB.setOverride('code-server', { version: '4.100.0', sha256: SHA_B }, 'bob', revB);
      }
    };

    expect(() => storeA.setOverride('code-server', { version: '4.99.0', sha256: SHA_A }, 'alice', revA)).toThrow(
      expect.objectContaining({ code: 'overrides_changed', status: 409 }),
    );
    Object.assign(userfileHooks, origHooks);

    // Bob's committed override survives intact on disk.
    const reopened = new OverridesStore({ path });
    expect(reopened.get('code-server')).toMatchObject({ version: '4.100.0', sha256: SHA_B, pinnedBy: 'bob' });
  });

  test.skipIf(process.platform === 'win32')('tightens loose permissions on read and detects same-inode symlink swaps', () => {
    const dir = tempDir('deps-overrides-sec-');
    const path = join(dir, 'deps-overrides.json');
    const store = new OverridesStore({ path });
    const rev = store.snapshot().overrideRevision;
    store.setOverride('code-server', { version: '4.100.0', sha256: SHA_A }, 'alice', rev);

    chmodSync(path, 0o644);
    const reopened = new OverridesStore({ path });
    expect(reopened.get('code-server')?.version).toBe('4.100.0');
    expect(statSync(path).mode & 0o777).toBe(0o600);

    // Move aside and swap in a symlink pointing to the exact same inode.
    const moved = join(dir, 'moved.json');
    renameSync(path, moved);
    symlinkSync(moved, path);

    const rev2 = reopened.snapshot().overrideRevision;
    expect(reopened.snapshot().overridesInvalid).toBe(true);
    expect(() => reopened.setOverride('code-server', { version: '4.101.0', sha256: SHA_B }, 'alice', rev2)).toThrow(
      expect.objectContaining({ code: 'overrides_invalid', status: 409 }),
    );
    expect(readFileSync(moved, 'utf8')).toContain('4.100.0');
  });
});
