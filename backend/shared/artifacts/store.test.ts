import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ArtifactStore, DEFAULT_RETENTION_MS, sha256Hex, sha512Sri, verifyArtifactDigest } from './store.ts';
import type { DepsManifestV1 } from './manifest.ts';

const dirs: string[] = [];
function tempRoot(): string {
  const d = mkdtempSync(join(tmpdir(), 'artifacts-test-'));
  dirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('ArtifactStore', () => {
  test('verifies SHA-256 and SHA-512 SRI digests before atomic 0600 activation', async () => {
    const root = tempRoot();
    const store = new ArtifactStore({ rootDir: root });
    const bytes = Buffer.from('verified-tarball-payload', 'utf8');
    const sha256 = sha256Hex(bytes);
    const integrity = sha512Sri(bytes);

    const stored = await store.put('claude-agent-sdk', 'sdk-0.3.322.tgz', bytes, { sha256, integrity });
    expect(stored.sha256).toBe(sha256);
    expect(stored.integrity).toBe(integrity);
    expect(stored.sizeBytes).toBe(bytes.byteLength);

    if (process.platform !== 'win32') {
      expect(statSync(stored.path).mode & 0o777).toBe(0o600);
      expect(statSync(root).mode & 0o777).toBe(0o700);
      expect(statSync(join(root, 'claude-agent-sdk')).mode & 0o777).toBe(0o700);
    }

    const got = await store.get('claude-agent-sdk', 'sdk-0.3.322.tgz', { sha256, integrity });
    expect(got?.equals(bytes)).toBe(true);
  });

  test('refuses to activate an artifact whose digest does not match', async () => {
    const root = tempRoot();
    const store = new ArtifactStore({ rootDir: root });
    const bytes = Buffer.from('tampered-bytes', 'utf8');
    const wrongSha256 = sha256Hex(Buffer.from('expected-bytes', 'utf8'));

    await expect(store.put('code-server', 'cs-4.144.0.tar.gz', bytes, { sha256: wrongSha256 })).rejects.toThrow(/digest refused/);
    expect(await store.has('code-server', 'cs-4.144.0.tar.gz')).toBe(false);
  });

  test('rejects path traversal in namespace or filename', async () => {
    const store = new ArtifactStore({ rootDir: tempRoot() });
    const bytes = Buffer.from('x');
    const sha256 = sha256Hex(bytes);
    await expect(store.put('../escape', 'a.tgz', bytes, { sha256 })).rejects.toThrow(/unsafe artifact namespace/);
    await expect(store.put('claude-agent-sdk', '../escape.tgz', bytes, { sha256 })).rejects.toThrow(/unsafe artifact filename/);
  });

  test('discards corrupt cached file on get() when digest fails', async () => {
    const root = tempRoot();
    const store = new ArtifactStore({ rootDir: root });
    const good = Buffer.from('good-payload');
    const sha256 = sha256Hex(good);
    const { path } = await store.put('ai-runtime', 'rt.tar.gz', good, { sha256 });

    // Tamper on disk
    writeFileSync(path, Buffer.from('corrupt-payload'));
    const readBack = await store.get('ai-runtime', 'rt.tar.gz', { sha256 });
    expect(readBack).toBeNull();
    expect(existsSync(path)).toBe(false);
  });

  test('prunes unused artifacts older than 14 days while keeping active keepSet and touched files', async () => {
    let now = Date.parse('2026-12-01T00:00:00Z');
    const root = tempRoot();
    const store = new ArtifactStore({ rootDir: root, now: () => now });

    const a = Buffer.from('artifact-a');
    const b = Buffer.from('artifact-b');
    const c = Buffer.from('artifact-c');
    await store.put('claude-agent-sdk', 'old-unused.tgz', a, { sha256: sha256Hex(a) });
    await store.put('claude-agent-sdk', 'old-pinned.tgz', b, { sha256: sha256Hex(b) });
    await store.put('code-server', 'recently-used.tar.gz', c, { sha256: sha256Hex(c) });

    // Advance 10 days and touch recently-used.tar.gz
    now += 10 * 24 * 60 * 60 * 1000;
    expect(await store.touch('code-server', 'recently-used.tar.gz', now)).toBe(true);

    // Advance 5 more days (15 days since creation, 5 days since touch)
    now += 5 * 24 * 60 * 60 * 1000;
    const pruned = await store.pruneUnused(DEFAULT_RETENTION_MS, new Set(['claude-agent-sdk/old-pinned.tgz']), now);

    expect(pruned.removed).toEqual(['claude-agent-sdk/old-unused.tgz']);
    expect(pruned.kept.sort()).toEqual(['claude-agent-sdk/old-pinned.tgz', 'code-server/recently-used.tar.gz']);
    expect(await store.has('claude-agent-sdk', 'old-unused.tgz')).toBe(false);
    expect(await store.has('claude-agent-sdk', 'old-pinned.tgz')).toBe(true);
    expect(await store.has('code-server', 'recently-used.tar.gz')).toBe(true);
  });

  test('persists manifest-cache.json with 0600 permissions and enforces monotonic lastSeq', () => {
    const root = tempRoot();
    const store = new ArtifactStore({ rootDir: root });
    expect(store.readManifestCache()).toEqual({ version: 1, lastSeq: 0 });

    const manifest: DepsManifestV1 = {
      version: 1,
      seq: 5,
      channel: 'stable',
      publishedAt: '2026-12-01T00:00:00Z',
      artifacts: {},
    };
    store.writeManifestCache({
      version: 1,
      lastSeq: 5,
      channel: 'stable',
      checkedAt: '2026-12-01T01:00:00Z',
      keyId: 'release-2026-v1',
      manifest,
    });

    if (process.platform !== 'win32') {
      expect(statSync(store.manifestCachePath).mode & 0o777).toBe(0o600);
    }

    const loaded = store.readManifestCache();
    expect(loaded.lastSeq).toBe(5);
    expect(loaded.channel).toBe('stable');
    expect(loaded.manifest?.seq).toBe(5);

    // Anti-downgrade guard at store persistence layer
    expect(() => store.writeManifestCache({ version: 1, lastSeq: 4 })).toThrow(/anti-downgrade/);
  });

  test('verifyArtifactDigest requires at least one valid digest', () => {
    const r = verifyArtifactDigest(Buffer.from('abc'), {});
    expect(r.ok).toBe(false);
  });

  test('refuses symlinked artifact directories without leaking raw host paths', async () => {
    const parent = tempRoot();
    const target = tempRoot();
    const linkRoot = join(parent, 'link-artifacts');
    try {
      symlinkSync(target, linkRoot);
    } catch (e) {
      if (process.platform === 'win32' && (e as NodeJS.ErrnoException).code === 'EPERM') return;
      throw e;
    }
    const store = new ArtifactStore({ rootDir: linkRoot });
    const bytes = Buffer.from('payload');
    await expect(store.put('claude-agent-sdk', 'sdk.tgz', bytes, { sha256: sha256Hex(bytes) })).rejects.toMatchObject({
      code: 'io',
      status: 500,
      message: 'artifact directory is unsafe',
    });
  });
});
