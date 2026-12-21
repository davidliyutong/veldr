import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AI_RUNTIME,
  AI_RUNTIME_PLATFORMS,
  MAX_AI_RUNTIME_ARCHIVE,
  aiRuntimeUrlOf,
  detectHostAiRuntimePlatform,
  type AiRuntimePlatform,
  type AiRuntimeRelease,
} from '../../../../../backend/shared/ai-runtime/manifest.ts';
import { SLUG } from '../../../../../backend/shared/lib/brand.ts';
import { discard } from '../../../../../backend/shared/lib/log.ts';
import { waitFor } from '../../../../../backend/kernel/testing.ts';
import type { FetchLike } from '../../../shared/providers/types.ts';
import { RuntimeManager, assertSafeRuntimeArchiveEntry, type RuntimeDownloadEvent } from '../../../shared/native/runtime-manager.ts';

const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

async function makeTarGz(files: Record<string, Uint8Array | string>): Promise<Uint8Array> {
  return await new Bun.Archive(files, { compress: 'gzip' }).bytes();
}

/** Builds a POSIX ustar `.tar.gz` archive supporting regular files and symlinks without spawning `tar`. */
function makeTarGzEntries(entries: Array<{ name: string; content?: Uint8Array | string; symlink?: string }>): Uint8Array {
  const blocks: Uint8Array[] = [];
  for (const e of entries) {
    const hdr = new Uint8Array(512);
    const data =
      e.symlink !== undefined
        ? new Uint8Array(0)
        : typeof e.content === 'string'
          ? Buffer.from(e.content)
          : (e.content ?? new Uint8Array(0));
    const put = (off: number, s: string) => hdr.set(Buffer.from(s, 'utf8'), off);
    put(0, e.name);
    put(100, e.symlink !== undefined ? '0000777\0' : '0000755\0');
    put(108, '0000000\0');
    put(116, '0000000\0');
    put(124, data.byteLength.toString(8).padStart(11, '0') + '\0');
    put(136, '00000000000\0');
    put(148, '        ');
    put(156, e.symlink !== undefined ? '2' : '0');
    if (e.symlink !== undefined) put(157, e.symlink);
    put(257, 'ustar\0');
    put(263, '00');
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += hdr[i]!;
    put(148, sum.toString(8).padStart(6, '0') + '\0 ');
    blocks.push(hdr);
    if (data.byteLength > 0) {
      const padded = new Uint8Array(Math.ceil(data.byteLength / 512) * 512);
      padded.set(data);
      blocks.push(padded);
    }
  }
  blocks.push(new Uint8Array(1024));
  return Bun.gzipSync(Buffer.concat(blocks));
}

function makeFakeRelease(platform: AiRuntimePlatform, bytes: Uint8Array, name?: string): AiRuntimeRelease {
  const ext = platform.startsWith('windows-') ? 'zip' : 'tar.gz';
  const fileName = name ?? `${SLUG}-ai-runtime-${platform}.${ext}`;
  return {
    repo: 'veldr-ai-runtime',
    version: '0.1.0-test',
    artifacts: {
      [platform]: { name: fileName, sha256: sha256(bytes), sizeBytes: bytes.byteLength },
    },
  };
}

function makeStreamFetch(
  bytes: Uint8Array,
  opts: { chunkSize?: number; gate?: Promise<void>; contentLength?: number; status?: number } = {},
): { fetch: FetchLike; calls: string[] } {
  const calls: string[] = [];
  const chunkSize = opts.chunkSize ?? 64;
  const fn: FetchLike = async (input, init) => {
    const url = String(input);
    calls.push(url);
    if (opts.status && opts.status !== 200) {
      return new Response('upstream error', { status: opts.status });
    }
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          let first = true;
          for (let i = 0; i < bytes.byteLength; i += chunkSize) {
            if (init?.signal?.aborted) {
              controller.error(new Error('aborted'));
              return;
            }
            if (!first && opts.gate) {
              const aborted = new Promise<void>((resolve) => init?.signal?.addEventListener('abort', () => resolve(), { once: true }));
              await Promise.race([opts.gate, aborted]);
            }
            first = false;
            if (init?.signal?.aborted) {
              controller.error(new Error('aborted'));
              return;
            }
            controller.enqueue(bytes.subarray(i, Math.min(i + chunkSize, bytes.byteLength)));
          }
          controller.close();
        } catch (e) {
          controller.error(e);
        }
      },
    });
    const headers = new Headers();
    if (opts.contentLength !== undefined) headers.set('content-length', String(opts.contentLength));
    return new Response(stream, { status: 200, headers });
  };
  return { fetch: fn, calls };
}

const TEST_PLAT: AiRuntimePlatform = process.platform === 'darwin' ? 'darwin-arm64' : 'linux-amd64';

/** Whether an install is still running (a failed one ends not_installed, its error logged). */
const busy = (m: RuntimeManager) => ['downloading', 'verifying'].includes(m.status().state);

describe('Hub AI RuntimeManager & manifest', () => {
  test('manifest defines all 5 platforms, valid SHA-256 digests, and host detection excludes musl/unsupported', () => {
    expect(MAX_AI_RUNTIME_ARCHIVE).toBe(1024 << 20);
    expect(Object.keys(AI_RUNTIME.artifacts).sort()).toEqual([...AI_RUNTIME_PLATFORMS].sort());
    for (const [, art] of Object.entries(AI_RUNTIME.artifacts)) {
      expect(art.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(art.sizeBytes).toBeGreaterThan(0);
      expect(aiRuntimeUrlOf(art)).toBe(
        `https://github.com/davidliyutong/${AI_RUNTIME.repo}/releases/download/v${AI_RUNTIME.version}/${art.name}`,
      );
    }
    expect(detectHostAiRuntimePlatform({ platform: 'darwin', arch: 'arm64' })).toBe('darwin-arm64');
    expect(detectHostAiRuntimePlatform({ platform: 'darwin', arch: 'x64' })).toBe('darwin-amd64');
    expect(detectHostAiRuntimePlatform({ platform: 'linux', arch: 'x64', musl: false })).toBe('linux-amd64');
    expect(detectHostAiRuntimePlatform({ platform: 'linux', arch: 'arm64', musl: false })).toBe('linux-arm64');
    expect(detectHostAiRuntimePlatform({ platform: 'linux', arch: 'x64', musl: true })).toBeNull();
    expect(detectHostAiRuntimePlatform({ platform: 'linux', arch: 'arm64', musl: true })).toBeNull();
    expect(detectHostAiRuntimePlatform({ platform: 'win32', arch: 'x64' })).toBe('windows-amd64');
    expect(detectHostAiRuntimePlatform({ platform: 'win32', arch: 'arm64' })).toBeNull();
  });

  test('assertSafeRuntimeArchiveEntry rejects path traversal, drive letters, and absolute paths', () => {
    expect(() => assertSafeRuntimeArchiveEntry('./veldr-llama-worker', 'a.tar.gz')).not.toThrow();
    expect(() => assertSafeRuntimeArchiveEntry('libllama.1.dylib', 'a.tar.gz')).not.toThrow();
    for (const bad of ['../escape', 'dir/../../escape', '/etc/passwd', '\\root\\x', 'C:\\evil.dll', 'bad\0name']) {
      expect(() => assertSafeRuntimeArchiveEntry(bad, 'a.tar.gz')).toThrow();
    }
  });

  test('streams archive download, verifies SHA-256, hardens permissions, supports remove with onBeforeRemove', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ai-rt-ok-'));
    const cacheDir = join(root, 'cache');
    try {
      const archive = await makeTarGz({
        [`${SLUG}-llama-worker`]: '#!/bin/sh\necho ok\n',
        [`${SLUG}-speech-worker`]: '#!/bin/sh\necho ok\n',
        'libllama.1.dylib': new Uint8Array([0xcf, 0xfa, 0xed, 0xfe, 1, 2, 3]),
        LICENSE: 'MIT\n',
      });
      const release = makeFakeRelease(TEST_PLAT, archive);
      const events: RuntimeDownloadEvent[] = [];
      const mock = makeStreamFetch(archive, { chunkSize: 32 });
      let beforeRemoveCalled = false;
      let filesExistedDuringHook = false;
      const logs: string[] = [];

      const mgr = new RuntimeManager({
        runtimeDir: '',
        cacheDir,
        platform: TEST_PLAT,
        release,
        fetch: mock.fetch,
        onBroadcast: (ev) => events.push(ev),
        onBeforeRemove: async () => {
          beforeRemoveCalled = true;
          const dir = mgr.resolvedDir();
          filesExistedDuringHook = Boolean(dir && existsSync(join(dir, `${SLUG}-llama-worker`)));
        },
        logger: (m) => logs.push(m),
      });

      expect(mgr.resolvedDir()).toBeUndefined();
      expect(mgr.status()).toMatchObject({
        platform: TEST_PLAT,
        supported: true,
        version: '0.1.0-test',
        state: 'not_installed',
        sizeBytes: archive.byteLength,
        canInstall: true,
        canRemove: false,
      });

      const started = mgr.startInstall();
      expect(started.state).toBe('downloading');
      expect(started.canInstall).toBe(false);

      await waitFor('runtime install to finish', () => !busy(mgr));
      expect(logs).toEqual([]);
      const done = mgr.status();
      expect(done).toMatchObject({
        platform: TEST_PLAT,
        supported: true,
        version: '0.1.0-test',
        state: 'installed',
        canInstall: false,
        canRemove: true,
      });
      const resolved = mgr.resolvedDir();
      expect(resolved).toBe(join(cacheDir, '0.1.0-test', TEST_PLAT));
      expect(existsSync(join(resolved!, `${SLUG}-llama-worker`))).toBe(true);
      expect(existsSync(join(cacheDir, '0.1.0-test', `${TEST_PLAT}.installed.json`))).toBe(true);
      expect(readdirSync(join(cacheDir, '.tmp'))).toEqual([]);
      if (process.platform !== 'win32') expect(statSync(cacheDir).mode & 0o777).toBe(0o700);
      if (process.platform !== 'win32') expect(statSync(resolved!).mode & 0o777).toBe(0o700);
      expect(events.map((e) => e.state)).toContain('downloading');
      expect(events.map((e) => e.state)).toContain('verifying');
      expect(events.at(-1)?.state).toBe('installed');

      // Remove invokes onBeforeRemove BEFORE deleting files, then flips resolvedDir to undefined.
      const rem = await mgr.remove();
      expect(rem).toEqual({ removed: true });
      expect(beforeRemoveCalled).toBe(true);
      expect(filesExistedDuringHook).toBe(true);
      expect(mgr.resolvedDir()).toBeUndefined();
      expect(mgr.status().state).toBe('not_installed');
      expect(existsSync(resolved!)).toBe(false);
      expect(await mgr.remove()).toEqual({ removed: false });
      mgr.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('enforces single-flight 409 lock and cancelInstall cleans temporary files', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ai-rt-cancel-'));
    const cacheDir = join(root, 'cache');
    try {
      const archive = await makeTarGz({ [`${SLUG}-llama-worker`]: 'x'.repeat(2048) });
      const release = makeFakeRelease(TEST_PLAT, archive);
      const gate = Promise.withResolvers<void>();
      const mock = makeStreamFetch(archive, { chunkSize: 32, gate: gate.promise });
      const mgr = new RuntimeManager({
        runtimeDir: '',
        cacheDir,
        platform: TEST_PLAT,
        release,
        fetch: mock.fetch,
        logger: discard,
      });

      expect(mgr.cancelInstall()).toEqual({ cancelled: false });
      mgr.startInstall();
      expect(() => mgr.startInstall()).toThrow(/already downloading/);
      try {
        mgr.startInstall();
      } catch (e) {
        expect(e).toMatchObject({ code: 'already_downloading', status: 409 });
      }

      expect(mgr.cancelInstall()).toEqual({ cancelled: true });
      expect(mgr.status().state).toBe('not_installed');
      expect(mgr.resolvedDir()).toBeUndefined();
      await waitFor('tmp cleaned after cancel', () => readdirSync(join(cacheDir, '.tmp')).length === 0);
      mgr.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('rejects SHA-256 mismatch and oversized archives while cleaning up .tmp', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ai-rt-bad-'));
    const cacheDir = join(root, 'cache');
    try {
      const good = await makeTarGz({ [`${SLUG}-llama-worker`]: 'good' });
      const tampered = await makeTarGz({ [`${SLUG}-llama-worker`]: 'tampered' });
      const release = makeFakeRelease(TEST_PLAT, good);
      const events: RuntimeDownloadEvent[] = [];

      // 1. SHA-256 mismatch
      const badMgr = new RuntimeManager({
        runtimeDir: '',
        cacheDir,
        platform: TEST_PLAT,
        release,
        fetch: makeStreamFetch(tampered).fetch,
        onBroadcast: (ev) => events.push(ev),
        logger: discard,
      });
      badMgr.startInstall();
      await waitFor('checksum mismatch settled', () => Boolean(badMgr.status().error));
      expect(badMgr.status().state).toBe('not_installed');
      expect(badMgr.status().error).toBe('checksum_mismatch');
      expect(badMgr.resolvedDir()).toBeUndefined();
      expect(readdirSync(join(cacheDir, '.tmp'))).toEqual([]);
      expect(events.at(-1)?.error).toBe('checksum_mismatch');

      // 2. Oversized archive rejected via maxArchiveBytes
      const bigMgr = new RuntimeManager({
        runtimeDir: '',
        cacheDir,
        platform: TEST_PLAT,
        release,
        maxArchiveBytes: 32,
        fetch: makeStreamFetch(good, { chunkSize: 16 }).fetch,
        logger: discard,
      });
      bigMgr.startInstall();
      await waitFor('oversized rejected', () => Boolean(bigMgr.status().error));
      expect(bigMgr.status().error).toBe('too_large');
      expect(readdirSync(join(cacheDir, '.tmp'))).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === 'win32')('rejects archive containing an escaping symlink and cleans up .tmp', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ai-rt-sym-'));
    const cacheDir = join(root, 'cache');
    try {
      const bytes = makeTarGzEntries([
        { name: `${SLUG}-llama-worker`, content: 'bin' },
        { name: 'evil-link', symlink: '../../../etc/passwd' },
      ]);
      const release = makeFakeRelease(TEST_PLAT, bytes);
      const logs: string[] = [];

      const mgr = new RuntimeManager({
        runtimeDir: '',
        cacheDir,
        platform: TEST_PLAT,
        release,
        fetch: makeStreamFetch(bytes).fetch,
        logger: (m) => logs.push(m),
      });
      mgr.startInstall();
      await waitFor('escaping symlink rejected', () => Boolean(mgr.status().error));
      expect(mgr.status().error).toBe('provider_error');
      expect(logs.join('\n')).toMatch(/escapes extraction root/);
      expect(mgr.resolvedDir()).toBeUndefined();
      expect(readdirSync(join(cacheDir, '.tmp'))).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('supports offline mode with verified seedDirs and refuses offline without matching seed', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ai-rt-seed-'));
    const cacheDir = join(root, 'cache');
    const seedDir = join(root, 'seeds');
    try {
      mkdirSync(seedDir, { recursive: true });
      const archive = await makeTarGz({ [`${SLUG}-llama-worker`]: 'seeded-bin', LICENSE: 'MIT\n' });
      const release = makeFakeRelease(TEST_PLAT, archive);
      const noNetFetch: FetchLike = async () => {
        throw new Error('network must not be called offline');
      };

      // Without seed file -> synchronous 503 offline.
      const offlineEmpty = new RuntimeManager({
        runtimeDir: '',
        cacheDir,
        platform: TEST_PLAT,
        release,
        offline: true,
        seedDirs: [seedDir],
        fetch: noNetFetch,
        logger: discard,
      });
      expect(() => offlineEmpty.startInstall()).toThrow(/offline/);

      // Place verified seed archive -> installs cleanly offline without touching network.
      writeFileSync(join(seedDir, release.artifacts[TEST_PLAT]!.name), archive);
      const logs: string[] = [];
      const offlineSeeded = new RuntimeManager({
        runtimeDir: '',
        cacheDir,
        platform: TEST_PLAT,
        release,
        offline: true,
        seedDirs: [seedDir],
        fetch: noNetFetch,
        logger: (m) => logs.push(m),
      });
      offlineSeeded.startInstall();
      await waitFor('seeded runtime install to finish', () => !busy(offlineSeeded));
      expect(logs).toEqual([]);
      expect(offlineSeeded.resolvedDir()).toBe(join(cacheDir, '0.1.0-test', TEST_PLAT));
      expect(existsSync(join(offlineSeeded.resolvedDir()!, `${SLUG}-llama-worker`))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('bundled runtime takes precedence and refuses install/remove; unsupported host reports unsupported', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ai-rt-bundled-'));
    const bundledDir = join(root, 'bundled');
    const cacheDir = join(root, 'cache');
    try {
      mkdirSync(bundledDir, { recursive: true });
      const ext = process.platform === 'win32' ? '.exe' : '';
      writeFileSync(join(bundledDir, `${SLUG}-llama-worker${ext}`), 'bundled-worker');

      const bundledMgr = new RuntimeManager({
        runtimeDir: bundledDir,
        cacheDir,
        platform: TEST_PLAT,
        logger: discard,
      });
      expect(bundledMgr.resolvedDir()).toBe(bundledDir);
      expect(bundledMgr.status()).toMatchObject({
        state: 'bundled',
        path: bundledDir,
        supported: true,
        canInstall: false,
        canRemove: false,
      });
      expect(() => bundledMgr.startInstall()).toThrow(/bundled/);
      await expect(bundledMgr.remove()).rejects.toMatchObject({ code: 'conflict', status: 409 });
      expect(existsSync(join(bundledDir, `${SLUG}-llama-worker${ext}`))).toBe(true);

      // Unsupported host (e.g. musl Linux)
      const unsupportedMgr = new RuntimeManager({
        runtimeDir: '',
        cacheDir,
        platform: null,
        logger: discard,
      });
      expect(unsupportedMgr.resolvedDir()).toBeUndefined();
      expect(unsupportedMgr.status()).toMatchObject({
        platform: null,
        supported: false,
        state: 'unsupported',
        canInstall: false,
        canRemove: false,
      });
      expect(() => unsupportedMgr.startInstall()).toThrow(/not supported/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('tracks target release on active download, cancels stale download on release change, populates seed total when sizeBytes omitted, and prunes superseded versions', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ai-rt-dyn-'));
    const cacheDir = join(root, 'cache');
    const seedDir = join(root, 'seeds');
    try {
      mkdirSync(seedDir, { recursive: true });
      const arch1 = await makeTarGz({ [`${SLUG}-llama-worker`]: 'v1-bin-payload'.repeat(64) });
      const arch2 = await makeTarGz({ [`${SLUG}-llama-worker`]: 'v2-bin-payload'.repeat(64) });
      const ext = TEST_PLAT.startsWith('windows-') ? 'zip' : 'tar.gz';
      const fileName = `${SLUG}-ai-runtime-${TEST_PLAT}.${ext}`;
      const rel1: AiRuntimeRelease = {
        repo: 'veldr-ai-runtime',
        version: '0.1.0',
        artifacts: { [TEST_PLAT]: { name: fileName, sha256: sha256(arch1), sizeBytes: arch1.byteLength } },
      };
      // Single-sha256 override omits sizeBytes.
      const rel2NoSize: AiRuntimeRelease = {
        repo: 'veldr-ai-runtime',
        version: '0.2.0',
        artifacts: { [TEST_PLAT]: { name: fileName, sha256: sha256(arch2) } },
      };
      const relUnsupported: AiRuntimeRelease = {
        repo: 'veldr-ai-runtime',
        version: '0.3.0',
        artifacts: {},
      };

      // 1. Mid-download release switch: status() keeps target release version/sizeBytes until cancelIfStale().
      let currentRel = rel1;
      const gate = Promise.withResolvers<void>();
      const events: RuntimeDownloadEvent[] = [];
      const mgr = new RuntimeManager({
        runtimeDir: '',
        cacheDir,
        platform: TEST_PLAT,
        resolveRelease: () => currentRel,
        seedDirs: [seedDir],
        fetch: makeStreamFetch(arch1, { chunkSize: 32, gate: gate.promise }).fetch,
        onBroadcast: (ev) => events.push(ev),
        logger: discard,
      });

      mgr.startInstall();
      expect(mgr.status()).toMatchObject({ version: '0.1.0', state: 'downloading', supported: true, sizeBytes: arch1.byteLength });
      // Unchanged release: cancelIfStale() is a no-op.
      expect(mgr.cancelIfStale()).toEqual({ cancelled: false });

      // Switch release mid-download to unsupported 0.3.0: status() still reports the in-flight 0.1.0 run.
      currentRel = relUnsupported;
      expect(mgr.status()).toMatchObject({ version: '0.1.0', state: 'downloading', supported: true, sizeBytes: arch1.byteLength });

      // cancelIfStale() aborts the stale 0.1.0 download and cleans .tmp.
      expect(mgr.cancelIfStale()).toEqual({ cancelled: true });
      expect(mgr.status()).toMatchObject({ version: '0.3.0', state: 'unsupported', supported: false });
      await waitFor('tmp cleaned after cancelIfStale', () => readdirSync(join(cacheDir, '.tmp')).length === 0);

      // 2. Complete install of 0.1.0, and also plant a legacy 0.0.9 dir with another platform beside TEST_PLAT.
      currentRel = rel1;
      const gateDone = Promise.resolve();
      const mgr2 = new RuntimeManager({
        runtimeDir: '',
        cacheDir,
        platform: TEST_PLAT,
        resolveRelease: () => currentRel,
        seedDirs: [seedDir],
        fetch: makeStreamFetch(arch1, { chunkSize: 64, gate: gateDone }).fetch,
        onBroadcast: (ev) => events.push(ev),
        logger: discard,
      });
      mgr2.startInstall();
      await waitFor('v0.1.0 installed', () => !busy(mgr2));
      expect(mgr2.resolvedDir()).toBe(join(cacheDir, '0.1.0', TEST_PLAT));

      const otherPlat = TEST_PLAT === 'darwin-arm64' ? 'linux-amd64' : 'darwin-arm64';
      mkdirSync(join(cacheDir, '0.0.9', TEST_PLAT), { recursive: true });
      writeFileSync(join(cacheDir, '0.0.9', `${TEST_PLAT}.installed.json`), '{}');
      mkdirSync(join(cacheDir, '0.0.9', otherPlat), { recursive: true });
      writeFileSync(join(cacheDir, '0.0.9', otherPlat, 'keep'), 'other');

      // 3. Upgrade to 0.2.0 from seed with sizeBytes omitted: run.total populated from seed file size,
      //    and superseded 0.1.0/ + 0.0.9/<TEST_PLAT> pruned while 0.0.9/<otherPlat> stays intact.
      //    Also place a wrong-size corrupt seed at a higher-priority path to verify rewind resets total.
      mkdirSync(join(seedDir, 'ai-runtime', '0.2.0'), { recursive: true });
      writeFileSync(join(seedDir, 'ai-runtime', '0.2.0', fileName), Buffer.from('corrupt-short'));
      writeFileSync(join(seedDir, fileName), arch2);
      currentRel = rel2NoSize;
      events.length = 0;
      mgr2.startInstall();
      await waitFor('v0.2.0 seeded install', () => !busy(mgr2));

      expect(mgr2.status()).toMatchObject({ version: '0.2.0', state: 'installed' });
      expect(mgr2.resolvedDir()).toBe(join(cacheDir, '0.2.0', TEST_PLAT));
      const verifyingEv = events.find((e) => e.state === 'verifying');
      const installedEv = events.find((e) => e.state === 'installed');
      expect(verifyingEv).toMatchObject({ received: arch2.byteLength, total: arch2.byteLength });
      expect(installedEv).toMatchObject({ received: arch2.byteLength, total: arch2.byteLength });

      // Old 0.1.0 dir completely removed; 0.0.9/<TEST_PLAT> removed; 0.0.9/<otherPlat> preserved.
      expect(existsSync(join(cacheDir, '0.1.0'))).toBe(false);
      expect(existsSync(join(cacheDir, '0.0.9', TEST_PLAT))).toBe(false);
      expect(existsSync(join(cacheDir, '0.0.9', `${TEST_PLAT}.installed.json`))).toBe(false);
      expect(existsSync(join(cacheDir, '0.0.9', otherPlat, 'keep'))).toBe(true);

      mgr.close();
      mgr2.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
