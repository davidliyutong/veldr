// OpenSSH SHA-256 host-key fingerprint parity (sshkey.ts): static vectors
// across key algorithms (ed25519, ECDSA P-256/P-384/P-521, RSA) plus an
// extended check comparing bit-for-bit against `ssh-keygen -l -E sha256`.
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { extended } from '#shared/testdata/extended.ts';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { blobFingerprint, FINGERPRINT, fingerprintOf } from './sshkey.ts';

// Throwaway public keys verified against `ssh-keygen -l -E sha256`.
const VECTORS = [
  {
    type: 'ssh-ed25519',
    blob: 'AAAAC3NzaC1lZDI1NTE5AAAAIEVMBS/Z3cUJAhI/PPsS9xGWscVt3HVlhnIsfTB+j7+5',
    fp: 'SHA256:hfISP7K3IgZHQW9NE1eWJ2ttfZ0vBjlZnUmkRwoCHUM',
  },
  {
    type: 'ecdsa-sha2-nistp256',
    blob: 'AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBB2AhsBHTz6Of29p2oLYW1jY3SoU9AvnB+2shUaaqL3h2Je/y65qWzbPS+3z+Ej537iRG5Y5oQ0qdqXLY+PcKpM=',
    fp: 'SHA256:MuK+FmkrLMpOtiMPsxvyMOLA5Rcwo9FYacS3SInEbUs',
  },
  {
    type: 'ecdsa-sha2-nistp384',
    blob: 'AAAAE2VjZHNhLXNoYTItbmlzdHAzODQAAAAIbmlzdHAzODQAAABhBLvvHfGH2GNMIYCctbK6NaJmz1J/WlZM4M6mOmq64JrY1irQRrMZ0ZrlohwMLrhB5aXmk3EyBhcLVCCMm0xUvGHtswFHv7P0Q7XWUaziYH21sezhiB0HHZ/2Yr7LTsYwUg==',
    fp: 'SHA256:dnY69jPo/Uos96/bny5MhIhmnx3arlcrcOWduf+kwo0',
  },
  {
    type: 'ecdsa-sha2-nistp521',
    blob: 'AAAAE2VjZHNhLXNoYTItbmlzdHA1MjEAAAAIbmlzdHA1MjEAAACFBAFHdYAvQ/3PtB81uuLvvDwrCHUh1jKneGEqbAWZpWF7UDI6H46nd91b7R6dr8tMYhilSCrXDjb3bA8GpvoYO5H4AQE1XLHo4vKC6B/iyMjXzrCxsPun+KrFdOUBCp4zxZHkvPRoFpOli7IKkC4m2Z0b9eGT/IEIIfWAKxBI0LwbcrrMdg==',
    fp: 'SHA256:TaQa4PkbUeq9oa1eQSRlHcXVRPyXDw1nWN9rveFc4ww',
  },
  {
    type: 'ssh-rsa',
    blob: 'AAAAB3NzaC1yc2EAAAADAQABAAABAQDErspkAvuvSqZF7RD26GTtFkfvUC4+MGHwHZ7AdUw3f8kgmJyRQ2R3zA4eiGN6e0gDibMYB0rSSjYqh4hELlh6UgJTLDl2vrxQt43KfIBME0Fi+rPs4ch/qJX3rAexNeW3/0mjsI91zs4KoeeeizFhtBJH0wZYL1n+TCBDqsq4BAiZ3TERrAtm8QJsLGMxcLaC7JL04fH5GPfW67k7nrWP01CGTuQp2jj8L1ihltxunJ4JnPYY96D0eM8QC+kwQCQFk7I/ciIUIq53lkR6Gl63bzFgDh4ujpRPONyD0janVFlvXVMYoSztEXdnpAUAyt3/EpmQzdQqZkR1knRKu1Lp',
    fp: 'SHA256:rHaZiz0fEyc5qa6iqAzGXFG9z1K7dE2PA5rVRXw2U/Y',
  },
] as const;

describe('sshkey', () => {
  test('fingerprints ed25519, ecdsa-sha2-nistp256/384/521, and ssh-rsa keys identically to OpenSSH', () => {
    for (const v of VECTORS) {
      expect(FINGERPRINT.test(v.fp)).toBe(true);
      expect(blobFingerprint(v.blob)).toBe(v.fp);
      expect(fingerprintOf(`${v.type} ${v.blob} vec@test`)).toBe(v.fp);
      expect(fingerprintOf(`${v.type} ${v.blob}`)).toBe(v.fp);
      expect(fingerprintOf(`  ${v.type}\t${v.blob}  multi word comment\r\n`)).toBe(v.fp);
    }
  });

  test('rejects malformed key lines, invalid base64, and blobs shorter than 16 bytes', () => {
    const tooShort = Buffer.alloc(15, 0x42).toString('base64');
    const minValid = Buffer.alloc(16, 0x42).toString('base64');
    expect(blobFingerprint(tooShort)).toBeUndefined();
    expect(blobFingerprint(minValid)).toMatch(FINGERPRINT);

    for (const badBlob of ['', '   ', 'AAAA', 'not*base64', 'url-safe_base64_chars', 'AAA=extra', `${minValid}===`]) {
      expect(blobFingerprint(badBlob)).toBeUndefined();
    }

    for (const badLine of [
      '',
      '   \t\n',
      'ssh-ed25519',
      'ssh-ed25519   ',
      'ssh-ed25519 not*base64 comment',
      'ssh-ed25519 AAAA comment',
      `ssh-ed25519 ${tooShort} comment`,
    ]) {
      expect(fingerprintOf(badLine)).toBeUndefined();
    }
  });

  test('FINGERPRINT regex accepts only unpadded 43-char SHA256 base64 digests', () => {
    const valid = VECTORS[0].fp;
    expect(FINGERPRINT.test(valid)).toBe(true);
    for (const bad of [
      '',
      `${valid}=`,
      valid.slice(0, -1),
      `${valid}A`,
      valid.replace('SHA256:', 'sha256:'),
      valid.replace('SHA256:', 'MD5:'),
      ` ${valid}`,
      `${valid}\n`,
      'SHA256:' + 'a'.repeat(42) + '-',
      'SHA256:' + 'a'.repeat(42) + '_',
    ]) {
      expect(FINGERPRINT.test(bad)).toBe(false);
    }
  });

  extended('matches ssh-keygen -l -E sha256 bit-for-bit across freshly generated ed25519, ecdsa, and rsa keys', () => {
    const dir = tempDir('sshkey-parity-');
    const specs: ReadonlyArray<{ name: string; args: string[]; expectedType: string }> = [
      { name: 'ed25519', args: ['-t', 'ed25519'], expectedType: 'ssh-ed25519' },
      { name: 'ecdsa256', args: ['-t', 'ecdsa', '-b', '256'], expectedType: 'ecdsa-sha2-nistp256' },
      { name: 'ecdsa384', args: ['-t', 'ecdsa', '-b', '384'], expectedType: 'ecdsa-sha2-nistp384' },
      { name: 'ecdsa521', args: ['-t', 'ecdsa', '-b', '521'], expectedType: 'ecdsa-sha2-nistp521' },
      { name: 'rsa2048', args: ['-t', 'rsa', '-b', '2048'], expectedType: 'ssh-rsa' },
      { name: 'rsa3072', args: ['-t', 'rsa', '-b', '3072'], expectedType: 'ssh-rsa' },
    ];

    for (const spec of specs) {
      const keyPath = join(dir, spec.name);
      try {
        execFileSync('ssh-keygen', ['-q', ...spec.args, '-N', '', '-C', `parity@${spec.name}`, '-f', keyPath], { stdio: 'pipe' });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return; // ssh-keygen absent on host
        throw e;
      }

      const pubPath = `${keyPath}.pub`;
      const pubLine = readFileSync(pubPath, 'utf8');
      const parts = pubLine.trim().split(/\s+/);
      expect(parts[0]).toBe(spec.expectedType);

      const cliOut = execFileSync('ssh-keygen', ['-l', '-E', 'sha256', '-f', pubPath], { encoding: 'utf8' });
      const cliFp = cliOut.trim().split(/\s+/)[1];
      expect(cliFp).toBeDefined();
      expect(FINGERPRINT.test(cliFp!)).toBe(true);
      expect(fingerprintOf(pubLine)).toBe(cliFp);
      expect(blobFingerprint(parts[1]!)).toBe(cliFp);
    }
  });
});
