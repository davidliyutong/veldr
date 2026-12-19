// The AI assistant (docs/features/43-ai-assistant.md): a plugin, off by
// default, whose tasks reach their models through the AI provider registry
// (plugins/providers). It serves two kinds of the registry's
// entries itself: verified coding agents run once for text (the hub's
// subscription runner), and the local engine (its workers and models).
import { defineFeature, type FeatureDef } from '../../../backend/kernel/feature.ts';
import { ERROR_CODES } from '../protocol.ts';
import type { AiRuntimeRelease } from '../../../backend/shared/ai-runtime/manifest.ts';
import type { DepsResolver } from '../../../backend/shared/artifacts/descriptors.ts';
import type { SubscriptionGatePin } from '../../../backend/shared/artifacts/manifest.ts';
import { DEFAULT_AI_LIMITS, type AiLimits } from './limits.ts';
import type { CatalogModel } from '../../../backend/shared/artifacts/model-catalog.ts';
import { ModelManager } from '../shared/models/manager.ts';
import { LlamaWorkerManager } from './native/llama.ts';
import { RuntimeManager } from '../shared/native/runtime-manager.ts';
import { SpeechWorkerManager } from './native/speech.ts';
import type { PricingService } from '../../pricing/hub/index.ts';
import type { Registry } from '../../providers/hub/registry.ts';
import type { Capability, ModelInfo } from '../../providers/shared/types.ts';
import {
  DEFAULT_SUBSCRIPTION_ISOLATION,
  SUBSCRIPTION_KINDS,
  type ClaudeSdkPin,
  type SubscriptionRunner,
} from '../shared/providers/subscription.ts';
import type { FetchLike } from '../shared/providers/types.ts';
import { registerAiRoutes, type AiRoutesDeps, type RuntimeController } from './routes.ts';
import { settings } from '../shared/settings.ts';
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
  /** Model pricing service (required; owns enabled/disabled and custom overrides). */
  pricing: PricingService;
  /** Hub-host one-shot subscription runner (macOS/Linux Bun host; undefined on Windows). */
  subscriptions?: SubscriptionRunner;
  /** Directory containing Hub-only native AI worker executables. */
  runtimeDir?: string;
  /** Override Hub-managed AI runtime cache directory (tests). */
  runtimeCacheDir?: string;
  /** Override RuntimeManager controller (tests). */
  runtime?: RuntimeController & {
    resolvedDir?: () => string | undefined;
    cancelIfStale?: () => { cancelled: boolean };
    close?: () => void;
  };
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
  /** Dynamic AI runtime release resolver (depsFeature.effectiveAiRuntime). */
  resolveAiRuntime?: () => AiRuntimeRelease;
  /** Additional dynamic AI runtime seed dirs (deps ArtifactStore ai-runtime cache). */
  aiRuntimeExtraSeedDirs?: () => readonly string[];
  /** Dynamic model catalog resolver (depsFeature.effectiveModelCatalog). */
  resolveModelCatalog?: () => readonly CatalogModel[];
  /** Dynamic subscription isolation gate resolver (depsFeature.effectiveSubscriptionGate). */
  resolveSubscriptionGates?: () => Readonly<Record<string, SubscriptionGatePin>>;
  /** Dynamic Claude Agent SDK pin resolver for Hub subscription runs (depsFeature.effectiveClaudeSdk). */
  resolveClaudeSdk?: () => ClaudeSdkPin;
  /** Additional dynamic Claude SDK seed dirs (deps ArtifactStore claude-agent-sdk cache). */
  claudeSdkExtraSeedDirs?: () => readonly string[];
  /** Subscribe to dependency updates (depsFeature.onChange) to refresh providers & evict workers. */
  onDepsChange?: (fn: () => void) => () => void;
  /** Shared managed-dependency resolver (features/deps). */
  deps?: DepsResolver;
  /** Override concurrency/timeout/token limits in tests. */
  limits?: Partial<AiLimits>;
  /** Clock in ms (tests). */
  now?: () => number;
  /** Optional custom review task executor (tests). */
  runReview?: AiRoutesDeps['runReview'];
  onCacheCleared?: AiRoutesDeps['onCacheCleared'];
}

export function aiFeature(o: AiOptions): FeatureDef {
  return defineFeature({
    id: 'ai',
    operation: 'ai',
    defaultOff: true,
    settings,
    errorCodes: ERROR_CODES,
    setup(ctx) {
      const store = o.store ?? new WorkerAiStore(aiHubDBFile(ctx.settings.path), ctx.logger);
      const limits: AiLimits = {
        ...DEFAULT_AI_LIMITS,
        ...o.limits,
        timeoutMs: { ...DEFAULT_AI_LIMITS.timeoutMs, ...o.limits?.timeoutMs },
        maxOutputTokens: { ...DEFAULT_AI_LIMITS.maxOutputTokens, ...o.limits?.maxOutputTokens },
      };
      if (!o.registry) throw new Error('ai: the AI provider registry is missing');
      if (!o.pricing) throw new Error('ai: the pricing service is missing');
      const registry = o.registry();

      let llama!: LlamaWorkerManager;
      let speech!: SpeechWorkerManager;
      let lastRuntimeDir: string | undefined;

      const resolveAiRuntime = o.resolveAiRuntime ?? (o.deps ? () => o.deps!.resolve('ai-runtime').pin : undefined);
      const aiRuntimeExtraSeedDirs = o.aiRuntimeExtraSeedDirs ?? (o.deps ? () => o.deps!.artifactDirs('ai-runtime') : undefined);
      const resolveModelCatalog = o.resolveModelCatalog ?? (o.deps ? () => o.deps!.resolve('model-catalog').pin.models : undefined);
      const resolveSubscriptionGates = o.resolveSubscriptionGates ?? (o.deps ? () => o.deps!.resolve('subscription-gates').pin : undefined);
      const resolveClaudeSdk = o.resolveClaudeSdk ?? (o.deps ? () => o.deps!.resolve('claude-agent-sdk').pin : undefined);
      const claudeSdkExtraSeedDirs = o.claudeSdkExtraSeedDirs ?? (o.deps ? () => o.deps!.artifactDirs('claude-agent-sdk') : undefined);
      const onDepsChange = o.onDepsChange ?? (o.deps ? (fn: () => void) => o.deps!.onChange(fn) : undefined);

      const runtime =
        o.runtime ??
        new RuntimeManager({
          runtimeDir: o.runtimeDir,
          cacheDir: o.runtimeCacheDir,
          resolveRelease: resolveAiRuntime,
          seedDirs: o.seedDirs,
          extraSeedDirs: aiRuntimeExtraSeedDirs,
          offline: o.offline,
          fetch: o.fetch,
          onBroadcast: (ev) => {
            ctx.broadcast(ev);
            if (ev.state === 'installed' || ev.state === 'not_installed' || ev.state === 'bundled') {
              lastRuntimeDir = resolveRuntimeDir();
              registry.notifyChanged('local');
            }
          },
          onBeforeRemove: async () => {
            await Promise.all([llama.stopWorker(), speech.stopWorker()]);
          },
          logger: ctx.logger,
        });

      const resolveRuntimeDir = () => (runtime.resolvedDir ? runtime.resolvedDir() : o.runtimeDir);
      lastRuntimeDir = resolveRuntimeDir();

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
        resolveCatalog: resolveModelCatalog,
        seedDirs: o.seedDirs,
        offline: o.offline,
        fetch: o.fetch,
        onBroadcast: (ev) => {
          ctx.broadcast(ev);
          if (ev.state === 'installed' || ev.state === 'not_installed') {
            registry.notifyChanged('local');
          }
        },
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
      // engine's models (each model one capability). A run fails with the
      // chosen agent's own failure (an SDK that cannot be set up stays
      // sdk_missing): it never moves to another provider.
      const subscriptions = o.subscriptions;
      const allowOptIn = (): boolean => {
        try {
          return ctx.settings.bool('ai.allowOptInSubscriptions' as never);
        } catch {
          return false;
        }
      };
      subscriptions?.setAllowOptIn?.(allowOptIn);
      if (resolveSubscriptionGates) subscriptions?.setGate?.(resolveSubscriptionGates);
      if (resolveClaudeSdk) subscriptions?.setClaudeSdkPin?.(resolveClaudeSdk, claudeSdkExtraSeedDirs);

      const unsubSettings = ctx.settings.onChange((changes) => {
        if (!changes.some((c) => c.key === 'ai.allowOptInSubscriptions')) return;
        registry.notifyChanged();
        if (!allowOptIn()) {
          void subscriptions?.evictWarm?.('agy').catch(() => {});
        }
      });

      const gateKey = (kind: string): string => {
        const g = resolveSubscriptionGates?.()[kind];
        return `${g?.verified ?? ''}|${g?.minVersion ?? ''}`;
      };
      const lastGates = new Map<string, string>(SUBSCRIPTION_KINDS.map((k) => [k, gateKey(k)]));
      const unsubDeps = onDepsChange?.(() => {
        const nextDir = resolveRuntimeDir();
        if (nextDir !== lastRuntimeDir) {
          lastRuntimeDir = nextDir;
          void Promise.all([llama.stopWorker(), speech.stopWorker()]).catch(() => {});
        }
        runtime.cancelIfStale?.();
        models.cancelIfStale();
        for (const kind of SUBSCRIPTION_KINDS) {
          const nextGate = gateKey(kind);
          const changed = nextGate !== lastGates.get(kind);
          lastGates.set(kind, nextGate);
          if (subscriptions && (changed || !subscriptions.verified(kind))) {
            void subscriptions.evictWarm?.(kind).catch(() => {});
          }
        }
        registry.notifyChanged();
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
          const list = subscriptions.listModels.bind(subscriptions);
          return x.cache.refresh(() => list(e.kind, x.signal));
        },
      });
      registry.extend('local', {
        caps: () => ['text', 'fim', 'speech'],
        status: () =>
          llama.status().available || speech.status().available ? undefined : { available: false, reason: 'engine_unavailable' },
        models: async () => {
          const out: ModelInfo[] = [];
          for (const m of models.catalogEntries()) {
            const cap = role[m.role];
            if (!cap) continue;
            // The speech model counts with the voice detection model it requires.
            const installed = models.ready(m.id);
            out.push({ id: m.id, name: m.title, caps: [cap], installed, ...(m.recommendedFor ? { recommended: m.recommendedFor } : {}) });
          }
          return { models: out };
        },
      });

      registerAiRoutes(ctx, {
        pricing: o.pricing,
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
        const resolvePrices = () => {
          const active = o.pricing.active();
          void Promise.resolve(
            store.resolvePrices(active.enabled ? { providers: active.snapshot.providers, own: active.own } : undefined, now()),
          ).catch(() => {});
        };
        const offPricing = o.pricing.onChanged(resolvePrices);
        resolvePrices();
        const sweep = setInterval(resolvePrices, 86400_000);
        sweep.unref?.();
        await new Promise<void>((resolve) => {
          if (signal.aborted) return resolve();
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        clearInterval(sweep);
        offPricing();
        unsubSettings();
        unsubDeps?.();
        models.close();
        runtime.close?.();
        await Promise.allSettled([o.subscriptions?.close(), llama.close(), speech.close(), store.close?.()]);
      });

      ctx.onForget((machine) => {
        onCacheCleared({ scope: 'machine', machine });
        ctx.broadcast({ type: 'cache_changed', scope: 'machine', machine });
        void Promise.resolve(store.forgetMachine(machine)).catch(() => {});
      });
    },
  });
}
