import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from '#shared/testdata/tempdir.ts';
import {
  currentNativePlatform,
  extractPluginNativeAddon,
  HUB_NATIVE_PLATFORMS,
  loadPluginNativeAddon,
  MACHINE_NATIVE_PLATFORMS,
  MAX_PLUGIN_NATIVE_BYTES,
  nativePlatformsFor,
  pluginNativeExtractedFilename,
  pluginNativeFile,
  pluginNativeZipPath,
  resetPluginNativeAddonCache,
  verifyPluginNativeFile,
} from './native.ts';

const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

afterEach(() => {
  resetPluginNativeAddonCache();
});

describe('plugin native helper naming & platforms', () => {
  test('targets map to POSIX 6-tuple for machine-only and 8-tuple when hub is included', () => {
    expect(nativePlatformsFor(['machine'])).toEqual(MACHINE_NATIVE_PLATFORMS);
    expect(nativePlatformsFor(['hub'])).toEqual(HUB_NATIVE_PLATFORMS);
    expect(nativePlatformsFor(['hub', 'machine'])).toEqual(HUB_NATIVE_PLATFORMS);
    expect(pluginNativeFile('search', 'linux-amd64-musl')).toBe('search-linux-amd64-musl.node');
    expect(pluginNativeZipPath('search', 'darwin-arm64')).toBe('native/search-darwin-arm64.node');
    expect(pluginNativeExtractedFilename('search', 'a'.repeat(64))).toBe(`search-${'a'.repeat(16)}.node`);
    expect(currentNativePlatform({ platform: 'darwin', arch: 'arm64' })).toBe('darwin-arm64');
    expect(currentNativePlatform({ platform: 'linux', arch: 'x64', isMusl: true })).toBe('linux-amd64-musl');
    expect(currentNativePlatform({ platform: 'linux', arch: 'arm64', isMusl: false })).toBe('linux-arm64');
    expect(currentNativePlatform({ platform: 'win32', arch: 'x64' })).toBe('windows-amd64');
    expect(currentNativePlatform({ platform: 'win32', arch: 'arm64' })).toBe('windows-arm64');
    expect(currentNativePlatform({ platform: 'win32', arch: 'ia32' })).toBeNull();
  });
});

describe('extractPluginNativeAddon & verifyPluginNativeFile', () => {
  test('extracts atomically with 0700 permissions, verifies SHA-256, and respects grace window pruning', () => {
    const root = tempDir('plugin-native-');
    const dir = join(root, 'native');
    const v1 = Buffer.from('native-addon-v1');
    const d1 = sha256(v1);
    const first = extractPluginNativeAddon(v1, dir, 'sample', d1);
    expect(first.extracted).toBe(true);
    expect(first.integrity).toBe(d1);
    expect(first.size).toBe(v1.length);
    if (process.platform !== 'win32') {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(first.path).mode & 0o777).toBe(0o700);
    }
    expect(verifyPluginNativeFile(first.path, d1, v1.length)).toBe(true);
    expect(verifyPluginNativeFile(first.path, d1, v1.length + 1)).toBe(false);
    expect(verifyPluginNativeFile(first.path, '0'.repeat(64), v1.length)).toBe(false);

    // Reusing an intact extraction does not rewrite it.
    const reuse = extractPluginNativeAddon(v1, dir, 'sample', d1);
    expect(reuse.extracted).toBe(false);
    expect(reuse.path).toBe(first.path);

    // Superseding within grace window preserves the previous binary for concurrent loaders.
    const v2 = Buffer.from('native-addon-v2-newer');
    const d2 = sha256(v2);
    const second = extractPluginNativeAddon(v2, dir, 'sample', d2, { pruneGraceMs: 60_000 });
    expect(second.extracted).toBe(true);
    expect(existsSync(first.path)).toBe(true);

    // Once past the grace window, the superseded binary is pruned.
    const past = new Date(Date.now() - 120_000);
    utimesSync(first.path, past, past);
    extractPluginNativeAddon(v2, dir, 'sample', d2, { pruneGraceMs: 60_000 });
    expect(existsSync(first.path)).toBe(false);
    expect(existsSync(second.path)).toBe(true);
  });

  test('rejects SHA-256 mismatch, invalid sizes, symlinks (O_NOFOLLOW), and group-writable files', () => {
    const root = tempDir('plugin-native-sec-');
    const dir = join(root, 'native');
    const payload = Buffer.from('binary-bytes');
    const digest = sha256(payload);

    expect(() => extractPluginNativeAddon(new Uint8Array(), dir, 'sample', digest)).toThrow(/invalid size/);
    expect(() => extractPluginNativeAddon(Buffer.alloc(MAX_PLUGIN_NATIVE_BYTES + 1), dir, 'sample', digest)).toThrow(/invalid size/);
    expect(() => extractPluginNativeAddon(payload, dir, 'sample', 'f'.repeat(64))).toThrow(/SHA-256 mismatch/);

    const extracted = extractPluginNativeAddon(payload, dir, 'sample', digest);
    if (process.platform !== 'win32') {
      // Group/world-writable file fails verification.
      chmodSync(extracted.path, 0o777);
      expect(verifyPluginNativeFile(extracted.path, digest, payload.length)).toBe(false);
      chmodSync(extracted.path, 0o700);
      expect(verifyPluginNativeFile(extracted.path, digest, payload.length)).toBe(true);

      // Symlink fails O_NOFOLLOW verification.
      const link = join(root, 'link.node');
      symlinkSync(extracted.path, link);
      expect(verifyPluginNativeFile(link, digest, payload.length)).toBe(false);

      // Replacing target path with a symlink is repaired atomically (symlink replaced with regular file).
      const targetDir = join(root, 'repair');
      mkdirSync(targetDir, { mode: 0o700 });
      const targetFile = join(targetDir, pluginNativeExtractedFilename('sample', digest));
      symlinkSync(extracted.path, targetFile);
      expect(verifyPluginNativeFile(targetFile, digest, payload.length)).toBe(false);
      const repaired = extractPluginNativeAddon(payload, targetDir, 'sample', digest);
      expect(repaired.extracted).toBe(true);
      expect(lstatSync(repaired.path).isSymbolicLink()).toBe(false);
      expect(verifyPluginNativeFile(repaired.path, digest, payload.length)).toBe(true);
    }
  });
});

describe('loadPluginNativeAddon', () => {
  test('fails closed on installed SHA-256 mismatch and verifies dev SHA256SUMS when present', () => {
    const root = tempDir('plugin-native-load-');
    const payload = Buffer.from('fake-cdylib-bytes');
    const digest = sha256(payload);
    const extracted = extractPluginNativeAddon(payload, join(root, 'installed'), 'sample', digest);

    let opened: string[] = [];
    const fakeDlopen = (mod: { exports: unknown }, filename: string) => {
      opened.push(filename);
      mod.exports = { ping: () => 'pong' };
    };

    const addon = loadPluginNativeAddon<{ ping(): string }>({
      pluginId: 'sample',
      installed: { path: extracted.path, integrity: digest, size: payload.length },
      dlopen: fakeDlopen,
    });
    expect(addon.ping()).toBe('pong');
    expect(opened).toEqual([extracted.path]);

    // Tampering with the installed binary fails closed even if devDir has a valid copy.
    writeFileSync(extracted.path, Buffer.from('tampered-bytes!!!'));
    expect(() =>
      loadPluginNativeAddon({
        pluginId: 'sample',
        installed: { path: extracted.path, integrity: digest, size: payload.length },
        devDir: root,
        dlopen: fakeDlopen,
        bypassCache: true,
      }),
    ).toThrow(/failed SHA-256 verification/);

    // Dev dir lookup checks SHA256SUMS when present.
    const plat = currentNativePlatform()!;
    const devDir = join(root, 'dev');
    mkdirSync(devDir, { mode: 0o700 });
    const file = pluginNativeFile('sample', plat);
    writeFileSync(join(devDir, file), payload, { mode: 0o700 });
    writeFileSync(join(devDir, 'SHA256SUMS'), `${digest}  ${file}\n`);
    opened = [];
    const devAddon = loadPluginNativeAddon<{ ping(): string }>({
      pluginId: 'sample',
      devDir,
      standalone: false,
      dlopen: fakeDlopen,
      bypassCache: true,
    });
    expect(devAddon.ping()).toBe('pong');
    expect(opened).toEqual([join(devDir, file)]);

    // Tampering with the dev binary fails SHA256SUMS verification.
    writeFileSync(join(devDir, file), Buffer.from('corrupt-dev-binary'));
    expect(() =>
      loadPluginNativeAddon({
        pluginId: 'sample',
        devDir,
        standalone: false,
        dlopen: fakeDlopen,
        bypassCache: true,
      }),
    ).toThrow(/failed SHA-256 verification/);

    // Standalone builds never fall back to devDir.
    writeFileSync(join(devDir, file), payload);
    expect(() =>
      loadPluginNativeAddon({
        pluginId: 'sample',
        devDir,
        standalone: true,
        dlopen: fakeDlopen,
        bypassCache: true,
      }),
    ).toThrow(/not found/);
  });
});
