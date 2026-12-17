import { afterEach, describe, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hooks as userfileHooks } from '#shared/host/userfile.ts';
import { ArtifactStore, DEFAULT_RETENTION_MS, sha256Hex, sha512Sri, verifyArtifactDigest } from './store.ts';
import { signManifestBytes, type DepsManifestV1 } from './manifest.ts';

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

    // A malformed expectation does not establish disk corruption.
    expect(await store.get('ai-runtime', 'rt.tar.gz', { sha256: 'bad' })).toBeNull();
    expect(existsSync(path)).toBe(true);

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
    const stale = await store.pruneUnused(DEFAULT_RETENTION_MS, new Set(), now, () => false);
    expect(stale.removed).toEqual([]);
    const pruned = await store.pruneUnused(DEFAULT_RETENTION_MS, new Set(['claude-agent-sdk/old-pinned.tgz']), now);

    expect(pruned.removed).toEqual(['claude-agent-sdk/old-unused.tgz']);
    expect(pruned.kept.sort()).toEqual(['claude-agent-sdk/old-pinned.tgz', 'code-server/recently-used.tar.gz']);
    expect(await store.has('claude-agent-sdk', 'old-unused.tgz')).toBe(false);
    expect(await store.has('claude-agent-sdk', 'old-pinned.tgz')).toBe(true);
    expect(await store.has('code-server', 'recently-used.tar.gz')).toBe(true);
  });

  test('persists manifest-cache.json with 0600 permissions and enforces monotonic lastSeq', () => {
    const root = tempRoot();
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const pubkey = { id: 'test', pem: publicKey.export({ type: 'spki', format: 'pem' }).toString() };
    const options = { rootDir: root, pubkeys: [pubkey] };
    const store = new ArtifactStore(options);
    expect(store.readManifestCache()).toEqual({ version: 1, lastSeq: 0 });

    const manifest: DepsManifestV1 = {
      version: 1,
      seq: 5,
      channel: 'stable',
      publishedAt: '2026-12-01T00:00:00Z',
      artifacts: {},
    };
    const raw = Buffer.from(JSON.stringify(manifest, null, 3));
    const signature = signManifestBytes(raw, pem);
    store.acceptManifest(raw, signature);
    if (process.platform !== 'win32') {
      expect(statSync(store.manifestCachePath).mode & 0o777).toBe(0o600);
    }

    const loaded = new ArtifactStore(options).readManifestCache();
    expect(loaded.lastSeq).toBe(5);
    expect(loaded.channel).toBe('stable');
    expect(loaded.manifest?.seq).toBe(5);

    const retired = new ArtifactStore({ ...options, pubkeys: [{ ...pubkey, retired: true }] });
    expect(retired.readManifestCache()).toEqual(expect.objectContaining({ issue: 'unverified', lastSeq: 5 }));
    expect(retired.readManifestCache().manifest).toBeUndefined();
    const older = Buffer.from(JSON.stringify({ ...manifest, seq: 4 }));
    const attempt = () => store.acceptManifest(older, signManifestBytes(older, pem));
    expect(attempt).toThrow(/older than last verified/);
    const disk = JSON.parse(readFileSync(store.manifestCachePath, 'utf8'));
    for (const broken of [
      '{',
      JSON.stringify({ ...disk, version: 2 }),
      JSON.stringify({ ...disk, lastSeq: 4 }),
      JSON.stringify({ ...disk, signature: signManifestBytes(older, pem) }),
    ]) {
      writeFileSync(store.manifestCachePath, broken);
      const restart = new ArtifactStore(options);
      expect(restart.readManifestCache().issue).toBe('invalid');
      expect(() => restart.acceptManifest(raw, signature)).toThrow();
      expect(readFileSync(store.manifestCachePath, 'utf8')).toBe(broken);
    }
    writeFileSync(store.manifestCachePath, JSON.stringify({ version: 1, lastSeq: 5, manifest }));
    expect(store.readManifestCache()).toEqual({ version: 1, lastSeq: 5, issue: 'unverified' });
    expect(attempt).toThrow(/older than last verified/);
    store.acceptManifest(raw, signature);
    expect(new ArtifactStore(options).readManifestCache().manifest).toEqual(manifest);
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
    const real = new ArtifactStore({ rootDir: target });
    const original = Buffer.from('keep');
    await real.put('claude-agent-sdk', 'sdk.tgz', original, { sha256: sha256Hex(original) });
    expect(await store.get('claude-agent-sdk', 'sdk.tgz', { sha256: sha256Hex(Buffer.from('bad')) })).toBeNull();
    expect(await store.remove('claude-agent-sdk', 'sdk.tgz')).toBe(false);
    expect((await store.pruneUnused(0, new Set(), Date.now() + 10000)).removed).toEqual([]);
    expect(await real.has('claude-agent-sdk', 'sdk.tgz')).toBe(true);
    const bytes = Buffer.from('payload');
    await expect(store.put('claude-agent-sdk', 'sdk.tgz', bytes, { sha256: sha256Hex(bytes) })).rejects.toMatchObject({
      code: 'io',
      status: 500,
      message: 'artifact directory is unsafe',
    });
  });

  test('acceptManifest refuses overwriting a concurrent higher lastSeq during staging (anti-downgrade)', () => {
    const root = tempRoot();
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const pubkey = { id: 'test', pem: publicKey.export({ type: 'spki', format: 'pem' }).toString() };
    const options = { rootDir: root, pubkeys: [pubkey] };
    const storeA = new ArtifactStore(options);
    const storeB = new ArtifactStore(options);

    const makeManifest = (seq: number) => {
      const m: DepsManifestV1 = { version: 1, seq, channel: 'stable', publishedAt: '2026-12-01T00:00:00Z', artifacts: {} };
      const raw = Buffer.from(JSON.stringify(m));
      return { raw, sig: signManifestBytes(raw, pem) };
    };

    const m5 = makeManifest(5);
    storeA.acceptManifest(m5.raw, m5.sig);

    const m6 = makeManifest(6);
    const m10 = makeManifest(10);
    const origSync = userfileHooks.syncFile;
    let injected = false;
    try {
      userfileHooks.syncFile = (fd, p) => {
        origSync(fd, p);
        if (!injected) {
          injected = true;
          // Another process commits seq 10 while storeA is staging seq 6.
          storeB.acceptManifest(m10.raw, m10.sig);
        }
      };
      expect(() => storeA.acceptManifest(m6.raw, m6.sig)).toThrow(expect.objectContaining({ code: 'manifest_cache_changed', status: 409 }));
    } finally {
      userfileHooks.syncFile = origSync;
    }

    // seq 10 remains intact on disk (no downgrade to seq 6).
    expect(new ArtifactStore(options).readManifestCache().lastSeq).toBe(10);

    if (process.platform !== 'win32') {
      chmodSync(storeA.manifestCachePath, 0o644);
      expect(new ArtifactStore(options).readManifestCache().lastSeq).toBe(10);
      expect(statSync(storeA.manifestCachePath).mode & 0o777).toBe(0o600);
    }
  });
});
