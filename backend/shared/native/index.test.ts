import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { gzipSync } from 'node:zlib';
import { env as brandEnv, SLUG } from '#shared/lib/brand.ts';
import { nativeDevFile } from '#shared/lib/nativefile.ts';
import { extended } from '#shared/testdata/extended.ts';
import { tempDir } from '#shared/testdata/tempdir.ts';
import {
  detectLinuxMusl,
  EMBEDDED_DIGESTS_NAME,
  embeddedDigest,
  extractEmbeddedAddon,
  isNativeAddon,
  loadNativeAddon,
  loadNativeAddonAt,
  loadNativeAddonSync,
  NATIVE_ABI_VERSION,
  NATIVE_ADDON_EMBED_NAME,
  resetNativeAddonCache,
  resolveNativeAddon,
  resolveNativeAddonSync,
  siblingAddonCandidates,
} from './index.ts';

afterEach(() => {
  resetNativeAddonCache();
});

describe('native addon resolution and loading', () => {
  test('follows strict priority: env -> sibling -> embedded -> dev', async () => {
    const root = tempDir('native-prio-');
    const hostDir = join(root, 'host');
    const devDir = '/opt/dist-native';
    const payload = Buffer.from('fake-embedded-native-addon-bytes');
    const gz = gzipSync(payload);
    const envPath = join(root, 'from-env.node');
    const execPath = '/opt/app/bin/' + SLUG;
    const siblingPath = `/opt/app/bin/${SLUG}-native.node`;
    const devFile = nativeDevFile('native', 'darwin', 'arm64');
    const devPath = posix.join(devDir, devFile);

    const existing = new Set<string>([siblingPath, devPath]);
    const exists = (p: string) => existing.has(p);

    // 1. ENV_PREFIX + NATIVE_ADDON wins over sibling, embedded, and dev.
    const r1 = await resolveNativeAddon({
      env: { [brandEnv('NATIVE_ADDON')]: envPath },
      execPath,
      hostDir,
      devDir,
      platform: 'darwin',
      arch: 'arm64',
      standalone: false,
      embeddedGz: gz,
      exists,
    });
    expect(r1).toEqual({ path: envPath, source: 'env' });

    // 2. Sibling wins over embedded and dev when env is unset.
    const r2 = await resolveNativeAddon({
      env: {},
      execPath,
      hostDir,
      devDir,
      platform: 'darwin',
      arch: 'arm64',
      standalone: false,
      embeddedGz: gz,
      exists,
    });
    expect(r2).toEqual({ path: siblingPath, source: 'sibling' });

    // 3. Embedded extracts atomically and wins over dev when sibling is absent.
    existing.delete(siblingPath);
    const r3 = await resolveNativeAddon({
      env: {},
      execPath,
      hostDir,
      devDir,
      platform: 'darwin',
      arch: 'arm64',
      standalone: true,
      embeddedGz: gz,
      exists,
    });
    const digest = createHash('sha256').update(payload).digest('hex');
    expect(r3).toEqual({
      path: join(hostDir, `${SLUG}-native-${digest.slice(0, 16)}.node`),
      source: 'embedded',
      digest,
    });
    expect(readFileSync(r3!.path)).toEqual(payload);

    // 4. Dev fallback works when running from source and no higher tier matches.
    const r4 = await resolveNativeAddon({
      env: {},
      execPath,
      hostDir,
      devDir,
      platform: 'darwin',
      arch: 'arm64',
      standalone: false,
      embeddedGz: null,
      exists,
    });
    expect(r4).toEqual({ path: devPath, source: 'dev' });

    // 5. Standalone executables never fall back to dev dist/native.
    const r5 = await resolveNativeAddon({
      env: {},
      execPath,
      hostDir,
      devDir,
      platform: 'darwin',
      arch: 'arm64',
      standalone: true,
      embeddedGz: null,
      exists,
    });
    expect(r5).toBeNull();
  });

  test('sibling candidates cover CLI execPath and Electron macOS/Linux/Windows layouts', () => {
    expect(
      siblingAddonCandidates({
        execPath: `/Applications/App.app/Contents/MacOS/App`,
        resourcesPath: `/Applications/App.app/Contents/Resources`,
        platform: 'darwin',
      }),
    ).toEqual([`/Applications/App.app/Contents/MacOS/${SLUG}-native.node`, `/Applications/App.app/Contents/Helpers/${SLUG}-native.node`]);

    expect(
      siblingAddonCandidates({
        execPath: `/opt/app/app`,
        resourcesPath: `/opt/app/resources`,
        platform: 'linux',
      }),
    ).toEqual([`/opt/app/${SLUG}-native.node`, `/opt/app/resources/bin/${SLUG}-native.node`]);

    expect(
      siblingAddonCandidates({
        execPath: `C:\\Program Files\\App\\app.exe`,
        resourcesPath: `C:\\Program Files\\App\\resources`,
        platform: 'win32',
      }),
    ).toEqual([`C:\\Program Files\\App\\${SLUG}-native.node`, `C:\\Program Files\\App\\resources\\bin\\${SLUG}-native.node`]);
  });

  test('detectLinuxMusl distinguishes musl from glibc via /proc/self/maps', () => {
    expect(detectLinuxMusl({ platform: 'darwin', readMaps: () => '/lib/ld-musl-aarch64.so.1' })).toBe(false);
    expect(
      detectLinuxMusl({
        platform: 'linux',
        readMaps: () => '7f0000-7f1000 r-xp 00000000 00:00 0 /lib/ld-musl-aarch64.so.1\n',
      }),
    ).toBe(true);
    expect(
      detectLinuxMusl({
        platform: 'linux',
        readMaps: () => '7f0000-7f1000 r-xp 00000000 00:00 0 /lib/aarch64-linux-gnu/libc.so.6\n',
      }),
    ).toBe(false);
    expect(detectLinuxMusl({ platform: 'linux', readMaps: () => null })).toBe(false);
  });

  test('nativeDevFile maps all 8 supported platforms and rejects unsupported ones', () => {
    expect(nativeDevFile('native', 'darwin', 'arm64')).toBe('native-darwin-arm64.node');
    expect(nativeDevFile('native', 'darwin', 'x64')).toBe('native-darwin-amd64.node');
    expect(nativeDevFile('native', 'linux', 'x64', false)).toBe('native-linux-amd64.node');
    expect(nativeDevFile('native', 'linux', 'arm64', false)).toBe('native-linux-arm64.node');
    expect(nativeDevFile('native', 'linux', 'x64', true)).toBe('native-linux-amd64-musl.node');
    expect(nativeDevFile('native', 'linux', 'arm64', true)).toBe('native-linux-arm64-musl.node');
    expect(nativeDevFile('native', 'win32', 'x64')).toBe('native-windows-amd64.node');
    expect(nativeDevFile('native', 'win32', 'arm64')).toBe('native-windows-arm64.node');
    expect(nativeDevFile('native', 'win32', 'ia32')).toBe('');
    expect(nativeDevFile('native', 'freebsd', 'x64')).toBe('');
  });

  test('extractEmbeddedAddon verifies SHA-256, reuses valid files, replaces tampered files, and prunes stale temps', () => {
    const hostDir = tempDir('native-extract-');
    if (process.platform !== 'win32') chmodSync(hostDir, 0o700);
    const raw = Buffer.from('native-addon-binary-v1');
    const gz = gzipSync(raw);
    const digest = createHash('sha256').update(raw).digest('hex');

    // Place a stale temp file (> 1h old) to verify pruning.
    const staleTmp = join(hostDir, `.${SLUG}-native-deadbeef.tmp-1-old`);
    writeFileSync(staleTmp, 'stale');
    const oldTime = new Date(Date.now() - 2 * 60 * 60_000);
    utimesSync(staleTmp, oldTime, oldTime);

    const first = extractEmbeddedAddon(gz, hostDir);
    expect(first.extracted).toBe(true);
    expect(first.digest).toBe(digest);
    expect(first.path).toBe(join(hostDir, `${SLUG}-native-${digest.slice(0, 16)}.node`));
    expect(readFileSync(first.path)).toEqual(raw);
    expect(existsSync(staleTmp)).toBe(false);
    if (process.platform !== 'win32') {
      expect(statSync(first.path).mode & 0o777).toBe(0o700);
    }

    // Second call reuses the verified file without re-extracting.
    const second = extractEmbeddedAddon(gz, hostDir);
    expect(second.extracted).toBe(false);
    expect(second.path).toBe(first.path);

    // Tampered file is replaced atomically.
    writeFileSync(first.path, 'corrupted');
    const third = extractEmbeddedAddon(gz, hostDir);
    expect(third.extracted).toBe(true);
    expect(readFileSync(third.path)).toEqual(raw);

    // Symlink at destination is never trusted (re-extracted over symlink via atomic rename).
    if (process.platform !== 'win32') {
      const decoy = join(hostDir, 'decoy.node');
      writeFileSync(decoy, raw);
      const linkDir = tempDir('native-symlink-');
      chmodSync(linkDir, 0o700);
      const dest = join(linkDir, `${SLUG}-native-${digest.slice(0, 16)}.node`);
      symlinkSync(decoy, dest);
      const fourth = extractEmbeddedAddon(gz, linkDir);
      expect(fourth.extracted).toBe(true);
      expect(readFileSync(dest)).toEqual(raw);

      // Group-writable existing addon is refused and replaced cleanly with 0700.
      chmodSync(dest, 0o770);
      const fifth = extractEmbeddedAddon(gz, linkDir);
      expect(fifth.extracted).toBe(true);
      expect(statSync(dest).mode & 0o022).toBe(0);
    }

    // Upgrading to a new digest retains a recently-used sibling within the grace window
    // (avoiding unlinking/failing active concurrent processes), and prunes it once aged.
    const nextGz = gzipSync(Buffer.from('upgraded-native-addon-bytes'));
    const upgraded = extractEmbeddedAddon(nextGz, hostDir);
    expect(upgraded.extracted).toBe(true);
    expect(existsSync(upgraded.path)).toBe(true);
    expect(existsSync(first.path)).toBe(true);

    const aged = new Date(Date.now() - 2 * 60 * 60_000);
    utimesSync(first.path, aged, aged);
    const pruned = extractEmbeddedAddon(nextGz, hostDir);
    expect(pruned.extracted).toBe(false);
    expect(existsSync(upgraded.path)).toBe(true);
    expect(existsSync(first.path)).toBe(false);
  });

  test('loadNativeAddonAt checks exports and ABI version and caches by path', async () => {
    const mockExports = (abi = NATIVE_ABI_VERSION) => ({
      ping: () => 'pong',
      abiVersion: () => abi,
      NativeDial: class {},
      NativeTransportProcess: class {},
      desktopStdio: () => ({}),
      sysSendDescriptor: () => {},
      wssListen: async () => ({}),
      NativeQuicPeer: class {},
      NativeYamuxSession: class {},
      NativeStdioL1Mux: class {},
      rtcCreatePeer: async () => ({}),
      rtcStartFusedClient: async () => ({}),
      rtcStartFusedServer: async () => ({}),
      listenLoopback: async () => ({}),
      spliceStreams: () => ({}),
      sysOpenNoLinks: () => ({ fd: 0, refusedEverywhere: true }),
      NativeDirReader: class {},
      NativeDirPool: class {},
      ioWalkDir: async () => ({}),
      ioMeasureDiskUsage: async () => ({}),
      NativeDirWatch: class {},
      NativeSqliteReader: class {},
      deviceRegistry: () => '[]',
    });
    let calls = 0;
    const dlopen = (mod: { exports: unknown }) => {
      calls++;
      mod.exports = mockExports();
    };
    const addon = loadNativeAddonAt('/tmp/mock-a.node', { dlopen });
    expect(isNativeAddon(addon)).toBe(true);
    expect(addon.ping()).toBe('pong');
    expect(addon.abiVersion()).toBe(NATIVE_ABI_VERSION);
    expect(loadNativeAddonAt('/tmp/mock-a.node', { dlopen })).toBe(addon);
    expect(calls).toBe(1);

    expect(() =>
      loadNativeAddonAt('/tmp/mock-bad-abi.node', {
        dlopen: (mod) => {
          mod.exports = mockExports(NATIVE_ABI_VERSION + 99);
        },
      }),
    ).toThrow(/ABI mismatch/);

    expect(() =>
      loadNativeAddonAt('/tmp/mock-missing-exports.node', {
        dlopen: (mod) => {
          mod.exports = {};
        },
      }),
    ).toThrow(/required ping\/abiVersion/);

    expect(() => loadNativeAddonSync({ env: {}, execPath: '/nonexistent/bin', devDir: null, standalone: false })).toThrow(/not found/);
    await expect(loadNativeAddon({ env: {}, execPath: '/nonexistent/bin', devDir: null, standalone: false })).rejects.toThrow(/not found/);
  });

  test('resolveNativeAddonSync extracts synchronous embeddedGz buffers', () => {
    const hostDir = tempDir('native-sync-');
    if (process.platform !== 'win32') chmodSync(hostDir, 0o700);
    const gz = gzipSync(Buffer.from('sync-addon-bytes'));
    const res = resolveNativeAddonSync({
      env: {},
      execPath: '/nonexistent/bin',
      hostDir,
      standalone: true,
      embeddedGz: () => gz,
      exists: () => false,
    });
    expect(res?.source).toBe('embedded');
    expect(res?.path && existsSync(res.path)).toBe(true);
  });

  test('embedded-digests.bin skips reading and gunzipping native.node.gz on verified disk hit and verifies digest on miss', async () => {
    const hostDir = tempDir('native-emb-digest-');
    if (process.platform !== 'win32') chmodSync(hostDir, 0o700);
    const payload = Buffer.from('embedded-native-addon-fast-path');
    const gz = gzipSync(payload);
    const digest = createHash('sha256').update(payload).digest('hex');

    let gzReads = 0;
    const digestsFile = {
      name: EMBEDDED_DIGESTS_NAME,
      async arrayBuffer() {
        const b = Buffer.from(JSON.stringify({ [NATIVE_ADDON_EMBED_NAME]: digest, bad: 'not-a-sha' }));
        return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
      },
    };
    const addonFile = {
      name: NATIVE_ADDON_EMBED_NAME,
      async arrayBuffer() {
        gzReads++;
        return gz.buffer.slice(gz.byteOffset, gz.byteOffset + gz.byteLength);
      },
    };
    const embeddedFiles = [digestsFile, addonFile];

    expect(await embeddedDigest(NATIVE_ADDON_EMBED_NAME, { standalone: false, embeddedFiles })).toBeUndefined();
    expect(await embeddedDigest(NATIVE_ADDON_EMBED_NAME, { standalone: true, embeddedFiles })).toBe(digest);
    expect(await embeddedDigest('bad', { standalone: true, embeddedFiles })).toBeUndefined();

    // Cold miss: reads and extracts native.node.gz once and verifies against embedded-digests.bin.
    const cold = await resolveNativeAddon({
      env: {},
      execPath: '/nonexistent/bin',
      hostDir,
      standalone: true,
      embeddedFiles,
      exists: () => false,
    });
    expect(cold).toEqual({
      path: join(hostDir, `${SLUG}-native-${digest.slice(0, 16)}.node`),
      source: 'embedded',
      digest,
    });
    expect(gzReads).toBe(1);

    // Warm hit: disk file verified via O_NOFOLLOW + uid + mode + SHA-256 without reading/gunzipping native.node.gz!
    const warm = await resolveNativeAddon({
      env: {},
      execPath: '/nonexistent/bin',
      hostDir,
      standalone: true,
      embeddedFiles,
      exists: () => false,
    });
    expect(warm).toEqual(cold);
    expect(gzReads).toBe(1);

    // Tampered disk file falls back to reading & re-extracting.
    writeFileSync(cold!.path, 'tampered');
    const repaired = await resolveNativeAddon({
      env: {},
      execPath: '/nonexistent/bin',
      hostDir,
      standalone: true,
      embeddedFiles,
      exists: () => false,
    });
    expect(repaired).toEqual(cold);
    expect(gzReads).toBe(2);
    expect(readFileSync(repaired!.path)).toEqual(payload);

    // Mismatch between embedded-digests.bin and unpacked bytes is refused.
    const badHostDir = tempDir('native-emb-mismatch-');
    if (process.platform !== 'win32') chmodSync(badHostDir, 0o700);
    await expect(
      resolveNativeAddon({
        env: {},
        execPath: '/nonexistent/bin',
        hostDir: badHostDir,
        standalone: true,
        embeddedFiles: [
          {
            name: EMBEDDED_DIGESTS_NAME,
            async arrayBuffer() {
              const b = Buffer.from(JSON.stringify({ [NATIVE_ADDON_EMBED_NAME]: '0'.repeat(64) }));
              return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
            },
          },
          addonFile,
        ],
        exists: () => false,
      }),
    ).rejects.toThrow(/digest mismatch/);
  });

  extended('loads the compiled host .node binary and executes ping() and abiVersion()', async () => {
    const resolved = await resolveNativeAddon({ standalone: false });
    expect(resolved).not.toBeNull();
    const addon = await loadNativeAddon({ standalone: false, bypassCache: true });
    expect(addon.ping()).toBe('pong');
    expect(addon.abiVersion()).toBe(NATIVE_ABI_VERSION);
  });
});
