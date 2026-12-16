import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { discard } from '../../../../../backend/shared/lib/log.ts';
import { waitFor } from '../../../../../backend/kernel/testing.ts';
import { MODEL_CATALOG, RUNTIME_ABI_VERSION, type CatalogModel } from '../../../../../backend/shared/artifacts/model-catalog.ts';
import { ModelManager, type ModelDownloadEvent } from '../../../shared/models/manager.ts';

function sha256(buf: Uint8Array | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function modelFixture(
  id: 'silero-vad' | 'qwen2.5-coder-1.5b-fim',
  bytes: Buffer | string,
  version: string,
  sizeBytes = bytes.length,
): CatalogModel {
  const fim = id === 'qwen2.5-coder-1.5b-fim';
  return {
    id,
    version,
    sizeBytes,
    abi: RUNTIME_ABI_VERSION,
    role: fim ? 'fim' : 'vad',
    title: fim ? 'Test FIM' : 'Test VAD',
    license: fim ? 'Apache-2.0' : 'MIT',
    files: [
      {
        key: 'main',
        filename: fim ? 'fim.gguf' : 'silero_vad.onnx',
        url: fim ? 'https://example.test/fim.gguf' : 'https://example.test/vad.onnx',
        sizeBytes,
        sha256: sha256(bytes),
      },
    ],
  };
}

describe('ModelManager & pinned catalog', () => {
  test('each list, readiness check and install resolves a single catalog snapshot', () => {
    const dir = makeTempDir('ai-models-snapshot-');
    let reads = 0;
    const manager = new ModelManager({
      modelsDir: dir,
      offline: true,
      logger: discard,
      resolveCatalog: () => {
        reads++;
        return MODEL_CATALOG;
      },
    });
    try {
      expect(manager.list().length).toBe(MODEL_CATALOG.length);
      expect(reads).toBe(1);
      expect(manager.ready('sensevoice-int8')).toBe(false);
      expect(reads).toBe(2);
      expect(() => manager.startInstall('sensevoice-int8')).toThrow(/silero-vad.*offline/);
      expect(reads).toBe(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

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

  test('the official speech model requires the voice detection model', () => {
    expect(MODEL_CATALOG.find((m) => m.id === 'sensevoice-int8')?.requires).toEqual(['silero-vad']);
    for (const m of MODEL_CATALOG) for (const r of m.requires ?? []) expect(MODEL_CATALOG.some((x) => x.id === r)).toBe(true);
  });

  // Dictation needs both models: the speech model's install downloads the
  // voice detection model with it as one install (one progress, under both
  // ids), and its removal takes the voice detection model along.
  test('installs the models a model requires with it as one download, and removes them with it', async () => {
    const dir = makeTempDir('ai-models-requires-');
    const asrBytes = Buffer.from('asr-weights-payload');
    const vadBytes = Buffer.from('vad-weights');
    const file = (name: string, b: Buffer) => ({
      key: 'main' as const,
      filename: name,
      url: `https://example.test/${name}`,
      sizeBytes: b.length,
      sha256: sha256(b),
    });
    const catalog: CatalogModel[] = [
      {
        id: 'sensevoice-int8',
        role: 'asr',
        title: 'ASR',
        version: 'v1',
        abi: RUNTIME_ABI_VERSION,
        sizeBytes: asrBytes.length,
        license: 'Apache-2.0',
        requires: ['silero-vad'],
        files: [file('asr.onnx', asrBytes)],
      },
      {
        id: 'silero-vad',
        role: 'vad',
        title: 'VAD',
        version: 'v1',
        abi: RUNTIME_ABI_VERSION,
        sizeBytes: vadBytes.length,
        license: 'MIT',
        files: [file('vad.onnx', vadBytes)],
      },
    ];
    const fetched: string[] = [];
    const events: ModelDownloadEvent[] = [];
    const removing: string[] = [];
    try {
      const mgr = new ModelManager({
        modelsDir: dir,
        catalog,
        fetch: async (url) => {
          fetched.push(url);
          return new Response(url.endsWith('vad.onnx') ? vadBytes : asrBytes, { status: 200 });
        },
        onBroadcast: (ev) => events.push(ev),
        onBeforeRemove: (m) => void removing.push(m.id),
        logger: discard,
      });
      const state = (id: string) => mgr.list().find((m) => m.id === id)?.state;

      const started = mgr.startInstall('sensevoice-int8');
      expect(started.state).toBe('downloading');
      expect(state('silero-vad')).toBe('downloading');
      // Either model's install is that one download while it runs.
      expect(() => mgr.startInstall('silero-vad')).toThrow('already downloading');
      await waitFor('installed', () => state('sensevoice-int8') === 'installed');
      expect(fetched).toEqual(['https://example.test/vad.onnx', 'https://example.test/asr.onnx']);
      expect(mgr.ready('sensevoice-int8')).toBe(true);
      expect(mgr.installedFile('silero-vad')).toBeDefined();
      const total = asrBytes.length + vadBytes.length;
      const asr = events.filter((e) => e.id === 'sensevoice-int8');
      expect(asr[0]).toEqual({ type: 'model_download', id: 'sensevoice-int8', state: 'downloading', received: 0, total });
      expect(asr.at(-1)).toEqual({ type: 'model_download', id: 'sensevoice-int8', state: 'installed', received: total, total });
      expect(events.filter((e) => e.id === 'silero-vad').at(-1)?.state).toBe('installed');

      // Removed together.
      expect(await mgr.remove('sensevoice-int8')).toBe(true);
      expect(removing).toEqual(['sensevoice-int8', 'silero-vad']);
      expect(existsSync(join(dir, 'silero-vad'))).toBe(false);
      expect(state('silero-vad')).toBe('not_installed');

      // The speech model there without the voice detection model (installed
      // before it was required) is not installed; its install fetches only
      // what is missing.
      mgr.startInstall('sensevoice-int8');
      await waitFor('asr installed', () => state('sensevoice-int8') === 'installed');
      await mgr.remove('silero-vad');
      expect(mgr.installedFile('sensevoice-int8')).toBeDefined();
      expect(state('sensevoice-int8')).toBe('not_installed');
      expect(mgr.ready('sensevoice-int8')).toBe(false);
      fetched.length = 0;
      expect(mgr.startInstall('sensevoice-int8').state).toBe('downloading');
      await waitFor('repaired', () => state('sensevoice-int8') === 'installed');
      expect(fetched).toEqual(['https://example.test/vad.onnx']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('rejects checksum mismatch and byte-cap overflow, cleaning temporary staging directory', async () => {
    const dir = makeTempDir('ai-models-bad-');
    const catalog = [modelFixture('silero-vad', 'expected-good-content', 'v4', 12)];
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
    const catalog = [modelFixture('qwen2.5-coder-1.5b-fim', body, 'v1')];
    let rejectFirst!: (e: Error) => void;
    let firstAborted = false;
    const secondStarted = Promise.withResolvers<void>();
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
            // Hold abort rejection until after run2 starts to deterministically test the cancel + immediate-retry race.
            return new Promise<Response>((_resolve, reject) => {
              rejectFirst = reject;
              init?.signal?.addEventListener('abort', () => {
                firstAborted = true;
              });
            });
          }
          return new Promise<Response>((resolve) => {
            releaseSecond = () => resolve(new Response(body, { status: 200 }));
            secondStarted.resolve();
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
      await waitFor('attempt 1 fetch started', () => attempt === 1);
      expect(() => mgr.startInstall('qwen2.5-coder-1.5b-fim')).toThrow(/already downloading/);
      try {
        mgr.startInstall('qwen2.5-coder-1.5b-fim');
        expect.unreachable();
      } catch (e) {
        expect(e).toMatchObject({ code: 'already_downloading', status: 409 });
      }

      // Cancel run1 and IMMEDIATELY start run2 before run1's delayed catch executes!
      expect(mgr.cancelInstall('qwen2.5-coder-1.5b-fim')).toBe(true);
      expect(firstAborted).toBe(true);
      const retryView = mgr.startInstall('qwen2.5-coder-1.5b-fim');
      expect(retryView.state).toBe('downloading');

      // The old transport is still pending when the replacement starts.
      await secondStarted.promise;
      rejectFirst(new DOMException('Aborted', 'AbortError'));
      expect(mgr.list()[0]?.state).toBe('downloading');
      expect(() => mgr.startInstall('qwen2.5-coder-1.5b-fim')).toThrow(/already downloading/);

      releaseSecond();
      await waitFor('retry install done', () => mgr.list()[0]?.state === 'installed');
      expect(events.at(-1)?.state).toBe('installed');
      expect(readdirSync(join(dir, '.tmp'))).toEqual([]);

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
    const catalog = [modelFixture('silero-vad', bytes, 'v4')];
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
    const catalog = [modelFixture('silero-vad', body, 'v1')];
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

  test('supports cancelInstall and remove after dynamic catalog rollback, rejects unsafe ids, prunes old versions, and upgrades outdated requirements', async () => {
    const dir = makeTempDir('ai-models-dyn-');
    const vadV1 = Buffer.from('vad-weights-v1');
    const vadV2 = Buffer.from('vad-weights-v2-updated');
    const vadV2b = Buffer.from('vad-weights-v2-redigest');
    const asrV1 = Buffer.from('asr-weights-v1');
    const asrV2 = Buffer.from('asr-weights-v2');
    const customV1 = Buffer.from('custom-fim-weights');
    const mkFile = (filename: string, data: Buffer) => ({
      key: 'main' as const,
      filename,
      url: `https://example.test/${filename}?h=${sha256(data).slice(0, 8)}`,
      sizeBytes: data.length,
      sha256: sha256(data),
    });

    const customModel: CatalogModel = {
      id: 'custom-fim',
      role: 'fim',
      title: 'Custom FIM',
      version: 'v1',
      abi: RUNTIME_ABI_VERSION,
      sizeBytes: customV1.length,
      license: 'MIT',
      files: [mkFile('custom.gguf', customV1)],
    };
    const customDownloading: CatalogModel = {
      id: 'custom-dl',
      role: 'text',
      title: 'Custom DL',
      version: 'v1',
      abi: RUNTIME_ABI_VERSION,
      sizeBytes: 64,
      license: 'MIT',
      files: [mkFile('dl.gguf', Buffer.from('dl-payload'))],
    };

    let vadSpec: CatalogModel = {
      id: 'silero-vad',
      role: 'vad',
      title: 'VAD',
      version: 'v1',
      abi: RUNTIME_ABI_VERSION,
      sizeBytes: vadV1.length,
      license: 'MIT',
      files: [mkFile('vad.onnx', vadV1)],
    };
    let asrSpec: CatalogModel = {
      id: 'sensevoice-int8',
      role: 'asr',
      title: 'ASR',
      version: 'v1',
      abi: RUNTIME_ABI_VERSION,
      sizeBytes: asrV1.length,
      license: 'Apache-2.0',
      requires: ['silero-vad'],
      files: [mkFile('asr.onnx', asrV1)],
    };
    let catalog: CatalogModel[] = [asrSpec, vadSpec, customModel, customDownloading];

    const payloadByUrl = new Map<string, Buffer>([
      [vadSpec.files[0]!.url, vadV1],
      [asrSpec.files[0]!.url, asrV1],
      [customModel.files[0]!.url, customV1],
    ]);
    const fetched: string[] = [];
    const removedCalls: Array<{ id: string; role: string; paths: readonly string[] }> = [];
    let dlAborted = false;

    try {
      const mgr = new ModelManager({
        modelsDir: dir,
        resolveCatalog: () => catalog,
        fetch: async (url, init) => {
          fetched.push(url);
          if (url.includes('dl.gguf')) {
            return new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () => {
                dlAborted = true;
                reject(new DOMException('Aborted', 'AbortError'));
              });
            });
          }
          const body = payloadByUrl.get(url);
          if (!body) return new Response('missing', { status: 404 });
          return new Response(body, { status: 200 });
        },
        onBeforeRemove: (m, paths) => {
          removedCalls.push({ id: m.id, role: m.role, paths });
        },
        logger: discard,
      });

      // 1. Install custom-fim and start downloading custom-dl, then roll back catalog to remove both.
      mgr.startInstall('custom-fim');
      await waitFor('custom-fim installed', () => mgr.list().find((m) => m.id === 'custom-fim')?.state === 'installed');
      const customInstalledPath = mgr.installedFile('custom-fim')!.path;

      mgr.startInstall('custom-dl');
      await waitFor('custom-dl fetch started', () => fetched.some((u) => u.includes('dl.gguf')));

      // Catalog rolls back: custom-fim and custom-dl disappear from catalogEntries().
      catalog = [asrSpec, vadSpec];

      // cancelInstall works for the stranded active download even though it is no longer in the catalog.
      expect(mgr.cancelInstall('custom-dl')).toBe(true);
      expect(dlAborted).toBe(true);
      expect(readdirSync(join(dir, '.tmp'))).toEqual([]);

      // remove() works for the stranded installed model and invokes onBeforeRemove with its stored role ('fim').
      expect(await mgr.remove('custom-fim')).toBe(true);
      expect(removedCalls).toEqual([{ id: 'custom-fim', role: 'fim', paths: [customInstalledPath] }]);
      expect(existsSync(join(dir, 'custom-fim'))).toBe(false);
      await expect(mgr.remove('custom-fim')).rejects.toMatchObject({ code: 'not_found', status: 404 });

      // Unsafe segments & dot-prefixed internal dirs (.tmp) are always rejected.
      for (const badId of ['', '.', '..', '../escape', 'a/b', '.tmp', 'never-installed']) {
        expect(() => mgr.cancelInstall(badId)).toThrow(/unknown model/);
        await expect(mgr.remove(badId)).rejects.toMatchObject({ code: 'not_found', status: 404 });
      }
      expect(existsSync(join(dir, '.tmp'))).toBe(true);

      // 2. Install sensevoice-int8 + silero-vad at v1.
      fetched.length = 0;
      mgr.startInstall('sensevoice-int8');
      await waitFor('asr v1 installed', () => mgr.list().find((m) => m.id === 'sensevoice-int8')?.state === 'installed');
      expect(existsSync(join(dir, 'silero-vad', 'v1'))).toBe(true);
      expect(existsSync(join(dir, 'sensevoice-int8', 'v1'))).toBe(true);

      // 3. Dynamic catalog bumps required silero-vad to v2 (sensevoice-int8 stays v1):
      //    startInstall('sensevoice-int8') upgrades silero-vad to v2 and prunes silero-vad/v1.
      vadSpec = { ...vadSpec, version: 'v2', sizeBytes: vadV2.length, files: [mkFile('vad.onnx', vadV2)] };
      payloadByUrl.set(vadSpec.files[0]!.url, vadV2);
      catalog = [asrSpec, vadSpec];
      fetched.length = 0;
      mgr.startInstall('sensevoice-int8');
      await waitFor('vad upgraded to v2', () => mgr.installedFile('silero-vad')?.version === 'v2');
      await waitFor('upgrade settled', () => mgr.list().find((m) => m.id === 'sensevoice-int8')?.state === 'installed');
      expect(fetched).toEqual([vadSpec.files[0]!.url]);
      expect(existsSync(join(dir, 'silero-vad', 'v1'))).toBe(false);
      expect(existsSync(join(dir, 'silero-vad', 'v2'))).toBe(true);

      // 4. Same version v2 on silero-vad but changed sha256 + bumped sensevoice-int8 to v2:
      //    both are re-installed and sensevoice-int8/v1 is pruned.
      vadSpec = { ...vadSpec, sizeBytes: vadV2b.length, files: [mkFile('vad.onnx', vadV2b)] };
      asrSpec = { ...asrSpec, version: 'v2', sizeBytes: asrV2.length, files: [mkFile('asr.onnx', asrV2)] };
      payloadByUrl.set(vadSpec.files[0]!.url, vadV2b);
      payloadByUrl.set(asrSpec.files[0]!.url, asrV2);
      catalog = [asrSpec, vadSpec];
      fetched.length = 0;
      mgr.startInstall('sensevoice-int8');
      await waitFor('asr upgraded to v2', () => mgr.installedFile('sensevoice-int8')?.version === 'v2');
      await waitFor('v2 upgrade settled', () => mgr.list().find((m) => m.id === 'sensevoice-int8')?.state === 'installed');
      expect(fetched).toEqual([vadSpec.files[0]!.url, asrSpec.files[0]!.url]);
      expect(existsSync(join(dir, 'sensevoice-int8', 'v1'))).toBe(false);
      expect(existsSync(join(dir, 'sensevoice-int8', 'v2'))).toBe(true);

      // A late catalog replacement during the dependent's unload changes
      // the artifact under the same version. Keep its files for explicit review.
      const cleanup = new ModelManager({
        modelsDir: dir,
        resolveCatalog: () => catalog,
        logger: discard,
        onBeforeRemove(m) {
          if (m.id === vadSpec.id) catalog = [asrSpec, { ...vadSpec, files: [mkFile('vad.onnx', vadV2)] }];
        },
      });
      expect(await cleanup.remove(asrSpec.id)).toBe(true);
      expect(existsSync(join(dir, vadSpec.id, 'installed.json'))).toBe(true);
      cleanup.close();
      mgr.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
