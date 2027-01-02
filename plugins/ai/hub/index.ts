// The AI assistant (docs/features/43-ai-assistant.md): a built-in plugin whose tasks reach their models through the AI provider registry
// (plugins/providers). It serves two kinds of the registry's
// entries itself: verified coding agents run once for text (the hub's
// subscription runner), and the local engine (its workers and models).
import { Pending } from '../../../backend/plugin-api/async.ts';
import { pricingWrite } from '../../pricing/shared/index.ts';
import { declarations } from './declarations.ts';
import { manifest } from '../manifest.gen.ts';
import { defineHubPlugin } from '../../../backend/plugin-api/plugin.ts';
import type { AiRuntimeRelease } from '../../../backend/plugin-api/ai-runtime.ts';
import { resolver } from '../../deps/hub/contract.ts';
import type { SubscriptionGatePin } from '../../../backend/plugin-api/artifacts.ts';
import { DEFAULT_AI_LIMITS, type AiLimits } from './limits.ts';
import type { CatalogModel } from '../../../backend/plugin-api/models.ts';
import { ModelManager } from '../shared/models/manager.ts';
import { LlamaWorkerManager } from './native/llama.ts';
import { RuntimeManager } from '../shared/native/runtime-manager.ts';
import { SpeechWorkerManager } from './native/speech.ts';
import { active, observePricing } from '../../pricing/hub/contract.ts';
import { registry as registryToken, agentModels, localModels } from '../../providers/hub/contract.ts';
import { createSubscriptionRunner } from './providers/subscription-runner.ts';
import type { Capability, ModelInfo } from '../../providers/shared/types.ts';
import {
  DEFAULT_SUBSCRIPTION_ISOLATION,
  SUBSCRIPTION_KINDS,
  type ClaudeSdkPin,
  type SubscriptionRunner,
} from '../shared/providers/subscription.ts';
import type { FetchLike } from '../shared/providers/types.ts';
import { registerAiRoutes, type AiRoutesDeps, type RuntimeController } from './routes.ts';
import { aiHubDBFile, type AiPersistence } from './store.ts';
import { WorkerAiStore } from './store-worker.ts';
import { ReviewService } from './tasks/review.ts';

export interface AiOptions {
  /** Override fetch for model and runtime downloads in tests. */
  fetch?: FetchLike;
  /** Override persistence (MemoryAiStore in unit tests). */
  store?: AiPersistence;
  /** Override creation of a runner for one activation in tests. */
  createRunner?: () => SubscriptionRunner;
  /** Directory containing Hub-only native AI worker executables. */
  runtimeDir?: string;
  /** Override Hub-managed AI runtime cache directory (tests). */
  runtimeCacheDir?: string;
  /** Override RuntimeManager controller (tests). */
  runtime?: RuntimeController & {
    resolvedDir?: () => string | undefined;
    cancelIfStale?: () => { cancelled: boolean };
    close?: () => void | Promise<void>;
    idle?: () => Promise<void>;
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
  /** Dynamic AI runtime release resolver (resolver.effectiveAiRuntime). */
  resolveAiRuntime?: () => AiRuntimeRelease;
  /** Additional dynamic AI runtime seed dirs (deps ArtifactStore ai-runtime cache). */
  aiRuntimeExtraSeedDirs?: () => readonly string[];
  /** Dynamic model catalog resolver (resolver.effectiveModelCatalog). */
  resolveModelCatalog?: () => readonly CatalogModel[];
  /** Dynamic subscription isolation gate resolver (resolver.effectiveSubscriptionGate). */
  resolveSubscriptionGates?: () => Readonly<Record<string, SubscriptionGatePin>>;
  /** Dynamic Claude Agent SDK pin resolver for Hub subscription runs (resolver.effectiveClaudeSdk). */
  resolveClaudeSdk?: () => ClaudeSdkPin;
  /** Additional dynamic Claude SDK seed dirs (deps ArtifactStore claude-agent-sdk cache). */
  claudeSdkExtraSeedDirs?: () => readonly string[];
  /** Subscribe to dependency updates (resolver.onChange) to refresh providers & evict workers. */
  onDepsChange?: (fn: () => void) => () => void;
  /** Override concurrency/timeout/token limits in tests. */
  limits?: Partial<AiLimits>;
  /** Clock in ms (tests). */
  now?: () => number;
  /** Optional custom review task executor (tests). */
  runReview?: AiRoutesDeps['runReview'];
  onCacheCleared?: AiRoutesDeps['onCacheCleared'];
}

export function aiPlugin(options: AiOptions = {}) {
  return defineHubPlugin(manifest, declarations, (ctx) => {
    const o = { offline: ctx.host.offline, runtimeDir: ctx.host.aiRuntimeDir, seedDirs: ctx.host.seedDirs, ...options };
    const registry = ctx.required(registryToken);
    const deps = ctx.required(resolver);
    const store =
      o.store ??
      new WorkerAiStore(aiHubDBFile(ctx.settings.path), ctx.logger, false, { pool: ctx.host.stateWorkerPool, openWorker: ctx.host.worker });
    const limits: AiLimits = {
      ...DEFAULT_AI_LIMITS,
      ...o.limits,
      timeoutMs: { ...DEFAULT_AI_LIMITS.timeoutMs, ...o.limits?.timeoutMs },
      maxOutputTokens: { ...DEFAULT_AI_LIMITS.maxOutputTokens, ...o.limits?.maxOutputTokens },
    };
    const telemetry = new Pending();
    ctx.dispose(async () => {
      await telemetry.idle();
      await store.close?.();
    });
    let llama!: LlamaWorkerManager;
    let speech!: SpeechWorkerManager;
    let lastRuntimeDir: string | undefined;

    const resolveAiRuntime = o.resolveAiRuntime ?? (() => deps.resolve('ai-runtime').pin);
    const aiRuntimeExtraSeedDirs = o.aiRuntimeExtraSeedDirs ?? (() => deps.artifactDirs('ai-runtime'));
    const resolveModelCatalog = o.resolveModelCatalog ?? (() => deps.resolve('model-catalog').pin.models);
    const resolveSubscriptionGates = o.resolveSubscriptionGates ?? (() => deps.resolve('subscription-gates').pin);
    const resolveClaudeSdk = o.resolveClaudeSdk ?? (() => deps.resolve('claude-agent-sdk').pin);
    const claudeSdkExtraSeedDirs = o.claudeSdkExtraSeedDirs ?? (() => deps.artifactDirs('claude-agent-sdk'));
    const onDepsChange = o.onDepsChange ?? ((fn: () => void) => deps.onChange(fn));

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
          if (ctx.signal.aborted) return;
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

    ctx.dispose(async () => {
      await runtime.close?.();
    });
    const resolveRuntimeDir = () => (runtime.resolvedDir ? runtime.resolvedDir() : o.runtimeDir);
    lastRuntimeDir = resolveRuntimeDir();

    llama = new LlamaWorkerManager({
      runtimeDir: resolveRuntimeDir,
      workerBin: o.llamaBin,
      workerArgs: o.llamaArgs,
      logger: ctx.logger,
    });
    ctx.dispose(() => llama.close());
    speech = new SpeechWorkerManager({
      runtimeDir: resolveRuntimeDir,
      workerBin: o.speechBin,
      workerArgs: o.speechArgs,
      maxConcurrent: limits.maxSpeechConcurrent,
      logger: ctx.logger,
    });
    ctx.dispose(() => speech.close());
    const models = new ModelManager({
      modelsDir: o.modelsDir,
      catalog: o.modelCatalog,
      resolveCatalog: o.modelCatalog && !o.resolveModelCatalog ? undefined : resolveModelCatalog,
      seedDirs: o.seedDirs,
      offline: o.offline,
      fetch: o.fetch,
      onBroadcast: (ev) => {
        if (ctx.signal.aborted) return;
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

    ctx.dispose(() => models.close());
    const now = o.now ?? Date.now;
    const review = new ReviewService(store, { now, maxOutputTokens: limits.maxOutputTokens.review });
    const onCacheCleared: NonNullable<AiRoutesDeps['onCacheCleared']> = (req) => {
      review.onCacheCleared(req as Parameters<ReviewService['onCacheCleared']>[0]);
      o.onCacheCleared?.(req);
    };

    // What the registry's agent and local entries can do through the
    // assistant: one-shot text from agents allowed by the 3-tier isolation
    // model (strict, ephemeral_home, or opted-in opt_in), and the local
    // engine's models (each model one capability). A run fails with the
    // chosen agent's own failure (an SDK that cannot be set up stays
    // sdk_missing): it never moves to another provider.
    let subscriptions: SubscriptionRunner | undefined;
    ctx.dispose(async () => {
      await subscriptions?.close();
    });
    const allowOptIn = (): boolean => {
      try {
        return ctx.settings.bool('ai.allowOptInSubscriptions' as never);
      } catch {
        return false;
      }
    };
    ctx.settings.onChange(async (changes) => {
      if (!changes.some((c) => c.key === 'ai.allowOptInSubscriptions')) return;
      registry.notifyChanged();
      if (!allowOptIn()) {
        await subscriptions?.evictWarm?.('agy').catch(() => {});
      }
    });

    const gateKey = (kind: string): string => {
      const g = resolveSubscriptionGates?.()[kind];
      return `${g?.verified ?? ''}|${g?.minVersion ?? ''}`;
    };
    const lastGates = new Map<string, string>(SUBSCRIPTION_KINDS.map((k) => [k, gateKey(k)]));
    const depsChanged = async () => {
      const pending: Promise<unknown>[] = [];
      const nextDir = resolveRuntimeDir();
      if (nextDir !== lastRuntimeDir) {
        lastRuntimeDir = nextDir;
        pending.push(llama.stopWorker(), speech.stopWorker());
      }
      runtime.cancelIfStale?.();
      models.cancelIfStale();
      for (const kind of SUBSCRIPTION_KINDS) {
        const nextGate = gateKey(kind);
        const changed = nextGate !== lastGates.get(kind);
        lastGates.set(kind, nextGate);
        if (subscriptions && (changed || !subscriptions.verified(kind))) {
          if (subscriptions.evictWarm) pending.push(subscriptions.evictWarm(kind));
        }
      }
      registry.notifyChanged();
      await Promise.allSettled(pending);
    };

    const role: Record<string, Capability | undefined> = { fim: 'fim', text: 'text', asr: 'speech' };
    ctx.contribute(agentModels, {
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
    ctx.contribute(localModels, {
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

    const resolvePrices = async () => {
      const snapshot = pricing.active();
      await pricingWrite(snapshot.enabled ? snapshot.signal : undefined, (guard) =>
        store.resolvePrices(snapshot.enabled ? { providers: snapshot.snapshot.providers, own: snapshot.own } : undefined, now(), guard),
      );
    };
    const pricing = observePricing(ctx, ctx.optional(active), o.offline, resolvePrices);
    registerAiRoutes(ctx, {
      telemetry,
      pricing,
      store,
      registry,
      get subscriptions() {
        return subscriptions;
      },
      models,
      runtime,
      llama,
      speech,
      limits,
      now,
      hubSignal: () => ctx.signal,
      runReview: o.runReview ?? ((req, exec) => review.run(req, exec)),
      onCacheCleared,
    });

    ctx.start(async (signal) => {
      const host = ctx.host.oneShot;
      subscriptions = o.createRunner
        ? o.createRunner()
        : host
          ? createSubscriptionRunner({ scratchRoot: host.scratchRoot, runtime: await host.create() })
          : undefined;
      if (signal.aborted) {
        await subscriptions?.close();
        subscriptions = undefined;
        return;
      }
      subscriptions?.setAllowOptIn?.(allowOptIn);
      if (resolveSubscriptionGates) subscriptions?.setGate?.(resolveSubscriptionGates);
      if (resolveClaudeSdk) subscriptions?.setClaudeSdkPin?.(resolveClaudeSdk, claudeSdkExtraSeedDirs);

      const unsubDeps = onDepsChange(() => {
        if (!signal.aborted) void ctx.run(depsChanged).catch((e) => ctx.logger(e.message));
      });
      registry.notifyChanged();
      const sweep = setInterval(() => {
        if (!signal.aborted) void ctx.run(resolvePrices).catch((e) => ctx.logger(e.message));
      }, 86400_000);
      sweep.unref?.();
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      clearInterval(sweep);
      unsubDeps();
      // Cancel active downloads, including one superseded by a pin change.
      // Shared workers and stores stay available until leases drain.
      models.cancelAll();
      runtime.cancelInstall();
      await Promise.all([models.idle(), runtime.idle?.()]);
    });

    ctx.machines.onForget(async (machine) => {
      onCacheCleared({ scope: 'machine', machine });
      ctx.broadcast({ type: 'cache_changed', scope: 'machine', machine });
      await store.clearCache({ scope: 'machine', machine });
    });
  });
}
