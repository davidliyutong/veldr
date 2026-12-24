import { createHash, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { ZipFile } from 'yazl';
import { tempDir } from '#shared/testdata/tempdir.ts';
import {
  ArtifactStore,
  DEFAULT_RETENTION_MS,
  DEPENDENCY_DESCRIPTOR_MAP,
  JS_RUNTIME,
  JS_RUNTIME_DEFAULT_VERSION,
  JS_RUNTIME_PLATFORMS,
  detectHostJsRuntimePlatform,
  isQualifiedRuntimeVersion,
  jsRuntimeBin,
  jsRuntimeDefaultArchiveName,
  jsRuntimeDir,
  jsRuntimePlatformFromMachine,
  jsRuntimeUrlOf,
  parseRuntimeVersionOutput,
  type DepsManifestV1,
} from './index.ts';
import { jsRuntimeDescriptor } from './descriptors.ts';
import { sortRuntimeVersionsDesc } from './pins/js-runtime.ts';
import { sha256Hex } from './store.ts';
import { canonicalManifestBytes, isSafeFilename, isValidSha256, signManifestBytes, verifySignedManifest } from './manifest.ts';
import { unpackZipSafe } from './downloader.ts';

function buildZip(entries: ReadonlyArray<{ name: string; content: string | Buffer; mode?: number; symlink?: boolean }>): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const zf = new ZipFile();
    const chunks: Buffer[] = [];
    zf.outputStream.on('data', (c: Buffer) => chunks.push(c));
    zf.outputStream.on('error', reject);
    zf.outputStream.on('end', () => resolve(Buffer.concat(chunks)));
    for (const e of entries) {
      const buf = typeof e.content === 'string' ? Buffer.from(e.content, 'utf8') : e.content;
      const mode = e.symlink ? 0o120777 : (e.mode ?? 0o100755);
      zf.addBuffer(buf, e.name, { mode });
    }
    zf.end();
  });
}

describe('managed js-runtime pin and helpers', () => {
  test('pins all 6 POSIX machine targets with valid SHA-256 digests, sizes, and official URLs', () => {
    expect(JS_RUNTIME.version).toBe(JS_RUNTIME_DEFAULT_VERSION);
    expect(Object.keys(JS_RUNTIME.artifacts).sort()).toEqual([...JS_RUNTIME_PLATFORMS].sort());
    for (const plat of JS_RUNTIME_PLATFORMS) {
      const art = JS_RUNTIME.artifacts[plat];
      expect(art).toBeDefined();
      expect(isSafeFilename(art!.name)).toBe(true);
      expect(art!.name.endsWith('.zip')).toBe(true);
      expect(isValidSha256(art!.sha256)).toBe(true);
      expect(art!.sizeBytes).toBeGreaterThan(10 << 20);
      expect(jsRuntimeDefaultArchiveName(plat)).toBe(art!.name);
      const url = jsRuntimeUrlOf(art!, JS_RUNTIME);
      expect(url).toBe(`https://github.com/oven-sh/bun/releases/download/bun-v${JS_RUNTIME.version}/${art!.name}`);
    }
  });

  test('detects host and machine POSIX platforms including musl Linux', () => {
    expect(detectHostJsRuntimePlatform({ platform: 'darwin', arch: 'arm64' })).toBe('darwin-arm64');
    expect(detectHostJsRuntimePlatform({ platform: 'darwin', arch: 'x64' })).toBe('darwin-amd64');
    expect(detectHostJsRuntimePlatform({ platform: 'linux', arch: 'x64', musl: false })).toBe('linux-amd64');
    expect(detectHostJsRuntimePlatform({ platform: 'linux', arch: 'arm64', musl: false })).toBe('linux-arm64');
    expect(detectHostJsRuntimePlatform({ platform: 'linux', arch: 'x64', musl: true })).toBe('linux-amd64-musl');
    expect(detectHostJsRuntimePlatform({ platform: 'linux', arch: 'arm64', musl: true })).toBe('linux-arm64-musl');
    expect(detectHostJsRuntimePlatform({ platform: 'win32', arch: 'x64' })).toBeNull();

    expect(jsRuntimePlatformFromMachine('darwin/arm64')).toBe('darwin-arm64');
    expect(jsRuntimePlatformFromMachine('linux/x64-musl')).toBe('linux-amd64-musl');
    expect(jsRuntimePlatformFromMachine('linux-aarch64-musl')).toBe('linux-arm64-musl');
    expect(jsRuntimePlatformFromMachine({ os: 'linux', arch: 'amd64', libc: 'musl' })).toBe('linux-amd64-musl');
    expect(jsRuntimePlatformFromMachine({ os: 'linux', arch: 'arm64', libc: 'musl' })).toBe('linux-arm64-musl');
    expect(jsRuntimePlatformFromMachine({ os: 'linux', arch: 'amd64' })).toBe('linux-amd64');
    expect(jsRuntimePlatformFromMachine({ os: 'windows', arch: 'amd64' })).toBeNull();
    expect(jsRuntimePlatformFromMachine(undefined)).toBeNull();

    expect(jsRuntimeDir('/data', '1.4.5')).toBe('/data/deps/js-runtime/1.4.5');
    expect(jsRuntimeBin('/data', '1.4.5')).toBe('/data/deps/js-runtime/1.4.5/bun');
  });

  test('parses and enforces minimum runtime version floors (node >= 22.13.0, bun >= 1.4.0)', () => {
    expect(parseRuntimeVersionOutput('node', 'v22.13.0\n')).toBe('22.13.0');
    expect(parseRuntimeVersionOutput('node', 'v24.11.3')).toBe('24.11.3');
    expect(parseRuntimeVersionOutput('node', 'Welcome to bash\nv22.13.0')).toBeNull();
    expect(parseRuntimeVersionOutput('bun', '1.4.0\n')).toBe('1.4.0');
    expect(parseRuntimeVersionOutput('bun', '1.4.5\n')).toBe('1.4.5');
    expect(parseRuntimeVersionOutput('bun', 'v1.4.5')).toBeNull();

    expect(isQualifiedRuntimeVersion('node', '22.13.0')).toBe(true);
    expect(isQualifiedRuntimeVersion('node', '26.14.0')).toBe(true);
    expect(isQualifiedRuntimeVersion('node', '22.12.0')).toBe(false);
    expect(isQualifiedRuntimeVersion('node', '22.0.0')).toBe(false);
    expect(isQualifiedRuntimeVersion('node', '21.9.0')).toBe(false);
    expect(isQualifiedRuntimeVersion('node', '20.18.1')).toBe(false);
    expect(isQualifiedRuntimeVersion('bun', '1.4.0')).toBe(true);
    expect(isQualifiedRuntimeVersion('bun', '1.4.5')).toBe(true);
    expect(isQualifiedRuntimeVersion('bun', '1.3.9')).toBe(false);
    expect(isQualifiedRuntimeVersion('bun', '1.2.0')).toBe(false);
    expect(isQualifiedRuntimeVersion('bun', '1.1.45')).toBe(false);
    expect(isQualifiedRuntimeVersion('bun', 'not-semver')).toBe(false);

    expect(sortRuntimeVersionsDesc(['v20.10.0', 'v24.1.0', 'v22.14.0', '22.9.0', 'custom'])).toEqual([
      'v24.1.0',
      'v22.14.0',
      '22.9.0',
      'v20.10.0',
      'custom',
    ]);
  });
});

describe('jsRuntimeDescriptor lifecycle (manifest, override, rollback, doctor, retention)', () => {
  const sampleSha = createHash('sha256').update('bun-v1.5.0-archive').digest('hex');
  const meta = { pinnedAt: '2026-12-10T00:00:00Z', pinnedBy: 'admin' };

  test('resolves compiled -> signed manifest -> manual override and rolls back cleanly', () => {
    const desc = DEPENDENCY_DESCRIPTOR_MAP['js-runtime'];
    expect(desc).toBe(jsRuntimeDescriptor);

    // 1. Compiled default
    const compiled = desc.resolve({});
    expect(compiled.source).toBe('compiled');
    expect(compiled.pin.version).toBe(JS_RUNTIME.version);
    expect(desc.keepArtifacts?.(compiled.pin)).toContain(`js-runtime/${JS_RUNTIME.artifacts['darwin-arm64']!.name}`);

    // 2. Signed manifest override
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const pubkey = { id: 'k1', pem: publicKey.export({ type: 'spki', format: 'pem' }).toString() };
    const manifest: DepsManifestV1 = {
      version: 1,
      seq: 7,
      channel: 'stable',
      publishedAt: '2026-12-01T00:00:00Z',
      expiresAt: '2027-01-01T00:00:00Z',
      artifacts: {
        'js-runtime': {
          version: '1.5.0',
          artifacts: {
            'linux-amd64-musl': { name: 'bun-linux-x64-musl-baseline.zip', sha256: sampleSha, sizeBytes: 49_000_000 },
          },
        },
      },
    };
    const raw = canonicalManifestBytes(manifest);
    const sig = signManifestBytes(raw, privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
    const verified = verifySignedManifest(raw, sig, [pubkey], { now: Date.parse('2026-12-05T00:00:00Z') });
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;

    const fromManifest = desc.resolve({ manifest: verified.manifest });
    expect(fromManifest.source).toBe('manifest');
    expect(fromManifest.pin.version).toBe('1.5.0');
    expect(fromManifest.pin.artifacts['linux-amd64-musl']?.sha256).toBe(sampleSha);
    expect(desc.doctor({ manifest: verified.manifest, manifestActive: true, machineSdks: [] })).toMatchObject({
      id: 'js-runtime',
      source: 'manifest',
      effectiveVersion: '1.5.0',
      status: 'ok',
    });
    expect(desc.doctor({ manifest: verified.manifest, manifestActive: false, machineSdks: [] })).toMatchObject({
      id: 'js-runtime',
      source: 'compiled',
      manifestVersion: '1.5.0',
      status: 'update_available',
    });

    // 3. Manual override with per-platform artifacts
    const override = desc.validateCompat(
      {
        version: '1.6.0',
        artifacts: {
          'darwin-arm64': { name: 'bun-darwin-aarch64.zip', sha256: sampleSha, sizeBytes: 40_000_000 },
        },
      },
      meta,
    );
    const fromOverride = desc.resolve({ manifest: verified.manifest, override });
    expect(fromOverride.source).toBe('override');
    expect(fromOverride.pin.version).toBe('1.6.0');
    expect(fromOverride.pin.artifacts['darwin-arm64']?.sha256).toBe(sampleSha);
    expect(desc.doctor({ manifest: verified.manifest, manifestActive: true, override, machineSdks: [] })).toMatchObject({
      id: 'js-runtime',
      source: 'override',
      effectiveVersion: '1.6.0',
      status: 'overridden',
    });

    // 4. Never pairs a new version with old compiled digests when checksums are omitted
    const versionOnly = desc.validateCompat({ version: '1.9.0' }, meta);
    const unresolved = desc.resolve({ override: versionOnly });
    expect(unresolved.pin.version).toBe('1.9.0');
    expect(Object.keys(unresolved.pin.artifacts)).toEqual([]);

    // 5. Same version override without custom checksums retains compiled digests
    const sameVer = desc.validateCompat({ version: JS_RUNTIME.version }, meta);
    expect(desc.resolve({ override: sameVer }).pin.artifacts).toEqual(JS_RUNTIME.artifacts);

    // 6. Rollback restores compiled pin
    expect(desc.resolve({ override: undefined }).source).toBe('compiled');
  });

  test('validateCompat rejects malformed version, sha256, or unsafe artifact filename', () => {
    expect(() => jsRuntimeDescriptor.validateCompat({ version: 'not-semver' }, meta)).toThrow();
    expect(() => jsRuntimeDescriptor.validateCompat({ version: '1.5.0', sha256: 'bad' }, meta)).toThrow();
    expect(() =>
      jsRuntimeDescriptor.validateCompat(
        { version: '1.5.0', artifacts: { 'linux-amd64': { name: '../evil.zip', sha256: sampleSha, sizeBytes: 1024 } } },
        meta,
      ),
    ).toThrow();
  });

  test('ArtifactStore verifies SHA-256 and prunes unused js-runtime archives after 14 days', async () => {
    let now = Date.parse('2026-12-01T00:00:00Z');
    const root = tempDir('jsrt-store-');
    const store = new ArtifactStore({ rootDir: root, now: () => now });
    const oldBytes = Buffer.from('old-bun-archive');
    const curBytes = Buffer.from('current-bun-archive');
    const keepFile = JS_RUNTIME.artifacts['darwin-arm64']!.name;

    await store.put('js-runtime', 'bun-old.zip', oldBytes, { sha256: sha256Hex(oldBytes) });
    await store.put('js-runtime', keepFile, curBytes, { sha256: sha256Hex(curBytes) });
    await expect(store.put('js-runtime', 'tampered.zip', curBytes, { sha256: '0'.repeat(64) })).rejects.toThrow(/digest refused/);

    now += DEFAULT_RETENTION_MS + 60_000;
    const keep = new Set(jsRuntimeDescriptor.keepArtifacts!(JS_RUNTIME));
    const pruned = await store.pruneUnused(DEFAULT_RETENTION_MS, keep, now);
    expect(pruned.removed).toEqual(['js-runtime/bun-old.zip']);
    expect(await store.has('js-runtime', keepFile)).toBe(true);
    expect(await store.has('js-runtime', 'bun-old.zip')).toBe(false);
  });
});

describe('unpackZipSafe security guards', () => {
  test('extracts regular files with strip=1 and keep filter', async () => {
    const dir = tempDir('zip-ok-');
    const zipPath = join(dir, 'ok.zip');
    const dest = join(dir, 'out');
    mkdirSync(dest);
    const bytes = await buildZip([
      { name: 'bun-darwin-aarch64/bun', content: '#!/bin/sh\necho 1.4.5\n', mode: 0o100755 },
      { name: 'bun-darwin-aarch64/README.md', content: 'ignored', mode: 0o100644 },
    ]);
    writeFileSync(zipPath, bytes);
    await unpackZipSafe(zipPath, dest, 1024 * 1024, { strip: 1, keep: (rel) => rel === 'bun' });
    expect(readFileSync(join(dest, 'bun'), 'utf8')).toContain('1.4.5');
    expect(existsSync(join(dest, 'README.md'))).toBe(false);
    if (process.platform !== 'win32') {
      expect(statSync(join(dest, 'bun')).mode & 0o700).toBe(0o700);
    }
  });

  test('refuses symbolic links, path traversal, and zip bombs exceeding maxUnpacked', async () => {
    const dir = tempDir('zip-bad-');

    const symZip = join(dir, 'sym.zip');
    writeFileSync(symZip, await buildZip([{ name: 'pkg/bun', content: '/etc/passwd', symlink: true }]));
    const symDest = join(dir, 'sym-out');
    mkdirSync(symDest);
    await expect(unpackZipSafe(symZip, symDest, 1024 * 1024)).rejects.toThrow(/symbolic link/);

    const bombZip = join(dir, 'bomb.zip');
    writeFileSync(bombZip, await buildZip([{ name: 'pkg/bun', content: Buffer.alloc(4096, 0x41) }]));
    const bombDest = join(dir, 'bomb-out');
    mkdirSync(bombDest);
    await expect(unpackZipSafe(bombZip, bombDest, 1024)).rejects.toThrow(/more than 1024 bytes/);

    // Entry-count cap blocks zero-byte entry floods.
    const floodZip = join(dir, 'flood.zip');
    const floodEntries = Array.from({ length: 12 }, (_, i) => ({ name: `pkg/f${i}`, content: '' }));
    writeFileSync(floodZip, await buildZip(floodEntries));
    const floodDest = join(dir, 'flood-out');
    mkdirSync(floodDest);
    await expect(unpackZipSafe(floodZip, floodDest, 1024 * 1024, { maxEntries: 5 })).rejects.toThrow(/more than 5 entries/);

    // `./` prefix normalization bypass with Windows drive letter after strip=1 is refused.
    const driveZip = join(dir, 'drive.zip');
    writeFileSync(driveZip, await buildZip([{ name: './pkg/C:/evil', content: 'x' }]));
    const driveDest = join(dir, 'drive-out');
    mkdirSync(driveDest);
    await expect(unpackZipSafe(driveZip, driveDest, 1024 * 1024, { strip: 1 })).rejects.toThrow(/invalid path segment|absolute path/);

    // CRC-32 mismatch is rejected (corrupt a stored payload byte without touching CRC headers).
    const storedZip = join(dir, 'crc.zip');
    const rawCrcZip = await new Promise<Buffer>((resolve, reject) => {
      const zf = new ZipFile();
      const chunks: Buffer[] = [];
      zf.outputStream.on('data', (c: Buffer) => chunks.push(c));
      zf.outputStream.on('error', reject);
      zf.outputStream.on('end', () => resolve(Buffer.concat(chunks)));
      zf.addBuffer(Buffer.from('hello-crc-payload'), 'pkg/bun', { compress: false, mode: 0o100755 });
      zf.end();
    });
    const idx = rawCrcZip.indexOf(Buffer.from('hello-crc-payload'));
    expect(idx).toBeGreaterThan(0);
    const corrupted = Buffer.from(rawCrcZip);
    corrupted[idx]! ^= 0x01;
    writeFileSync(storedZip, corrupted);
    const crcDest = join(dir, 'crc-out');
    mkdirSync(crcDest);
    await expect(unpackZipSafe(storedZip, crcDest, 1024 * 1024)).rejects.toThrow(/crc32 mismatch/);
    expect(existsSync(join(crcDest, 'bun'))).toBe(false);
  });
});
