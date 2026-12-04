import { createHash, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import { gzipSync } from 'node:zlib';
import { canonicalManifestBytes, signManifestBytes, type DepsManifestV1, type ManifestPublicKey } from '#shared/artifacts/manifest.ts';
import { sha256Hex, sha512Sri } from '#shared/artifacts/store.ts';
import { discard } from '#shared/lib/log.ts';
import { Access, type Level } from '#kernel/access/index.ts';
import { hubModules } from '#kernel/config/registry.ts';
import { Settings } from '#kernel/config/settings/index.ts';
import { Fail } from '#kernel/fail.ts';
import type { FeatureDef } from '#kernel/feature.ts';
import { createHub } from '#kernel/hub.ts';
import { Guard } from '#kernel/http/guard.ts';
import type { Machine } from '#kernel/machines/machine.ts';
import type { Session } from '#kernel/machines/transport/session.ts';
import { checkGuarded, localSpec, memoryAudit, running, testMachines, type TestHub } from '#kernel/testing.ts';
import { machineOf, rig } from '#machine/testing.ts';
import { aiFeature } from '#features/ai/hub.ts';
import type { CatalogModel } from '#features/ai/models/catalog.ts';
import type { SubscriptionRunner, SubscriptionStatus } from '#features/ai/providers/subscription.ts';
import { AI_PURPOSES } from '#features/ai/settings.ts';
import { MemoryAiStore } from '#features/ai/store.ts';
import { CLAUDE_SDK, sdkDir, type NpmTarball } from '#features/chat/claudesdk.ts';
import { chatMachine } from '#features/chat/machine.ts';
import { fakeRegistry, fakeSdk } from '#features/chat/machine/sdktesting.ts';
import { SdkProvision } from '#features/chat/sdkprovision.ts';
import { providersFeature } from '#features/providers/hub.ts';
import { MemoryModelCache } from '#features/providers/modelcache.ts';
import { resolveFallback, type FallbackProviderCandidate } from './fallback.ts';
import { manifestUrlRefusal } from './fetch.ts';
import { depsFeature, type DepsOptions } from './hub.ts';
import { DepsKey } from './settings.ts';

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function tempDir(prefix = 'deps-test-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

function makeKeypair(id = 'test-release-key'): { pubkey: ManifestPublicKey; privatePem: string } {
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

function makeDepsHub(
  o: {
    level?: Level;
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
  const providers = providersFeature({ purposes: AI_PURPOSES, cache: new MemoryModelCache() });
  const deps = depsFeature({
    cacheDir: join(root, 'artifacts'),
    overridesFile: join(root, 'deps-overrides.json'),
    registry: providers.registry,
    ...o.deps,
  });
  const features: FeatureDef[] = [providers, deps];
  if (o.withAi) {
    features.push(
      aiFeature({
        store: new MemoryAiStore(),
        registry: providers.registry,
        subscriptions: o.withAi.subscriptions,
        fallbackPolicy: () => deps.fallbackPolicy(),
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
  const modules = hubModules(features);
  const settingsStore = new Settings('', { modules });
  if (o.withAi) settingsStore.set('plugins.ai.enabled', '', true);
  for (const [k, v] of Object.entries(o.settings ?? {})) {
    settingsStore.set(k, '', v);
  }
  const audit = memoryAudit();
  const machines = testMachines([localSpec()]);
  const hub = createHub({
    guard: new Guard(),
    audit: audit.audit,
    access: new Access([{ subject: '*', tag: '*', level: o.level ?? 'admin' }]),
    logger: discard,
    machines,
    settings: settingsStore,
    features,
  });
  const stop = running(hub);
  cleanups.push(stop);

  const req = (path: string, init: RequestInit = {}) =>
    hub.fetch(new Request(`http://localhost${path}`, { ...init, headers: { Origin: 'http://localhost', ...init.headers } }), {
      remote: '127.0.0.1',
      desktop: false,
    });

  const testHub: TestHub = {
    hub,
    settings: {},
    audit,
    request: (method, path, r = {}) => {
      const host = r.host ?? '127.0.0.1:7780';
      const headers = new Headers(r.headers);
      headers.set('Host', host);
      if (r.origin !== undefined) headers.set('Origin', r.origin);
      return hub.fetch(new Request(`http://${host}${path}`, { method, headers, body: r.body }), {
        remote: r.remote ?? '127.0.0.1',
        desktop: r.desktop ?? false,
        user: r.user,
        upgrade: r.upgrade,
      });
    },
  };

  return { root, hub, deps, settingsStore, providers, audit, machines, req, testHub };
}

describe('depsFeature: channels, signed manifests, overrides, rollback & doctor', () => {
  test('air-gap default: pinned channel makes zero outbound network requests and refuses /check', async () => {
    const fetchCalls: string[] = [];
    const { req } = makeDepsHub({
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
      fallback: { enabled: boolean };
    };
    expect(st.channel).toBe('pinned');
    expect(st.autoCheck).toBe(false);
    expect(st.manifestSeq).toBe(0);
    expect(st.effective['claude-agent-sdk'].version).toBe(CLAUDE_SDK.version);
    expect(st.effective['claude-agent-sdk'].source).toBe('compiled');
    expect(st.fallback.enabled).toBe(true);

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
    const { root, deps, settingsStore, req } = makeDepsHub({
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
      status: { effective: { 'claude-agent-sdk': { version: string; source: string } } };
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

    // 5. SSRF & URL guard refuses http, credentials, query, loopback, private IPs, metadata
    for (const badUrl of [
      'http://releases.example.com/deps-manifest.v1.json',
      'https://user:pass@releases.example.com/deps-manifest.v1.json',
      'https://releases.example.com/deps-manifest.v1.json?token=abc',
      'https://releases.example.com/deps-manifest.v1.json#frag',
      'https://127.0.0.1/deps-manifest.v1.json',
      'https://10.0.0.1/deps-manifest.v1.json',
      'https://169.254.169.254/latest/meta-data',
      'https://[::ffff:169.254.169.254]/deps-manifest.v1.json',
      'https://metadata.google.internal/deps-manifest.v1.json',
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

    // 6. Switching channel back to pinned deactivates manifest and restores compiled pins
    settingsStore.set(DepsKey.Channel, '', 'pinned');
    expect(deps.effectiveClaudeSdk().version).toBe(CLAUDE_SDK.version);
    expect(deps.effectiveCodeServer().source).toBe('compiled');
  });

  test('manual override (offline pinned & confirmed registry resolve) and atomic rollback', async () => {
    const tgz = makeTarGz({
      'package/package.json': '{"name":"@anthropic-ai/claude-agent-sdk","version":"0.3.350"}',
      'package/sdk.mjs': 'export const query = () => "v0.3.350";\n',
    });
    const expectedEntrySha = sha256Hex(Buffer.from('export const query = () => "v0.3.350";\n', 'utf8'));
    const expectedIntegrity = sha512Sri(tgz);

    const { root, deps, req } = makeDepsHub({
      deps: {
        fetch: async () => new Response(tgz, { status: 200 }),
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

    // 2. resolveFromRegistry without confirmUnverifiedPin is refused
    const unconfirmed = await req('/api/p/deps/override', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'claude-agent-sdk', version: '0.3.350', resolveFromRegistry: true }),
    });
    expect(unconfirmed.status).toBe(400);
    expect(((await unconfirmed.json()) as { error: string }).error).toBe('confirmation_required');

    // 3. resolveFromRegistry WITH confirmUnverifiedPin computes exact sha512 + entrySha256 and records previous
    const put2 = await req('/api/p/deps/override', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'claude-agent-sdk',
        version: '0.3.350',
        resolveFromRegistry: true,
        confirmUnverifiedPin: true,
        reason: 'registry resolve test',
      }),
    });
    expect(put2.status).toBe(200);
    const put2Body = (await put2.json()) as {
      override: { version: string; integrity: string; entrySha256: string; previous?: { version: string } };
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

  test('non-admin callers receive 403 forbidden on mutating routes while read routes succeed and passes checkGuarded', async () => {
    for (const level of ['view', 'operate'] as const) {
      const { req } = makeDepsHub({ level });
      expect((await req('/api/p/deps/status')).status).toBe(200);
      expect((await req('/api/p/deps/doctor')).status).toBe(200);
      expect((await req('/api/p/deps/check', { method: 'POST' })).status).toBe(403);
      expect(
        (
          await req('/api/p/deps/override', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: 'code-server', version: '4.150.0' }),
          })
        ).status,
      ).toBe(403);
      expect((await req('/api/p/deps/override/code-server', { method: 'DELETE' })).status).toBe(403);
    }

    const adminHub = makeDepsHub({ level: 'admin' }).testHub;
    const viewHub = makeDepsHub({ level: 'view' }).testHub;
    const guarded = await checkGuarded(adminHub, viewHub, { machine: 'local' });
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

    const { deps, settingsStore } = makeDepsHub({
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

    // Wait >1 interval while channel is pinned: zero network calls allowed
    await new Promise((r) => setTimeout(r, 150));
    expect(hits).toBe(0);
    expect(deps.effectiveCodeServer().source).toBe('compiled');

    // Opt into stable channel: timer arms and fetches signed manifest
    settingsStore.set(DepsKey.Channel, '', 'stable');
    await new Promise((r) => setTimeout(r, 180));
    expect(hits).toBeGreaterThanOrEqual(2);
    expect(deps.effectiveCodeServer().version).toBe('4.155.0');
    expect(deps.effectiveCodeServer().source).toBe('manifest');

    // Switch back to pinned: timer disarms immediately and stops hitting network
    settingsStore.set(DepsKey.Channel, '', 'pinned');
    const hitsAfterDisarm = hits;
    await new Promise((r) => setTimeout(r, 160));
    expect(hits).toBe(hitsAfterDisarm);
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

    const { req } = makeDepsHub({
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
      dependencies: Array<{ id: string; compiledVersion: string; effectiveVersion: string; source: string; status: string }>;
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
      'model-catalog',
    ]);
    expect(doc.machines).toHaveLength(1);
    expect(doc.machines[0]?.sdk.state).toBe('ready');
    expect(doc.machines[0]?.clis[0]).toEqual({ kind: 'claude', available: true, version: '2.1.5' });
    expect(doc.hubProviders.some((p) => p.id === 'sub_agy' && p.isolation === 'opt_in')).toBe(true);
  });

  test('offline mode refuses /check and resolveFromRegistry', async () => {
    const { req } = makeDepsHub({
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

  test('resolveFallback picks preferred provider, else deterministic priority, and respects allowFallback=false', () => {
    const providers: FallbackProviderCandidate[] = [
      { id: 'sub_agy', kind: 'subscription', available: true, verified: true, isolation: 'opt_in' },
      { id: 'local', kind: 'local', available: true, verified: true, model: 'qwen2.5-1.5b-instruct' },
      { id: 'sub_grok', kind: 'subscription', available: true, verified: true, isolation: 'ephemeral_home' },
      { id: 'sub_kimi', kind: 'subscription', available: true, verified: true, isolation: 'ephemeral_home' },
      { id: 'sub_claude', kind: 'subscription', available: false, verified: true, isolation: 'strict' },
    ];

    // Default priority excludes claude and picks sub_kimi over sub_grok > local > sub_agy
    const r1 = resolveFallback({
      reason: 'sdk_unavailable',
      availableProviders: providers,
      allowFallback: true,
      exclude: ['claude'],
    });
    expect(r1.fallbackAvailable).toBe(true);
    expect(r1.recommended?.id).toBe('sub_kimi');
    expect(r1.outcome).toBe('priority_selected');
    expect(r1.candidates.map((c) => c.id)).toEqual(['sub_kimi', 'sub_grok', 'local', 'sub_agy']);

    // Preferred provider overrides default priority when available & verified
    const r2 = resolveFallback({
      reason: 'sdk_unavailable',
      preferred: 'local',
      availableProviders: providers,
      allowFallback: true,
      exclude: ['claude'],
    });
    expect(r2.recommended?.id).toBe('local');
    expect(r2.outcome).toBe('preferred_selected');

    // allowFallback=false still recommends best candidate with outcome=fallback_disabled
    const r3 = resolveFallback({
      reason: 'sdk_missing',
      availableProviders: providers,
      allowFallback: false,
      exclude: ['claude'],
    });
    expect(r3.fallbackAvailable).toBe(true);
    expect(r3.autoFallbackEnabled).toBe(false);
    expect(r3.recommended?.id).toBe('sub_kimi');
    expect(r3.outcome).toBe('fallback_disabled');

    // Unverified opt-in agy is never selected
    const r4 = resolveFallback({
      reason: 'sdk_missing',
      availableProviders: [{ id: 'sub_agy', kind: 'subscription', available: true, verified: false, isolation: 'opt_in' }],
      allowFallback: true,
      exclude: ['claude'],
    });
    expect(r4.fallbackAvailable).toBe(false);
    expect(r4.recommended).toBeNull();
    expect(r4.outcome).toBe('no_candidate');
  });

  test('ai/hub.ts automatically falls back to ACP when claude fails with sdk_missing / sdk_unavailable, and respects deps.fallbackToAcp=false', async () => {
    const runs: string[] = [];
    let claudeProbedAvailable = false;

    const stubSubs: SubscriptionRunner = {
      verified: (k) => k === 'claude' || k === 'kimi' || k === 'grok',
      isolation: (k) => (k === 'claude' ? 'strict' : 'ephemeral_home'),
      async probe(): Promise<SubscriptionStatus[]> {
        return [
          {
            kind: 'claude',
            supportedPlatform: true,
            isolation: 'strict',
            verified: true,
            available: claudeProbedAvailable,
            ...(claudeProbedAvailable ? {} : { reason: 'sdk_missing' }),
          },
          { kind: 'codex', supportedPlatform: true, isolation: 'strict', verified: true, available: false, reason: 'cli_missing' },
          { kind: 'kimi', supportedPlatform: true, isolation: 'ephemeral_home', verified: true, available: true },
          { kind: 'grok', supportedPlatform: true, isolation: 'ephemeral_home', verified: true, available: true },
          { kind: 'agy', supportedPlatform: true, isolation: 'opt_in', verified: false, available: false, reason: 'opt_in_required' },
        ];
      },
      async run(r) {
        runs.push(r.kind);
        if (r.kind === 'claude') {
          throw new Fail(claudeProbedAvailable ? 'sdk_unavailable' : 'sdk_missing', 503, 'offline SDK failure');
        }
        return { text: `answer from ${r.kind}`, model: `${r.kind}-default` };
      },
      async close() {},
    };

    const { req, settingsStore } = makeDepsHub({
      withAi: { subscriptions: stubSubs },
      settings: {
        'purpose.ai.explain': 'claude/',
        [DepsKey.FallbackToAcp]: true,
      },
    });

    // 1. Offline probe failure (sdk_missing): auto-falls back to sub_kimi (priority over grok)
    const run1 = await req('/api/p/ai/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ task: 'explain', text: 'const x = 1;' }),
    });
    expect(run1.status).toBe(200);
    expect(((await run1.json()) as { text: string }).text).toBe('answer from kimi');
    expect(runs).toEqual(['claude', 'kimi']);

    // 2. Runtime network failure (sdk_unavailable) with preferred fallbackProvider='sub_grok'
    runs.length = 0;
    claudeProbedAvailable = true;
    settingsStore.set(DepsKey.FallbackProvider, '', 'sub_grok');
    const run2 = await req('/api/p/ai/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ task: 'explain', text: 'const y = 2;' }),
    });
    expect(run2.status).toBe(200);
    expect(((await run2.json()) as { text: string }).text).toBe('answer from grok');
    expect(runs).toEqual(['claude', 'grok']);

    // 3. When deps.fallbackToAcp=false, no auto-fallback; returns 503 with structured recommendation in detail
    runs.length = 0;
    settingsStore.set(DepsKey.FallbackToAcp, '', false);
    const run3 = await req('/api/p/ai/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ task: 'explain', text: 'const z = 3;' }),
    });
    expect(run3.status).toBe(503);
    const err3 = (await run3.json()) as { error: string; detail?: string };
    expect(err3.error).toBe('sdk_unavailable');
    expect(err3.detail).toContain('fallback=sub_grok');
    expect(err3.detail).toContain('outcome=fallback_disabled');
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
        resolvePin: () => activePin,
        registry: reg.url,
        cacheDir: join(dir, 'cache'),
        logger: discard,
      });

      const asMachine = (s: Session, id: string): Machine =>
        Object.assign(machineOf(s), { id, label: `machine ${id}`, connected: true, live: () => s }) as unknown as Machine;

      // Machine pinned to v1 installs v1
      const r1 = await rig({ features: [chatMachine({ sdkPin: v1.pin })] });
      cleanups.push(() => r1.close());
      const m1 = asMachine(r1.session, 'm-dyn');
      await provision.ensure(m1, AbortSignal.timeout(15_000));
      expect(existsSync(join(sdkDir(r1.dirs.base, v1.pin), 'sdk.mjs'))).toBe(true);
      expect(provision.cachedStatus('m-dyn')).toMatchObject({ state: 'ready', version: '0.3.401' });

      // Dynamic pin switches to v2 without restarting SdkProvision; pin & url update immediately
      activePin = v2.pin;
      expect(provision.pin.version).toBe('0.3.402');
      expect(provision.url).toContain('0.3.402');

      const r2 = await rig({ features: [chatMachine({ sdkPin: v2.pin })] });
      cleanups.push(() => r2.close());
      const m2 = asMachine(r2.session, 'm-dyn');
      await provision.ensure(m2, AbortSignal.timeout(15_000));
      expect(existsSync(join(sdkDir(r2.dirs.base, v2.pin), 'sdk.mjs'))).toBe(true);
      expect(provision.cachedStatus('m-dyn')).toMatchObject({ state: 'ready', version: '0.3.402' });

      // Dynamic rollback back to v1 takes effect immediately on the next ensure
      activePin = v1.pin;
      expect(provision.pin.version).toBe('0.3.401');
      await provision.ensure(m1, AbortSignal.timeout(15_000));
      expect(provision.cachedStatus('m-dyn')).toMatchObject({ state: 'ready', version: '0.3.401' });
    },
  );
});
