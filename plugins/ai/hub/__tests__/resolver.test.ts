import { describe, expect, test } from 'bun:test';
import { ProviderFail } from '../../../providers/hub/contract.ts';
import type { Registry, Resolution } from '../../../providers/hub/contract.ts';
import type { Capability, Entry, PurposeDecl } from '../../../providers/shared/types.ts';
import { Fail } from '../../../../backend/kernel/fail.ts';
import { ConcurrencyLane } from '../limits.ts';
import type { ModelManager } from '../../shared/models/manager.ts';
import type { LlamaWorkerManager } from '../native/llama.ts';
import type { SpeechWorkerManager } from '../native/speech.ts';
import { SUBSCRIPTION_KINDS, type SubscriptionRunner, type SubscriptionStatus } from '../../shared/providers/subscription.ts';
import type { GenerateRequest, GenerateResult } from '../../shared/providers/types.ts';
import { canFallBack, createAiResolver, pricingOf, type AiLanes } from '../resolver.ts';

const baseEntry = { name: 'test', enabled: true, visibleModels: [], manualModels: [] };

const stubDecl = (needs: Capability = 'text'): PurposeDecl => ({ id: `ai.${needs}`, plugin: 'ai', needs, order: 1 });
const okRes = (entry: Entry, model: string, needs: Capability = 'text'): Resolution => ({
  ok: true,
  decl: stubDecl(needs),
  entry,
  model,
  caps: [needs],
});

function makeLanes(): AiLanes {
  return {
    cloud: new ConcurrencyLane(4),
    subscription: new ConcurrencyLane(2),
    local: new ConcurrencyLane(4),
  };
}

function makeDeps(
  overrides: {
    resolve?: Registry['resolve'];
    get?: Registry['get'];
    purposeValue?: Registry['purposeValue'];
    generate?: Registry['generate'];
    hasFallback?: Registry['hasFallback'];
    subscriptions?: SubscriptionRunner;
    llamaAvailable?: boolean;
    llamaGenerateText?: LlamaWorkerManager['generateText'];
    speechAvailable?: boolean;
    installedFiles?: Record<string, { path: string; version: string }>;
  } = {},
) {
  const registry = {
    resolve: overrides.resolve ?? (async () => ({ ok: false as const, code: 'not_configured', status: 400, detail: {} })),
    get: overrides.get ?? (() => undefined),
    purposeValue: overrides.purposeValue ?? (() => ''),
    hasFallback: overrides.hasFallback ?? (() => false),
    generate:
      overrides.generate ??
      (async (_id: string, req: GenerateRequest): Promise<GenerateResult> => ({ text: `api:${req.user}`, model: req.model })),
  } as unknown as Registry;

  const models = {
    installedFile: (id: string, role?: string) => overrides.installedFiles?.[role ? `${id}:${role}` : id],
  } as unknown as ModelManager;

  const llama = {
    status: () => ({ available: overrides.llamaAvailable ?? true }),
    generateText:
      overrides.llamaGenerateText ??
      (async (req: GenerateRequest & { modelPath: string }): Promise<GenerateResult> => ({
        text: `local:${req.modelPath}`,
        model: req.model,
      })),
  } as unknown as LlamaWorkerManager;

  const speech = {
    status: () => ({ available: overrides.speechAvailable ?? true }),
  } as unknown as SpeechWorkerManager;

  return { registry, subscriptions: overrides.subscriptions, models, llama, speech };
}

describe('pricingOf', () => {
  test('maps direct provider types and agent subscriptions', () => {
    expect(pricingOf({ ...baseEntry, id: 'o', type: 'openai', baseUrl: 'https://api.openai.com/v1' })).toBe('openai');
    expect(pricingOf({ ...baseEntry, id: 'a', type: 'anthropic', baseUrl: 'https://api.anthropic.com/v1' })).toBe('anthropic');
    expect(pricingOf({ ...baseEntry, id: 'g', type: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta' })).toBe(
      'gemini',
    );
    expect(pricingOf({ ...baseEntry, id: 'claude', type: 'agent', kind: 'claude' })).toBe('sub_claude');
    expect(pricingOf({ ...baseEntry, id: 'local', type: 'local' })).toBe('');
  });

  test('detects known providers behind openai-compatible entries', () => {
    const compat = (baseUrl: string, name = ''): Entry => ({ ...baseEntry, id: 'c', type: 'openai-compatible', baseUrl, name });
    expect(pricingOf(compat('https://generativelanguage.googleapis.com/v1beta/openai'))).toBe('gemini');
    expect(pricingOf(compat('https://proxy.example/v1', 'My Gemini Proxy'))).toBe('');
    expect(pricingOf(compat('https://api.moonshot.cn/v1'))).toBe('kimi');
    expect(pricingOf(compat('https://proxy.example/v1', 'Kimi K2'))).toBe('');
    expect(pricingOf(compat('https://example.org/api.openai.com/v1'))).toBe('');
    expect(pricingOf(compat('https://api.openai.com.example.org/v1'))).toBe('');
    expect(pricingOf(compat('https://api.x.ai/v1'))).toBe('grok');
    expect(pricingOf(compat('https://proxy.example/v1', 'Grok Proxy'))).toBe('');
    expect(pricingOf(compat('https://api.openai.com/v1'))).toBe('openai');
    expect(pricingOf(compat('https://api.anthropic.com/v1'))).toBe('anthropic');
    expect(pricingOf(compat('http://127.0.0.1:11434/v1', 'Ollama'))).toBe('');
  });
});

describe('createAiResolver', () => {
  const signal = new AbortController().signal;

  test('subscriptionStatuses returns unavailable fallback map when no runner is configured', async () => {
    const resolver = createAiResolver(makeDeps(), makeLanes());
    const map = await resolver.subscriptionStatuses(signal);
    expect([...map.keys()]).toEqual([...SUBSCRIPTION_KINDS]);
    for (const st of map.values()) {
      expect(st.available).toBe(false);
      expect(st.verified).toBe(false);
      expect(st.reason).toBe(process.platform === 'win32' ? 'unsupported_os' : 'isolation_unverified');
    }
  });

  test('resolveText handles registry failures and preserves agent isolation metadata', async () => {
    const agyEntry: Entry = { ...baseEntry, id: 'agy', type: 'agent', kind: 'agy' };
    const resolver = createAiResolver(
      makeDeps({
        resolve: async () => ({ ok: false, code: 'provider_disabled', status: 400, detail: { provider: 'agy', model: 'm1' } }),
        get: (id) => (id === 'agy' ? agyEntry : undefined),
      }),
      makeLanes(),
    );
    const res = await resolver.resolveText('explain', signal);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.fail).toBeInstanceOf(ProviderFail);
      expect(res.fail.code).toBe('provider_disabled');
      expect(res.provider).toBe('agy');
      expect(res.providerType).toBe('agent');
      expect(res.isolation).toBe('opt_in');
      expect(res.model).toBe('m1');
    }
  });

  test('resolveText resolves API entry on cloud lane and invokes registry.generate', async () => {
    const lanes = makeLanes();
    const apiEntry: Entry = { ...baseEntry, id: 'openai', type: 'openai', baseUrl: 'https://api.openai.com/v1' };
    const resolver = createAiResolver(
      makeDeps({
        resolve: async () => okRes(apiEntry, 'gpt-4.1-mini'),
      }),
      lanes,
    );
    const res = await resolver.resolveText('explain', signal);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.exec.cloud).toBe(true);
      expect(res.exec.pricing).toBe('openai');
      expect(res.exec.lane).toBe(lanes.cloud);
      const out = await res.exec.invoke({ task: 'explain', model: 'gpt-4.1-mini', system: 's', user: 'hi', maxOutputTokens: 32, signal });
      expect(out.text).toBe('api:hi');
    }
  });

  test('resolveText handles unavailable agent with synthesized version_unsupported detail and wraps Fail into ProviderFail', async () => {
    const lanes = makeLanes();
    const claudeEntry: Entry = { ...baseEntry, id: 'claude', type: 'agent', kind: 'claude' };
    let available = false;
    const runner: SubscriptionRunner = {
      verified: () => true,
      isolation: () => 'strict',
      probe: async () => [
        {
          kind: 'claude',
          supportedPlatform: true,
          isolation: 'strict',
          verified: available,
          available,
          ...(available ? {} : { reason: 'version_unsupported' as const, version: '2.0.1', minVersion: '2.1.0' }),
        },
      ],
      run: async () => {
        throw new Fail('rate_limited', 429, 'claude: slow down', { detail: 'resets in 5m' });
      },
      close: async () => {},
    };
    const resolver = createAiResolver(
      makeDeps({
        resolve: async () => okRes(claudeEntry, 'haiku'),
        subscriptions: runner,
      }),
      lanes,
    );

    const unavail = await resolver.resolveText('explain', signal);
    expect(unavail.ok).toBe(false);
    if (!unavail.ok) {
      expect(unavail.fail.code).toBe('version_unsupported');
      expect(unavail.fail.status).toBe(503);
      expect(unavail.fail.detail).toBe('detected=2.0.1 required>=2.1.0');
      expect(unavail.isolation).toBe('strict');
    }

    available = true;
    const avail = await resolver.resolveText('explain', signal);
    expect(avail.ok).toBe(true);
    if (avail.ok) {
      expect(avail.exec.lane).toBe(lanes.subscription);
      expect(avail.exec.pricing).toBe('sub_claude');
      await expect(
        avail.exec.invoke({ task: 'explain', model: 'haiku', system: 's', user: 'u', maxOutputTokens: 32, signal }),
      ).rejects.toMatchObject({
        code: 'rate_limited',
        status: 429,
        detail: 'resets in 5m',
        provider: { id: 'claude', model: 'haiku' },
      });
    }
  });

  test('resolveText checks local engine availability, model role, and installed file', async () => {
    const localEntry: Entry = { ...baseEntry, id: 'local', type: 'local' };
    const lanes = makeLanes();

    // 1. Engine unavailable -> 503
    const noEngine = createAiResolver(
      makeDeps({
        resolve: async () => okRes(localEntry, 'qwen2.5-1.5b-instruct'),
        llamaAvailable: false,
      }),
      lanes,
    );
    const r1 = await noEngine.resolveText('explain', signal);
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect([r1.fail.code, r1.fail.status]).toEqual(['engine_unavailable', 503]);

    // 2. Wrong role (FIM model chosen for text task) -> 400 model_unavailable
    const wrongRole = createAiResolver(
      makeDeps({
        resolve: async () => okRes(localEntry, 'qwen2.5-coder-1.5b-fim'),
      }),
      lanes,
    );
    const r2 = await wrongRole.resolveText('explain', signal);
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect([r2.fail.code, r2.fail.status]).toEqual(['model_unavailable', 400]);

    // 3. Not installed -> 503 model_not_installed
    const missingFile = createAiResolver(
      makeDeps({
        resolve: async () => okRes(localEntry, 'qwen2.5-1.5b-instruct'),
      }),
      lanes,
    );
    const r3 = await missingFile.resolveText('explain', signal);
    expect(r3.ok).toBe(false);
    if (!r3.ok) expect([r3.fail.code, r3.fail.status]).toEqual(['model_not_installed', 503]);

    // 4. Installed -> ok on local lane, cloud: false
    const ready = createAiResolver(
      makeDeps({
        resolve: async () => okRes(localEntry, 'qwen2.5-1.5b-instruct'),
        installedFiles: { 'qwen2.5-1.5b-instruct': { path: '/models/text.gguf', version: 'v1' } },
      }),
      lanes,
    );
    const r4 = await ready.resolveText('explain', signal);
    expect(r4.ok).toBe(true);
    if (r4.ok) {
      expect(r4.exec.cloud).toBe(false);
      expect(r4.exec.lane).toBe(lanes.local);
      const out = await r4.exec.invoke({
        task: 'explain',
        model: 'qwen2.5-1.5b-instruct',
        system: 's',
        user: 'u',
        maxOutputTokens: 32,
        signal,
      });
      expect(out.text).toBe('local:/models/text.gguf');
    }
  });

  test('taskStatus reports cloud=false for local failures and ready fields on success', async () => {
    const localEntry: Entry = { ...baseEntry, id: 'local', type: 'local' };
    const getSubs = async () => new Map<string, SubscriptionStatus>();
    const resolver = createAiResolver(
      makeDeps({
        resolve: async () => okRes(localEntry, 'qwen2.5-1.5b-instruct'),
      }),
      makeLanes(),
    );
    expect(await resolver.taskStatus('explain', signal, getSubs)).toEqual({
      ready: false,
      provider: 'local',
      providerType: 'local',
      model: 'qwen2.5-1.5b-instruct',
      reason: 'model_not_installed',
      cloud: false,
    });
  });

  test('taskStatus and completeStatus name the backup, and what it stands in for, while the own choice cannot be used', async () => {
    const localEntry: Entry = { ...baseEntry, id: 'local', type: 'local' };
    const apiEntry: Entry = { ...baseEntry, id: 'openai', type: 'openai', baseUrl: 'https://api.openai.com/v1' };
    const fimEntry: Entry = {
      ...baseEntry,
      id: 'ds',
      type: 'openai-compatible',
      baseUrl: 'https://api.deepseek.com/beta',
      fim: 'completions-suffix',
    };
    const getSubs = async () => new Map<string, SubscriptionStatus>();
    // The own choice is a local engine's model, not installed; the backup an API's.
    const resolve: Registry['resolve'] = async (id, which) => {
      const fim = id === 'ai.complete';
      if (which === 'fallback') return fim ? okRes(fimEntry, 'deepseek-coder', 'fim') : okRes(apiEntry, 'gpt-5-mini');
      return fim ? okRes(localEntry, 'qwen2.5-coder-1.5b-fim', 'fim') : okRes(localEntry, 'qwen2.5-1.5b-instruct');
    };
    const withBackup = createAiResolver(makeDeps({ resolve, hasFallback: () => true }), makeLanes());
    expect(await withBackup.taskStatus('explain', signal, getSubs)).toEqual({
      ready: true,
      provider: 'openai',
      providerType: 'openai',
      model: 'gpt-5-mini',
      cloud: true,
      fallbackFrom: { provider: 'local', model: 'qwen2.5-1.5b-instruct', reason: 'model_not_installed' },
    });
    expect(await withBackup.completeStatus()).toEqual({
      ready: true,
      provider: 'ds',
      providerType: 'openai-compatible',
      model: 'deepseek-coder',
      cloud: true,
      fallbackFrom: { provider: 'local', model: 'qwen2.5-coder-1.5b-fim', reason: 'model_not_installed' },
    });

    // Without a backup, or with one that cannot be used either: the own choice and why.
    const own = {
      ready: false,
      provider: 'local',
      providerType: 'local',
      model: 'qwen2.5-1.5b-instruct',
      reason: 'model_not_installed',
      cloud: false,
    };
    expect(await createAiResolver(makeDeps({ resolve }), makeLanes()).taskStatus('explain', signal, getSubs)).toEqual(own);
    const bothOut: Registry['resolve'] = async (id, which) =>
      which === 'fallback'
        ? { ok: false, code: 'provider_disabled', status: 503, detail: { provider: 'openai', model: 'gpt-5-mini' } }
        : resolve(id);
    expect(
      await createAiResolver(makeDeps({ resolve: bothOut, hasFallback: () => true }), makeLanes()).taskStatus('explain', signal, getSubs),
    ).toEqual(own);
  });

  test('a model call failure is marked, so only the model failing moves a task to its backup', async () => {
    const apiEntry: Entry = { ...baseEntry, id: 'openai', type: 'openai', baseUrl: 'https://api.openai.com/v1' };
    let fail: Error = new ProviderFail('rate_limited', 429, { id: 'openai' });
    const resolver = createAiResolver(
      makeDeps({
        resolve: async () => okRes(apiEntry, 'gpt-5-mini'),
        generate: async () => {
          throw fail;
        },
      }),
      makeLanes(),
    );
    const r = await resolver.resolveText('explain', signal);
    if (!r.ok) throw new Error('expected a resolution');
    const req = { task: 'explain' as const, model: 'gpt-5-mini', system: 's', user: 'u', maxOutputTokens: 8, signal };
    const caught = () =>
      r.exec.invoke(req).then(
        () => undefined,
        (e: unknown) => e,
      );

    expect(canFallBack(await caught(), signal)).toBe(true);
    // Not a model's: thrown elsewhere (a machine offline while building a prompt).
    expect(canFallBack(new Fail('offline', 503, 'offline'), signal)).toBe(false);
    // The hub's own limits and a cancel stay what they are.
    for (const code of ['busy', 'warming', 'cancelled']) {
      fail = new Fail(code, 503, code);
      expect(canFallBack(await caught(), signal)).toBe(false);
    }
    // A task cancelled or timed out does not go on to its backup.
    fail = new ProviderFail('provider_error', 502, { id: 'openai' });
    const ac = new AbortController();
    ac.abort();
    expect(canFallBack(await caught(), ac.signal)).toBe(false);
  });

  test('resolveComplete handles local FIM, API FIM, and rejects agent entries', async () => {
    const localEntry: Entry = { ...baseEntry, id: 'local', type: 'local' };
    const apiEntry: Entry = {
      ...baseEntry,
      id: 'deepseek',
      type: 'openai-compatible',
      baseUrl: 'https://api.deepseek.com/beta',
      fim: 'completions-suffix',
    };
    const agentEntry: Entry = { ...baseEntry, id: 'claude', type: 'agent', kind: 'claude' };

    const localReady = createAiResolver(
      makeDeps({
        resolve: async () => okRes(localEntry, 'qwen2.5-coder-1.5b-fim', 'fim'),
        installedFiles: { 'qwen2.5-coder-1.5b-fim': { path: '/models/fim.gguf', version: 'q4' } },
      }),
      makeLanes(),
    );
    const rLocal = await localReady.resolveComplete();
    expect(rLocal.ok).toBe(true);
    if (rLocal.ok) {
      expect(rLocal.local?.path).toBe('/models/fim.gguf');
      expect(rLocal.local?.version).toBe('q4');
    }

    const apiReady = createAiResolver(makeDeps({ resolve: async () => okRes(apiEntry, 'deepseek-chat', 'fim') }), makeLanes());
    const rApi = await apiReady.resolveComplete();
    expect(rApi.ok).toBe(true);
    if (rApi.ok) expect(rApi.local).toBeUndefined();

    const badAgent = createAiResolver(makeDeps({ resolve: async () => okRes(agentEntry, 'haiku', 'fim') }), makeLanes());
    const rAgent = await badAgent.resolveComplete();
    expect(rAgent.ok).toBe(false);
    if (!rAgent.ok) expect([rAgent.fail.code, rAgent.fail.status]).toEqual(['model_unavailable', 400]);
  });

  test('speechReady and resolveSpeechModels validate purpose, entry, engine, and all 3 model files', () => {
    const localOn: Entry = { ...baseEntry, id: 'local', type: 'local', enabled: true };
    const localOff: Entry = { ...baseEntry, id: 'local', type: 'local', enabled: false };
    const allFiles = {
      'silero-vad': { path: '/m/vad.onnx', version: '1' },
      'sensevoice-int8:main': { path: '/m/asr.onnx', version: '1' },
      'sensevoice-int8:tokens': { path: '/m/tokens.txt', version: '1' },
    };

    expect(createAiResolver(makeDeps({ purposeValue: () => '' }), makeLanes()).speechReady()).toEqual({
      ok: false,
      code: 'not_configured',
    });
    expect(createAiResolver(makeDeps({ purposeValue: () => 'local/sensevoice-int8' }), makeLanes()).speechReady()).toEqual({
      ok: false,
      code: 'provider_missing',
    });
    expect(
      createAiResolver(makeDeps({ purposeValue: () => 'local/sensevoice-int8', get: () => localOff }), makeLanes()).speechReady(),
    ).toEqual({ ok: false, code: 'provider_disabled' });
    expect(
      createAiResolver(
        makeDeps({ purposeValue: () => 'local/sensevoice-int8', get: () => localOn, speechAvailable: false }),
        makeLanes(),
      ).speechReady(),
    ).toEqual({ ok: false, code: 'engine_unavailable' });
    expect(
      createAiResolver(
        makeDeps({
          purposeValue: () => 'local/sensevoice-int8',
          get: () => localOn,
          installedFiles: { 'silero-vad': allFiles['silero-vad'] },
        }),
        makeLanes(),
      ).speechReady(),
    ).toEqual({ ok: false, code: 'model_not_installed' });

    const ready = createAiResolver(
      makeDeps({ purposeValue: () => 'local/sensevoice-int8', get: () => localOn, installedFiles: allFiles }),
      makeLanes(),
    );
    expect(ready.speechReady()).toEqual({ ok: true });
    expect(ready.resolveSpeechModels()).toEqual({
      vadModel: '/m/vad.onnx',
      asrModel: '/m/asr.onnx',
      tokens: '/m/tokens.txt',
    });
  });
});
