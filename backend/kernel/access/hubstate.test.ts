import { describe, expect, test } from 'bun:test';
import { linkSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { hubStateExcludes, isLocalHubPathDenied, localHubReadDenier, type HubFileAction } from './hubstate.ts';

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
  test('protects secret files through aliases without blocking ordinary files', () => {
    const fx = makeLocalFixture();
    const machine = { local: true, state: () => ({ info: { home: fx.home, data_dir: fx.dataDir } }) } as never;
    const denied = (action: HubFileAction, path: string) =>
      isLocalHubPathDenied({ machine, action, paths: [path], settingsPath: fx.settingsPath });
    for (const path of ['~/.hubstate/ai-credentials.json', 'proj/../.hubstate/hub-identity.json', fx.cloudPath]) {
      for (const action of ['read', 'download', 'write', 'upload', 'mutate'] as const) expect(denied(action, path)).toBe(true);
    }
    expect(denied('download', fx.dataDir)).toBe(true);
    expect(denied('write', fx.providersPath)).toBe(false);
    expect(denied('read', fx.userFile)).toBe(false);
    expect(
      isLocalHubPathDenied({ machine: { local: false } as never, action: 'read', paths: [fx.credsPath], settingsPath: fx.settingsPath }),
    ).toBe(false);
  });

  test('protects createTemp staged copies of hub secret files and excludes them from searches', () => {
    const home = join(tempDir('hub-state-staged-'), 'home');
    const dataDir = join(home, '.hubstate');
    mkdirSync(dataDir, { recursive: true });
    const settingsPath = join(dataDir, 'settings.json');
    const stagedCreds = join(dataDir, '.ai-credentials.json-0123456789ab');
    writeFileSync(settingsPath, '{}\n');
    writeFileSync(stagedCreds, '{"version":1,"keys":{"openai":{"apiKey":"sk-secret"}}}\n');

    const machine = { local: true, state: () => ({ info: { home, data_dir: dataDir } }) } as never;
    const denied = (action: HubFileAction, path: string) => isLocalHubPathDenied({ machine, action, paths: [path], settingsPath });

    for (const action of ['read', 'download', 'write', 'upload', 'mutate'] as const) {
      expect(denied(action, stagedCreds)).toBe(true);
    }
    // Directory download is also blocked when only a staged secret copy exists.
    expect(denied('download', dataDir)).toBe(true);
    // Ordinary staged files (not in HUB_SECRET_FILES) remain unaffected for read/write.
    expect(denied('read', join(dataDir, '.ai-providers.json-0123456789ab'))).toBe(false);

    const excludesFromHome = hubStateExcludes({ machine, settingsPath, dir: home });
    expect(excludesFromHome).toContain('/.hubstate/ai-credentials.json');
    expect(excludesFromHome).toContain('/.hubstate/.ai-credentials.json-*');

    const excludesFromData = hubStateExcludes({ machine, settingsPath, dir: dataDir });
    expect(excludesFromData).toContain('/ai-credentials.json');
    expect(excludesFromData).toContain('/.ai-credentials.json-*');

    // Every canonical hub secret file's staged temp name is covered across file routes,
    // search excludes, read deniers, symlinks, and external hard links.
    const stagedSecrets = [
      '.databases.key-0123456789ab',
      '.databases-credentials.json-123456789abc',
      '.hub-identity.json-23456789abcd',
      '.hub-wss.json-3456789abcde',
      '.hub-cloud.json-456789abcdef',
    ];
    const readDenier = localHubReadDenier({ machine, settingsPath })!;
    for (const name of stagedSecrets) {
      const stagedPath = join(dataDir, name);
      writeFileSync(stagedPath, 'secret', { mode: 0o600 });
      for (const action of ['read', 'download', 'write', 'upload', 'mutate'] as const) {
        expect(denied(action, stagedPath)).toBe(true);
      }
      expect(readDenier(stagedPath)).toBe(true);
    }
    for (const base of ['databases.key', 'databases-credentials.json', 'hub-identity.json', 'hub-wss.json', 'hub-cloud.json']) {
      expect(excludesFromData).toContain(`/.${base}-*`);
    }
    if (process.platform !== 'win32') {
      const stagedKey = join(dataDir, '.databases.key-0123456789ab');
      const hardAlias = join(home, 'alias.txt');
      const symAlias = join(home, 'sym-alias.txt');
      linkSync(stagedKey, hardAlias);
      symlinkSync(stagedKey, symAlias);
      expect(denied('read', hardAlias)).toBe(true);
      expect(denied('read', symAlias)).toBe(true);
      expect(localHubReadDenier({ machine, settingsPath })!(hardAlias)).toBe(true);
    }
  });

  test.skipIf(process.platform === 'win32')('only a new file right in the upload directory of the state directory may be uploaded', () => {
    const fx = makeLocalFixture();
    const uploads = join(fx.dataDir, 'uploads');
    mkdirSync(uploads);
    writeFileSync(join(uploads, 'old.png'), 'old');
    const local = (uploadDir: string) =>
      ({ local: true, state: () => ({ info: { home: fx.home, data_dir: fx.dataDir, upload_dir: uploadDir } }) }) as never;
    const denied = (uploadDir: string, action: HubFileAction, path: string) =>
      isLocalHubPathDenied({ machine: local(uploadDir), action, paths: [path], settingsPath: fx.settingsPath });

    expect(denied(uploads, 'upload', join(uploads, 'new.png'))).toBe(false);
    // Anything else there: an existing file, a subdirectory, another action,
    // an upload directory that is the state directory itself or a link
    // (dangling here).
    expect(denied(uploads, 'upload', join(uploads, 'old.png'))).toBe(true);
    expect(denied(uploads, 'upload', join(uploads, 'sub', 'new.png'))).toBe(true);
    expect(denied(uploads, 'upload', uploads)).toBe(true);
    expect(denied(fx.dataDir, 'upload', join(fx.dataDir, 'new.png'))).toBe(true);
    const linked = join(fx.dataDir, 'linked-uploads');
    symlinkSync(join(fx.dataDir, 'gone'), linked);
    expect(denied(linked, 'upload', join(linked, 'new.png'))).toBe(true);
  });
});
