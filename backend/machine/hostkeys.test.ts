// The machine's ssh host keys' fingerprints (hostkeys.ts): as ssh-keygen -l
// gives them, from sshd's public halves, other files and lines left out.
import { describe, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { fingerprintOf, hostKeyFingerprints } from './hostkeys.ts';

// A throwaway key and what `ssh-keygen -lf` said of it.
const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICy+ptpqRdtV802acpc+GKEc8h9V3mNKyLJNgrQtg7tI root@box';
const FP = 'SHA256:JyyutlTR7iGTjw2rtgkCWuVAs8lv7uw6gX7fzVtKLdI';

describe('host keys', () => {
  test('fingerprinted as ssh-keygen does, anything else left out', () => {
    expect(fingerprintOf(KEY)).toBe(FP);
    expect(fingerprintOf(`${KEY}\n`)).toBe(FP);
    for (const bad of ['', 'ssh-ed25519', 'ssh-ed25519 not*base64', 'ssh-ed25519 AAAA']) expect(fingerprintOf(bad)).toBeUndefined();
  });

  test("read from sshd's public halves only", () => {
    const dir = tempDir('hostkeys-');
    writeFileSync(join(dir, 'ssh_host_ed25519_key.pub'), KEY);
    writeFileSync(join(dir, 'ssh_host_ed25519_key'), 'PRIVATE');
    writeFileSync(join(dir, 'ssh_host_rsa_key.pub'), 'garbage');
    writeFileSync(join(dir, 'authorized_keys'), KEY);
    expect(hostKeyFingerprints(dir)).toEqual([FP]);
    expect(hostKeyFingerprints(join(dir, 'none'))).toEqual([]);
  });
});
