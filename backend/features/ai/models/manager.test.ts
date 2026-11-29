import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { discard } from '#shared/lib/log.ts';
import { waitFor } from '#kernel/testing.ts';
import { MODEL_CATALOG, RUNTIME_ABI_VERSION, type CatalogModel } from './catalog.ts';
import { ModelManager, type ModelDownloadEvent } from './manager.ts';

function sha256(buf: Uint8Array | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe('ModelManager & pinned catalog', () => {
  test('official catalog pins every model with valid HTTPS URLs and SHA-256 digests', () => {
    expect(MODEL_CATALOG.map((m) => m.id)).toEqual([
      'qwen2.5-coder-0.5b-fim',
      'qwen2.5-coder-1.5b-fim',
      'qwen2.5-coder-3b-fim',
      'qwen2.5-1.5b-instruct',
      'sensevoice-int8',
      'silero-vad',
    ]);
    for (const m of MODEL_CATALOG.filter((x) => x.role === 'fim')) expect(m.fimTokens).toBeDefined();
    for (const m of MODEL_CATALOG) {
      expect(m.sizeBytes).toBeGreaterThan(0);
      expect(m.license.length).toBeGreaterThan(0);
      expect(m.files.length).toBeGreaterThan(0);
      for (const f of m.files) {
        expect(f.url.startsWith('https://')).toBe(true);
        expect(f.sha256).toMatch(/^[a-f0-9]{64}$/);
        expect(f.sizeBytes).toBeGreaterThan(0);
      }
    }
  });

  test('downloads multi-file model, verifies SHA-256, activates atomically, and retains across restarts', async () => {
    const dir = makeTempDir('ai-models-ok-');
    const mainBytes = Buffer.from('fake-sensevoice-onnx-weights-payload');
    const tokenBytes = Buffer.from('0 <blk>\n1 hello\n');
    const catalog: CatalogModel[] = [
      {
        id: 'sensevoice-int8',
        role: 'asr',
        title: 'Test SenseVoice',
        version: 'v1',
        abi: RUNTIME_ABI_VERSION,
        sizeBytes: mainBytes.length + tokenBytes.length,
        license: 'Apache-2.0',
        files: [
          {
            key: 'main',
            filename: 'model.int8.onnx',
            url: 'https://example.test/model.onnx',
            sizeBytes: mainBytes.length,
            sha256: sha256(mainBytes),
          },
          {
            key: 'tokens',
            filename: 'tokens.txt',
            url: 'https://example.test/tokens.txt',
            sizeBytes: tokenBytes.length,
            sha256: sha256(tokenBytes),
          },
        ],
      },
    ];
    const events: ModelDownloadEvent[] = [];
    try {
      const mgr = new ModelManager({
        modelsDir: dir,
        catalog,
        fetch: async (url) => {
          const data = url.endsWith('tokens.txt') ? tokenBytes : mainBytes;
          return new Response(data, { status: 200 });
        },
        onBroadcast: (ev) => events.push(ev),
        logger: discard,
      });

      const started = mgr.startInstall('sensevoice-int8');
      expect(started.state).toBe('downloading');
      await waitFor('model installed', () => mgr.list()[0]?.state === 'installed');

      expect(events.map((e) => e.state)).toContain('downloading');
      expect(events.map((e) => e.state)).toContain('verifying');
      expect(events.at(-1)?.state).toBe('installed');

      const mainFile = mgr.installedFile('sensevoice-int8', 'main');
      const tokFile = mgr.installedFile('sensevoice-int8', 'tokens');
      expect(mainFile && existsSync(mainFile.path)).toBe(true);
      expect(tokFile && existsSync(tokFile.path)).toBe(true);
      expect(readdirSync(join(dir, '.tmp'))).toEqual([]);

      // New manager instance retains compatible installed model across upgrades.
      const mgr2 = new ModelManager({ modelsDir: dir, catalog, logger: discard });
      expect(mgr2.list()[0]?.state).toBe('installed');
      expect(mgr2.installedFile('sensevoice-int8', 'main')?.version).toBe('v1');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('rejects checksum mismatch and byte-cap overflow, cleaning temporary staging directory', async () => {
    const dir = makeTempDir('ai-models-bad-');
    const catalog: CatalogModel[] = [
      {
        id: 'silero-vad',
        role: 'vad',
        title: 'Test VAD',
        version: 'v4',
        abi: RUNTIME_ABI_VERSION,
        sizeBytes: 12,
        license: 'MIT',
        files: [
          {
            key: 'main',
            filename: 'silero_vad.onnx',
            url: 'https://example.test/vad.onnx',
            sizeBytes: 12,
            sha256: sha256('expected-good-content'),
          },
        ],
      },
    ];
    try {
      const mgr = new ModelManager({
        modelsDir: dir,
        catalog,
        fetch: async () => new Response('corrupted-payload', { status: 200 }),
        logger: discard,
      });
      mgr.startInstall('silero-vad');
      await waitFor('checksum failure', () => mgr.list()[0]?.state === 'error');
      expect(mgr.list()[0]?.error).toBe('checksum_mismatch');
      expect(mgr.installedFile('silero-vad')).toBeUndefined();
      expect(readdirSync(join(dir, '.tmp'))).toEqual([]);

      // Oversized payload (> sizeBytes + 16 MiB) fails with too_large and cleans .tmp.
      const bigMgr = new ModelManager({
        modelsDir: dir,
        catalog,
        fetch: async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                const chunk = new Uint8Array(4 << 20);
                for (let i = 0; i < 5; i++) controller.enqueue(chunk);
                controller.close();
              },
            }),
            { status: 200 },
          ),
        logger: discard,
      });
      bigMgr.startInstall('silero-vad');
      await waitFor('too_large failure', () => bigMgr.list()[0]?.state === 'error');
      expect(bigMgr.list()[0]?.error).toBe('too_large');
      expect(readdirSync(join(dir, '.tmp'))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('enforces single-flight (409 already_downloading), handles cancel+immediate-retry without evicting retry, and passes catalog model to onBeforeRemove', async () => {
    const dir = makeTempDir('ai-models-ctl-');
    const body = Buffer.from('good-fim-model-bytes');
    const catalog: CatalogModel[] = [
      {
        id: 'qwen2.5-coder-1.5b-fim',
        role: 'fim',
        title: 'Test FIM',
        version: 'v1',
        abi: RUNTIME_ABI_VERSION,
        sizeBytes: body.length,
        license: 'Apache-2.0',
        files: [
          {
            key: 'main',
            filename: 'fim.gguf',
            url: 'https://example.test/fim.gguf',
            sizeBytes: body.length,
            sha256: sha256(body),
          },
        ],
      },
    ];
    let rejectFirst!: (e: Error) => void;
    let releaseSecond!: () => void;
    let attempt = 0;
    const removedModels: string[] = [];
    const removedPaths: string[] = [];
    const events: ModelDownloadEvent[] = [];
    try {
      const mgr = new ModelManager({
        modelsDir: dir,
        catalog,
        fetch: async (_u, init) => {
          attempt++;
          if (attempt === 1) {
            // Delay abort rejection slightly to reproduce the cancel + immediate-retry race.
            return new Promise<Response>((_resolve, reject) => {
              rejectFirst = reject;
              init?.signal?.addEventListener('abort', () => {
                setTimeout(() => reject(new DOMException('Aborted', 'AbortError')), 25);
              });
            });
          }
          return new Promise<Response>((resolve) => {
            releaseSecond = () => resolve(new Response(body, { status: 200 }));
          });
        },
        onBroadcast: (ev) => events.push(ev),
        onBeforeRemove: async (model, paths) => {
          removedModels.push(`${model.id}:${model.role}`);
          removedPaths.push(...paths);
        },
        logger: discard,
      });

      mgr.startInstall('qwen2.5-coder-1.5b-fim');
      expect(() => mgr.startInstall('qwen2.5-coder-1.5b-fim')).toThrow(/already downloading/);
      try {
        mgr.startInstall('qwen2.5-coder-1.5b-fim');
        expect.unreachable();
      } catch (e) {
        expect(e).toMatchObject({ code: 'already_downloading', status: 409 });
      }

      // Cancel run1 and IMMEDIATELY start run2 before run1's delayed catch executes!
      expect(mgr.cancelInstall('qwen2.5-coder-1.5b-fim')).toBe(true);
      const retryView = mgr.startInstall('qwen2.5-coder-1.5b-fim');
      expect(retryView.state).toBe('downloading');

      // Wait past run1's delayed catch (25ms); run2 must STILL be active & tracked!
      await new Promise((r) => setTimeout(r, 50));
      expect(mgr.list()[0]?.state).toBe('downloading');
      expect(() => mgr.startInstall('qwen2.5-coder-1.5b-fim')).toThrow(/already downloading/);

      releaseSecond();
      await waitFor('retry install done', () => mgr.list()[0]?.state === 'installed');
      expect(events.at(-1)?.state).toBe('installed');
      expect(readdirSync(join(dir, '.tmp'))).toEqual([]);
      void rejectFirst;

      const installedPath = mgr.installedFile('qwen2.5-coder-1.5b-fim')!.path;
      expect(await mgr.remove('qwen2.5-coder-1.5b-fim')).toBe(true);
      expect(removedModels).toEqual(['qwen2.5-coder-1.5b-fim:fim']);
      expect(removedPaths).toEqual([installedPath]);
      expect(existsSync(installedPath)).toBe(false);
      expect(mgr.list()[0]?.state).toBe('not_installed');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('supports offline mode with verified seedDirs and refuses unseeded offline downloads (503 offline)', async () => {
    const dir = makeTempDir('ai-models-offline-');
    const seedDir = join(dir, 'seed');
    mkdirSync(seedDir, { recursive: true });
    const bytes = Buffer.from('verified-offline-vad-model');
    const catalog: CatalogModel[] = [
      {
        id: 'silero-vad',
        role: 'vad',
        title: 'Test VAD',
        version: 'v4',
        abi: RUNTIME_ABI_VERSION,
        sizeBytes: bytes.length,
        license: 'MIT',
        files: [
          {
            key: 'main',
            filename: 'silero_vad.onnx',
            url: 'https://example.test/vad.onnx',
            sizeBytes: bytes.length,
            sha256: sha256(bytes),
          },
        ],
      },
    ];
    let fetchCalls = 0;
    try {
      const noSeed = new ModelManager({
        modelsDir: join(dir, 'm1'),
        catalog,
        offline: true,
        fetch: async () => {
          fetchCalls++;
          return new Response(bytes, { status: 200 });
        },
        logger: discard,
      });
      try {
        noSeed.startInstall('silero-vad');
        expect.unreachable();
      } catch (e) {
        expect(e).toMatchObject({ code: 'offline', status: 503 });
      }
      expect(fetchCalls).toBe(0);

      // Corrupted seed in offline mode fails with error 'offline' without fetching network.
      writeFileSync(join(seedDir, 'silero_vad.onnx'), 'corrupted');
      const badSeed = new ModelManager({
        modelsDir: join(dir, 'm2'),
        catalog,
        offline: true,
        seedDirs: [seedDir],
        fetch: async () => {
          fetchCalls++;
          return new Response(bytes, { status: 200 });
        },
        logger: discard,
      });
      badSeed.startInstall('silero-vad');
      await waitFor('bad seed error', () => badSeed.list()[0]?.state === 'error');
      expect(badSeed.list()[0]?.error).toBe('offline');
      expect(fetchCalls).toBe(0);

      // Valid verified seed installs cleanly offline with zero network calls.
      writeFileSync(join(seedDir, 'silero_vad.onnx'), bytes);
      const okSeed = new ModelManager({
        modelsDir: join(dir, 'm3'),
        catalog,
        offline: true,
        seedDirs: [seedDir],
        fetch: async () => {
          fetchCalls++;
          return new Response(bytes, { status: 200 });
        },
        logger: discard,
      });
      okSeed.startInstall('silero-vad');
      await waitFor('seed installed', () => okSeed.list()[0]?.state === 'installed');
      expect(okSeed.installedFile('silero-vad')).toBeDefined();
      expect(fetchCalls).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('rejects incompatible ABI (future or older), path traversal, and incomplete files metadata', () => {
    const dir = makeTempDir('ai-models-meta-');
    try {
      const verDir = join(dir, 'silero-vad', 'v99');
      mkdirSync(verDir, { recursive: true });
      writeFileSync(join(verDir, 'silero_vad.onnx'), 'x');
      const metaFile = join(dir, 'silero-vad', 'installed.json');
      const mgr = new ModelManager({ modelsDir: dir, logger: discard });

      for (const bad of [
        { id: 'silero-vad', version: 'v99', abi: RUNTIME_ABI_VERSION + 1, sha256: '0'.repeat(64), files: { main: 'silero_vad.onnx' } },
        { id: 'silero-vad', version: 'v99', abi: RUNTIME_ABI_VERSION - 1, sha256: '0'.repeat(64), files: { main: 'silero_vad.onnx' } },
        { id: 'silero-vad', version: '../escape', abi: RUNTIME_ABI_VERSION, sha256: '0'.repeat(64), files: { main: 'silero_vad.onnx' } },
        { id: 'silero-vad', version: 'v99', abi: RUNTIME_ABI_VERSION, sha256: '0'.repeat(64), files: { main: '../escape.onnx' } },
        { id: 'silero-vad', version: 'v99', abi: RUNTIME_ABI_VERSION, sha256: '0'.repeat(64), files: {} },
      ]) {
        writeFileSync(metaFile, JSON.stringify({ ...bad, installedAt: new Date().toISOString() }));
        expect(mgr.installedFile('silero-vad')).toBeUndefined();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === 'win32')('enforces 0700 dirs, 0600 files, and rejects symlinks on POSIX', async () => {
    const dir = makeTempDir('ai-models-posix-');
    const body = Buffer.from('posix-model-bytes');
    const catalog: CatalogModel[] = [
      {
        id: 'silero-vad',
        role: 'vad',
        title: 'Test VAD',
        version: 'v1',
        abi: RUNTIME_ABI_VERSION,
        sizeBytes: body.length,
        license: 'MIT',
        files: [
          {
            key: 'main',
            filename: 'silero_vad.onnx',
            url: 'https://example.test/vad.onnx',
            sizeBytes: body.length,
            sha256: sha256(body),
          },
        ],
      },
    ];
    try {
      // Pre-existing loose dir must be tightened to 0700.
      chmodSync(dir, 0o755);
      const mgr = new ModelManager({
        modelsDir: dir,
        catalog,
        fetch: async () => new Response(body, { status: 200 }),
        logger: discard,
      });
      mgr.startInstall('silero-vad');
      await waitFor('posix installed', () => mgr.list()[0]?.state === 'installed');

      expect(statSync(dir).mode & 0o777).toBe(0o700);
      const installed = mgr.installedFile('silero-vad')!;
      expect(statSync(installed.path).mode & 0o777).toBe(0o600);
      expect(statSync(join(dir, 'silero-vad', 'installed.json')).mode & 0o777).toBe(0o600);

      // Replacing the weight file with a symlink must cause readInstalled to reject it.
      const outside = join(dir, 'outside.onnx');
      writeFileSync(outside, body);
      rmSync(installed.path);
      symlinkSync(outside, installed.path);
      expect(mgr.installedFile('silero-vad')).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
