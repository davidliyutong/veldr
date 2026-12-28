import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { extended } from '../shared/testdata/extended.ts';
import { MACHINE_KEYS, keyOfTarget } from '../kernel/machines/transport/builds.ts';
import { compileTarget } from './targets.ts';
import { createTestRepo } from './test-repo.ts';
import { HOLDER_BIN, SLUG } from '../shared/lib/brand.ts';
import { syntheticCore } from './test-host.ts';
import { SDK_MARKER } from './chat-host-bundle.ts';
import { packHost, verifyHost } from './host-package.ts';
import { NATIVE_PLATFORMS, rustRequirements, NATIVE_MATRIX, readNativeSums, REPO, verified } from './native.ts';

describe('native helpers', () => {
  extended('the matrix is the one native/build.sh builds', () => {
    const p = spawnSync('bash', [join(REPO, 'native', 'build.sh'), '--print-matrix'], { encoding: 'utf8' });
    expect(p.status).toBe(0);
    expect(p.stdout.trim().split('\n')).toEqual(NATIVE_MATRIX.map((e) => `${e.helper} ${e.platform} ${e.file}`));
  });

  test('every machine compiler target carries its own holder, termcore, native addon, and Linux GUI helpers', async () => {
    expect([...NATIVE_PLATFORMS[HOLDER_BIN]].sort()).toEqual([...MACHINE_KEYS].sort());
    expect([...NATIVE_PLATFORMS.termcore].sort()).toEqual([...MACHINE_KEYS].sort());
    for (const platform of MACHINE_KEYS) {
      expect(keyOfTarget(compileTarget(platform))).toBe(platform);
      const bundle = await syntheticCore(SLUG, platform);
      await verifyHost(bundle, SLUG, platform, true);
      await expect(verifyHost(bundle, SLUG, 'other', true)).rejects.toThrow('wrong host identity');
      if (platform.startsWith('linux-')) {
        const incomplete = await syntheticCore(SLUG, platform, { omit: 'gpupick.so' });
        await expect(verifyHost(incomplete, SLUG, platform, true)).rejects.toThrow('gpupick.so');
      }
    }
  });

  test('a matching manifest cannot bless a missing, duplicated, foreign or restricted payload', async () => {
    const platform = 'linux-amd64';
    const holder = Buffer.from('holder');
    const staged = { holder };
    for (const image of [Buffer.from('absent'), Buffer.concat([holder, holder])])
      expect(() => packHost(image, SLUG, platform, 'test', staged)).toThrow('missing or duplicate');
    for (const key of ['linux-amd64-musl', 'linux-arm64', 'darwin-amd64']) {
      const wrong = await syntheticCore(SLUG, platform, { holder: key });
      await expect(verifyHost(wrong, SLUG, platform, true)).rejects.toThrow('wrong platform');
    }
    const sdk = await syntheticCore(SLUG, platform, { chat: SDK_MARKER });
    await expect(verifyHost(sdk, SLUG, platform, true)).rejects.toThrow('restricted');
  });

  test('native Rust addon targets cover all 6 POSIX machine targets plus windows-amd64', () => {
    expect([...NATIVE_PLATFORMS.native].sort()).toEqual([...MACHINE_KEYS, 'windows-amd64'].sort());
    const reqs = rustRequirements();
    expect(reqs.some((r) => r.startsWith('napi '))).toBe(true);
    expect(reqs.some((r) => r.startsWith('str0m '))).toBe(true);
    expect(reqs.some((r) => r.startsWith('quinn '))).toBe(true);
  });

  test('verified refuses files SHA256SUMS does not record', () => {
    const good = Buffer.from('helper');
    const digest = createHash('sha256').update(good).digest('hex');
    const repo = createTestRepo(
      {
        'native-linux-amd64.node': good,
        'native-darwin-arm64.node': 'tampered',
        SHA256SUMS: `${digest}  native-linux-amd64.node\n${digest}  native-darwin-arm64.node\n`,
      },
      { prefix: 'native-' },
    );
    expect(verified(repo.root, 'native-linux-amd64.node')).toEqual(good);
    expect(() => verified(repo.root, 'native-darwin-arm64.node')).toThrow(/is not the one/);
    expect(() => verified(repo.root, 'gpupick-linux-amd64.so')).toThrow(/does not list/);
    repo.write('SHA256SUMS', 'nonsense\n');
    expect(() => readNativeSums(repo.root)).toThrow(/malformed/);
  });
});
