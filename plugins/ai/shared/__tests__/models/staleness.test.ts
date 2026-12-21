import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { discard } from '../../../../../backend/shared/lib/log.ts';
import { waitFor } from '../../../../../backend/kernel/testing.ts';
import { RUNTIME_ABI_VERSION, type CatalogModel } from '../../../../../backend/shared/artifacts/model-catalog.ts';
import type { AiRuntimeRelease } from '../../../../../backend/shared/ai-runtime/manifest.ts';
import { areSpecsCurrent, isSpecCurrent, modelArtifactSpec, runtimeArtifactSpec } from '../../artifact-spec.ts';
import { ModelManager, type ModelDownloadEvent } from '../../models/manager.ts';

function sha256(buf: Uint8Array | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

function makeModel(
  id: string,
  opts: { version?: string; payload?: string; role?: CatalogModel['role']; requires?: string[] } = {},
): CatalogModel {
  const payload = opts.payload ?? `${id}-${opts.version ?? 'v1'}`;
  const version = opts.version ?? 'v1';
  const digest = sha256(payload);
  return {
    id,
    role: opts.role ?? 'fim',
    title: id,
    version,
    abi: RUNTIME_ABI_VERSION,
    sizeBytes: payload.length,
    license: 'MIT',
    ...(opts.requires ? { requires: opts.requires } : {}),
    files: [
      {
        key: 'main',
        filename: `${id}.bin`,
        url: `https://example.test/${id}/${version}.bin`,
        sizeBytes: payload.length,
        sha256: digest,
      },
    ],
  };
}

describe('shared artifact spec staleness helper', () => {
  test('compares model and runtime specs by pinned identity while ignoring non-artifact metadata', () => {
    const m1 = makeModel('silero-vad', { version: 'v1', payload: 'vad-1', role: 'vad' });
    const s1 = modelArtifactSpec(m1);
    // Display-only changes keep the in-flight spec current.
    expect(isSpecCurrent(s1, modelArtifactSpec({ ...m1, title: 'Renamed VAD', license: 'Apache-2.0' }))).toBe(true);
    // Removed, version-changed, digest-changed, filename-changed, url-changed, abi-changed, or requires-changed are stale.
    expect(isSpecCurrent(s1, undefined)).toBe(false);
    expect(isSpecCurrent(s1, modelArtifactSpec({ ...m1, version: 'v2' }))).toBe(false);
    expect(isSpecCurrent(s1, modelArtifactSpec({ ...m1, abi: m1.abi + 1 }))).toBe(false);
    expect(isSpecCurrent(s1, modelArtifactSpec({ ...m1, requires: ['other'] }))).toBe(false);
    expect(isSpecCurrent(s1, modelArtifactSpec({ ...m1, files: [{ ...m1.files[0]!, sha256: sha256('vad-2') }] }))).toBe(false);
    expect(isSpecCurrent(s1, modelArtifactSpec({ ...m1, files: [{ ...m1.files[0]!, filename: 'other.bin' }] }))).toBe(false);
    expect(isSpecCurrent(s1, modelArtifactSpec({ ...m1, files: [{ ...m1.files[0]!, url: 'https://example.test/other.bin' }] }))).toBe(
      false,
    );

    const rel1: AiRuntimeRelease = {
      repo: 'veldr-ai-runtime',
      version: '0.1.0',
      artifacts: { 'darwin-arm64': { name: 'rt.tar.gz', sha256: sha256('rt-1'), sizeBytes: 100 } },
    };
    const rSpec = runtimeArtifactSpec(rel1, 'darwin-arm64')!;
    expect(
      isSpecCurrent(
        rSpec,
        runtimeArtifactSpec({ ...rel1, artifacts: { 'darwin-arm64': { name: 'rt.tar.gz', sha256: sha256('rt-1') } } }, 'darwin-arm64'),
      ),
    ).toBe(true);
    expect(isSpecCurrent(rSpec, runtimeArtifactSpec({ ...rel1, version: '0.2.0' }, 'darwin-arm64'))).toBe(false);
    expect(isSpecCurrent(rSpec, runtimeArtifactSpec({ ...rel1, repo: 'other-repo' }, 'darwin-arm64'))).toBe(false);
    expect(isSpecCurrent(rSpec, runtimeArtifactSpec({ ...rel1, artifacts: {} }, 'darwin-arm64'))).toBe(false);
    expect(runtimeArtifactSpec(rel1, null)).toBeUndefined();

    const m2 = makeModel('sensevoice-int8', { version: 'v1', payload: 'asr-1', role: 'asr', requires: ['silero-vad'] });
    const byId = new Map([
      [m1.id, modelArtifactSpec(m1)],
      [m2.id, modelArtifactSpec(m2)],
    ]);
    expect(areSpecsCurrent([modelArtifactSpec(m1), modelArtifactSpec(m2)], (id) => byId.get(id))).toBe(true);
    byId.set(m1.id, modelArtifactSpec({ ...m1, version: 'v2' }));
    expect(areSpecsCurrent([modelArtifactSpec(m1), modelArtifactSpec(m2)], (id) => byId.get(id))).toBe(false);
  });
});

describe('ModelManager.cancelIfStale', () => {
  test('cancels only active downloads whose catalog specs changed or were removed, keeping unaffected downloads running', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ai-models-stale-'));
    const fimPayload = 'fim-v1-bytes';
    const vadPayload = 'vad-v1-bytes';
    const asrPayload = 'asr-v1-bytes';
    let fim = makeModel('qwen2.5-coder-0.5b-fim', { version: 'v1', payload: fimPayload, role: 'fim' });
    let vad = makeModel('silero-vad', { version: 'v1', payload: vadPayload, role: 'vad' });
    let asr = makeModel('sensevoice-int8', { version: 'v1', payload: asrPayload, role: 'asr', requires: ['silero-vad'] });
    let catalog: CatalogModel[] = [fim, vad, asr];

    const startedUrls: string[] = [];
    const abortedUrls: string[] = [];
    const gates = new Map<string, ReturnType<typeof Promise.withResolvers<Response>>>();
    const events: ModelDownloadEvent[] = [];

    try {
      const mgr = new ModelManager({
        modelsDir: dir,
        resolveCatalog: () => catalog,
        onBroadcast: (ev) => events.push(ev),
        fetch: async (url, init) => {
          startedUrls.push(url);
          const gate = Promise.withResolvers<Response>();
          gates.set(url, gate);
          init?.signal?.addEventListener('abort', () => {
            abortedUrls.push(url);
            gate.reject(new DOMException('Aborted', 'AbortError'));
          });
          return gate.promise;
        },
        logger: discard,
      });

      // No active downloads: no-op.
      expect(mgr.cancelIfStale()).toEqual([]);

      // Start two independent downloads: fim (standalone) and sensevoice-int8 (requiring silero-vad).
      mgr.startInstall(fim.id);
      mgr.startInstall(asr.id);
      await waitFor('both downloads started', () => startedUrls.includes(fim.files[0]!.url) && startedUrls.includes(vad.files[0]!.url));

      // Unchanged catalog: nothing cancelled.
      expect(mgr.cancelIfStale()).toEqual([]);
      expect(abortedUrls).toEqual([]);

      // Bump silero-vad digest in catalog: cancels the sensevoice-int8 + silero-vad run, leaves fim untouched.
      vad = makeModel('silero-vad', { version: 'v1', payload: 'vad-v1-redigest', role: 'vad' });
      catalog = [fim, vad, asr];
      expect(mgr.cancelIfStale()).toEqual(['silero-vad', 'sensevoice-int8']);
      expect(abortedUrls).toEqual([`https://example.test/silero-vad/v1.bin`]);
      expect(mgr.list().find((m) => m.id === 'sensevoice-int8')?.state).toBe('not_installed');
      expect(mgr.list().find((m) => m.id === 'silero-vad')?.state).toBe('not_installed');
      expect(mgr.list().find((m) => m.id === fim.id)?.state).toBe('downloading');
      expect(events.filter((e) => e.id === 'sensevoice-int8').at(-1)?.state).toBe('not_installed');

      // fim still completes normally after the unrelated download was cancelled.
      gates.get(fim.files[0]!.url)!.resolve(new Response(fimPayload, { status: 200 }));
      await waitFor('fim installed', () => mgr.list().find((m) => m.id === fim.id)?.state === 'installed');
      expect(existsSync(mgr.installedFile(fim.id)!.path)).toBe(true);

      // Start upgrading already-installed fim to v2, then roll back catalog to v1: cancels upgrade and restores installed state.
      const fimV2 = makeModel('qwen2.5-coder-0.5b-fim', { version: 'v2', payload: 'fim-v2-bytes', role: 'fim' });
      catalog = [fimV2, vad, asr];
      mgr.startInstall(fimV2.id);
      await waitFor('fim v2 started', () => startedUrls.includes(fimV2.files[0]!.url));
      catalog = [fim, vad, asr];
      expect(mgr.cancelIfStale()).toEqual([fim.id]);
      expect(abortedUrls).toContain(fimV2.files[0]!.url);
      expect(mgr.list().find((m) => m.id === fim.id)?.state).toBe('installed');
      expect(events.filter((e) => e.id === fim.id).at(-1)?.state).toBe('installed');

      // Start downloading a custom model, then remove it from catalog: cancelIfStale cancels and cleans .tmp.
      const custom = makeModel('custom-text', { version: 'v1', payload: 'custom-v1', role: 'text' });
      catalog = [fim, vad, asr, custom];
      mgr.startInstall(custom.id);
      await waitFor('custom started', () => startedUrls.includes(custom.files[0]!.url));
      catalog = [fim, vad, asr];
      expect(mgr.cancelIfStale()).toEqual(['custom-text']);
      expect(abortedUrls).toContain(custom.files[0]!.url);
      await waitFor('tmp cleaned', () => readdirSync(join(dir, '.tmp')).length === 0);

      mgr.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
