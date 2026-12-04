// The AI assistant (docs/features/43-ai-assistant.md): a plugin, off by
// default, whose tasks reach their models through the AI provider registry
// (backend/features/providers). It serves two kinds of the registry's
// entries itself: verified coding agents run once for text (the hub's
// subscription runner), and the local engine (its workers and models).
import { Fail } from '#kernel/fail.ts';
import { defineFeature, type FeatureDef } from '#kernel/feature.ts';
import { formatFallbackDetail, resolveFallback, type FallbackProviderCandidate } from '#features/deps/fallback.ts';
import { DEFAULT_AI_LIMITS, type AiLimits } from './limits.ts';
import type { CatalogModel } from './models/catalog.ts';
import { ModelManager } from './models/manager.ts';
import { LlamaWorkerManager } from './native/llama.ts';
import { RuntimeManager } from './native/runtime-manager.ts';
import { SpeechWorkerManager } from './native/speech.ts';
import type { Registry } from '#features/providers/registry.ts';
import { isApiEntry, type Capability, type ModelInfo } from '#features/providers/types.ts';
import { MODEL_CATALOG } from './models/catalog.ts';
import {
  DEFAULT_SUBSCRIPTION_ISOLATION,
  type SubscriptionKind,
  type SubscriptionRunner,
  type SubscriptionStatus,
} from './providers/subscription.ts';
import type { FetchLike, GenerateRequest, GenerateResult } from './providers/types.ts';
import { registerAiRoutes, type AiRoutesDeps, type RuntimeController } from './routes.ts';
import { settings } from './settings.ts';
import { aiHubDBFile, type AiPersistence } from './store.ts';
import { WorkerAiStore } from './store-worker.ts';
import { ReviewService } from './tasks/review.ts';

export interface AiOptions {
  /** The AI provider registry (compose.ts: the providers feature's). */
  registry?: () => Registry;
  /** Override fetch for model and runtime downloads in tests. */
  fetch?: FetchLike;
  /** Override persistence (MemoryAiStore in unit tests). */
  store?: AiPersistence;
  /** Hub-host one-shot subscription runner (macOS/Linux Bun host; undefined on Windows). */
  subscriptions?: SubscriptionRunner;
  /** Directory containing Hub-only native AI worker executables. */
  runtimeDir?: string;
  /** Override Hub-managed AI runtime cache directory (tests). */
  runtimeCacheDir?: string;
  /** Override RuntimeManager controller (tests). */
  runtime?: RuntimeController & { resolvedDir?: () => string | undefined; close?: () => void };
  /** Operator seed directories for offline model/runtime installation (--seed-dir). */
  seedDirs?: readonly string[];
  /** Forbid outbound model/runtime downloads (--offline). */
  offline?: boolean;
  /** Override worker executables & model dir/catalog (tests). */
  llamaBin?: string;
  llamaArgs?: readonly string[];
  speechBin?: string;
  speechArgs?: readonly string[];
  modelsDir?: string;
  modelCatalog?: readonly CatalogModel[];
  /** Override concurrency/timeout/token limits in tests. */
  limits?: Partial<AiLimits>;
  /** Clock in ms (tests). */
  now?: () => number;
  /** Optional custom review task executor (tests). */
  runReview?: AiRoutesDeps['runReview'];
  onCacheCleared?: AiRoutesDeps['onCacheCleared'];
  /** Optional offline/network-failure fallback policy (wired from depsFeature in compose.ts). */
  fallbackPolicy?: () => { readonly allowFallback: boolean; readonly preferred: string };
}

export function aiFeature(o: AiOptions = {}): FeatureDef {
  return defineFeature({
    id: 'ai',
    defaultOff: true,
    settings,
    setup(ctx) {
      const store = o.store ?? new WorkerAiStore(aiHubDBFile(ctx.settings.path), ctx.logger);
      const limits: AiLimits = {
        ...DEFAULT_AI_LIMITS,
        ...o.limits,
        timeoutMs: { ...DEFAULT_AI_LIMITS.timeoutMs, ...o.limits?.timeoutMs },
        maxOutputTokens: { ...DEFAULT_AI_LIMITS.maxOutputTokens, ...o.limits?.maxOutputTokens },
      };
      if (!o.registry) throw new Error('ai: the AI provider registry is missing');
      const registry = o.registry();

      let llama!: LlamaWorkerManager;
      let speech!: SpeechWorkerManager;

      const runtime =
        o.runtime ??
        new RuntimeManager({
          runtimeDir: o.runtimeDir,
          cacheDir: o.runtimeCacheDir,
          seedDirs: o.seedDirs,
          offline: o.offline,
          fetch: o.fetch,
          onBroadcast: (ev) => ctx.broadcast(ev),
          onBeforeRemove: async () => {
            await Promise.all([llama.stopWorker(), speech.stopWorker()]);
          },
          logger: ctx.logger,
        });

      const resolveRuntimeDir = () => (runtime.resolvedDir ? runtime.resolvedDir() : o.runtimeDir);

      llama = new LlamaWorkerManager({
        runtimeDir: resolveRuntimeDir,
        workerBin: o.llamaBin,
        workerArgs: o.llamaArgs,
        logger: ctx.logger,
      });
      speech = new SpeechWorkerManager({
        runtimeDir: resolveRuntimeDir,
        workerBin: o.speechBin,
        workerArgs: o.speechArgs,
        maxConcurrent: limits.maxSpeechConcurrent,
        logger: ctx.logger,
      });
      const models = new ModelManager({
        modelsDir: o.modelsDir,
        catalog: o.modelCatalog,
        seedDirs: o.seedDirs,
        offline: o.offline,
        fetch: o.fetch,
        onBroadcast: (ev) => ctx.broadcast(ev),
        onBeforeRemove: async (model) => {
          if (model.role === 'fim' || model.role === 'text') {
            await llama.unloadModel(model.role);
          } else {
            await speech.stopWorker();
          }
        },
        logger: ctx.logger,
      });

      const now = o.now ?? Date.now;
      const review = new ReviewService(store, { now, maxOutputTokens: limits.maxOutputTokens.review });
      const onCacheCleared: NonNullable<AiRoutesDeps['onCacheCleared']> = (req) => {
        review.onCacheCleared(req as Parameters<ReviewService['onCacheCleared']>[0]);
        o.onCacheCleared?.(req);
      };

      let hubSignal: AbortSignal | undefined;
      // What the registry's agent and local entries can do through the
      // assistant: one-shot text from agents allowed by the 3-tier isolation
      // model (strict, ephemeral_home, or opted-in opt_in), and the local
      // engine's models (each model one capability).
      const rawSubscriptions = o.subscriptions;
      const allowOptIn = (): boolean => {
        try {
          return ctx.settings.bool('ai.allowOptInSubscriptions' as never);
        } catch {
          return false;
        }
      };
      rawSubscriptions?.setAllowOptIn?.(allowOptIn);

      /** Reads live offline/network-failure fallback policy from depsFeature or deps.* settings;
       * returns undefined when neither is present (isolated ai unit tests). */
      const readFallbackPolicy = (): { allowFallback: boolean; preferred: string } | undefined => {
        if (o.fallbackPolicy) return o.fallbackPolicy();
        try {
          const allowFallback = ctx.settings.bool('deps.fallbackToAcp' as never);
          let preferred = '';
          try {
            preferred = ctx.settings.string('deps.fallbackProvider' as never).trim();
          } catch {
            preferred = '';
          }
          return { allowFallback, preferred };
        } catch {
          return undefined;
        }
      };

      const sdkFailureCode = (err: unknown): 'sdk_unavailable' | 'sdk_missing' | undefined => {
        const code = (err as { code?: unknown } | null)?.code;
        return code === 'sdk_unavailable' || code === 'sdk_missing' ? code : undefined;
      };

      const collectFallbackCandidates = (statuses: readonly SubscriptionStatus[]): FallbackProviderCandidate[] => {
        const candidates: FallbackProviderCandidate[] = statuses.map((s) => ({
          id: `sub_${s.kind}`,
          kind: 'subscription',
          available: s.available,
          verified: s.verified,
          isolation: s.isolation,
          ...(s.reason ? { unavailableReason: s.reason } : {}),
        }));
        for (const e of registry.entries()) {
          if (isApiEntry(e)) {
            const st = registry.status(e);
            const model = e.visibleModels[0] ?? e.manualModels[0];
            candidates.push({
              id: e.id,
              kind: 'api',
              available: e.enabled && st.available && Boolean(model),
              verified: true,
              ...(model ? { model } : {}),
              ...(!st.available && st.reason ? { unavailableReason: st.reason } : {}),
            });
          } else if (e.type === 'local') {
            const engineUp = e.enabled && llama.status().available;
            const textModel = MODEL_CATALOG.find((m) => m.role === 'text' && Boolean(models.installedFile(m.id)));
            candidates.push({
              id: 'local',
              kind: 'local',
              available: engineUp && Boolean(textModel),
              verified: true,
              ...(textModel ? { model: textModel.id } : {}),
            });
          }
        }
        return candidates;
      };

      let lastProbedStatuses: SubscriptionStatus[] = [];

      /** Wraps the subscription runner so sdk_missing / sdk_unavailable failures due to
       * offline or network issues transparently fall back to the resolved ACP/CLI/API/local
       * provider when `deps.fallbackToAcp` is enabled, or attach structured fallback
       * recommendation codes when auto-fallback is disabled or no candidate is available. */
      const subscriptions: SubscriptionRunner | undefined = rawSubscriptions
        ? {
            verified: (kind: string) => rawSubscriptions.verified(kind),
            ...(rawSubscriptions.isolation ? { isolation: (kind: string) => rawSubscriptions.isolation!(kind) } : {}),
            ...(rawSubscriptions.gateReason ? { gateReason: (kind: string) => rawSubscriptions.gateReason!(kind) } : {}),
            ...(rawSubscriptions.setAllowOptIn ? { setAllowOptIn: (fn: () => boolean) => rawSubscriptions.setAllowOptIn!(fn) } : {}),
            ...(rawSubscriptions.evictWarm ? { evictWarm: (kind?: SubscriptionKind) => rawSubscriptions.evictWarm!(kind) } : {}),
            ...(rawSubscriptions.listModels
              ? { listModels: (kind: string, signal: AbortSignal) => rawSubscriptions.listModels!(kind, signal) }
              : {}),
            async probe(signal: AbortSignal): Promise<SubscriptionStatus[]> {
              const raw = await rawSubscriptions.probe(signal);
              lastProbedStatuses = raw;
              const policy = readFallbackPolicy();
              if (!policy) return raw;
              const candidates = collectFallbackCandidates(raw);
              return raw.map((s) => {
                const reason: string | undefined = s.reason;
                if (s.available || (reason !== 'sdk_missing' && reason !== 'sdk_unavailable')) return s;
                const res = resolveFallback({
                  reason,
                  preferred: policy.preferred,
                  availableProviders: candidates,
                  allowFallback: policy.allowFallback,
                  exclude: [s.kind, `sub_${s.kind}`],
                });
                const detail = formatFallbackDetail(res);
                if (policy.allowFallback && res.recommended) {
                  return { ...s, available: true, verified: true, detail };
                }
                return { ...s, detail: s.detail ? `${s.detail} ${detail}` : detail };
              });
            },
            async run(req: GenerateRequest & { kind: SubscriptionKind }): Promise<GenerateResult> {
              try {
                return await rawSubscriptions.run(req);
              } catch (err) {
                const code = sdkFailureCode(err);
                if (!code || req.signal.aborted) throw err;
                const policy = readFallbackPolicy();
                if (!policy) throw err;
                const statuses = await rawSubscriptions.probe(req.signal).catch(() => lastProbedStatuses);
                const res = resolveFallback({
                  reason: code,
                  preferred: policy.preferred,
                  availableProviders: collectFallbackCandidates(statuses),
                  allowFallback: policy.allowFallback,
                  exclude: [req.kind, `sub_${req.kind}`],
                });
                if (policy.allowFallback && res.recommended) {
                  const target = res.recommended;
                  ctx.logger(`ai: fallback from=sub_${req.kind} to=${target.id} reason=${code} outcome=${res.outcome}`);
                  if (target.kind === 'subscription' && target.id.startsWith('sub_')) {
                    const targetKind = target.id.slice(4) as SubscriptionKind;
                    return await rawSubscriptions.run({ ...req, kind: targetKind, model: '' });
                  }
                  if (target.kind === 'api' && target.model) {
                    return await registry.generate(target.id, { ...req, model: target.model });
                  }
                  if (target.kind === 'local' && target.model) {
                    const catalogEntry = MODEL_CATALOG.find((m) => m.id === target.model);
                    const installed = catalogEntry ? models.installedFile(catalogEntry.id) : undefined;
                    if (installed) {
                      return await llama.generateText({ ...req, model: target.model, modelPath: installed.path });
                    }
                  }
                }
                const detail = formatFallbackDetail(res);
                const existingDetail = err instanceof Fail ? err.detail : undefined;
                throw new Fail(code, 503, err instanceof Error ? err.message : code, {
                  detail: existingDetail ? `${existingDetail} ${detail}` : detail,
                });
              }
            },
            close: () => rawSubscriptions.close(),
          }
        : undefined;

      const unsubSettings = ctx.settings.onChange((changes) => {
        const optInChanged = changes.some((c) => c.key === 'ai.allowOptInSubscriptions');
        const depsFallbackChanged = changes.some((c) => c.key === 'deps.fallbackToAcp' || c.key === 'deps.fallbackProvider');
        if (!optInChanged && !depsFallbackChanged) return;
        registry.notifyChanged();
        if (optInChanged && !allowOptIn()) {
          void rawSubscriptions?.evictWarm?.('agy').catch(() => {});
        }
      });

      const role: Record<string, Capability | undefined> = { fim: 'fim', text: 'text', asr: 'speech' };
      registry.extend('agent', {
        caps: (e) => (e.type === 'agent' && subscriptions?.verified(e.kind) ? ['text'] : []),
        isolation: (e) => (e.type === 'agent' ? (subscriptions?.isolation?.(e.kind) ?? DEFAULT_SUBSCRIPTION_ISOLATION[e.kind]) : undefined),
        missing: (e, cap) => {
          if (e.type !== 'agent' || cap !== 'text') return undefined;
          if (!subscriptions) return process.platform === 'win32' ? 'unsupported_os' : undefined;
          return subscriptions.gateReason?.(e.kind) ?? 'isolation_unverified';
        },
        // Read by the CLI on the hub's host (when chats, which ask a
        // machine's chat host, are off), kept in the registry's cache.
        models: async (e, x) => {
          if (e.type !== 'agent' || !subscriptions?.listModels || !subscriptions.verified(e.kind)) return undefined;
          if (!x.refresh) return (await x.cache.get()) ?? { models: [] };
          return x.cache.put(await subscriptions.listModels(e.kind, x.signal));
        },
      });
      registry.extend('local', {
        caps: () => ['text', 'fim', 'speech'],
        status: () =>
          llama.status().available || speech.status().available ? undefined : { available: false, reason: 'engine_unavailable' },
        models: async () => {
          const out: ModelInfo[] = [];
          for (const m of MODEL_CATALOG) {
            const cap = role[m.role];
            if (!cap) continue;
            const installed = Boolean(models.installedFile(m.id)) && (m.role !== 'asr' || Boolean(models.installedFile('silero-vad')));
            out.push({ id: m.id, name: m.title, caps: [cap], installed, ...(m.recommendedFor ? { recommended: m.recommendedFor } : {}) });
          }
          return { models: out };
        },
      });

      registerAiRoutes(ctx, {
        store,
        registry,
        subscriptions,
        models,
        runtime,
        llama,
        speech,
        limits,
        now,
        hubSignal: () => hubSignal,
        runReview: o.runReview ?? ((req, exec) => review.run(req, exec)),
        onCacheCleared,
      });

      ctx.service('lifecycle', async (signal) => {
        hubSignal = signal;
        await new Promise<void>((resolve) => {
          if (signal.aborted) return resolve();
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        unsubSettings();
        models.close();
        runtime.close?.();
        await Promise.allSettled([o.subscriptions?.close(), llama.close(), speech.close(), store.close?.()]);
      });

      ctx.onForget((machine) => {
        onCacheCleared({ scope: 'machine', machine });
        void Promise.resolve(store.forgetMachine(machine)).catch(() => {});
      });
    },
  });
}
