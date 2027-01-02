import assert from 'node:assert/strict';
import test from 'node:test';
import { HOLDER_BIN, SLUG } from '../../backend/shared/lib/brand';
import { bundleOf, PERMISSION_URLS, privacyActions, reopenCommand, terminalCoreExecutable, type PrivacyOptions } from './privacy';

const exe = `/Users/u/.${SLUG}-desktop/hosts/mac-1/hc/herdr-core`;
const holder = `/Users/u/.${SLUG}-desktop/hosts/mac-1/${HOLDER_BIN}`;
const app = `/Applications/${SLUG}.app`;

/** The privacy actions of a platform, with every effect recorded. */
function actions(over: Partial<PrivacyOptions> = {}, exists = true) {
  const done: string[] = [];
  const a = privacyActions(
    {
      platform: 'darwin',
      executable: (kind) => (kind === 'internal' ? holder : exe),
      bundle: app,
      pid: 4242,
      dev: false,
      ...over,
    },
    {
      openExternal: (url) => done.push(`openExternal ${url}`),
      showPanel: (permission, paths) => done.push(`showPanel ${permission} ${paths.join(' ')}`),
      exists: () => exists,
      spawnDetached: (file, args) => done.push(`spawn ${file} ${args.join(' ')}`),
      relaunch: () => done.push('relaunch'),
      quit: () => done.push('quit'),
    },
  );
  return { a, done };
}

test('System Settings opens at the permission with the programs that lack it, on macOS only', () => {
  const { a, done } = actions();
  a.grant({ permission: 'accessibility', programs: ['internal', 'app', 'app'] });
  a.grant({ permission: 'fullDiskAccess', programs: [] });
  assert.deepEqual(done, [
    `showPanel accessibility ${holder} ${app}`,
    `openExternal ${PERMISSION_URLS.accessibility}`,
    `openExternal ${PERMISSION_URLS.fullDiskAccess}`,
  ]);
  // Nothing to drag: an unpackaged app, a program not installed.
  const bare = [actions({ bundle: '' }), actions({}, false)];
  for (const { a, done } of bare) {
    a.grant({ permission: 'fullDiskAccess', programs: ['app'] });
    assert.deepEqual(done, [`openExternal ${PERMISSION_URLS.fullDiskAccess}`]);
  }
  for (const platform of ['win32', 'linux'] as const) {
    const other = actions({ platform });
    other.a.grant({ permission: 'accessibility', programs: ['internal'] });
    other.a.relaunch();
    assert.deepEqual(other.done, [], platform);
  }
});

test(
  "the terminals' program is that of the kind of core the hub reports",
  { skip: process.platform === 'win32' && 'POSIX paths: macOS only' },
  () => {
    // The newest host directory's executable (a renamed Mac has two).
    const files: Record<string, number> = {
      [exe]: 2,
      [`/Users/u/.${SLUG}-desktop/hosts/old-1/hc/herdr-core`]: 1,
      [`/Users/u/.${SLUG}/hosts/mac-1/hc/herdr-core`]: 3,
      // Both programs installed: the kind decides, not which changed last.
      [`/Users/u/.${SLUG}-pty/hosts/mac-1/hc/herdr-core`]: 9,
      [`/Users/u/.${SLUG}-pty/hosts/mac-1/${HOLDER_BIN}`]: 5,
    };
    const fs = {
      readdirSync: (dir: string) => {
        const names = new Set(
          Object.keys(files)
            .filter((f) => f.startsWith(dir + '/'))
            .map((f) => f.slice(dir.length + 1).split('/')[0]),
        );
        if (!names.size) throw new Error('ENOENT');
        return [...names, 'no-core'];
      },
      statSync: (p: string) => {
        if (!(p in files)) throw new Error('ENOENT');
        return { isFile: () => true, mtimeMs: files[p] };
      },
    } as never;
    assert.equal(terminalCoreExecutable('/Users/u', 'desktop', 'herdr-core', fs), exe);
    assert.equal(terminalCoreExecutable('/Users/u', '', 'herdr-core', fs), `/Users/u/.${SLUG}/hosts/mac-1/hc/herdr-core`);
    assert.equal(terminalCoreExecutable('/Users/u', 'fda', 'herdr-core', fs), '');
    assert.equal(terminalCoreExecutable('/Users/u', 'pty', 'internal', fs), `/Users/u/.${SLUG}-pty/hosts/mac-1/${HOLDER_BIN}`);
    assert.equal(terminalCoreExecutable('/Users/u', 'pty', 'herdr-core', fs), `/Users/u/.${SLUG}-pty/hosts/mac-1/hc/herdr-core`);
    assert.equal(terminalCoreExecutable('/Users/u', 'desktop', 'internal', fs), '');
  },
);

test(
  'the packaged app reopens through Launch Services after it quit, development through Electron',
  { skip: process.platform === 'win32' && 'POSIX paths: macOS only' },
  () => {
    assert.equal(bundleOf(`${app}/Contents/MacOS/${SLUG}`), app);
    for (const path of ['/usr/local/bin/electron', '/Applications/x/Contents/MacOS/x', '/a.app/Contents/Resources/x'])
      assert.equal(bundleOf(path), '', path);
    const [file, args] = reopenCommand(4242, app);
    assert.equal(file, '/bin/sh');
    assert.deepEqual(args.slice(2), ['sh', '4242', app]);
    // It waits for the pid at most 300 × 0.2 s, and opens a new instance only
    // once that pid is gone.
    assert.match(args[1], /\$i -lt 300/);
    assert.match(args[1], /\|\| exec \/usr\/bin\/open -n "\$2"$/);

    const packaged = actions();
    packaged.a.relaunch();
    assert.deepEqual(packaged.done, [`spawn /bin/sh ${args.join(' ')}`, 'quit']);
    for (const over of [{ dev: true }, { bundle: '' }]) {
      const dev = actions(over);
      dev.a.relaunch();
      assert.deepEqual(dev.done, ['relaunch', 'quit']);
    }
  },
);

test('a smoke test sees what would open, and nothing opens or quits', () => {
  const lines: string[] = [];
  const { a, done } = actions({ dev: true, log: (line) => lines.push(line) });
  a.grant({ permission: 'fullDiskAccess', programs: ['herdr-core'] });
  a.relaunch();
  assert.deepEqual(done, []);
  assert.deepEqual(lines, [`grant ${PERMISSION_URLS.fullDiskAccess} ${exe}`, 'relaunch']);
});
