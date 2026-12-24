import * as transport from '../../../../backend/kernel/agent.ts';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { readFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, jest, test } from 'bun:test';
import { gzipSync } from 'node:zlib';
import { AI_RUNTIME } from '../../../../backend/shared/ai-runtime/manifest.ts';
import {
  canonicalManifestBytes,
  signManifestBytes,
  type DepsManifestV1,
  type ManifestPublicKey,
} from '../../../../backend/shared/artifacts/manifest.ts';
import { DEPENDENCY_DESCRIPTOR_MAP } from '../../../../backend/shared/artifacts/descriptors.ts';
import {
  MODEL_CATALOG,
  RUNTIME_ABI_VERSION,
  catalogModelsSchema,
  validateCatalogModels,
  type CatalogModel,
} from '../../../../backend/shared/artifacts/model-catalog.ts';
import { sha256Hex, sha512Sri } from '../../../../backend/shared/artifacts/store.ts';
import { discard } from '../../../../backend/shared/lib/log.ts';
import { extended } from '../../../../backend/shared/testdata/extended.ts';
import { catalogModules } from '../../../../backend/kernel/config/registry.ts';
import { Settings } from '../../../../backend/kernel/config/settings/index.ts';
import { Fail } from '../../../../backend/kernel/fail.ts';
import { withDependencies } from '../../../../backend/kernel/testing.ts';
import { resolver } from '../contract.ts';
import type { Dependencies } from '../index.ts';
import { createHub } from '../../../../backend/kernel/hub.ts';
import { Guard } from '../../../../backend/kernel/http/guard.ts';
import type { Machine } from '../../../../backend/kernel/machines/machine.ts';
import type { Session } from '../../../../backend/kernel/machines/transport/session.ts';
import {
  checkGuarded,
  localSpec,
  memoryAudit,
  running,
  TEST_HOST,
  TEST_ORIGIN,
  testMachines,
  testPeer,
  type TestHub,
  waitFor,
} from '../../../../backend/kernel/testing.ts';
import { machineOf, rig } from '../../../../backend/machine/testing.ts';
import { aiPlugin } from '../../../ai/hub/index.ts';
import { ModelManager } from '../../../ai/shared/models/manager.ts';
import { RuntimeManager } from '../../../ai/shared/native/runtime-manager.ts';
import { createSubscriptionRunner } from '../../../ai/hub/providers/subscription-runner.ts';
import type { SubscriptionRunner } from '../../../ai/shared/providers/subscription.ts';
import { MemoryAiStore } from '../../../ai/hub/store.ts';
import { CLAUDE_SDK, sdkDir, type NpmTarball } from '../../../chat/shared/claudesdk.ts';
import { chatMachine } from '../../../chat/machine/index.ts';
import { installedSdk } from '../../../../backend/hosts/machine/sdk.ts';
import { createChatOneshotRuntime } from '../../../chat/machine/oneshot-runtime.ts';
import { fakeRegistry, fakeSdk } from '../../../chat/machine/__tests__/testdata/sdk.ts';
import { SdkProvision } from '../../../chat/hub/sdkprovision.ts';
import { providersPlugin } from '../../../providers/hub/index.ts';
import { MemoryModelCache } from '../../../providers/hub/modelcache.ts';
import { Artifacts, DEFAULT_VERSION as CODE_SERVER_DEFAULT_VERSION, PINNED as CODE_SERVER_PINNED } from '../../../vscode/hub/artifacts.ts';
import { COMPILED_SUBSCRIPTION_GATES, buildDependencyDoctor, summarizeSubscriptionGates } from '../doctor.ts';
import { manifestUrlRefusal } from '../settings.ts';
import { fetchSignedManifestPair, resolveClaudeSdkFromRegistry } from '../fetch.ts';
import { depsPlugin, type DepsOptions } from '../index.ts';
import { DepsKey } from '../settings.ts';

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function tempDir(prefix = 'deps-test-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

function makeKeypair(id = 'test-release-key'): {
  pubkey: ManifestPublicKey;
  privatePem: string;
} {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    pubkey: { id, pem: publicKey.export({ type: 'spki', format: 'pem' }).toString() },
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

/** Builds a minimal valid POSIX ustar .tgz containing package/sdk.mjs + package/package.json. */
function makeTarGz(files: Record<string, string>): Buffer {
  const blocks: Buffer[] = [];
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content, 'utf8');
    const header = Buffer.alloc(512, 0);
    header.write(name, 0, Math.min(name.length, 100), 'utf8');
    header.write('0000644\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(data.byteLength.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
    header.write('00000000000\0', 136, 12, 'ascii');
    header.write('        ', 148, 8, 'ascii');
    header[156] = 48; // '0' regular file
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += header[i]!;
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
    blocks.push(header);
    blocks.push(data);
    const rem = data.byteLength % 512;
    if (rem > 0) blocks.push(Buffer.alloc(512 - rem, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
}

async function makeDepsHub(
  o: {
    persistSettings?: boolean;
    deps?: DepsOptions;
    settings?: Record<string, string | boolean>;
    withAi?: {
      subscriptions?: SubscriptionRunner;
      llamaBin?: string;
      llamaArgs?: readonly string[];
      modelsDir?: string;
      modelCatalog?: readonly CatalogModel[];
    };
  } = {},
) {
  const root = tempDir();
  const providers = providersPlugin({ cache: new MemoryModelCache() });
  const plugin = depsPlugin({
    offline: false,
    cacheDir: join(root, 'artifacts'),
    overridesFile: join(root, 'deps-overrides.json'),
    ...o.deps,
  });
  const subjects = [providers, plugin];
  if (o.withAi) {
    subjects.push(
      aiPlugin({
        store: new MemoryAiStore(),
        createRunner: o.withAi.subscriptions ? () => o.withAi!.subscriptions! : undefined,
        llamaBin: o.withAi.llamaBin,
        llamaArgs: o.withAi.llamaArgs,
        modelsDir: o.withAi.modelsDir,
        modelCatalog: o.withAi.modelCatalog,
        runtime: {
          status: () => ({
            platform: 'darwin-arm64',
            supported: true,
            version: '0.1.0',
            state: 'not_installed',
            sizeBytes: 0,
            canInstall: true,
            canRemove: false,
          }),
          startInstall: () => {
            throw new Fail('unsupported', 400);
          },
          cancelInstall: () => ({ cancelled: false }),
          remove: async () => ({ removed: false }),
          resolvedDir: () => undefined,
          close: () => {},
        },
      }),
    );
  }
  const features = withDependencies(subjects);
  const catalog = catalogModules(features);
  const settingsStore = new Settings(o.persistSettings ? join(root, 'settings.json') : '', { catalog });
  if (o.withAi) settingsStore.set('plugins.ai.enabled', '', true);
  for (const [k, v] of Object.entries(o.settings ?? {})) {
    settingsStore.set(k, '', v);
  }
  const audit = memoryAudit();
  const machines = testMachines([localSpec()]);
  const hub = createHub({
    guard: new Guard(),
    audit: audit.audit,
    logger: discard,
    machines,
    settings: settingsStore,
    catalog: features,
  });
  await hub.ready;
  const deps = hub.plugins.optional(resolver).current() as Dependencies;
  const stop = running(hub);
  cleanups.push(stop);

  const req = (path: string, init: RequestInit = {}) =>
    hub.fetch(new Request(`${TEST_ORIGIN}${path}`, { ...init, headers: { Origin: TEST_ORIGIN, ...init.headers } }), testPeer());

  const testHub: TestHub = {
    subjects: new Set(['deps']),
    hub,
    settings: settingsStore,
    audit,
    request: (method, path, r = {}) => {
      const host = r.host ?? TEST_HOST;
      const headers = new Headers(r.headers);
      headers.set('Host', host);
      if (r.origin !== undefined) headers.set('Origin', r.origin);
      return hub.fetch(new Request(`https://${host}${path}`, { method, headers, body: r.body }), testPeer(r));
    },
  };

  return { root, hub, deps, settingsStore, providers, audit, machines, req, testHub };
}

describe('depsPlugin: channels, signed manifests, overrides, rollback & doctor', () => {
  test('air-gap default: pinned channel makes zero outbound network requests and refuses /check', async () => {
    const fetchCalls: string[] = [];
    const { req } = await makeDepsHub({
      deps: {
        fetch: async (url) => {
          fetchCalls.push(String(url));
          return new Response('unexpected', { status: 500 });
        },
      },
    });

    const stRes = await req('/api/p/deps/status');
    expect(stRes.status).toBe(200);
    const st = (await stRes.json()) as {
      channel: string;
      autoCheck: boolean;
      manifestSeq: number;
      effective: { 'claude-agent-sdk': { version: string; source: string } };
    };
    expect(st.channel).toBe('pinned');
    expect(st.autoCheck).toBe(false);
    expect(st.manifestSeq).toBe(0);
    expect(st.effective['claude-agent-sdk'].version).toBe(CLAUDE_SDK.version);
    expect(st.effective['claude-agent-sdk'].source).toBe('compiled');
    expect(st).not.toHaveProperty('fallback');

    // POST /check refused on pinned channel without explicit URL
    const checkRes = await req('/api/p/deps/check', { method: 'POST' });
    expect(checkRes.status).toBe(400);
    expect(((await checkRes.json()) as { error: string }).error).toBe('channel_pinned');
    expect(fetchCalls).toEqual([]);
  });

  test('verifies Ed25519 signed manifest, caches at 0600, updates effective pins, and blocks downgrades/redirects/SSRF', async () => {
    const kp = makeKeypair();
    const tgz = makeTarGz({
      'package/package.json': '{"name":"@anthropic-ai/claude-agent-sdk","version":"0.3.340"}',
      'package/sdk.mjs': 'export const query = () => "v0.3.340";\n',
    });
    const entrySha256 = sha256Hex(Buffer.from('export const query = () => "v0.3.340";\n', 'utf8'));
    const integrity = sha512Sri(tgz);

    let servedManifest: DepsManifestV1 = {
      version: 1,
      seq: 20,
      channel: 'stable',
      publishedAt: '2026-12-01T00:00:00Z',
      expiresAt: '2027-01-01T00:00:00Z',
      artifacts: {
        'claude-agent-sdk': {
          version: '0.3.340',
          file: 'claude-agent-sdk-0.3.340.tgz',
          integrity,
          entrySha256,
        },
        'code-server': { version: '4.150.0' },
        'subscription-gates': { claude: { minVersion: '2.2.0', verified: true } },
      },
    };
    let servedSig = () => signManifestBytes(canonicalManifestBytes(servedManifest), kp.privatePem);
    let returnRedirect = false;

    const nowMs = Date.parse('2026-12-05T00:00:00Z');
    const { root, deps, settingsStore, req } = await makeDepsHub({
      settings: { [DepsKey.Channel]: 'stable' },
      deps: {
        pubkeys: [kp.pubkey],
        now: () => nowMs,
        fetch: async (url) => {
          const u = String(url);
          if (returnRedirect) return new Response(null, { status: 302, headers: { Location: 'https://evil.example/manifest.json' } });
          if (u.endsWith('.sig')) return new Response(servedSig(), { status: 200 });
          return new Response(canonicalManifestBytes(servedManifest), { status: 200 });
        },
      },
    });

    // 1. Valid signed check succeeds and updates effective pins
    const okRes = await req('/api/p/deps/check', { method: 'POST' });
    expect(okRes.status).toBe(200);
    const body = (await okRes.json()) as {
      ok: boolean;
      seq: number;
      changed: Array<{ id: string; from: string; to: string }>;
      status: {
        effective: { 'claude-agent-sdk': { version: string; source: string } };
      };
    };
    expect(body.ok).toBe(true);
    expect(body.seq).toBe(20);
    expect(body.status.effective['claude-agent-sdk'].version).toBe('0.3.340');
    expect(body.status.effective['claude-agent-sdk'].source).toBe('manifest');
    expect(body.changed.some((c) => c.id === 'claude-agent-sdk' && c.to === '0.3.340')).toBe(true);
    expect(deps.effectiveClaudeSdk().version).toBe('0.3.340');
    expect(deps.effectiveCodeServer().version).toBe('4.150.0');
    expect(deps.effectiveSubscriptionGate().gates.claude?.minVersion).toBe('2.2.0');

    const cacheFile = join(root, 'artifacts', 'manifest-cache.json');
    if (process.platform !== 'win32') expect(statSync(cacheFile).mode & 0o777).toBe(0o600);

    // 2. Anti-downgrade rejects seq < lastSeq (19 < 20)
    servedManifest = { ...servedManifest, seq: 19 };
    const downRes = await req('/api/p/deps/check', { method: 'POST' });
    expect(downRes.status).toBe(422);
    expect(((await downRes.json()) as { error: string }).error).toBe('manifest_downgrade');

    // 3. Untrusted signature rejected
    const badKp = makeKeypair('attacker');
    servedManifest = { ...servedManifest, seq: 21 };
    servedSig = () => signManifestBytes(canonicalManifestBytes(servedManifest), badKp.privatePem);
    const badRes = await req('/api/p/deps/check', { method: 'POST' });
    expect(badRes.status).toBe(422);
    expect(((await badRes.json()) as { error: string }).error).toBe('manifest_untrusted');

    // 4. Redirects refused (502 manifest_redirect_refused)
    returnRedirect = true;
    const redirRes = await req('/api/p/deps/check', { method: 'POST' });
    expect(redirRes.status).toBe(502);
    expect(((await redirRes.json()) as { error: string }).error).toBe('manifest_redirect_refused');
    returnRedirect = false;

    // 5. The URL guard refuses http, credentials, query and fragments
    for (const badUrl of [
      'http://releases.example.com/deps-manifest.v1.json',
      'https://user:pass@releases.example.com/deps-manifest.v1.json',
      'https://releases.example.com/deps-manifest.v1.json?token=abc',
      'https://releases.example.com/deps-manifest.v1.json#frag',
    ]) {
      expect(manifestUrlRefusal(badUrl)).toBeDefined();
      const ssrfRes = await req('/api/p/deps/check', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ manifestUrl: badUrl }),
      });
      expect(ssrfRes.status).toBe(400);
      expect(((await ssrfRes.json()) as { error: string }).error).toBe('manifest_url_refused');
    }

    settingsStore.set(DepsKey.Channel, '', 'beta');
    expect(deps.effectiveClaudeSdk().version).toBe(CLAUDE_SDK.version);
    settingsStore.set(DepsKey.Channel, '', 'stable');
    expect(deps.effectiveClaudeSdk().version).toBe('0.3.340');
    writeFileSync(cacheFile, '{');
    expect(deps.status()).toMatchObject({ manifestCacheIssue: 'invalid', manifestActive: false, manifestSeq: 20 });
    const report = await req('/api/p/deps/doctor');
    expect(await report.json()).toMatchObject({
      manifestCacheIssue: 'invalid',
      manifest: { active: false, seq: 20 },
      overrideRevision: deps.status().overrideRevision,
    });
    const refused = await req('/api/p/deps/check', { method: 'POST' });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: 'manifest_cache_invalid' });
    expect(deps.effectiveClaudeSdk().version).toBe(CLAUDE_SDK.version);

    // 6. Switching channel back to pinned deactivates manifest and restores compiled pins
    settingsStore.set(DepsKey.Channel, '', 'pinned');
    expect(deps.effectiveClaudeSdk().version).toBe(CLAUDE_SDK.version);
    expect(deps.effectiveCodeServer().source).toBe('compiled');
  });

  test('an abandoned registry lookup cannot change the effective SDK pin', async () => {
    const started = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<Response>();
    const { deps, req } = await makeDepsHub({
      deps: {
        fetch: async () => {
          started.resolve();
          return reply.promise;
        },
      },
    });
    const owner = new AbortController();
    const request = req('/api/p/deps/override', {
      method: 'PUT',
      signal: owner.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'claude-agent-sdk', version: '0.3.350', resolveFromRegistry: true, confirmUnverifiedPin: true }),
    });
    await started.promise;
    owner.abort();
    const result = await request;
    const released = Promise.withResolvers<void>();
    reply.resolve(
      new Response(
        new ReadableStream({
          cancel() {
            released.resolve();
          },
        }),
      ),
    );
    await released.promise;
    expect(result.status).toBe(499);
    expect(deps.effectiveClaudeSdk().version).toBe(CLAUDE_SDK.version);
  });

  test('a delayed registry pin, a stale rollback and an incomplete file cannot overwrite a newer choice', async () => {
    const opened = Promise.withResolvers<void>();
    const response = Promise.withResolvers<Response>();
    const { root, deps, req } = await makeDepsHub({
      deps: {
        fetch: () => {
          opened.resolve();
          return response.promise;
        },
      },
    });
    const put = (body: unknown) =>
      req('/api/p/deps/override', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const expectedRevision = deps.status().overrideRevision;
    const delayed = put({
      id: 'claude-agent-sdk',
      version: '0.3.350',
      resolveFromRegistry: true,
      confirmUnverifiedPin: true,
      expectedRevision,
    });
    await opened.promise;
    expect((await put({ id: 'code-server', version: '4.150.0', expectedRevision })).status).toBe(200);
    response.resolve(new Response(makeTarGz({ 'package/sdk.mjs': 'export const query=1;' })));
    expect(await (await delayed).json()).toMatchObject({ error: 'overrides_changed' });
    const rollback = await req('/api/p/deps/override/code-server?expectedRevision=' + expectedRevision, { method: 'DELETE' });
    expect(rollback.status).toBe(409);
    const path = join(root, 'deps-overrides.json');
    const good = readFileSync(path, 'utf8');
    const parsed = JSON.parse(good);
    const pin = parsed.overrides['code-server'];
    for (const raw of [
      '{',
      JSON.stringify({ ...parsed, version: 2 }),
      JSON.stringify({ ...parsed, overrides: { ...parsed.overrides, unknown: pin } }),
      JSON.stringify({ ...parsed, overrides: { 'code-server': { ...pin, previous: {} } } }),
    ]) {
      writeFileSync(path, raw);
      expect(deps.status().overridesInvalid).toBe(true);
      const result = await put({ id: 'code-server', version: '4.151.0' });
      expect(await result.json()).toMatchObject({ error: 'overrides_invalid' });
      expect(readFileSync(path, 'utf8')).toBe(raw);
    }
    writeFileSync(path, good);
    expect(deps.status().overridesInvalid).toBe(false);
    expect(deps.effectiveCodeServer().version).toBe('4.150.0');
  });

  test('manual override (offline pinned & confirmed registry resolve) and atomic rollback', async () => {
    const tgz = makeTarGz({
      'package/package.json': '{"name":"@anthropic-ai/claude-agent-sdk","version":"0.3.350"}',
      'package/sdk.mjs': 'export const query = () => "v0.3.350";\n',
    });
    const expectedEntrySha = sha256Hex(Buffer.from('export const query = () => "v0.3.350";\n', 'utf8'));
    const expectedIntegrity = sha512Sri(tgz);

    let registryStatus = 206;
    const { root, deps, req } = await makeDepsHub({
      deps: {
        fetch: async () => new Response(tgz, { status: registryStatus }),
      },
    });

    // 1. Offline explicit override with pinned digests
    const v1Entry = createHash('sha256').update('entry-v1').digest('hex');
    const v1Integrity = `sha512-${createHash('sha512').update('tarball-v1').digest('base64')}`;
    const put1 = await req('/api/p/deps/override', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'claude-agent-sdk',
        version: '0.3.345',
        integrity: v1Integrity,
        entrySha256: v1Entry,
        reason: 'air-gap hotfix',
      }),
    });
    expect(put1.status).toBe(200);
    expect(deps.effectiveClaudeSdk().version).toBe('0.3.345');
    expect(deps.effectiveClaudeSdk().integrity).toBe(v1Integrity);
    expect(deps.effectiveClaudeSdk().entrySha256).toBe(v1Entry);

    const overridesFile = join(root, 'deps-overrides.json');
    if (process.platform !== 'win32') expect(statSync(overridesFile).mode & 0o777).toBe(0o600);

    const resolve = (confirmUnverifiedPin?: boolean) =>
      req('/api/p/deps/override', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'claude-agent-sdk',
          version: '0.3.350',
          resolveFromRegistry: true,
          confirmUnverifiedPin,
          reason: 'registry resolve test',
        }),
      });
    const unconfirmed = await resolve();
    expect(unconfirmed.status).toBe(400);
    expect(((await unconfirmed.json()) as { error: string }).error).toBe('confirmation_required');

    // Even a parseable archive cannot become the active pin from a partial GET.
    expect((await resolve(true)).status).toBe(502);
    expect(deps.effectiveClaudeSdk().version).toBe('0.3.345');
    registryStatus = 200;
    const put2 = await resolve(true);
    expect(put2.status).toBe(200);
    const put2Body = (await put2.json()) as {
      override: {
        version: string;
        integrity: string;
        entrySha256: string;
        previous?: { version: string };
      };
    };
    expect(put2Body.override.version).toBe('0.3.350');
    expect(put2Body.override.integrity).toBe(expectedIntegrity);
    expect(put2Body.override.entrySha256).toBe(expectedEntrySha);
    expect(put2Body.override.previous?.version).toBe('0.3.345');
    expect(deps.effectiveClaudeSdk().version).toBe('0.3.350');
    expect(existsSync(join(root, 'artifacts', 'claude-agent-sdk', 'claude-agent-sdk-0.3.350.tgz'))).toBe(true);

    // 4. Rollback to previous override (?toPrevious=1)
    const rbPrev = await req('/api/p/deps/override/claude-agent-sdk?toPrevious=1', { method: 'DELETE' });
    expect(rbPrev.status).toBe(200);
    expect(((await rbPrev.json()) as { mode: string }).mode).toBe('restored_previous');
    expect(deps.effectiveClaudeSdk().version).toBe('0.3.345');

    // 5. Full atomic rollback removes override and restores compiled CLAUDE_SDK pin
    const rbFull = await req('/api/p/deps/override/claude-agent-sdk', { method: 'DELETE' });
    expect(rbFull.status).toBe(200);
    expect(((await rbFull.json()) as { mode: string }).mode).toBe('removed');
    expect(deps.effectiveClaudeSdk().version).toBe(CLAUDE_SDK.version);
  });

  describe('updates of the Agent SDK', () => {
    const [major, minor, patch] = CLAUDE_SDK.version.split('.').map(Number) as [number, number, number];
    const next = (n: number) => `${major}.${minor}.${patch + n}`;
    const works = 'export const query = () => {};\n';

    /** A registry whose latest release is version, with entry as its module. */
    function registry(version: string, entry = works) {
      const at = { version, entry, published: undefined as string | undefined };
      const fetch = async (url: string | URL | Request) => {
        const path = new URL(String(url)).pathname;
        const tgz = makeTarGz({ 'package/package.json': '{}', 'package/sdk.mjs': at.entry });
        if (path.endsWith('.tgz')) return new Response(tgz);
        return Response.json({ version: at.version, dist: { integrity: at.published ?? sha512Sri(tgz) } });
      };
      return { at, fetch: fetch as DepsOptions['fetch'] };
    }
    const post = (hub: Awaited<ReturnType<typeof makeDepsHub>>, path: string, body?: unknown) =>
      hub.req(`/api/p/deps/sdk/${path}`, {
        method: 'POST',
        ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
      });
    const error = async (res: Response) => ((await res.json()) as { error: string }).error;

    extended('finds the latest of the series, and uses it once it is the published one and loads', async () => {
      const { at, fetch } = registry(next(2));
      const hub = await makeDepsHub({ deps: { fetch } });
      const version = () => hub.deps.effectiveClaudeSdk().version;
      expect(await (await post(hub, 'check')).json()).toEqual({ version: next(2) });
      expect(version()).toBe(CLAUDE_SDK.version);

      at.published = sha512Sri(Buffer.from('another tarball'));
      expect(await error(await post(hub, 'update', { version: next(2) }))).toBe('invalid_tarball');
      at.published = undefined;
      for (const broken of ['export const other = 1;\n', "import './core-gone.mjs';\n" + works]) {
        at.entry = broken;
        expect(await error(await post(hub, 'update', { version: next(2) }))).toBe('sdk_unusable');
      }
      expect(version()).toBe(CLAUDE_SDK.version);

      at.entry = works;
      expect((await post(hub, 'update', { version: next(2) })).status).toBe(200);
      expect(version()).toBe(next(2));
      const item = hub.deps.doctor().dependencies.find((d) => d.id === 'claude-agent-sdk')!;
      expect([item.status, item.override?.update]).toEqual(['ok', true]);
      expect(await (await post(hub, 'check')).json()).toEqual({ version: null });

      const restarted = await makeDepsHub({ deps: { overridesFile: join(hub.root, 'deps-overrides.json') } });
      expect(restarted.deps.effectiveClaudeSdk().version).toBe(next(2));

      // Another series may speak differently: it is not offered, nor taken.
      at.version = `${major}.${minor + 1}.0`;
      expect(await (await post(hub, 'check')).json()).toEqual({ version: null });
      expect((await post(hub, 'update', { version: at.version })).status).toBe(400);
    });

    extended('updates by itself once told to, until someone goes back or pins a version', async () => {
      const { at, fetch } = registry(next(1));
      const hub = await makeDepsHub({ deps: { fetch, autoCheckIntervalMs: 100 } });
      const version = () => hub.deps.effectiveClaudeSdk().version;
      const auto = (on: boolean) => hub.settingsStore.set(DepsKey.SdkAutoUpdate, '', on);
      auto(true);
      await waitFor('the first update', () => version() === next(1), 20_000);
      at.version = next(3);
      await waitFor('the next one', () => version() === next(3), 20_000);

      expect((await hub.req('/api/p/deps/override/claude-agent-sdk', { method: 'DELETE' })).status).toBe(200);
      expect(version()).toBe(CLAUDE_SDK.version);
      expect(hub.settingsStore.bool(DepsKey.SdkAutoUpdate as never)).toBe(false);

      const pin = { id: 'claude-agent-sdk', version: next(1), integrity: CLAUDE_SDK.integrity, entrySha256: CLAUDE_SDK.entrySha256 };
      await hub.req('/api/p/deps/override', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(pin),
      });
      let asked = 0;
      const pinned = await makeDepsHub({
        deps: { overridesFile: join(hub.root, 'deps-overrides.json'), fetch: async () => (asked++, new Response()) },
      });
      pinned.settingsStore.set(DepsKey.SdkAutoUpdate, '', true);
      expect([pinned.deps.effectiveClaudeSdk().version, asked]).toEqual([next(1), 0]);
    });

    test('gives way to a build that carries the version or a newer one, while a pin stays', () => {
      const { resolve } = DEPENDENCY_DESCRIPTOR_MAP['claude-agent-sdk'];
      const of = (version: string, update?: true) =>
        resolve({
          override: {
            version,
            integrity: CLAUDE_SDK.integrity,
            entrySha256: CLAUDE_SDK.entrySha256,
            pinnedAt: '2026-12-22T00:00:00.000Z',
            pinnedBy: 'test',
            update,
          },
        });
      expect(of(next(1), true)).toMatchObject({ source: 'override', pin: { version: next(1) } });
      expect(of('0.0.1', true).source).toBe('compiled');
      expect(of('0.0.1')).toMatchObject({ source: 'override', pin: { version: '0.0.1' } });
    });
  });

  test('guards changes from foreign origins', async () => {
    const guarded = await checkGuarded((await makeDepsHub()).testHub, { machine: 'local' });
    expect(guarded.problems).toEqual([]);
    expect(guarded.checked).toContain('POST /api/p/deps/check');
    expect(guarded.checked).toContain('PUT /api/p/deps/override');
    expect(guarded.checked).toContain('DELETE /api/p/deps/override/:id');
  });

  test('event-driven autoCheck timer stays completely idle on pinned channel and arms only when opted into stable/beta', async () => {
    const kp = makeKeypair();
    const manifest: DepsManifestV1 = {
      version: 1,
      seq: 30,
      channel: 'stable',
      publishedAt: '2026-12-01T00:00:00Z',
      expiresAt: '2027-01-01T00:00:00Z',
      artifacts: { 'code-server': { version: '4.155.0' } },
    };
    const raw = canonicalManifestBytes(manifest);
    const sig = signManifestBytes(raw, kp.privatePem);
    let hits = 0;

    jest.useFakeTimers();
    try {
      const { deps, settingsStore } = await makeDepsHub({
        settings: { [DepsKey.Channel]: 'pinned', [DepsKey.AutoCheck]: true },
        deps: {
          pubkeys: [kp.pubkey],
          now: () => Date.parse('2026-12-05T00:00:00Z'),
          autoCheckIntervalMs: 100,
          fetch: async (url) => {
            hits++;
            return String(url).endsWith('.sig') ? new Response(sig, { status: 200 }) : new Response(raw, { status: 200 });
          },
        },
      });

      // Advance >1 interval while channel is pinned: zero network calls allowed
      jest.advanceTimersByTime(150);
      await Promise.resolve();
      expect(hits).toBe(0);
      expect(deps.effectiveCodeServer().source).toBe('compiled');

      // Opt into stable channel: timer arms and fetches signed manifest
      const updated = Promise.withResolvers<void>();
      const unsub = deps.onChange(() => {
        if (deps.effectiveCodeServer().source === 'manifest') updated.resolve();
      });
      settingsStore.set(DepsKey.Channel, '', 'stable');
      jest.advanceTimersByTime(100);
      await updated.promise;
      unsub();
      expect(hits).toBeGreaterThanOrEqual(2);
      expect(deps.effectiveCodeServer().version).toBe('4.155.0');
      expect(deps.effectiveCodeServer().source).toBe('manifest');

      // Switch back to pinned: timer disarms immediately and stops hitting network
      settingsStore.set(DepsKey.Channel, '', 'pinned');
      const hitsAfterDisarm = hits;
      jest.advanceTimersByTime(500);
      await Promise.resolve();
      expect(hits).toBe(hitsAfterDisarm);
    } finally {
      jest.useRealTimers();
    }
  });

  test('Dependency Doctor returns full read-only matrix without probing subscriptions or spawning agy', async () => {
    let probeCalls = 0;
    const stubSubs: SubscriptionRunner = {
      verified: (k) => k === 'claude' || k === 'kimi',
      isolation: (k) => (k === 'agy' ? 'opt_in' : k === 'kimi' ? 'ephemeral_home' : 'strict'),
      probe: async () => {
        probeCalls++;
        throw new Error('Dependency Doctor MUST NEVER invoke subscriptions.probe() or spawn agy!');
      },
      run: async () => {
        throw new Error('unused');
      },
      close: async () => {},
    };

    const { req } = await makeDepsHub({
      withAi: { subscriptions: stubSubs },
      deps: {
        machineSdkStatus: () => ({ state: 'ready', version: CLAUDE_SDK.version, checkedAt: '2026-12-05T00:00:00Z' }),
        machineCliStatus: () => [{ kind: 'claude', available: true, version: '2.1.5' }],
      },
    });

    const docRes = await req('/api/p/deps/doctor');
    expect(docRes.status).toBe(200);
    const doc = (await docRes.json()) as {
      channel: string;
      dependencies: Array<{
        id: string;
        compiledVersion: string;
        effectiveVersion: string;
        source: string;
        status: string;
      }>;
      machines: Array<{
        id: string;
        sdk: { state: string; version?: string };
        clis: Array<{ kind: string; available: boolean; version?: string }>;
      }>;
      hubProviders: Array<{ id: string; isolation?: string }>;
    };
    expect(probeCalls).toBe(0);
    expect(doc.channel).toBe('pinned');
    expect(doc.dependencies.map((d) => d.id)).toEqual([
      'claude-agent-sdk',
      'subscription-gates',
      'code-server',
      'ai-runtime',
      'js-runtime',
      'model-catalog',
    ]);
    expect(doc.machines).toHaveLength(1);
    expect(doc.machines[0]?.sdk.state).toBe('ready');
    expect(doc.machines[0]?.clis[0]).toEqual({ kind: 'claude', available: true, version: '2.1.5' });
    expect(doc.hubProviders.some((p) => p.id === 'sub_agy' && p.isolation === 'opt_in')).toBe(true);
    expect(doc).not.toHaveProperty('fallback');
  });

  test('offline mode refuses /check and resolveFromRegistry', async () => {
    const { req } = await makeDepsHub({
      settings: { [DepsKey.Channel]: 'stable' },
      deps: { offline: true },
    });
    const r1 = await req('/api/p/deps/check', { method: 'POST' });
    expect(r1.status).toBe(400);
    expect(((await r1.json()) as { error: string }).error).toBe('offline');

    const r2 = await req('/api/p/deps/override', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'claude-agent-sdk',
        version: '0.3.350',
        resolveFromRegistry: true,
        confirmUnverifiedPin: true,
      }),
    });
    expect(r2.status).toBe(400);
    expect(((await r2.json()) as { error: string }).error).toBe('offline');
  });

  test("with the AI assistant beside it, an SDK failure stays the chosen agent's failure and is not run elsewhere", async () => {
    const runs: string[] = [];
    const stubSubs: SubscriptionRunner = {
      verified: (k) => k === 'claude' || k === 'kimi',
      probe: async () => [
        { kind: 'claude', supportedPlatform: true, isolation: 'strict', verified: true, available: true },
        { kind: 'kimi', supportedPlatform: true, isolation: 'ephemeral_home', verified: true, available: true },
      ],
      async run(r) {
        runs.push(r.kind);
        if (r.kind === 'claude') throw new Fail('sdk_missing', 503, 'claude SDK provisioning failed');
        return { text: `answer from ${r.kind}`, model: r.kind };
      },
      close: async () => {},
    };
    const { req } = await makeDepsHub({ withAi: { subscriptions: stubSubs }, settings: { 'purpose.ai.explain': 'claude/' } });
    const res = await req('/api/p/ai/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ task: 'explain', text: 'const x = 1;' }),
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: 'sdk_missing', provider: { id: 'claude' } });
    expect(runs).toEqual(['claude']);
  });

  test.skipIf(process.platform === 'win32')(
    'SdkProvision with dynamic resolvePin switches immediately on override and rollback without Hub restart',
    async () => {
      const dir = tempDir('dyn-sdk-');
      const v1 = await fakeSdk(join(dir, 'v1'), { version: '0.3.401', entry: 'export const query = 401;\n' });
      const v2 = await fakeSdk(join(dir, 'v2'), { version: '0.3.402', entry: 'export const query = 402;\n' });
      const files = new Map([
        [v1.pin.file, v1.bytes],
        [v2.pin.file, v2.bytes],
      ]);
      const reg = fakeRegistry({ files });
      cleanups.push(reg.stop);

      let activePin: NpmTarball = v1.pin;
      const provision = new SdkProvision({
        transport,
        resolvePin: () => activePin,
        registry: reg.url,
        cacheDir: join(dir, 'cache'),
        logger: discard,
      });

      const asMachine = (s: Session, id: string): Machine =>
        Object.assign(machineOf(s), { id, label: `machine ${id}`, connected: true, live: () => s }) as unknown as Machine;

      // Single chatMachine (compiled default pin v1) dynamically accepts overridden v2 pin over the wire
      const r1 = await rig({ features: [chatMachine({ sdkPin: v1.pin })] });
      cleanups.push(() => r1.close());
      const m1 = asMachine(r1.session, 'm-dyn');
      await provision.ensure(m1, AbortSignal.timeout(15_000));
      expect(existsSync(join(sdkDir(r1.dirs.base, v1.pin), 'sdk.mjs'))).toBe(true);
      expect(provision.cachedStatus('m-dyn')).toMatchObject({ state: 'ready', version: '0.3.401' });

      // Dynamic pin switches to v2 without restarting SdkProvision OR chatMachine; chat-host loader reads active pin
      activePin = v2.pin;
      expect(provision.pin.version).toBe('0.3.402');
      expect(provision.url).toContain('0.3.402');
      await provision.ensure(m1, AbortSignal.timeout(15_000));
      expect(existsSync(join(sdkDir(r1.dirs.base, v2.pin), 'sdk.mjs'))).toBe(true);
      expect(provision.cachedStatus('m-dyn')).toMatchObject({
        state: 'ready',
        version: '0.3.402',
      });
      const loaded = (await installedSdk(r1.dirs.base).load()) as unknown as {
        query: number;
      };
      expect(loaded.query).toBe(402);

      // Dynamic rollback back to v1 takes effect immediately on the next ensure
      activePin = v1.pin;
      expect(provision.pin.version).toBe('0.3.401');
      await provision.ensure(m1, AbortSignal.timeout(15_000));
      expect(provision.cachedStatus('m-dyn')).toMatchObject({ state: 'ready', version: '0.3.401' });
    },
  );

  test('code-server, ai-runtime, model-catalog, and subscription-gates overrides take effect dynamically', async () => {
    const dir = tempDir('deps-effective-');
    const { deps, req } = await makeDepsHub({
      deps: { cacheDir: join(dir, 'artifacts'), overridesFile: join(dir, 'deps-overrides.json') },
    });

    // 1. code-server override (including single sha256) drives Artifacts.version & knownDigest
    const artifacts = new Artifacts({
      logger: discard,
      cacheDir: join(dir, 'cs-cache'),
      resolvePin: () => deps.effectiveCodeServer(),
    });
    const customCsSha = 'a'.repeat(64);
    const putCs = await req('/api/p/deps/override', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'code-server', version: '4.199.0', sha256: customCsSha }),
    });
    expect(putCs.status).toBe(200);
    expect(artifacts.version).toBe('4.199.0');
    expect(await artifacts.knownDigest('code-server-4.199.0-linux-amd64.tar.gz')).toBe(customCsSha);
    // Fallback sha256 never applies to extension VSIX files.
    expect(await artifacts.knownDigest('mhutchie.git-graph-1.30.0.vsix')).not.toBe(customCsSha);

    // 2. ai-runtime override drives RuntimeManager dynamically and never pairs new versions with v0.1.0 SHA-256
    const rtMgr = new RuntimeManager({
      cacheDir: join(dir, 'rt-cache'),
      platform: 'linux-amd64',
      runtimeDir: '',
      resolveRelease: () => deps.effectiveAiRuntime().release,
      logger: discard,
    });
    const customRtSha = 'b'.repeat(64);
    const putRt = await req('/api/p/deps/override', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'ai-runtime',
        version: '0.2.0',
        artifacts: { 'linux-amd64': { name: 'veldr-ai-runtime-linux-amd64.tar.gz', sha256: customRtSha, sizeBytes: 12345 } },
      }),
    });
    expect(putRt.status).toBe(200);
    expect(rtMgr.status()).toMatchObject({ version: '0.2.0', state: 'not_installed', sizeBytes: 12345 });
    // Version-only override (no sha256/artifacts) never falls back to stale v0.1.0 checksums.
    const putRtNoHash = await req('/api/p/deps/override', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'ai-runtime', version: '0.3.0' }),
    });
    expect(putRtNoHash.status).toBe(200);
    expect(deps.effectiveAiRuntime().release.artifacts['linux-amd64']).toBeUndefined();
    expect(deps.effectiveAiRuntime().release.version).toBe('0.3.0');
    expect(rtMgr.status().state).toBe('unsupported');
    expect(AI_RUNTIME.version).toBe('0.1.0');

    // 3. model-catalog override (inline models + disk ArtifactStore JSON) drives ModelManager dynamically
    const modelMgr = new ModelManager({
      modelsDir: join(dir, 'models'),
      resolveCatalog: () => deps.effectiveModelCatalog().models,
      logger: discard,
    });
    const customModel: CatalogModel = {
      id: 'custom-fim-1b',
      role: 'fim',
      title: 'Custom FIM 1B',
      version: '2026-01',
      abi: RUNTIME_ABI_VERSION,
      sizeBytes: 4096,
      license: 'Apache-2.0',
      files: [
        {
          key: 'main',
          filename: 'custom-fim.gguf',
          url: 'https://huggingface.co/example/custom-fim/resolve/main/custom-fim.gguf',
          sizeBytes: 4096,
          sha256: 'c'.repeat(64),
        },
      ],
    };
    const putCatalog = await req('/api/p/deps/override', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'model-catalog', version: 'custom-2026', models: [customModel] }),
    });
    expect(putCatalog.status).toBe(200);
    expect(modelMgr.list().map((m) => m.id)).toEqual(['custom-fim-1b']);
    expect(modelMgr.spec('custom-fim-1b')?.title).toBe('Custom FIM 1B');

    // Disk-backed verified model-catalog JSON in ArtifactStore also works when models aren't inlined
    const diskCatalogDir = join(dir, 'artifacts', 'model-catalog');
    mkdirSync(diskCatalogDir, { recursive: true });
    const diskBytes = Buffer.from(JSON.stringify([{ ...customModel, id: 'disk-fim-2b', title: 'Disk FIM 2B' }]), 'utf8');
    const diskSha = sha256Hex(diskBytes);
    writeFileSync(join(diskCatalogDir, 'disk-v2.json'), diskBytes);
    const putDiskCat = await req('/api/p/deps/override', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'model-catalog', version: 'disk-v2', sha256: diskSha }),
    });
    expect(putDiskCat.status).toBe(200);
    expect(modelMgr.list().map((m) => m.id)).toEqual(['disk-fim-2b']);

    // Rollback restores compiled MODEL_CATALOG
    expect((await req('/api/p/deps/override/model-catalog', { method: 'DELETE' })).status).toBe(200);
    expect(modelMgr.list().length).toBe(MODEL_CATALOG.length);

    // 4. subscription-gates override drives SubscriptionRunner dynamically (verified toggle + minVersion)
    const runtime = createChatOneshotRuntime({
      installedSdk,
      baseDir: join(dir, 'oneshot-base'),
      home: dir,
      logger: discard,
      offline: true,
      environ: async () => ({ PATH: '/usr/bin' }),
    });
    const subRunner = createSubscriptionRunner({
      scratchRoot: join(dir, 'scratch'),
      runtime,
      resolveBin: async (cmd) => (cmd === 'claude' ? '/usr/bin/claude' : undefined),
      probeVersion: async () => '2.2.0',
    });
    subRunner.setGate?.(() => deps.effectiveSubscriptionGate().gates);
    expect(subRunner.verified('claude')).toBe(true);
    expect(subRunner.verified('kimi')).toBe(true);

    // Disable kimi via verified: false and bump claude minVersion above detected 2.2.0
    const putGates = await req('/api/p/deps/override', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'subscription-gates',
        minVersion: '2.5.0',
        gates: { kimi: { verified: false } },
      }),
    });
    expect(putGates.status).toBe(200);
    expect(subRunner.verified('kimi')).toBe(false);
    expect(subRunner.gateReason?.('kimi')).toBe('isolation_unverified');
    const probed = await subRunner.probe(AbortSignal.timeout(5_000));
    expect(probed.find((p) => p.kind === 'claude')).toMatchObject({ available: false, reason: 'version_unsupported', minVersion: '2.5.0' });
    expect(probed.find((p) => p.kind === 'kimi')).toMatchObject({ available: false, reason: 'isolation_unverified' });
    await subRunner.close();
  });

  test.skipIf(process.platform === 'win32')(
    'Claude SDK override reaches Hub subscription oneshot runtime and reuses deps ArtifactStore cache',
    async () => {
      const dir = tempDir('deps-oneshot-sdk-');
      const vOver = await fakeSdk(join(dir, 'sdk'), { version: '0.3.505', entry: 'export const query = () => "override-505";\n' });
      const { deps, req } = await makeDepsHub({
        deps: { cacheDir: join(dir, 'artifacts'), overridesFile: join(dir, 'deps-overrides.json') },
      });

      // Cache overridden tarball inside ArtifactStore (<cacheDir>/claude-agent-sdk/<file>)
      const artDir = join(dir, 'artifacts', 'claude-agent-sdk');
      mkdirSync(artDir, { recursive: true });
      writeFileSync(join(artDir, vOver.pin.file), vOver.bytes);

      const runtime = createChatOneshotRuntime({
        installedSdk,
        baseDir: join(dir, 'oneshot-base'),
        home: dir,
        logger: discard,
        offline: true,
        environ: async () => ({ PATH: '/usr/bin' }),
      });
      const subRunner = createSubscriptionRunner({
        scratchRoot: join(dir, 'scratch'),
        runtime,
      });
      subRunner.setClaudeSdkPin?.(
        () => deps.effectiveClaudeSdk(),
        () => {
          const d = deps.artifactDir('claude-agent-sdk');
          return d ? [d] : [];
        },
      );

      // Before override, offline runtime has neither compiled CLAUDE_SDK installed nor seeded.
      expect(await runtime.claudeSdkCanProvision()).toBe(false);

      // Apply override pointing to 0.3.505 (present in deps ArtifactStore): runtime sees it immediately!
      const putSdk = await req('/api/p/deps/override', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'claude-agent-sdk',
          version: vOver.pin.version,
          file: vOver.pin.file,
          integrity: vOver.pin.integrity,
          entry: vOver.pin.entry,
          entrySha256: vOver.pin.entrySha256,
        }),
      });
      expect(putSdk.status).toBe(200);
      expect(await runtime.claudeSdkCanProvision()).toBe(true);
      await subRunner.close();
    },
  );

  test('a rejected DNS result prevents both the manifest and signature requests', async () => {
    let fetched = 0;
    await expect(
      fetchSignedManifestPair('https://releases.example.com/deps-manifest.v1.json', {
        lookup: async () => [{ address: 'fe80::1%en0' }],
        fetch: async () => {
          fetched++;
          return new Response('{}', { status: 200 });
        },
      }),
    ).rejects.toMatchObject({ code: 'manifest_url_refused' });
    expect(fetched).toBe(0);
  });

  test('a signed catalog reports only consumed models, including same-version changes and disk fallback', async () => {
    const kp = makeKeypair();
    const model = MODEL_CATALOG[0]!;
    const pin = { version: 'stable-models', sha256: 'c'.repeat(64) };
    let manifest: DepsManifestV1 = {
      version: 1,
      seq: 30,
      channel: 'stable',
      publishedAt: '2026-12-01T00:00:00Z',
      artifacts: { 'model-catalog': pin },
    };
    const { deps, req, root } = await makeDepsHub({
      settings: { [DepsKey.Channel]: 'stable' },
      deps: {
        pubkeys: [kp.pubkey],
        fetch: async (url) => {
          const bytes = canonicalManifestBytes(manifest);
          return new Response(String(url).endsWith('.sig') ? signManifestBytes(bytes, kp.privatePem) : bytes);
        },
      },
    });
    const manager = new ModelManager({
      modelsDir: join(root, 'models'),
      resolveCatalog: () => deps.effectiveModelCatalog().models,
      logger: discard,
    });
    const compiled = deps.status().effective['model-catalog'];
    const check = async () => {
      const res = await req('/api/p/deps/check', { method: 'POST' });
      expect(res.status).toBe(200);
      return ((await res.json()) as { changed: { id: string }[] }).changed.map((x) => x.id);
    };
    expect(await check()).toEqual([]);
    expect(deps.status().effective['model-catalog']).toEqual(compiled);
    expect(deps.doctor().dependencies.find((x) => x.id === 'model-catalog')).toMatchObject({
      source: 'compiled',
      effectiveVersion: compiled.version,
      manifestVersion: pin.version,
      status: 'degraded',
    });
    expect(manager.list().length).toBe(MODEL_CATALOG.length);
    for (const title of ['First revision', 'Second revision']) {
      const before = deps.status().effective['model-catalog'];
      manifest = { ...manifest, seq: manifest.seq + 1, artifacts: { 'model-catalog': { ...pin, models: [{ ...model, title }] } } };
      expect(await check()).toEqual(['model-catalog']);
      const after = deps.status().effective['model-catalog'];
      expect(after).toMatchObject({ ...pin, source: 'manifest' });
      expect(after.contentSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(after.contentSha256).not.toBe(before.contentSha256);
      expect(manager.list().map((x) => x.title)).toEqual([title]);
      expect(deps.doctor().dependencies.find((x) => x.id === 'model-catalog')).toMatchObject({ source: 'manifest', status: 'ok' });
    }
  });

  test('loadCachedModelCatalog requires expectedSha256, rejects symlinks/oversized files, and memoizes by file sig', async () => {
    const dir = tempDir('deps-catalog-sec-');
    const diskCatalogDir = join(dir, 'artifacts', 'model-catalog');
    mkdirSync(diskCatalogDir, { recursive: true });
    const { deps, req } = await makeDepsHub({
      deps: { cacheDir: join(dir, 'artifacts'), overridesFile: join(dir, 'deps-overrides.json') },
    });

    const compiled = deps.effectiveModelCatalog();
    function expectFallback(version: string) {
      expect(deps.effectiveModelCatalog()).toEqual(compiled);
      expect(deps.status().effective['model-catalog']).toMatchObject({
        source: 'compiled',
        version: compiled.version,
        sha256: compiled.sha256,
      });
      expect(deps.doctor().dependencies.find((x) => x.id === 'model-catalog')).toMatchObject({
        source: 'compiled',
        effectiveVersion: compiled.version,
        overrideVersion: version,
        status: 'degraded',
      });
    }

    const baseModel: CatalogModel = {
      id: 'sec-fim-1b',
      role: 'fim',
      title: 'Sec FIM 1B',
      version: '2026-02',
      abi: RUNTIME_ABI_VERSION,
      sizeBytes: 4096,
      license: 'Apache-2.0',
      files: [
        {
          key: 'main',
          filename: 'sec-fim.gguf',
          url: 'https://huggingface.co/example/sec-fim/resolve/main/sec-fim.gguf',
          sizeBytes: 4096,
          sha256: 'd'.repeat(64),
        },
      ],
    };

    // 1. Override with version ONLY (no sha256) never trusts an unverified disk file
    const unverifiedBytes = Buffer.from(JSON.stringify([baseModel]), 'utf8');
    writeFileSync(join(diskCatalogDir, 'unverified-v1.json'), unverifiedBytes);
    const putNoSha = await req('/api/p/deps/override', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'model-catalog', version: 'unverified-v1' }),
    });
    expect(putNoSha.status).toBe(200);
    expectFallback('unverified-v1');

    // 2. Verified disk file loads and is memoized across repeated calls (same array reference), then invalidates on file replacement
    const verifiedPath = join(diskCatalogDir, 'verified-v1.json');
    const verifiedBytes = Buffer.from(JSON.stringify([{ ...baseModel, id: 'verified-fim' }]), 'utf8');
    const verifiedSha = sha256Hex(verifiedBytes);
    writeFileSync(verifiedPath, verifiedBytes);
    expect(
      (
        await req('/api/p/deps/override', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: 'model-catalog', version: 'verified-v1', sha256: verifiedSha }),
        })
      ).status,
    ).toBe(200);
    expect(deps.doctor().dependencies.find((x) => x.id === 'model-catalog')).toMatchObject({ source: 'override', status: 'overridden' });
    const first = deps.effectiveModelCatalog().models;
    const second = deps.effectiveModelCatalog().models;
    expect(first.map((m) => m.id)).toEqual(['verified-fim']);
    expect(second).toBe(first);

    // Tampering with the file changes its sig, invalidates memoization, and fails SHA-256 verification
    writeFileSync(verifiedPath, Buffer.from(JSON.stringify([{ ...baseModel, id: 'tampered-fim-extra' }]), 'utf8'));
    expectFallback('verified-v1');

    // 3. Symlink to a valid catalog JSON with matching sha256 is refused (O_NOFOLLOW / lstat guard)
    const realTarget = join(dir, 'outside-catalog.json');
    const targetBytes = Buffer.from(JSON.stringify([{ ...baseModel, id: 'symlink-fim' }]), 'utf8');
    const targetSha = sha256Hex(targetBytes);
    writeFileSync(realTarget, targetBytes);
    const linkPath = join(diskCatalogDir, 'symlink-v1.json');
    if (process.platform !== 'win32') {
      symlinkSync(realTarget, linkPath);
      expect(
        (
          await req('/api/p/deps/override', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: 'model-catalog', version: 'symlink-v1', sha256: targetSha }),
          })
        ).status,
      ).toBe(200);
      expectFallback('symlink-v1');
    }

    // 4. Oversized file (> 512 KiB) is refused
    const bigBytes = Buffer.alloc((512 << 10) + 64, 0x20);
    writeFileSync(join(diskCatalogDir, 'oversized-v1.json'), bigBytes);
    expect(
      (
        await req('/api/p/deps/override', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: 'model-catalog', version: 'oversized-v1', sha256: sha256Hex(bigBytes) }),
        })
      ).status,
    ).toBe(200);
    expectFallback('oversized-v1');
  });

  extended('loadCachedModelCatalog refuses a FIFO immediately without blocking', async () => {
    if (process.platform === 'win32') return;
    const dir = tempDir('deps-catalog-fifo-');
    const diskCatalogDir = join(dir, 'artifacts', 'model-catalog');
    mkdirSync(diskCatalogDir, { recursive: true });
    const fifoPath = join(diskCatalogDir, 'fifo-v1.json');
    const mk = spawnSync('mkfifo', ['-m', '600', fifoPath]);
    if (mk.status !== 0) return;
    const { deps, req } = await makeDepsHub({
      deps: { cacheDir: join(dir, 'artifacts'), overridesFile: join(dir, 'deps-overrides.json') },
    });
    expect(
      (
        await req('/api/p/deps/override', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: 'model-catalog', version: 'fifo-v1', sha256: 'd'.repeat(64) }),
        })
      ).status,
    ).toBe(200);
    expect(deps.effectiveModelCatalog().models).toBe(MODEL_CATALOG);
  });

  test('catalogModelsSchema enforces main file entry, unique keys, and case-insensitively unique filenames', () => {
    expect(() => validateCatalogModels(MODEL_CATALOG)).not.toThrow();

    const fileMain = {
      key: 'main' as const,
      filename: 'Model.gguf',
      url: 'https://huggingface.co/example/repo/resolve/main/Model.gguf',
      sizeBytes: 1024,
      sha256: 'a'.repeat(64),
    };
    const fileTokens = {
      key: 'tokens' as const,
      filename: 'tokens.txt',
      url: 'https://huggingface.co/example/repo/resolve/main/tokens.txt',
      sizeBytes: 256,
      sha256: 'b'.repeat(64),
    };
    const mkModel = (files: CatalogModel['files']): CatalogModel => ({
      id: 'test-model',
      role: 'asr',
      title: 'Test Model',
      version: 'v1',
      abi: RUNTIME_ABI_VERSION,
      sizeBytes: 1280,
      license: 'MIT',
      files,
    });

    // Valid main + tokens with distinct filenames passes
    expect(catalogModelsSchema.safeParse([mkModel([fileMain, fileTokens])]).success).toBe(true);

    // An internal mirror is a valid source
    for (const url of ['https://mirror.internal/models/Model.gguf', 'https://10.0.0.5/models/Model.gguf']) {
      expect(catalogModelsSchema.safeParse([mkModel([{ ...fileMain, url }])]).success).toBe(true);
    }

    // Missing 'main' entry fails
    expect(catalogModelsSchema.safeParse([mkModel([fileTokens])]).success).toBe(false);
    expect(() => validateCatalogModels([mkModel([fileTokens])])).toThrow(/main/);

    // Duplicate file key fails
    expect(catalogModelsSchema.safeParse([mkModel([fileMain, { ...fileMain, filename: 'model2.gguf' }])]).success).toBe(false);
    expect(() => validateCatalogModels([mkModel([fileMain, { ...fileMain, filename: 'model2.gguf' }])])).toThrow(/duplicate file key/);

    // Exact and case-insensitive duplicate filename fails (protects macOS/Windows/Linux)
    expect(catalogModelsSchema.safeParse([mkModel([fileMain, { ...fileTokens, filename: 'Model.gguf' }])]).success).toBe(false);
    expect(catalogModelsSchema.safeParse([mkModel([fileMain, { ...fileTokens, filename: 'model.GGUF' }])]).success).toBe(false);
    expect(() => validateCatalogModels([mkModel([fileMain, { ...fileTokens, filename: 'model.GGUF' }])])).toThrow(
      /duplicate file filename/,
    );
  });

  test('code-server single-archive sha256 override applies to DEFAULT_VERSION without dropping VSIX digests', async () => {
    const dir = tempDir('deps-cs-default-');
    const { deps, req } = await makeDepsHub({
      deps: { cacheDir: join(dir, 'artifacts'), overridesFile: join(dir, 'deps-overrides.json') },
    });
    const artifacts = new Artifacts({
      logger: discard,
      cacheDir: join(dir, 'cs-cache'),
      resolvePin: () => deps.effectiveCodeServer(),
    });

    const overrideSha = 'e'.repeat(64);
    const armOverrideSha = 'f'.repeat(64);
    const putDefault = await req('/api/p/deps/override', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'code-server', version: CODE_SERVER_DEFAULT_VERSION, sha256: overrideSha }),
    });
    expect(putDefault.status).toBe(200);
    expect(await artifacts.knownDigest(`code-server-${CODE_SERVER_DEFAULT_VERSION}-linux-amd64.tar.gz`)).toBe(overrideSha);
    expect(await artifacts.knownDigest(`code-server-${CODE_SERVER_DEFAULT_VERSION}-macos-arm64.tar.gz`)).toBe(overrideSha);
    expect(await artifacts.knownDigest('mhutchie.git-graph-1.30.0.vsix')).toBe(CODE_SERVER_PINNED['mhutchie.git-graph-1.30.0.vsix']);

    // Explicit sha256ByFile takes precedence for its file while other tarballs still use fallbackSha256
    const putMixed = await req('/api/p/deps/override', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'code-server',
        version: CODE_SERVER_DEFAULT_VERSION,
        sha256: overrideSha,
        sha256ByFile: { [`code-server-${CODE_SERVER_DEFAULT_VERSION}-macos-arm64.tar.gz`]: armOverrideSha },
      }),
    });
    expect(putMixed.status).toBe(200);
    expect(await artifacts.knownDigest(`code-server-${CODE_SERVER_DEFAULT_VERSION}-macos-arm64.tar.gz`)).toBe(armOverrideSha);
    expect(await artifacts.knownDigest(`code-server-${CODE_SERVER_DEFAULT_VERSION}-linux-amd64.tar.gz`)).toBe(overrideSha);
    expect(await artifacts.knownDigest('mhutchie.git-graph-1.30.0.vsix')).toBe(CODE_SERVER_PINNED['mhutchie.git-graph-1.30.0.vsix']);
  });

  test('Claude SDK custom entry in override or manifest (without explicit files) is included in effective files', async () => {
    const kp = makeKeypair();
    const integrity = `sha512-${createHash('sha512').update('custom-entry-tgz').digest('base64')}`;
    const entrySha256 = '1'.repeat(64);
    const manifest: DepsManifestV1 = {
      version: 1,
      seq: 5,
      channel: 'stable',
      publishedAt: '2026-12-01T00:00:00Z',
      expiresAt: '2027-01-01T00:00:00Z',
      artifacts: {
        'claude-agent-sdk': {
          version: '0.4.1',
          file: 'claude-agent-sdk-0.4.1.tgz',
          integrity,
          entry: 'custom-manifest-entry.mjs',
          entrySha256,
        },
      },
    };
    const raw = canonicalManifestBytes(manifest);
    const sig = signManifestBytes(raw, kp.privatePem);

    const { deps, req } = await makeDepsHub({
      settings: { [DepsKey.Channel]: 'stable' },
      deps: {
        pubkeys: [kp.pubkey],
        now: () => Date.parse('2026-12-05T00:00:00Z'),
        fetch: async (url) => (String(url).endsWith('.sig') ? new Response(sig, { status: 200 }) : new Response(raw, { status: 200 })),
      },
    });

    expect((await req('/api/p/deps/check', { method: 'POST' })).status).toBe(200);
    const manifestPin = deps.effectiveClaudeSdk();
    expect(manifestPin.entry).toBe('custom-manifest-entry.mjs');
    expect(manifestPin.files).toContain('custom-manifest-entry.mjs');
    expect(manifestPin.files).toContain('package.json');

    const putOv = await req('/api/p/deps/override', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'claude-agent-sdk',
        version: '0.4.2',
        integrity,
        entry: 'custom-override-entry.mjs',
        entrySha256,
      }),
    });
    expect(putOv.status).toBe(200);
    const ovPin = deps.effectiveClaudeSdk();
    expect(ovPin.entry).toBe('custom-override-entry.mjs');
    expect(ovPin.files).toContain('custom-override-entry.mjs');
    expect(ovPin.files).toContain('package.json');
  });

  test('buildDependencyDoctor merges partial manifest subscription-gates with compiled defaults and preserves :on with minVersion', () => {
    expect(
      summarizeSubscriptionGates({
        ...COMPILED_SUBSCRIPTION_GATES,
        agy: { verified: true, minVersion: '1.5.0' },
      }),
    ).toContain('agy:on(>=1.5.0)');
    expect(
      summarizeSubscriptionGates({
        ...COMPILED_SUBSCRIPTION_GATES,
        agy: { verified: true },
      }),
    ).toContain('agy:on');

    const partialManifest: DepsManifestV1 = {
      version: 1,
      seq: 10,
      channel: 'stable',
      publishedAt: '2026-12-01T00:00:00Z',
      artifacts: {
        'subscription-gates': {
          claude: { minVersion: '2.2.0', verified: true },
          agy: { verified: true, minVersion: '1.5.0' },
        },
      },
    };
    const report = buildDependencyDoctor({
      now: Date.parse('2026-12-05T00:00:00Z'),
      channel: 'stable',
      manifestUrl: '',
      autoCheck: false,
      offline: false,
      manifestCache: { version: 1, lastSeq: 10, manifest: partialManifest },
      manifestActive: true,
      overrides: {},
      hubProviders: [],
      machines: [],
    });
    const gatesItem = report.dependencies.find((d) => d.id === 'subscription-gates');
    expect(gatesItem?.manifestVersion).toBe('agy:on(>=1.5.0), claude>=2.2.0, codex>=0.172.0, pi>=1.0.4');
    expect(gatesItem?.effectiveVersion).toBe('agy:on(>=1.5.0), claude>=2.2.0, codex>=0.172.0, pi>=1.0.4');
  });
});

test('resolveClaudeSdkFromRegistry enforces offline mode directly before any network fetch', async () => {
  let fetches = 0;
  await expect(
    resolveClaudeSdkFromRegistry('0.3.322', {
      offline: true,
      fetch: async () => {
        fetches++;
        return new Response('should not run', { status: 200 });
      },
    }),
  ).rejects.toMatchObject({ code: 'offline' });
  expect(fetches).toBe(0);
});

test('js-runtime supports signed manifest updates, manual overrides, Dependency Doctor reporting, and atomic rollback', async () => {
  const kp = makeKeypair('jsrt-key');
  const sampleSha = createHash('sha256').update('bun-v1.5.0').digest('hex');
  const overrideSha = createHash('sha256').update('bun-v1.6.0').digest('hex');
  const manifest: DepsManifestV1 = {
    version: 1,
    seq: 42,
    channel: 'stable',
    publishedAt: '2026-12-01T00:00:00Z',
    expiresAt: '2027-01-01T00:00:00Z',
    artifacts: {
      'js-runtime': {
        version: '1.5.0',
        artifacts: {
          'darwin-arm64': { name: 'bun-darwin-aarch64.zip', sha256: sampleSha, sizeBytes: 41_000_000 },
        },
      },
    },
  };
  const raw = canonicalManifestBytes(manifest);
  const sig = signManifestBytes(raw, kp.privatePem);
  const { deps, req } = await makeDepsHub({
    settings: { [DepsKey.Channel]: 'stable' },
    deps: {
      pubkeys: [kp.pubkey],
      now: () => Date.parse('2026-12-05T00:00:00Z'),
      fetch: async (url) => (String(url).endsWith('.sig') ? new Response(sig, { status: 200 }) : new Response(raw, { status: 200 })),
    },
  });

  // Compiled pin default
  expect(deps.effectiveJsRuntime().source).toBe('compiled');
  const compiledVersion = deps.effectiveJsRuntime().release.version;

  // Signed manifest update
  expect((await req('/api/p/deps/check', { method: 'POST' })).status).toBe(200);
  expect(deps.effectiveJsRuntime()).toMatchObject({
    source: 'manifest',
    release: {
      version: '1.5.0',
      artifacts: { 'darwin-arm64': { name: 'bun-darwin-aarch64.zip', sha256: sampleSha } },
    },
  });

  // Manual override
  const putRes = await req('/api/p/deps/override', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: 'js-runtime',
      version: '1.6.0',
      artifacts: {
        'linux-amd64-musl': { name: 'bun-linux-x64-musl-baseline.zip', sha256: overrideSha, sizeBytes: 49_000_000 },
      },
      reason: 'pin newer musl runtime',
    }),
  });
  expect(putRes.status).toBe(200);
  expect(deps.effectiveJsRuntime()).toMatchObject({ source: 'override', release: { version: '1.6.0' } });
  const doctor = (await (await req('/api/p/deps/doctor')).json()) as {
    dependencies: Array<{ id: string; status: string; effectiveVersion: string; source: string }>;
  };
  expect(doctor.dependencies.find((d) => d.id === 'js-runtime')).toMatchObject({
    id: 'js-runtime',
    status: 'overridden',
    effectiveVersion: '1.6.0',
    source: 'override',
  });

  // Atomic rollback restores manifest pin (then switching to pinned channel restores compiled pin)
  expect((await req('/api/p/deps/override/js-runtime', { method: 'DELETE' })).status).toBe(200);
  expect(deps.effectiveJsRuntime()).toMatchObject({ source: 'manifest', release: { version: '1.5.0' } });
  expect(compiledVersion).toBeTruthy();
});
