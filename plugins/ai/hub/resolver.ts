// Provider, subscription, local-model, and speech resolution for the Hub AI
// Assistant. Separates purpose/engine readiness and pricing heuristics from
// HTTP route registration so resolution rules can be unit-tested directly.
// A task resolves its purpose's own choice or its backup (which); what a
// model's call fails with is marked (modelCall), so that only the model's
// own failures move a task to its backup (canFallBack).
import { ProviderFail, type ProviderInfo } from '../../providers/hub/errors.ts';
import { parsePurpose } from '../../providers/shared/purpose.ts';
import type { Registry, Which } from '../../providers/hub/registry.ts';
import { isApiEntry, type Entry } from '../../providers/shared/types.ts';
import { Fail } from '../../../backend/kernel/fail.ts';
import type { ConcurrencyLane } from './limits.ts';
import { modelById, type CatalogModel } from '../../../backend/shared/artifacts/model-catalog.ts';
import type { ModelManager } from '../shared/models/manager.ts';
import type { LlamaWorkerManager } from './native/llama.ts';
import type { SpeechModels, SpeechWorkerManager } from './native/speech.ts';
import type { TaskAvailability } from '../protocol.ts';
import {
  DEFAULT_SUBSCRIPTION_ISOLATION,
  SUBSCRIPTION_KINDS,
  type SubscriptionIsolation,
  type SubscriptionRunner,
  type SubscriptionStatus,
} from '../shared/providers/subscription.ts';
import type { GenerateRequest, GenerateResult } from '../shared/providers/types.ts';
import { taskPurpose, type AiTextTask } from '../shared/settings.ts';

/** What a text task runs on: the entry and model its purpose names. */
export interface TextExec {
  provider: string;
  providerType: Entry['type'];
  isolation?: SubscriptionIsolation;
  model: string;
  /** What it sends leaves this computer. */
  cloud: boolean;
  /** The pricing table's provider (plugins/pricing/shared), '' when unknown. */
  pricing: string;
  invoke: (req: GenerateRequest) => Promise<GenerateResult>;
  lane: ConcurrencyLane;
}

export type TextResolution =
  | { ok: true; exec: TextExec }
  | { ok: false; fail: Fail; provider: string; providerType?: Entry['type']; isolation?: SubscriptionIsolation; model: string };

export type CompleteResolution =
  | { ok: true; entry: Entry; model: string; local?: { spec: CatalogModel; path: string; version: string } }
  | { ok: false; fail: Fail; entry?: Entry; model: string };

export interface AiLanes {
  readonly cloud: ConcurrencyLane;
  readonly subscription: ConcurrencyLane;
  readonly local: ConcurrencyLane;
}

export interface AiResolverDeps {
  registry: Registry;
  subscriptions?: SubscriptionRunner;
  models: ModelManager;
  llama: LlamaWorkerManager;
  speech: SpeechWorkerManager;
}

export interface AiResolver {
  subscriptionStatuses(signal: AbortSignal): Promise<Map<string, SubscriptionStatus>>;
  resolveText(
    task: AiTextTask,
    signal: AbortSignal,
    getSubs?: (sig: AbortSignal) => Promise<Map<string, SubscriptionStatus>>,
    which?: Which,
  ): Promise<TextResolution>;
  taskStatus(
    task: AiTextTask,
    signal: AbortSignal,
    getSubs: (sig: AbortSignal) => Promise<Map<string, SubscriptionStatus>>,
  ): Promise<TaskAvailability>;
  resolveComplete(which?: Which): Promise<CompleteResolution>;
  /** Inline completion's readiness, as taskStatus says a text task's. */
  completeStatus(): Promise<TaskAvailability>;
  /** Whether a task has a backup to run on (its own choice set, the backup another). */
  hasFallback(task: AiTextTask | 'complete'): boolean;
  speechReady(): { ok: true } | { ok: false; code: string };
  resolveSpeechModels(): SpeechModels | undefined;
}

/** The failures of models' calls (modelCall), as opposed to the hub's own
 * (a machine offline, a prompt that cannot be built). */
const modelFailures = new WeakSet<object>();

/** A model's call, whose failure marks itself as the model's. */
export function modelCall<T>(p: Promise<T>): Promise<T> {
  return p.catch((e: unknown) => {
    if (e !== null && typeof e === 'object') modelFailures.add(e);
    throw e;
  });
}

/** What a model's call fails with that its backup would not change: a
 * cancel, and the hub's own limits (too many requests at once, a local
 * model still loading, which answers at once rather than wait). */
const NOT_THE_MODELS = new Set(['cancelled', 'busy', 'warming']);

/** Whether a task's attempt failed in a way its backup may answer: its
 * model's call failed, and the task itself was not cancelled or timed out. */
export function canFallBack(e: unknown, signal: AbortSignal): boolean {
  if (signal.aborted || e === null || typeof e !== 'object' || !modelFailures.has(e)) return false;
  return !(e instanceof Fail && NOT_THE_MODELS.has(e.code));
}

/** The pricing table's provider key (`plugins/pricing/shared`), or '' when unknown. */
export function pricingOf(e: Entry): string {
  if (e.type === 'openai') return 'openai';
  if (e.type === 'anthropic') return 'anthropic';
  if (e.type === 'gemini') return 'gemini';
  if (e.type === 'agent') return `sub_${e.kind}`;
  if (e.type === 'openai-compatible') {
    // A display name, proxy path or lookalike domain cannot establish
    // the vendor that sets this endpoint's prices.
    const host = URL.parse(e.baseUrl)?.hostname;
    switch (host) {
      case 'generativelanguage.googleapis.com':
        return 'gemini';
      case 'api.moonshot.cn':
      case 'api.moonshot.ai':
        return 'kimi';
      case 'api.x.ai':
        return 'grok';
      case 'api.openai.com':
        return 'openai';
      case 'api.anthropic.com':
        return 'anthropic';
    }
  }
  return '';
}

/** The entry and model a purpose's resolution names. */
function infoOf(d: { provider?: string; model?: string }): ProviderInfo {
  return {
    ...(d.provider ? { id: d.provider } : {}),
    ...(d.model ? { model: d.model } : {}),
  };
}

/** A subscription's failure as a provider's, naming its entry and model
 * (its code, message and what the agent said kept). */
const ofEntry =
  (info: ProviderInfo) =>
  (e: unknown): never => {
    if (e instanceof Fail && !(e instanceof ProviderFail)) {
      throw new ProviderFail(e.code, e.status, info, { message: e.message, detail: e.detail });
    }
    throw e;
  };

function failed(
  code: string,
  status: number,
  e: { id?: string; type?: Entry['type'] } | undefined,
  model: string,
  detail?: string,
  isolation?: SubscriptionIsolation,
): TextResolution {
  return {
    ok: false,
    fail: new ProviderFail(code, status, { ...(e?.id ? { id: e.id } : {}), ...(model ? { model } : {}) }, detail ? { detail } : {}),
    provider: e?.id ?? '',
    providerType: e?.type,
    ...(isolation ? { isolation } : {}),
    model,
  };
}

export function createAiResolver(deps: AiResolverDeps, lanes: AiLanes): AiResolver {
  async function subscriptionStatuses(signal: AbortSignal): Promise<Map<string, SubscriptionStatus>> {
    const map = new Map<string, SubscriptionStatus>();
    if (!deps.subscriptions) {
      const win = process.platform === 'win32';
      for (const kind of SUBSCRIPTION_KINDS) {
        map.set(kind, {
          kind,
          supportedPlatform: !win,
          isolation: DEFAULT_SUBSCRIPTION_ISOLATION[kind],
          verified: false,
          available: false,
          reason: win ? 'unsupported_os' : 'isolation_unverified',
        });
      }
      return map;
    }
    const list = await deps.subscriptions.probe(signal);
    for (const s of list) map.set(s.kind, s);
    return map;
  }

  /** The local engine's model file of a role, or why not. */
  function localModel(id: string, role: CatalogModel['role']): { spec: CatalogModel; path: string; version: string } | string {
    if (!deps.llama.status().available) return 'engine_unavailable';
    const spec = typeof deps.models.spec === 'function' ? deps.models.spec(id) : modelById(id);
    if (!spec || spec.role !== role) return 'model_unavailable';
    const file = deps.models.installedFile(spec.id);
    if (!file) return 'model_not_installed';
    return { spec, path: file.path, version: file.version };
  }

  async function resolveText(
    task: AiTextTask,
    signal: AbortSignal,
    getSubs: (sig: AbortSignal) => Promise<Map<string, SubscriptionStatus>> = subscriptionStatuses,
    which: Which = 'own',
  ): Promise<TextResolution> {
    const r = await deps.registry.resolve(taskPurpose(task), which);
    if (!r.ok) {
      const e = r.detail.provider ? deps.registry.get(r.detail.provider) : undefined;
      const isolation =
        e?.type === 'agent' ? (deps.subscriptions?.isolation?.(e.kind) ?? DEFAULT_SUBSCRIPTION_ISOLATION[e.kind]) : undefined;
      return {
        ok: false,
        fail: new ProviderFail(r.code, r.status, infoOf(r.detail)),
        provider: r.detail.provider ?? '',
        providerType: e?.type,
        ...(isolation ? { isolation } : {}),
        model: r.detail.model ?? '',
      };
    }
    const e = r.entry;
    const base = { provider: e.id, providerType: e.type, model: r.model, pricing: pricingOf(e) };
    if (isApiEntry(e)) {
      return { ok: true, exec: { ...base, cloud: true, lane: lanes.cloud, invoke: (req) => modelCall(deps.registry.generate(e.id, req)) } };
    }
    if (e.type === 'agent') {
      const runner = deps.subscriptions;
      const st = (await getSubs(signal)).get(e.kind);
      const isolation = st?.isolation ?? runner?.isolation?.(e.kind) ?? DEFAULT_SUBSCRIPTION_ISOLATION[e.kind];
      if (!runner || !st?.available) {
        const detail =
          st?.detail ??
          (st?.reason === 'version_unsupported' && st.minVersion
            ? `detected=${st.version ?? 'unknown'} required>=${st.minVersion}`
            : undefined);
        return failed(st?.reason ?? 'provider_unavailable', 503, e, r.model, detail, isolation);
      }
      const info: ProviderInfo = { id: e.id, ...(r.model ? { model: r.model } : {}) };
      return {
        ok: true,
        exec: {
          ...base,
          isolation,
          cloud: true,
          lane: lanes.subscription,
          invoke: (req) => modelCall(runner.run({ ...req, kind: e.kind }).catch(ofEntry(info))),
        },
      };
    }
    const m = localModel(r.model, 'text');
    if (typeof m === 'string') return failed(m, m === 'model_unavailable' ? 400 : 503, e, r.model);
    return {
      ok: true,
      exec: {
        ...base,
        cloud: false,
        lane: lanes.local,
        invoke: (req) => modelCall(deps.llama.generateText({ ...req, modelPath: m.path })),
      },
    };
  }

  const hasFallback = (task: AiTextTask | 'complete'): boolean => deps.registry.hasFallback(taskPurpose(task));

  /** A resolution's readiness as /status reports it. */
  function availability(r: TextResolution): TaskAvailability {
    if (r.ok) {
      return {
        ready: true,
        provider: r.exec.provider,
        providerType: r.exec.providerType,
        ...(r.exec.isolation ? { isolation: r.exec.isolation } : {}),
        model: r.exec.model,
        cloud: r.exec.cloud,
      };
    }
    return {
      ready: false,
      provider: r.provider,
      ...(r.providerType ? { providerType: r.providerType } : {}),
      ...(r.isolation ? { isolation: r.isolation } : {}),
      model: r.model,
      reason: r.fail.code,
      cloud: r.providerType !== undefined && r.providerType !== 'local',
    };
  }

  /** What runs a task now: its own choice when it can be used, else its
   * backup when that can, else its own choice and why not. */
  function effective(own: TaskAvailability, backup: TaskAvailability | undefined): TaskAvailability {
    if (own.ready || !backup?.ready) return own;
    return { ...backup, fallbackFrom: { provider: own.provider, model: own.model, reason: own.reason ?? 'provider_unavailable' } };
  }

  /** The readiness of a task as /status reports it. */
  async function taskStatus(
    task: AiTextTask,
    signal: AbortSignal,
    getSubs: (sig: AbortSignal) => Promise<Map<string, SubscriptionStatus>>,
  ): Promise<TaskAvailability> {
    const own = availability(await resolveText(task, signal, getSubs));
    if (own.ready || !hasFallback(task)) return own;
    return effective(own, availability(await resolveText(task, signal, getSubs, 'fallback')));
  }

  function completeAvailability(fim: CompleteResolution): TaskAvailability {
    return fim.ok
      ? {
          ready: true,
          provider: fim.entry.id,
          providerType: fim.entry.type,
          model: fim.local ? `${fim.model}@${fim.local.version}` : fim.model,
          cloud: !fim.local,
        }
      : {
          ready: false,
          provider: fim.entry?.id ?? '',
          ...(fim.entry ? { providerType: fim.entry.type } : {}),
          model: fim.model,
          reason: fim.fail.code,
          cloud: !!fim.entry && fim.entry.type !== 'local',
        };
  }

  async function completeStatus(): Promise<TaskAvailability> {
    const own = completeAvailability(await resolveComplete());
    if (own.ready || !hasFallback('complete')) return own;
    return effective(own, completeAvailability(await resolveComplete('fallback')));
  }

  /** What inline completion uses: an API entry's FIM endpoint or a local model. */
  async function resolveComplete(which: Which = 'own'): Promise<CompleteResolution> {
    const r = await deps.registry.resolve(taskPurpose('complete'), which);
    if (!r.ok) return { ok: false, fail: new ProviderFail(r.code, r.status, infoOf(r.detail)), model: r.detail.model ?? '' };
    if (r.entry.type === 'local') {
      const m = localModel(r.model, 'fim');
      if (typeof m === 'string') {
        return {
          ok: false,
          fail: new ProviderFail(m, m === 'model_unavailable' ? 400 : 503, { id: r.entry.id, model: r.model }),
          entry: r.entry,
          model: r.model,
        };
      }
      return { ok: true, entry: r.entry, model: r.model, local: m };
    }
    if (!isApiEntry(r.entry)) {
      return {
        ok: false,
        fail: new ProviderFail('model_unavailable', 400, { id: r.entry.id, model: r.model }),
        entry: r.entry,
        model: r.model,
      };
    }
    return { ok: true, entry: r.entry, model: r.model };
  }

  function resolveSpeechModels(): SpeechModels | undefined {
    const vad = deps.models.installedFile('silero-vad');
    const asr = deps.models.installedFile('sensevoice-int8', 'main');
    const tokens = deps.models.installedFile('sensevoice-int8', 'tokens');
    if (!vad || !asr || !tokens) return undefined;
    return { vadModel: vad.path, asrModel: asr.path, tokens: tokens.path };
  }

  /** Whether dictation is chosen and its models are there. */
  function speechReady(): { ok: true } | { ok: false; code: string } {
    const v = parsePurpose(deps.registry.purposeValue(taskPurpose('speech')));
    if (!v) return { ok: false, code: 'not_configured' };
    const e = deps.registry.get(v.provider);
    if (!e || e.type !== 'local') return { ok: false, code: 'provider_missing' };
    if (!e.enabled) return { ok: false, code: 'provider_disabled' };
    if (!deps.speech.status().available) return { ok: false, code: 'engine_unavailable' };
    if (!resolveSpeechModels()) return { ok: false, code: 'model_not_installed' };
    return { ok: true };
  }

  return {
    subscriptionStatuses,
    resolveText,
    taskStatus,
    resolveComplete,
    completeStatus,
    hasFallback,
    speechReady,
    resolveSpeechModels,
  };
}
