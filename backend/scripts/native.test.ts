import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extended } from '../shared/testdata/extended.ts';
import { MACHINE_KEYS, keyOfTarget } from '../kernel/machines/transport/builds.ts';
import { compileTarget } from './targets.ts';
import {
  checkNative,
  missingEmbeddedHelper,
  NATIVE_PLATFORMS,
  goRequirements,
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

  test('every machine compiler target carries its own holder and the required helpers', () => {
    expect([...NATIVE_PLATFORMS['pty-holder']].sort()).toEqual([...MACHINE_KEYS].sort());
    for (const platform of MACHINE_KEYS) {
      expect(keyOfTarget(compileTarget(platform))).toBe(platform);
      const holder = Buffer.from('holder:' + platform + '!');
      const staged = {
        'pty-holder.gz': holder,
        'herdr-core.gz': Buffer.from('legacy'),
        'quic.gz': Buffer.from('quic'),
        'gui-helper.gz': Buffer.from('gui'),
        'gpupick.so': Buffer.from('pick'),
      };
      const image = Buffer.concat(Object.values(staged));
      expect(missingEmbeddedHelper(image, platform, staged)).toBeUndefined();
      expect(missingEmbeddedHelper(image, platform, { ...staged, 'pty-holder.gz': Buffer.from('other holder') })).toBe('pty-holder.gz');
      expect(missingEmbeddedHelper(image, platform, { ...staged, 'herdr-core.gz': Buffer.from('missing') })).toBe('herdr-core.gz');
      expect(missingEmbeddedHelper(image.subarray(holder.length), platform, staged)).toBe('pty-holder.gz');
      expect(missingEmbeddedHelper(image, platform, { ...staged, 'gpupick.so': new Uint8Array() })).toBe(
        platform.startsWith('linux-') ? 'gpupick.so' : undefined,
      );
    }
  });

  test('the repository passes its own check', () => {
    // Built outputs are checked only when dist/native has them.
    expect(checkNative()).toEqual([]);
  });

  test('go.mod lists its requirements', () => {
    const reqs = goRequirements();
    expect(reqs.some((r) => r.startsWith('github.com/quic-go/quic-go '))).toBe(true);
    expect(reqs.some((r) => r.startsWith('github.com/pion/webrtc/v4 '))).toBe(true);
  });

  test('verified refuses files SHA256SUMS does not record', () => {
    const dir = mkdtempSync(join(tmpdir(), 'native-'));
    try {
      const good = Buffer.from('helper');
      writeFileSync(join(dir, 'quic-linux-amd64'), good);
      writeFileSync(join(dir, 'rtc-linux-amd64'), 'tampered');
      const digest = createHash('sha256').update(good).digest('hex');
      writeFileSync(join(dir, 'SHA256SUMS'), `${digest}  quic-linux-amd64\n${digest}  rtc-linux-amd64\n`);
      expect(verified(dir, 'quic-linux-amd64')).toEqual(good);
      expect(() => verified(dir, 'rtc-linux-amd64')).toThrow(/is not the one/);
      expect(() => verified(dir, 'gpupick-linux-amd64.so')).toThrow(/does not list/);
      writeFileSync(join(dir, 'SHA256SUMS'), 'nonsense\n');
      expect(() => readNativeSums(dir)).toThrow(/malformed/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
