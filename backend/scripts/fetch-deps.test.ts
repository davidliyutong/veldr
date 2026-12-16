import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as tar from 'tar';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SLUG } from '../shared/lib/brand.ts';
import { tempDir } from '../shared/testdata/tempdir.ts';
import type { DownloadTransport } from './download.ts';
import {
  AI_RUNTIME,
  AI_RUNTIME_PLATFORMS,
  ALL_SUBMODULES,
  ENCODER_LICENSES,
  ENCODER_PLATFORMS,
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

const lookup = async () => [{ address: '1.1.1.1' }];

function streamSource(url: string, bytes: Uint8Array, opts: { contentLength?: number; chunkSize?: number } = {}) {
  const calls: string[] = [];
  const chunkSize = opts.chunkSize ?? 16;
  const transport: DownloadTransport = {
    lookup,
    async fetch(input, init) {
      const target = new URL(input);
      target.host = new Headers(init?.headers).get('Host')!;
      calls.push(target.href);
      if (target.href !== url) return new Response(null, { status: 404 });
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < bytes.length; i += chunkSize) controller.enqueue(bytes.subarray(i, i + chunkSize));
          controller.close();
        },
      });
      const headers = new Headers();
      if (opts.contentLength !== undefined) headers.set('content-length', String(opts.contentLength));
      return new Response(stream, { headers });
    },
  };
  return { transport, calls };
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

  test('a digest mismatch and both forms of oversize download leave the cache untouched', async () => {
    const cacheDir = tempDir('deps-stream-');
    const rel = ALL_SUBMODULES.vt;
    const art = rel.artifacts.wasm!;
    const url = depUrlOf(rel, art);
    const data = new Uint8Array(101);
    const download = (source: ReturnType<typeof streamSource>) =>
      fetchDepArchiveToFile(rel, art, { cacheDir, maxBytes: 100, transport: source.transport });
    await expect(download(streamSource(url, data.subarray(0, 100)))).rejects.toThrow(/does not match the pinned/);
    await expect(download(streamSource(url, data.subarray(0, 1), { contentLength: 200 }))).rejects.toThrow(/more than 100 bytes/);
    await expect(download(streamSource(url, data))).rejects.toThrow(/more than 100 bytes/);
    expect(readdirSync(cacheDir)).toEqual([]);
  });

  test('a GitHub asset redirect keeps one deadline, checks each address and publishes a verified cache entry once', async () => {
    const cacheDir = tempDir('deps-release-');
    const rel = ALL_SUBMODULES.vt;
    const data = Buffer.from('archive');
    const art = { ...rel.artifacts.wasm!, sha256: sha256(data) };
    const signed = 'https://release-assets.githubusercontent.com/release?sig=secret-token';
    const hosts: string[] = [];
    const requests: string[] = [];
    const signals: AbortSignal[] = [];
    const transport: DownloadTransport = {
      async lookup(host) {
        hosts.push(host);
        return [{ address: hosts.length === 1 ? '1.1.1.1' : '8.8.8.8' }];
      },
      async fetch(input, init) {
        const headers = new Headers(init?.headers);
        expect(headers.get('Host')).toBe(hosts.at(-1)!);
        expect(init?.credentials).toBe('omit');
        expect(init?.redirect).toBe('manual');
        expect(headers.has('authorization')).toBe(false);
        signals.push(init!.signal!);
        requests.push(input);
        return requests.length === 1 ? Response.redirect(signed, 302) : new Response(data);
      },
    };
    const fetch = () => fetchDepArchiveToFile(rel, art, { cacheDir, transport });
    const path = await fetch();
    expect(readFileSync(path)).toEqual(data);
    expect(await fetch()).toBe(path);
    expect(hosts).toEqual(['github.com', 'release-assets.githubusercontent.com']);
    expect(requests).toEqual([
      depUrlOf(rel, art).replace('github.com', '1.1.1.1'),
      signed.replace('release-assets.githubusercontent.com', '8.8.8.8'),
    ]);
    expect(signals[1]).toBe(signals[0]);
    expect(readdirSync(cacheDir)).toHaveLength(1);
  });

  test('foreign redirects, mixed DNS, loops and interrupted signed streams never leak tokens or leave temporary files', async () => {
    const cacheDir = tempDir('deps-refused-');
    const rel = ALL_SUBMODULES.vt;
    const art = rel.artifacts.wasm!;
    const signed = 'https://release-assets.githubusercontent.com/release?sig=secret-token';
    for (const mode of ['foreign', 'mixed', 'loop', 'interrupted']) {
      let requests = 0;
      const transport: DownloadTransport = {
        lookup: async (host) => (mode === 'mixed' && host !== 'github.com' ? [{ address: '1.1.1.1' }, { address: '127.0.0.1' }] : lookup()),
        async fetch(input) {
          requests++;
          if (mode === 'foreign') return Response.redirect('https://other.example/file?sig=secret-token');
          if (mode === 'interrupted' && requests > 1)
            return new Response(
              new ReadableStream({
                start(c) {
                  c.error(new Error(input));
                },
              }),
            );
          return Response.redirect(signed);
        },
      };
      const error = await fetchDepArchiveToFile(rel, art, { cacheDir, transport }).catch((e: Error) => e);
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).not.toContain('secret-token');
      expect(requests).toBe(mode === 'loop' ? 4 : mode === 'interrupted' ? 2 : 1);
      expect(readdirSync(cacheDir)).toEqual([]);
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
      // One archive per platform, glibc's and musl's.
      const encs = Object.fromEntries(
        await Promise.all(
          ENCODER_PLATFORMS.map(async (p, i) => [p, await makeTarGz({ ...encFiles, encoder: new Uint8Array([i, i, i]) })] as const),
        ),
      );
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
          artifacts: Object.fromEntries(ENCODER_PLATFORMS.map((p) => [p, { name: `enc-${p}.tar.gz`, sha256: sha256(encs[p]!) }])),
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
      for (const p of ENCODER_PLATFORMS) seed(submodules.encoder, p, encs[p]!);

      // Core staging + checkDeps passes without downloading ai-runtime when not staged on disk.
      const blocked = async () => {
        throw new Error('unexpected network call');
      };
      const offline = { lookup: blocked, fetch: blocked };
      const local = { repoRoot: root, submodules };
      await stageDeps(['vt', 'encoder'], { ...local, quiet: true, transport: offline });
      await checkDeps(local);

      // A missing archive makes --check fail locally even if the stamp is
      // current. Re-staging repairs only that cache entry.
      const vt = submodules.vt;
      const wasm = vt.artifacts.wasm!;
      const cache = join(cacheDir, `${vt.repo}-v${vt.version}-${wasm.name}`);
      const restore = streamSource(depUrlOf(vt, wasm), vtTgz);
      rmSync(cache);
      await expect(checkDeps(local)).rejects.toThrow('make deps');
      await stageDeps(['vt', 'encoder'], { ...local, quiet: true, transport: restore.transport });
      expect(restore.calls).toEqual([depUrlOf(vt, wasm)]);
      await checkDeps(local);

      // Stage ai-runtime via streamed local mock fetch into dist/deps/ai-runtime/darwin-arm64.
      const aiUrl = depUrlOf(submodules['ai-runtime'], submodules['ai-runtime'].artifacts['darwin-arm64']!);
      const aiMock = streamSource(aiUrl, aiMac);
      await stageDeps(['ai-runtime'], {
        repoRoot: root,
        submodules,
        aiRuntimePlatforms: 'darwin-arm64',
        quiet: true,
        transport: aiMock.transport,
      });
      expect(aiMock.calls).toEqual([aiUrl]);
      // Stamp stays beside <plat>/, never inside it (keeps Contents/Helpers/ai-runtime clean for macOS codesign).
      const stagedEntries = readdirSync(join(root, 'dist', 'deps', 'ai-runtime', 'darwin-arm64')).sort();
      expect(stagedEntries).toEqual(['LICENSE', 'THIRD_PARTY_NOTICES.txt', 'veldr-llama-worker', 'veldr-speech-worker']);
      expect(existsSync(join(root, 'dist', 'deps', 'ai-runtime', '.staged-darwin-arm64.json'))).toBe(true);
      await checkDeps(local);

      // Tampering with or injecting a file in staged ai-runtime fails checkDeps; re-staging restores it.
      writeFileSync(join(root, 'dist', 'deps', 'ai-runtime', 'darwin-arm64', 'extra.txt'), 'injected');
      await expect(checkDeps(local)).rejects.toThrow(/dist\/deps\/ai-runtime\/darwin-arm64 does not match/);
      await stageDeps(['ai-runtime'], {
        repoRoot: root,
        submodules,
        aiRuntimePlatforms: 'darwin-arm64',
        quiet: true,
        transport: offline,
      });
      await checkDeps(local);

      // --archives-only stages verified archive without re-downloading.
      await stageDeps(['ai-runtime'], {
        repoRoot: root,
        submodules,
        aiRuntimePlatforms: 'darwin-arm64',
        archivesOnly: true,
        quiet: true,
        transport: offline,
      });
      const stagedArchive = join(root, 'dist', 'deps', 'ai-runtime-archives', `${SLUG}-ai-runtime-darwin-arm64.tar.gz`);
      expect(readFileSync(stagedArchive)).toEqual(Buffer.from(aiMac));
      await checkDeps(local);

      // Corrupt staged archive fails checkDeps.
      writeFileSync(stagedArchive, 'corrupt');
      await expect(checkDeps(local)).rejects.toThrow(/ai-runtime-archives/);
      rmSync(stagedArchive);

      // Corrupt vt wasm -> fails checkDeps; re-staging restores it.
      writeFileSync(join(root, 'packages', 'terminal', 'src', 'vt', 'ghostty-vt.wasm'), 'corrupted');
      await expect(checkDeps(local)).rejects.toThrow(/ghostty-vt\.wasm does not match/);
      rmSync(join(root, 'dist', 'deps', '.staged-vt.json'), { force: true });
      await stageDeps(['vt'], { repoRoot: root, submodules, quiet: true, transport: offline });
      await checkDeps(local);

      // Remove vt wasm -> fails checkDeps offline immediately.
      rmSync(join(root, 'packages', 'terminal', 'src', 'vt', 'ghostty-vt.wasm'));
      await expect(checkDeps(local)).rejects.toThrow(/ghostty-vt\.wasm is missing/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === 'win32')('stageDeps rejects an ai-runtime archive containing a symlink escaping destDir', async () => {
    const root = mkdtempSync(join(tmpdir(), 'deps-symlink-'));
    try {
      const src = join(root, 'src');
      mkdirSync(src, { recursive: true });
      writeFileSync(join(src, 'LICENSE'), 'MIT\n');
      symlinkSync('../../outside', join(src, 'escape'));
      const badTgzPath = join(root, 'bad.tar.gz');
      await tar.create({ gzip: true, cwd: src, file: badTgzPath }, ['.']);
      const badBytes = readFileSync(badTgzPath);

      const rel: SubmoduleRelease = {
        repo: 'veldr-ai-runtime',
        version: '0.1.0',
        artifacts: { 'darwin-arm64': { name: 'bad.tar.gz', sha256: sha256(badBytes) } },
      };
      const submodules: Record<SubmoduleKind, SubmoduleRelease> = { ...ALL_SUBMODULES, 'ai-runtime': rel };
      const mock = streamSource(depUrlOf(rel, rel.artifacts['darwin-arm64']!), badBytes);
      await expect(
        stageDeps(['ai-runtime'], {
          repoRoot: root,
          submodules,
          aiRuntimePlatforms: 'darwin-arm64',
          quiet: true,
          transport: mock.transport,
        }),
      ).rejects.toThrow(/escapes extraction root/);
      expect(existsSync(join(root, 'dist', 'deps', 'ai-runtime', 'darwin-arm64'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('scripts/desktop.sh has no sibling ../*-ai-runtime probe and delegates auto-fetch to fetch-deps.ts', () => {
    const desktopSh = readFileSync(join(import.meta.dir, '..', '..', 'scripts', 'desktop.sh'), 'utf8');
    expect(desktopSh).not.toMatch(/\.\.\/[^\s"']*ai-runtime/);
    expect(desktopSh).toContain('bun backend/scripts/fetch-deps.ts --only ai-runtime --platform "$ai_plat"');
  });
});
