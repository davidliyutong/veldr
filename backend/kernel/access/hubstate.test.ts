// The hub-side guard of the hub's own state directory (hubstate.ts): what
// it refuses by level and action, across tilde, relative and dot-dot
// paths. The file routes that use it are tested in
// features/files/guard.test.ts.
import { describe, expect, test } from 'bun:test';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { assertLocalHubPathAllowed, expandMachinePath, isLocalHubPathDenied, type HubFileAction } from './hubstate.ts';

function makeLocalFixture() {
  const home = join(tempDir('hub-state-guard-'), 'home');
  const dataDir = join(home, '.hubstate');
  const proj = join(home, 'proj');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(proj, { recursive: true });

  const settingsPath = join(dataDir, 'settings.json');
  const providersPath = join(dataDir, 'ai-providers.json');
  const credsPath = join(dataDir, 'ai-credentials.json');
  const cloudPath = join(dataDir, 'hub-cloud.json');
  const identityPath = join(dataDir, 'hub-identity.json');
  const userFile = join(proj, 'hello.txt');

  writeFileSync(settingsPath, '{}\n');
  writeFileSync(providersPath, '{"version":1,"providers":[]}\n');
  writeFileSync(credsPath, '{"version":1,"keys":{}}\n');
  writeFileSync(cloudPath, '{"version":1,"token":"secret"}\n');
  writeFileSync(identityPath, '{"version":1,"privateKey":"secret"}\n');
  writeFileSync(userFile, 'hello world');

  return { home, dataDir, proj, settingsPath, providersPath, credsPath, cloudPath, identityPath, userFile };
}

describe('guard path matching (cross-platform)', () => {
  test('expands tilde, relative, and dot-dot paths and blocks non-admin access to hub state files', () => {
    const fx = makeLocalFixture();
    const fakeLocal = {
      local: true,
      state: () => ({ info: { home: fx.home, data_dir: fx.dataDir } }),
    } as never;
    const fakeRemote = {
      local: false,
      state: () => ({ info: { home: fx.home, data_dir: fx.dataDir } }),
    } as never;

    expect(expandMachinePath('~/.hubstate/ai-credentials.json', '/home/u')).toContain('.hubstate');
    expect(
      isLocalHubPathDenied({
        machine: fakeLocal,
        level: 'view',
        action: 'read',
        paths: [fx.credsPath],
        settingsPath: fx.settingsPath,
      }),
    ).toBe(true);
    for (const level of ['view', 'operate', 'admin'] as const) {
      for (const action of ['read', 'download', 'write', 'upload', 'mutate'] as const) {
        expect(
          isLocalHubPathDenied({
            machine: fakeLocal,
            level,
            action,
            paths: [fx.cloudPath],
            settingsPath: fx.settingsPath,
          }),
        ).toBe(true);
      }
    }
    expect(
      isLocalHubPathDenied({
        machine: fakeLocal,
        level: 'admin',
        action: 'read',
        paths: [fx.identityPath],
        settingsPath: fx.settingsPath,
      }),
    ).toBe(true);
    expect(
      isLocalHubPathDenied({
        machine: fakeLocal,
        level: 'admin',
        action: 'write',
        paths: [fx.identityPath],
        settingsPath: fx.settingsPath,
      }),
    ).toBe(true);
    expect(
      isLocalHubPathDenied({
        machine: fakeLocal,
        level: 'operate',
        action: 'write',
        paths: [fx.providersPath],
        settingsPath: fx.settingsPath,
      }),
    ).toBe(true);
    expect(() =>
      assertLocalHubPathAllowed({
        machine: fakeLocal,
        level: 'operate',
        action: 'write',
        paths: [join(fx.proj, '..', '.hubstate', 'ai-providers.json')],
        settingsPath: fx.settingsPath,
      }),
    ).toThrow();
    expect(
      isLocalHubPathDenied({
        machine: fakeLocal,
        level: 'operate',
        action: 'write',
        paths: [fx.userFile],
        settingsPath: fx.settingsPath,
      }),
    ).toBe(false);
    expect(
      isLocalHubPathDenied({
        machine: fakeRemote,
        level: 'view',
        action: 'read',
        paths: [fx.credsPath],
        settingsPath: fx.settingsPath,
      }),
    ).toBe(false);
  });

  test.skipIf(process.platform === 'win32')('only a new file right in the upload directory of the state directory may be uploaded', () => {
    const fx = makeLocalFixture();
    const uploads = join(fx.dataDir, 'uploads');
    mkdirSync(uploads);
    writeFileSync(join(uploads, 'old.png'), 'old');
    const local = (uploadDir: string) =>
      ({ local: true, state: () => ({ info: { home: fx.home, data_dir: fx.dataDir, upload_dir: uploadDir } }) }) as never;
    const denied = (uploadDir: string, action: HubFileAction, path: string) =>
      isLocalHubPathDenied({ machine: local(uploadDir), level: 'operate', action, paths: [path], settingsPath: fx.settingsPath });

    expect(denied(uploads, 'upload', join(uploads, 'new.png'))).toBe(false);
    // Anything else there: an existing file, a subdirectory, another action,
    // an upload directory that is the state directory itself or a link
    // (dangling here).
    expect(denied(uploads, 'upload', join(uploads, 'old.png'))).toBe(true);
    expect(denied(uploads, 'upload', join(uploads, 'sub', 'new.png'))).toBe(true);
    expect(denied(uploads, 'upload', uploads)).toBe(true);
    for (const action of ['read', 'write', 'mutate', 'download'] as const)
      expect(denied(uploads, action, join(uploads, 'new.png'))).toBe(true);
    expect(denied(fx.dataDir, 'upload', join(fx.dataDir, 'new.png'))).toBe(true);
    const linked = join(fx.dataDir, 'linked-uploads');
    symlinkSync(join(fx.dataDir, 'gone'), linked);
    expect(denied(linked, 'upload', join(linked, 'new.png'))).toBe(true);
  });
});
