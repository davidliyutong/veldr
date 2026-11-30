import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SLUG } from '../shared/lib/brand.ts';
import {
  AI_RUNTIME,
  AI_RUNTIME_PLATFORMS,
  ALL_SUBMODULES,
  ENCODER_LICENSES,
  MAX_AI_RUNTIME_ARCHIVE,
  MAX_DEP_ARCHIVE,
  depUrlOf,
  type SubmoduleKind,
  type SubmoduleRelease,
} from './deps.ts';
import {
  assertSafeArchiveEntry,
  checkDeps,
  fetchDepArchiveToFile,
  hostAiRuntimePlatform,
  resolveAiRuntimePlatforms,
  stageDeps,
} from './fetch-deps.ts';

const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

async function makeTarGz(files: Record<string, Uint8Array | string>): Promise<Uint8Array> {
  return await new Bun.Archive(files, { compress: 'gzip' }).bytes();
}

function makeStreamFetch(
  payloads: Map<string, Uint8Array>,
  opts: { contentLength?: number; chunkSize?: number } = {},
): {
  fetchFn: typeof fetch;
  calls: string[];
} {
  const calls: string[] = [];
  const chunkSize = opts.chunkSize ?? 16;
  const fetchFn = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push(url);
    const bytes = payloads.get(url);
    if (!bytes) return new Response('not found', { status: 404, statusText: 'Not Found' });
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < bytes.length; i += chunkSize) {
          controller.enqueue(bytes.subarray(i, Math.min(i + chunkSize, bytes.length)));
        }
        controller.close();
      },
    });
    const headers = new Headers();
    if (opts.contentLength !== undefined) headers.set('content-length', String(opts.contentLength));
    return new Response(stream, { status: 200, headers });
  }) as typeof fetch;
  return { fetchFn, calls };
}

describe('submodule release pins', () => {
  test('every submodule artifact including all 5 ai-runtime platforms has a valid SHA-256 and GitHub release URL', () => {
    expect(MAX_DEP_ARCHIVE).toBe(128 << 20);
    expect(MAX_AI_RUNTIME_ARCHIVE).toBe(1024 << 20);
    expect(Object.keys(AI_RUNTIME.artifacts).sort()).toEqual([...AI_RUNTIME_PLATFORMS].sort());
    expect(ALL_SUBMODULES['ai-runtime']).toBe(AI_RUNTIME);

    for (const [, rel] of Object.entries(ALL_SUBMODULES)) {
      expect(rel.version).toMatch(/^\d+\.\d+\.\d+$/);
      for (const [, a] of Object.entries(rel.artifacts)) {
        expect(a.sha256).toMatch(/^[0-9a-f]{64}$/);
        expect(depUrlOf(rel, a)).toBe(`https://github.com/davidliyutong/${rel.repo}/releases/download/v${rel.version}/${a.name}`);
      }
    }
  });

  test('hostAiRuntimePlatform and resolveAiRuntimePlatforms select platforms cleanly', () => {
    expect(hostAiRuntimePlatform('darwin', 'arm64')).toBe('darwin-arm64');
    expect(hostAiRuntimePlatform('darwin', 'x64')).toBe('darwin-amd64');
    expect(hostAiRuntimePlatform('linux', 'x64')).toBe('linux-amd64');
    expect(hostAiRuntimePlatform('linux', 'arm64')).toBe('linux-arm64');
    expect(hostAiRuntimePlatform('win32', 'x64')).toBe('windows-amd64');
    expect(hostAiRuntimePlatform('win32', 'arm64')).toBeUndefined();

    expect(resolveAiRuntimePlatforms('all', AI_RUNTIME)).toEqual(Object.keys(AI_RUNTIME.artifacts));
    expect(resolveAiRuntimePlatforms('darwin-arm64,linux-amd64', AI_RUNTIME)).toEqual(['darwin-arm64', 'linux-amd64']);
    expect(resolveAiRuntimePlatforms('host', AI_RUNTIME, { hostPlatform: 'darwin', hostArch: 'arm64' })).toEqual(['darwin-arm64']);
    expect(resolveAiRuntimePlatforms('host', AI_RUNTIME, { explicit: false, hostPlatform: 'win32', hostArch: 'arm64' })).toEqual([]);
    expect(() => resolveAiRuntimePlatforms('host', AI_RUNTIME, { explicit: true, hostPlatform: 'win32', hostArch: 'arm64' })).toThrow(
      /unsupported host platform/,
    );
    expect(() => resolveAiRuntimePlatforms('solaris-sparc', AI_RUNTIME)).toThrow(/unknown ai-runtime platform/);
  });

  test('assertSafeArchiveEntry rejects path traversal and absolute paths', () => {
    expect(() => assertSafeArchiveEntry('./veldr-llama-worker', 'a.tar.gz')).not.toThrow();
    expect(() => assertSafeArchiveEntry('LICENSE', 'a.tar.gz')).not.toThrow();
    expect(() => assertSafeArchiveEntry('.', 'a.tar.gz')).not.toThrow();
    for (const bad of ['../evil', 'a/../../evil', '/etc/passwd', '\\windows\\sys', 'C:\\evil.dll', 'foo\0bar']) {
      expect(() => assertSafeArchiveEntry(bad, 'a.tar.gz')).toThrow();
    }
  });

  test('fetchDepArchiveToFile streams SHA-256 verification, enforces maxBytes, and cleans up .tmp on error', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'deps-stream-'));
    try {
      const data = new TextEncoder().encode('streamed-archive-payload-'.repeat(20));
      const rel: SubmoduleRelease = {
        repo: 'veldr-ai-runtime',
        version: '0.1.0',
        artifacts: { 'darwin-arm64': { name: 'test.tar.gz', sha256: sha256(data) } },
      };
      const art = rel.artifacts['darwin-arm64']!;
      const url = depUrlOf(rel, art);

      // 1. Happy path: streamed download verified and cached; second call hits cache without fetching.
      const okMock = makeStreamFetch(new Map([[url, data]]), { chunkSize: 13 });
      const cachedPath = await fetchDepArchiveToFile(rel, art, { cacheDir, maxBytes: 1024, fetchFn: okMock.fetchFn });
      expect(readFileSync(cachedPath)).toEqual(Buffer.from(data));
      expect(okMock.calls).toEqual([url]);
      expect(readdirSync(cacheDir).filter((f) => f.endsWith('.tmp'))).toEqual([]);

      const secondPath = await fetchDepArchiveToFile(rel, art, { cacheDir, maxBytes: 1024, fetchFn: okMock.fetchFn });
      expect(secondPath).toBe(cachedPath);
      expect(okMock.calls).toEqual([url]);

      // 2. SHA-256 mismatch rejects and leaves no .tmp or cache artifact.
      rmSync(cachedPath);
      const badMock = makeStreamFetch(new Map([[url, new TextEncoder().encode('tampered-bytes')]]));
      await expect(fetchDepArchiveToFile(rel, art, { cacheDir, maxBytes: 1024, fetchFn: badMock.fetchFn })).rejects.toThrow(
        /does not match the pinned/,
      );
      expect(existsSync(cachedPath)).toBe(false);
      expect(readdirSync(cacheDir).filter((f) => f.endsWith('.tmp'))).toEqual([]);

      // 3. Byte cap enforced both via content-length and mid-stream without content-length.
      const overHeaderMock = makeStreamFetch(new Map([[url, data]]), { contentLength: 2048 });
      await expect(fetchDepArchiveToFile(rel, art, { cacheDir, maxBytes: 100, fetchFn: overHeaderMock.fetchFn })).rejects.toThrow(
        /more than 100 bytes/,
      );
      const overStreamMock = makeStreamFetch(new Map([[url, data]]), { chunkSize: 17 });
      await expect(fetchDepArchiveToFile(rel, art, { cacheDir, maxBytes: 100, fetchFn: overStreamMock.fetchFn })).rejects.toThrow(
        /more than 100 bytes/,
      );
      expect(readdirSync(cacheDir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  test('stageDeps and checkDeps verify core submodules and ai-runtime dirs/archives offline', async () => {
    const root = mkdtempSync(join(tmpdir(), 'deps-check-'));
    try {
      const cacheDir = join(root, 'dist', 'deps', 'cache');
      mkdirSync(cacheDir, { recursive: true });

      const vtTgz = await makeTarGz({
        'ghostty-vt.wasm': new Uint8Array([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0]),
        LICENSE: 'MIT\n',
      });
      const encFiles: Record<string, string | Uint8Array> = { encoder: new Uint8Array([1, 2, 3]) };
      for (const lic of ENCODER_LICENSES) encFiles[lic] = `license ${lic}\n`;
      const encAmd = await makeTarGz(encFiles);
      const encArm = await makeTarGz({ ...encFiles, encoder: new Uint8Array([4, 5, 6]) });
      const gpuAmd = await makeTarGz({ 'gpupick.so': new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 1]) });
      const gpuArm = await makeTarGz({ 'gpupick.so': new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2]) });
      const guiAmd = await makeTarGz({
        'gui-helper': new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 3]),
        'THIRD-PARTY-NOTICES': 'notices\n',
      });
      const guiArm = await makeTarGz({
        'gui-helper': new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 4]),
        'THIRD-PARTY-NOTICES': 'notices\n',
      });
      const aiMac = await makeTarGz({
        'veldr-llama-worker': new Uint8Array([0xcf, 0xfa, 0xed, 0xfe, 1]),
        'veldr-speech-worker': new Uint8Array([0xcf, 0xfa, 0xed, 0xfe, 2]),
        LICENSE: 'MIT\n',
        'THIRD_PARTY_NOTICES.txt': 'llama.cpp + sherpa-onnx\n',
      });

      const submodules: Record<SubmoduleKind, SubmoduleRelease> = {
        vt: { repo: 'veldr-vt', version: '0.1.0', artifacts: { wasm: { name: 'vt.tar.gz', sha256: sha256(vtTgz) } } },
        encoder: {
          repo: 'veldr-encoder',
          version: '0.1.0',
          artifacts: {
            'linux-amd64': { name: 'enc-amd64.tar.gz', sha256: sha256(encAmd) },
            'linux-arm64': { name: 'enc-arm64.tar.gz', sha256: sha256(encArm) },
          },
        },
        gpupick: {
          repo: 'veldr-gpupick',
          version: '0.1.0',
          artifacts: {
            'linux-amd64': { name: 'gpu-amd64.tar.gz', sha256: sha256(gpuAmd) },
            'linux-arm64': { name: 'gpu-arm64.tar.gz', sha256: sha256(gpuArm) },
          },
        },
        'gui-helper': {
          repo: 'veldr-gui-helper',
          version: '0.1.0',
          artifacts: {
            'linux-amd64': { name: 'gui-amd64.tar.gz', sha256: sha256(guiAmd) },
            'linux-arm64': { name: 'gui-arm64.tar.gz', sha256: sha256(guiArm) },
          },
        },
        'ai-runtime': {
          repo: 'veldr-ai-runtime',
          version: '0.1.0',
          artifacts: {
            'darwin-arm64': { name: 'veldr-ai-runtime-darwin-arm64.tar.gz', sha256: sha256(aiMac) },
          },
        },
      };

      const seed = (rel: SubmoduleRelease, key: string, bytes: Uint8Array) => {
        const a = rel.artifacts[key]!;
        writeFileSync(join(cacheDir, `${rel.repo}-v${rel.version}-${a.name}`), bytes);
      };
      seed(submodules.vt, 'wasm', vtTgz);
      seed(submodules.encoder, 'linux-amd64', encAmd);
      seed(submodules.encoder, 'linux-arm64', encArm);
      seed(submodules.gpupick, 'linux-amd64', gpuAmd);
      seed(submodules.gpupick, 'linux-arm64', gpuArm);
      seed(submodules['gui-helper'], 'linux-amd64', guiAmd);
      seed(submodules['gui-helper'], 'linux-arm64', guiArm);

      // Core staging + checkDeps passes without downloading ai-runtime when not staged on disk.
      const noNetFetch = (async () => {
        throw new Error('unexpected network call');
      }) as unknown as typeof fetch;
      await stageDeps(['vt', 'encoder', 'gpupick', 'gui-helper'], { repoRoot: root, submodules, quiet: true, fetchFn: noNetFetch });
      await checkDeps({ repoRoot: root, submodules, fetchFn: noNetFetch });

      // Stage ai-runtime via streamed local mock fetch into dist/deps/ai-runtime/darwin-arm64.
      const aiUrl = depUrlOf(submodules['ai-runtime'], submodules['ai-runtime'].artifacts['darwin-arm64']!);
      const aiMock = makeStreamFetch(new Map([[aiUrl, aiMac]]));
      await stageDeps(['ai-runtime'], {
        repoRoot: root,
        submodules,
        aiRuntimePlatforms: 'darwin-arm64',
        quiet: true,
        fetchFn: aiMock.fetchFn,
      });
      expect(aiMock.calls).toEqual([aiUrl]);
      // Stamp stays beside <plat>/, never inside it (keeps Contents/Helpers/ai-runtime clean for macOS codesign).
      const stagedEntries = readdirSync(join(root, 'dist', 'deps', 'ai-runtime', 'darwin-arm64')).sort();
      expect(stagedEntries).toEqual(['LICENSE', 'THIRD_PARTY_NOTICES.txt', 'veldr-llama-worker', 'veldr-speech-worker']);
      expect(existsSync(join(root, 'dist', 'deps', 'ai-runtime', '.staged-darwin-arm64.json'))).toBe(true);
      await checkDeps({ repoRoot: root, submodules, fetchFn: noNetFetch });

      // Tampering with or injecting a file in staged ai-runtime fails checkDeps; re-staging restores it.
      writeFileSync(join(root, 'dist', 'deps', 'ai-runtime', 'darwin-arm64', 'extra.txt'), 'injected');
      await expect(checkDeps({ repoRoot: root, submodules, fetchFn: noNetFetch })).rejects.toThrow(
        /dist\/deps\/ai-runtime\/darwin-arm64 does not match/,
      );
      await stageDeps(['ai-runtime'], {
        repoRoot: root,
        submodules,
        aiRuntimePlatforms: 'darwin-arm64',
        quiet: true,
        fetchFn: noNetFetch,
      });
      await checkDeps({ repoRoot: root, submodules, fetchFn: noNetFetch });

      // --archives-only stages verified archive without re-downloading.
      await stageDeps(['ai-runtime'], {
        repoRoot: root,
        submodules,
        aiRuntimePlatforms: 'darwin-arm64',
        archivesOnly: true,
        quiet: true,
        fetchFn: noNetFetch,
      });
      const stagedArchive = join(root, 'dist', 'deps', 'ai-runtime-archives', `${SLUG}-ai-runtime-darwin-arm64.tar.gz`);
      expect(readFileSync(stagedArchive)).toEqual(Buffer.from(aiMac));
      await checkDeps({ repoRoot: root, submodules, fetchFn: noNetFetch });

      // Corrupt staged archive fails checkDeps.
      writeFileSync(stagedArchive, 'corrupt');
      await expect(checkDeps({ repoRoot: root, submodules, fetchFn: noNetFetch })).rejects.toThrow(/ai-runtime-archives/);
      rmSync(stagedArchive);

      // Corrupt gpupick binary -> fails checkDeps; re-staging restores it.
      writeFileSync(join(root, 'dist', 'deps', 'gpupick', 'gpupick-linux-amd64.so'), 'corrupted');
      await expect(checkDeps({ repoRoot: root, submodules, fetchFn: noNetFetch })).rejects.toThrow(
        /gpupick-linux-amd64\.so does not match/,
      );
      await stageDeps(['gpupick'], { repoRoot: root, submodules, quiet: true, fetchFn: noNetFetch });
      await checkDeps({ repoRoot: root, submodules, fetchFn: noNetFetch });

      // Remove gui-helper binary -> fails checkDeps offline immediately.
      rmSync(join(root, 'dist', 'deps', 'gui-helper', 'gui-helper-linux-arm64'));
      await expect(checkDeps({ repoRoot: root, submodules, fetchFn: noNetFetch })).rejects.toThrow(/gui-helper-linux-arm64 is missing/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test(
    'stageDeps rejects an ai-runtime archive containing a symlink escaping destDir',
    { skip: process.platform === 'win32' },
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'deps-symlink-'));
      try {
        const src = join(root, 'src');
        mkdirSync(src, { recursive: true });
        writeFileSync(join(src, 'LICENSE'), 'MIT\n');
        symlinkSync('../../outside', join(src, 'escape'));
        const badTgzPath = join(root, 'bad.tar.gz');
        execFileSync('tar', ['-C', src, '-czf', badTgzPath, '.']);
        const badBytes = readFileSync(badTgzPath);

        const rel: SubmoduleRelease = {
          repo: 'veldr-ai-runtime',
          version: '0.1.0',
          artifacts: { 'darwin-arm64': { name: 'bad.tar.gz', sha256: sha256(badBytes) } },
        };
        const submodules: Record<SubmoduleKind, SubmoduleRelease> = { ...ALL_SUBMODULES, 'ai-runtime': rel };
        const mock = makeStreamFetch(new Map([[depUrlOf(rel, rel.artifacts['darwin-arm64']!), badBytes]]));
        await expect(
          stageDeps(['ai-runtime'], {
            repoRoot: root,
            submodules,
            aiRuntimePlatforms: 'darwin-arm64',
            quiet: true,
            fetchFn: mock.fetchFn,
          }),
        ).rejects.toThrow(/escapes extraction root/);
        expect(existsSync(join(root, 'dist', 'deps', 'ai-runtime', 'darwin-arm64'))).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  test('scripts/desktop.sh has no sibling ../*-ai-runtime probe and delegates auto-fetch to fetch-deps.ts', () => {
    const desktopSh = readFileSync(join(import.meta.dir, '..', '..', 'scripts', 'desktop.sh'), 'utf8');
    expect(desktopSh).not.toMatch(/\.\.\/[^\s"']*ai-runtime/);
    expect(desktopSh).toContain('bun backend/scripts/fetch-deps.ts --only ai-runtime --platform "$ai_plat"');
  });
});
