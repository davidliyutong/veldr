import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { extended } from '../shared/testdata/extended.ts';
import { MACHINE_KEYS, keyOfTarget } from '../kernel/machines/transport/builds.ts';
import { compileTarget } from './targets.ts';
import { createTestRepo } from './test-repo.ts';
import {
  missingEmbeddedHelper,
  NATIVE_PLATFORMS,
  goRequirements,
  rustRequirements,
  NATIVE_MATRIX,
  readNativeSums,
  REPO,
  verified,
} from './native.ts';

describe('native helpers', () => {
  extended('the matrix is the one native/build.sh builds', () => {
    const p = spawnSync('bash', [join(REPO, 'native', 'build.sh'), '--print-matrix'], { encoding: 'utf8' });
    expect(p.status).toBe(0);
    expect(p.stdout.trim().split('\n')).toEqual(NATIVE_MATRIX.map((e) => `${e.helper} ${e.platform} ${e.file}`));
  });

  test('every machine compiler target carries its own holder, termcore and the required helpers', () => {
    expect([...NATIVE_PLATFORMS['pty-holder']].sort()).toEqual([...MACHINE_KEYS].sort());
    expect([...NATIVE_PLATFORMS.termcore].sort()).toEqual([...MACHINE_KEYS].sort());
    for (const platform of MACHINE_KEYS) {
      expect(keyOfTarget(compileTarget(platform))).toBe(platform);
      const holder = Buffer.from('holder:' + platform + '!');
      const core = Buffer.from('termcore:' + platform + '!');
      const staged = {
        'pty-holder.gz': holder,
        'termcore.gz': core,
        'herdr-core.gz': Buffer.from('legacy'),
        'quic.gz': Buffer.from('quic'),
        'rtc.gz': Buffer.from('rtc'),
        'gui-helper.gz': Buffer.from('gui'),
        'gpupick.so': Buffer.from('pick'),
      };
      const image = Buffer.concat(Object.values(staged));
      expect(missingEmbeddedHelper(image, platform, staged)).toBeUndefined();
      expect(missingEmbeddedHelper(image, platform, { ...staged, 'pty-holder.gz': Buffer.from('other holder') })).toBe('pty-holder.gz');
      expect(missingEmbeddedHelper(image, platform, { ...staged, 'termcore.gz': Buffer.from('other core') })).toBe('termcore.gz');
      expect(missingEmbeddedHelper(image, platform, { ...staged, 'herdr-core.gz': Buffer.from('missing') })).toBe('herdr-core.gz');
      expect(missingEmbeddedHelper(image.subarray(holder.length), platform, staged)).toBe('pty-holder.gz');
      expect(missingEmbeddedHelper(image, platform, { ...staged, 'gpupick.so': new Uint8Array() })).toBe(
        platform.startsWith('linux-') ? 'gpupick.so' : undefined,
      );
    }
  });

  test('go.mod lists its requirements', () => {
    const reqs = goRequirements();
    expect(reqs.some((r) => r.startsWith('github.com/quic-go/quic-go '))).toBe(true);
    expect(reqs.some((r) => r.startsWith('github.com/pion/webrtc/v4 '))).toBe(true);
  });

  test('native Rust addon targets cover all 6 POSIX machine targets plus windows-amd64', () => {
    expect([...NATIVE_PLATFORMS.native].sort()).toEqual([...MACHINE_KEYS, 'windows-amd64'].sort());
    const reqs = rustRequirements();
    expect(reqs.some((r) => r.startsWith('napi '))).toBe(true);
    expect(reqs.some((r) => r.startsWith('napi-sys '))).toBe(true);
  });

  test('verified refuses files SHA256SUMS does not record', () => {
    const good = Buffer.from('helper');
    const digest = createHash('sha256').update(good).digest('hex');
    const repo = createTestRepo(
      {
        'quic-linux-amd64': good,
        'rtc-linux-amd64': 'tampered',
        SHA256SUMS: `${digest}  quic-linux-amd64\n${digest}  rtc-linux-amd64\n`,
      },
      { prefix: 'native-' },
    );
    expect(verified(repo.root, 'quic-linux-amd64')).toEqual(good);
    expect(() => verified(repo.root, 'rtc-linux-amd64')).toThrow(/is not the one/);
    expect(() => verified(repo.root, 'gpupick-linux-amd64.so')).toThrow(/does not list/);
    repo.write('SHA256SUMS', 'nonsense\n');
    expect(() => readNativeSums(repo.root)).toThrow(/malformed/);
  });
});
