import { createHash, generateKeyPairSync } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import {
  MAX_MANIFEST_BYTES,
  PINNED_MANIFEST_PUBKEYS,
  canonicalManifestBytes,
  isSafeFilename,
  isValidSemver,
  isValidSha256,
  isValidSha512Sri,
  signManifestBytes,
  verifySignedManifest,
  type DepsManifestV1,
  type ManifestPublicKey,
} from './manifest.ts';

function makeKeypair(id = 'test-key-1'): { pubkey: ManifestPublicKey; privatePem: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    pubkey: { id, pem: publicKey.export({ type: 'spki', format: 'pem' }).toString() },
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

const VALID_SHA256 = createHash('sha256').update('sample-entry').digest('hex');
const VALID_SRI = `sha512-${createHash('sha512').update('sample-tarball').digest('base64')}`;

function sampleManifest(overrides: Partial<DepsManifestV1> = {}): DepsManifestV1 {
  return {
    version: 1,
    seq: 10,
    channel: 'stable',
    publishedAt: '2026-12-01T00:00:00Z',
    expiresAt: '2027-01-01T00:00:00Z',
    artifacts: {
      'claude-agent-sdk': {
        version: '0.3.330',
        file: 'claude-agent-sdk-0.3.330.tgz',
        integrity: VALID_SRI,
        entry: 'sdk.mjs',
        entrySha256: VALID_SHA256,
        files: ['package.json', 'sdk.mjs', 'LICENSE.md', 'README.md'],
      },
      'subscription-gates': {
        claude: { minVersion: '2.1.0', verified: true },
        codex: { minVersion: '0.172.0', verified: true },
      },
      'code-server': {
        version: '4.145.0',
        sha256: {
          'code-server-4.145.0-linux-amd64.tar.gz': VALID_SHA256,
        },
      },
      'ai-runtime': {
        version: '0.2.0',
        artifacts: {
          'darwin-arm64': {
            name: 'runtime-darwin-arm64.tar.gz',
            sha256: VALID_SHA256,
            sizeBytes: 12_345_678,
          },
        },
      },
      'js-runtime': {
        version: '1.5.0',
        artifacts: {
          'darwin-arm64': {
            name: 'bun-darwin-aarch64.zip',
            sha256: VALID_SHA256,
            sizeBytes: 40_000_000,
          },
        },
      },
      'model-catalog': {
        version: '2026-12',
        sha256: VALID_SHA256,
      },
    },
    ...overrides,
  };
}

describe('Ed25519 signed dependency manifest verification', () => {
  test('compiled-in release public keys are valid Ed25519 SPKI keys', () => {
    expect(PINNED_MANIFEST_PUBKEYS.length).toBeGreaterThanOrEqual(1);
    for (const k of PINNED_MANIFEST_PUBKEYS) {
      expect(k.id.length).toBeGreaterThan(0);
      expect(k.pem).toContain('BEGIN PUBLIC KEY');
    }
  });

  test('verifies a validly signed manifest and supports key rotation', () => {
    const k1 = makeKeypair('key-1');
    const k2 = makeKeypair('key-2');
    const manifest = sampleManifest();
    const raw = canonicalManifestBytes(manifest);
    const sig = signManifestBytes(raw, k2.privatePem);

    const res = verifySignedManifest(raw, sig, [k1.pubkey, k2.pubkey], {
      lastSeq: 9,
      now: Date.parse('2026-12-05T00:00:00Z'),
      expectedChannel: 'stable',
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.keyId).toBe('key-2');
    expect(res.manifest.seq).toBe(10);
    expect(res.manifest.artifacts['claude-agent-sdk']?.version).toBe('0.3.330');
    expect(isValidSha256(res.rawSha256)).toBe(true);
  });

  test('accepts re-verifying the same seq (seq === lastSeq) without downgrade error', () => {
    const k = makeKeypair();
    const raw = canonicalManifestBytes(sampleManifest({ seq: 10 }));
    const sig = signManifestBytes(raw, k.privatePem);
    const res = verifySignedManifest(raw, sig, [k.pubkey], {
      lastSeq: 10,
      now: Date.parse('2026-12-05T00:00:00Z'),
    });
    expect(res.ok).toBe(true);
  });

  test('rejects tampered manifest JSON bytes', () => {
    const k = makeKeypair();
    const raw = canonicalManifestBytes(sampleManifest());
    const sig = signManifestBytes(raw, k.privatePem);
    const tampered = raw.toString('utf8').replace('0.3.330', '0.3.331');

    const res = verifySignedManifest(tampered, sig, [k.pubkey], {
      now: Date.parse('2026-12-05T00:00:00Z'),
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe('manifest_untrusted');
  });

  test('rejects manifests signed with an unknown or retired key', () => {
    const trusted = makeKeypair('trusted');
    const attacker = makeKeypair('attacker');
    const raw = canonicalManifestBytes(sampleManifest());

    // Unknown key
    const badSig = signManifestBytes(raw, attacker.privatePem);
    const r1 = verifySignedManifest(raw, badSig, [trusted.pubkey], {
      now: Date.parse('2026-12-05T00:00:00Z'),
    });
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.code).toBe('manifest_untrusted');

    // Retired key
    const retiredSig = signManifestBytes(raw, trusted.privatePem);
    const r2 = verifySignedManifest(raw, retiredSig, [{ ...trusted.pubkey, retired: true }], {
      now: Date.parse('2026-12-05T00:00:00Z'),
    });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.code).toBe('manifest_untrusted');
  });

  test('rejects malformed base64 or wrong-length signatures', () => {
    const k = makeKeypair();
    const raw = canonicalManifestBytes(sampleManifest());
    for (const sig of ['', 'not-base64!!!', Buffer.alloc(32).toString('base64'), Buffer.alloc(65).toString('base64')]) {
      const res = verifySignedManifest(raw, sig, [k.pubkey]);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe('manifest_bad_signature');
    }
  });

  test('rejects anti-downgrade violation when seq < lastSeq', () => {
    const k = makeKeypair();
    const raw = canonicalManifestBytes(sampleManifest({ seq: 9 }));
    const sig = signManifestBytes(raw, k.privatePem);
    const res = verifySignedManifest(raw, sig, [k.pubkey], {
      lastSeq: 10,
      now: Date.parse('2026-12-05T00:00:00Z'),
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('manifest_downgrade');
  });

  test('rejects expired manifests', () => {
    const k = makeKeypair();
    const raw = canonicalManifestBytes(sampleManifest({ expiresAt: '2026-12-01T12:00:00Z' }));
    const sig = signManifestBytes(raw, k.privatePem);
    const res = verifySignedManifest(raw, sig, [k.pubkey], {
      now: Date.parse('2026-12-02T00:00:00Z'),
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('manifest_expired');
  });

  test('rejects channel mismatch when expectedChannel is specified', () => {
    const k = makeKeypair();
    const raw = canonicalManifestBytes(sampleManifest({ channel: 'beta' }));
    const sig = signManifestBytes(raw, k.privatePem);
    const res = verifySignedManifest(raw, sig, [k.pubkey], {
      now: Date.parse('2026-12-05T00:00:00Z'),
      expectedChannel: 'stable',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('manifest_channel_mismatch');
  });

  test('rejects oversized manifests before signature or JSON parsing', () => {
    const k = makeKeypair();
    const oversized = Buffer.alloc(MAX_MANIFEST_BYTES + 1, 0x20);
    const sig = signManifestBytes(oversized, k.privatePem);
    const res = verifySignedManifest(oversized, sig, [k.pubkey]);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('manifest_too_large');
  });

  test('strict schema rejects bad digests and path traversal in filenames even when signed', () => {
    const k = makeKeypair();
    const badCases: unknown[] = [
      // Bad integrity algorithm
      {
        ...sampleManifest(),
        artifacts: {
          'claude-agent-sdk': {
            version: '0.3.330',
            file: 'claude-agent-sdk-0.3.330.tgz',
            integrity: `sha256-${Buffer.alloc(32).toString('base64')}`,
            entrySha256: VALID_SHA256,
          },
        },
      },
      // Path traversal in SDK file
      {
        ...sampleManifest(),
        artifacts: {
          'claude-agent-sdk': {
            version: '0.3.330',
            file: '../evil.tgz',
            integrity: VALID_SRI,
            entrySha256: VALID_SHA256,
          },
        },
      },
      // Path traversal in code-server sha256 map key
      {
        ...sampleManifest(),
        artifacts: {
          'code-server': {
            version: '4.145.0',
            sha256: { '../../etc/passwd': VALID_SHA256 },
          },
        },
      },
      // Bad sha256 format (uppercase / wrong length)
      {
        ...sampleManifest(),
        artifacts: {
          'model-catalog': { version: '2026-12', sha256: 'ABCDEF' },
        },
      },
      // Path traversal in ai-runtime artifact name
      {
        ...sampleManifest(),
        artifacts: {
          'ai-runtime': {
            version: '0.2.0',
            artifacts: {
              'linux-amd64': { name: 'sub/evil.tar.gz', sha256: VALID_SHA256, sizeBytes: 1024 },
            },
          },
        },
      },
      // Path traversal in js-runtime artifact name
      {
        ...sampleManifest(),
        artifacts: {
          'js-runtime': {
            version: '1.5.0',
            artifacts: {
              'linux-amd64-musl': { name: '../evil.zip', sha256: VALID_SHA256, sizeBytes: 1024 },
            },
          },
        },
      },
    ];

    for (const payload of badCases) {
      const raw = Buffer.from(JSON.stringify(payload), 'utf8');
      const sig = signManifestBytes(raw, k.privatePem);
      const res = verifySignedManifest(raw, sig, [k.pubkey], {
        now: Date.parse('2026-12-05T00:00:00Z'),
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe('manifest_invalid_schema');
    }
  });

  test('validator helpers enforce strict formats', () => {
    expect(isValidSha256(VALID_SHA256)).toBe(true);
    expect(isValidSha256(VALID_SHA256.toUpperCase())).toBe(false);
    expect(isValidSha512Sri(VALID_SRI)).toBe(true);
    expect(isValidSha512Sri('sha512-notvalid')).toBe(false);
    expect(isSafeFilename('claude-agent-sdk-0.3.322.tgz')).toBe(true);
    expect(isSafeFilename('../escape.tgz')).toBe(false);
    expect(isSafeFilename('.hidden')).toBe(false);
    expect(isSafeFilename('dir/file.tgz')).toBe(false);
    expect(isValidSemver('0.3.322')).toBe(true);
    expect(isValidSemver('1.2.3-beta.1')).toBe(true);
    expect(isValidSemver('../1.0.0')).toBe(false);
  });
});
