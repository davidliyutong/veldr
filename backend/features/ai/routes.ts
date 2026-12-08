// Hub AI Assistant HTTP routes (/api/p/ai/*). Which provider and model a
// task uses is its purpose in the AI provider registry (purpose.ai.<task>,
// backend/features/providers): API entries are called through the
// registry, agents through the hub's subscription runner, the local engine
// through its workers.
//   GET    /api/p/ai/status              — task readiness, engines & cache summary
//   POST   /api/p/ai/run                 — commit, review, explain, translate, polish, complete
//   POST   /api/p/ai/complete/warm       — loads the local completion model ahead of the first request
//   POST   /api/p/ai/events              — completions shown/accepted, dictation inserted/undone (counts only)
//   GET    /api/p/ai/stats               — inline completion and dictation statistics
//   GET    /api/p/ai/usage               — long-term aggregated usage statistics
//   GET    /api/p/ai/cache               — review cache breakdown by machine/repo (?machine=&repo=[&path=…]: per file)
//   DELETE /api/p/ai/cache               — granular cache clear (all|machine|repo|file|hunk)
//   GET    /api/p/ai/models              — local model catalog and install state
//   POST   /api/p/ai/models/:id/install  — start SHA-256 verified download
//   DELETE /api/p/ai/models/:id/install  — cancel active download
//   DELETE /api/p/ai/models/:id          — unload and remove installed model
//   POST   /api/p/ai/runtime/install     — start SHA-256 verified AI runtime download
//   DELETE /api/p/ai/runtime/install     — cancel active AI runtime download
//   DELETE /api/p/ai/runtime             — stop workers and remove Hub-installed AI runtime
//   GET    /api/p/ai/speech/ws           — realtime 16 kHz PCM speech dictation WebSocket
//
// Security invariants:
//   - All routes inherit the Host/Origin and plugin_disabled guards; a
//     viewer reaches none of them (the ai category needs operate,
//     kernel/access/types.ts VIEW_OPERATIONS).
//   - Audit and runtime logs record ONLY metadata (task, provider, model,
//     duration, cached count and outcome/error code) — never prompts, source
//     code, responses or API keys.
import { randomUUID } from 'node:crypto';
import { estimateAiCostMicros } from '#shared/pricing/index.ts';
import { ProviderFail, type ProviderInfo } from '#features/providers/errors.ts';
import { parsePurpose } from '#features/providers/purpose.ts';
import type { Registry } from '#features/providers/registry.ts';
import { isApiEntry, type Entry } from '#features/providers/types.ts';
import { Fail, failOf, forbidden, offline, unknownMachine } from '#kernel/fail.ts';
import type { Who } from '#kernel/audit.ts';
import type { FeatureContext } from '#kernel/feature.ts';
import { jsonBody } from '#kernel/http/app.ts';
import { ConcurrencyLane, failForAbort, linkTaskSignal, type AiLimits } from './limits.ts';
import {
  MAX_RUN_BODY_BYTES,
  cacheFilesQuerySchema,
  checkRunPayloadBounds,
  clearCacheSchema,
  eventsSchema,
  habitSchema,
  runRequestSchema,
  usageRangeSchema,
  type AiTaskKind,
  type ReviewRunRequest,
  type ReviewRunResponse,
  type StatusResponse,
  type TaskAvailability,
  type TextRunResponse,
} from './protocol.ts';
import {
  buildCommitPrompt,
  buildExplainPrompt,
  buildPolishPrompt,
  buildTranslatePrompt,
  generatePromptNonce,
  sanitizeTranslateOutput,
  stripThinkingBlocks,
} from './prompts.ts';
import { modelById, type CatalogModel } from './models/catalog.ts';
import type { ModelManager } from './models/manager.ts';
import type { LlamaWorkerManager } from './native/llama.ts';
import type { RuntimeInstallStatus } from './native/runtime-manager.ts';
import type { SpeechModels, SpeechWorkerManager } from './native/speech.ts';
import {
  DEFAULT_SUBSCRIPTION_ISOLATION,
  SUBSCRIPTION_KINDS,
  type SubscriptionIsolation,
  type SubscriptionRunner,
  type SubscriptionStatus,
} from './providers/subscription.ts';
import type { GenerateRequest, GenerateResult } from './providers/types.ts';
import { AI_TEXT_TASKS, commitSettings, taskPurpose, type AiTextTask } from './settings.ts';
import { completeStats, CompletionLog, latencyBucket, speechStats } from './stats.ts';
import { HABITS_PER_USER, HABITS_TTL_DAYS, utcDay, type AiPersistence } from './store.ts';
import { collectRecentSubjects, collectStagedDiff } from './tasks/commit.ts';

/** Whose dictation habits a request reads and adds to: the user of the
 * paired device it came from (its hublink session), "" for the desktop
 * app's own windows, which name none. */
const habitsUser = (who: Who | undefined): string => who?.user ?? '';

/** Per-user + per-editor FIM lane key so one user can never cancel another
 * user's in-flight completion by guessing sessionId. */
export function fimSessionKey(who: Who | undefined, client: string, sessionId?: string): string {
  const principal = who?.user ? `u:${encodeURIComponent(who.user)}` : `c:${client}:${encodeURIComponent(who?.remote ?? '')}`;
  return `${principal}:${sessionId || 'default'}`;
}

export interface RuntimeController {
  status(): RuntimeInstallStatus;
  startInstall(): RuntimeInstallStatus;
  cancelInstall(): { cancelled: boolean };
  remove(): Promise<{ removed: boolean }>;
}

export interface AiRoutesDeps {
  store: AiPersistence;
  registry: Registry;
  subscriptions?: SubscriptionRunner;
  models: ModelManager;
  runtime: RuntimeController;
  llama: LlamaWorkerManager;
  speech: SpeechWorkerManager;
  limits: AiLimits;
  now: () => number;
  hubSignal: () => AbortSignal | undefined;
  /** Review task executor. */
  runReview?: (req: ReviewRunRequest, o: ReviewExecContext) => Promise<ReviewRunResponse>;
  /** Epoch fence notified on every cache clear. */
  onCacheCleared?: (req: { scope: string; machine?: string; repo?: string; path?: string; hunkDigest?: string }) => void;
}

export interface ReviewExecContext {
  /** The registry entry's id. */
  provider: string;
  model: string;
  signal: AbortSignal;
  generate: (req: GenerateRequest) => Promise<GenerateResult>;
}

/** What a text task runs on: the entry and model its purpose names. */
interface Exec {
  provider: string;
  providerType: Entry['type'];
  isolation?: SubscriptionIsolation;
  model: string;
  /** What it sends leaves this computer. */
  cloud: boolean;
  /** The pricing table's provider (shared/pricing), '' when unknown. */
  pricing: string;
  invoke: (req: GenerateRequest) => Promise<GenerateResult>;
  lane: ConcurrencyLane;
}

type Resolved =
  | { ok: true; exec: Exec }
  | { ok: false; fail: Fail; provider: string; providerType?: Entry['type']; isolation?: SubscriptionIsolation; model: string };

/** The stop strings of a completion: the end of the model's own text,
 * three newlines, and the line's end unless it may go on. */
const FIM_STOPS = ['<|endoftext|>', '<|file_sep|>', '<|fim_pad|>', '<|repo_name|>', '\n\n\n'];

function pricingOf(e: Entry): string {
  if (e.type === 'openai') return 'openai';
  if (e.type === 'anthropic') return 'anthropic';
  if (e.type === 'gemini') return 'gemini';
  if (e.type === 'agent') return `sub_${e.kind}`;
  if (e.type === 'openai-compatible') {
    const where = `${e.baseUrl} ${e.name}`.toLowerCase();
    if (where.includes('generativelanguage.googleapis.com') || where.includes('gemini')) return 'gemini';
    if (where.includes('moonshot') || where.includes('kimi')) return 'kimi';
    if (where.includes('x.ai') || where.includes('grok')) return 'grok';
    if (where.includes('api.openai.com')) return 'openai';
    if (where.includes('api.anthropic.com')) return 'anthropic';
  }
  return '';
}

export function registerAiRoutes(ctx: FeatureContext, deps: AiRoutesDeps): void {
  const cloudLane = new ConcurrencyLane(deps.limits.maxCloudConcurrent);
  const subLane = new ConcurrencyLane(deps.limits.maxSubscriptionConcurrent);
  // The local engine queues its requests itself; its lane only bounds them.
  const localLane = new ConcurrencyLane(deps.limits.maxCloudConcurrent);
  const completions = new CompletionLog();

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

  /** The entry and model a purpose's resolution names. */
  const infoOf = (d: { provider?: string; model?: string }): ProviderInfo => ({
    ...(d.provider ? { id: d.provider } : {}),
    ...(d.model ? { model: d.model } : {}),
  });

  /** A subscription's failure as a provider's, naming its entry and model
   * (its code, message and what the agent said kept). */
  const ofEntry =
    (info: ProviderInfo) =>
    (e: unknown): never => {
      if (e instanceof Fail && !(e instanceof ProviderFail))
        throw new ProviderFail(e.code, e.status, info, { message: e.message, detail: e.detail });
      throw e;
    };

  const failed = (
    code: string,
    status: number,
    e: { id?: string; type?: Entry['type'] } | undefined,
    model: string,
    detail?: string,
    isolation?: SubscriptionIsolation,
  ): Resolved => ({
    ok: false,
    fail: new ProviderFail(code, status, { ...(e?.id ? { id: e.id } : {}), ...(model ? { model } : {}) }, detail ? { detail } : {}),
    provider: e?.id ?? '',
    providerType: e?.type,
    ...(isolation ? { isolation } : {}),
    model,
  });

  /** The local engine's model file of a role, or why not. */
  function localModel(id: string, role: CatalogModel['role']): { spec: CatalogModel; path: string; version: string } | string {
    if (!deps.llama.status().available) return 'engine_unavailable';
    const spec = modelById(id);
    if (!spec || spec.role !== role) return 'model_unavailable';
    const file = deps.models.installedFile(spec.id);
    if (!file) return 'model_not_installed';
    return { spec, path: file.path, version: file.version };
  }

  async function resolveText(
    task: AiTextTask,
    signal: AbortSignal,
    getSubs: (sig: AbortSignal) => Promise<Map<string, SubscriptionStatus>> = subscriptionStatuses,
  ): Promise<Resolved> {
    const r = await deps.registry.resolve(taskPurpose(task));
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
      return { ok: true, exec: { ...base, cloud: true, lane: cloudLane, invoke: (req) => deps.registry.generate(e.id, req) } };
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
          lane: subLane,
          invoke: (req) => runner.run({ ...req, kind: e.kind }).catch(ofEntry(info)),
        },
      };
    }
    const m = localModel(r.model, 'text');
    if (typeof m === 'string') return failed(m, m === 'model_unavailable' ? 400 : 503, e, r.model);
    return {
      ok: true,
      exec: { ...base, cloud: false, lane: localLane, invoke: (req) => deps.llama.generateText({ ...req, modelPath: m.path }) },
    };
  }

  /** The readiness of a task as /status reports it. */
  async function taskStatus(
    task: AiTextTask,
    signal: AbortSignal,
    getSubs: (sig: AbortSignal) => Promise<Map<string, SubscriptionStatus>>,
  ): Promise<TaskAvailability> {
    const r = await resolveText(task, signal, getSubs);
    if (r.ok)
      return {
        ready: true,
        provider: r.exec.provider,
        providerType: r.exec.providerType,
        ...(r.exec.isolation ? { isolation: r.exec.isolation } : {}),
        model: r.exec.model,
        cloud: r.exec.cloud,
      };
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

  /** What inline completion uses: an API entry's FIM endpoint or a local model. */
  async function resolveComplete(): Promise<
    | { ok: true; entry: Entry; model: string; local?: { spec: CatalogModel; path: string; version: string } }
    | { ok: false; fail: Fail; entry?: Entry; model: string }
  > {
    const r = await deps.registry.resolve(taskPurpose('complete'));
    if (!r.ok) return { ok: false, fail: new ProviderFail(r.code, r.status, infoOf(r.detail)), model: r.detail.model ?? '' };
    if (r.entry.type === 'local') {
      const m = localModel(r.model, 'fim');
      if (typeof m === 'string')
        return {
          ok: false,
          fail: new ProviderFail(m, m === 'model_unavailable' ? 400 : 503, { id: r.entry.id, model: r.model }),
          entry: r.entry,
          model: r.model,
        };
      return { ok: true, entry: r.entry, model: r.model, local: m };
    }
    if (!isApiEntry(r.entry))
      return {
        ok: false,
        fail: new ProviderFail('model_unavailable', 400, { id: r.entry.id, model: r.model }),
        entry: r.entry,
        model: r.model,
      };
    return { ok: true, entry: r.entry, model: r.model };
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

  function resolveSpeechModels(): SpeechModels | undefined {
    const vad = deps.models.installedFile('silero-vad');
    const asr = deps.models.installedFile('sensevoice-int8', 'main');
    const tokens = deps.models.installedFile('sensevoice-int8', 'tokens');
    if (!vad || !asr || !tokens) return undefined;
    return { vadModel: vad.path, asrModel: asr.path, tokens: tokens.path };
  }

  ctx.api.get('/status', async (c) => {
    const ts = linkTaskSignal(c.req.raw.signal, deps.hubSignal(), 10_000);
    try {
      const cache = await deps.store.cacheSummary(deps.now());
      const tasks = {} as Record<AiTaskKind, TaskAvailability>;
      // Deduplicate subscription probe() within a single /status request even
      // when multiple tasks use agent providers.
      let subPromise: Promise<Map<string, SubscriptionStatus>> | undefined;
      const getSubs = (sig: AbortSignal) => (subPromise ??= subscriptionStatuses(sig));
      for (const task of AI_TEXT_TASKS) {
        const st = await taskStatus(task, ts.signal, getSubs);
        tasks[task] = task === 'review' && !deps.runReview ? { ...st, ready: false, reason: 'not_implemented' } : st;
      }
      const fim = await resolveComplete();
      tasks.complete = fim.ok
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
      const sp = speechReady();
      tasks.speech = {
        ready: sp.ok,
        provider: 'local',
        providerType: 'local',
        model: 'sensevoice-int8',
        ...(sp.ok ? {} : { reason: sp.code }),
        cloud: false,
      };

      const body: StatusResponse = {
        tasks,
        engines: {
          llama: deps.llama.status(),
          speech: deps.speech.status(),
        },
        runtime: deps.runtime.status(),
        models: deps.models.list(),
        cache: {
          entries: cache.totalEntries,
          bytes: cache.totalBytes,
          maxBytes: cache.maxBytes,
          ttlDays: cache.ttlDays,
        },
      };
      c.header('Cache-Control', 'no-store');
      return c.json(body);
    } catch (e) {
      if (ts.signal.aborted) throw failForAbort(ts);
      throw failOf(e);
    } finally {
      ts.dispose();
    }
  });

  // An editor gained focus: load the local completion model now, so that
  // the first completion does not wait for it.
  ctx.api.post('/complete/warm', ctx.writable, async (c) => {
    const fim = await resolveComplete();
    c.header('Cache-Control', 'no-store');
    if (!fim.ok) return c.json({ state: 'unavailable', reason: fim.fail.code });
    if (!fim.local) return c.json({ state: 'ready' });
    if (deps.llama.isFimLoaded(fim.local.path)) return c.json({ state: 'ready' });
    const signal = deps.hubSignal() ?? AbortSignal.timeout(120_000);
    void deps.llama.warmFim(fim.local.path, signal).catch((e) => ctx.logger(`ai: loading the completion model: ${(e as Error).message}`));
    return c.json({ state: 'loading' }, 202);
  });

  // What the client saw of answers: counts only (never text).
  ctx.api.post('/events', ctx.writable, jsonBody(eventsSchema, { limit: 16 << 10 }), async (c) => {
    const day = utcDay(deps.now());
    const deltas = new Map<string, { kind: 'complete' | 'speech'; provider: string; model: string; counters: Record<string, number> }>();
    const add = (kind: 'complete' | 'speech', provider: string, model: string, name: string, n = 1) => {
      const k = `${kind}\0${provider}\0${model}`;
      const d = deltas.get(k) ?? { kind, provider, model, counters: {} };
      d.counters[name] = (d.counters[name] ?? 0) + n;
      deltas.set(k, d);
    };
    for (const ev of c.req.valid('json').events) {
      if (ev.type.startsWith('complete.')) {
        const known = ev.id ? completions.take(ev.id, ev.type, deps.now()) : undefined;
        if (!known) continue;
        const name = ev.type.slice('complete.'.length);
        add('complete', known.provider, known.model, name);
        if (ev.type === 'complete.accepted' || ev.type === 'complete.partial')
          add('complete', known.provider, known.model, 'accepted_chars', ev.chars ?? 0);
      } else {
        const name = ev.type === 'dictation.insert' ? 'inserts' : ev.type === 'dictation.undo' ? 'undos' : 'polished';
        add('speech', 'local', 'sensevoice-int8', name);
        if (ev.surface) add('speech', 'local', 'sensevoice-int8', `${name}_${ev.surface}`);
        if (ev.type === 'dictation.insert') add('speech', 'local', 'sensevoice-int8', 'inserted_chars', ev.chars ?? 0);
      }
    }
    await Promise.all([...deltas.values()].map((d) => Promise.resolve(deps.store.addCounters({ day, ...d })).catch(() => {})));
    return c.json({ ok: true });
  });

  // The user's last dictations (what was heard, what they kept), which
  // polishing learns their habits from: one list per user of a paired
  // device, one for the desktop app's own windows.
  ctx.api.get('/dictation/habits', async (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json({
      habits: await deps.store.listHabits(habitsUser(c.var.who), deps.now()),
      limit: HABITS_PER_USER,
      days: HABITS_TTL_DAYS,
    });
  });

  ctx.api.post('/dictation/habits', ctx.writable, jsonBody(habitSchema, { limit: 32 << 10 }), async (c) => {
    await deps.store.addHabit(habitsUser(c.var.who), c.req.valid('json'), deps.now());
    ctx.broadcast({ type: 'habits_changed' });
    return c.json({ ok: true });
  });

  ctx.api.delete('/dictation/habits', ctx.mutating('habits_clear'), async (c) => {
    const removed = await deps.store.clearHabits(habitsUser(c.var.who));
    c.var.audit.removed = removed;
    ctx.broadcast({ type: 'habits_changed' });
    c.header('Cache-Control', 'no-store');
    return c.json({ removed });
  });

  // One of them, by the id the list gave; another user's is not there.
  ctx.api.delete('/dictation/habits/:id', ctx.mutating('habits_delete'), async (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isSafeInteger(id) || id < 1) throw new Fail('bad_request', 400, 'id: a dictation habit');
    const removed = await deps.store.deleteHabit(habitsUser(c.var.who), id);
    c.var.audit.removed = removed ? 1 : 0;
    if (removed) ctx.broadcast({ type: 'habits_changed' });
    c.header('Cache-Control', 'no-store');
    return c.json({ removed });
  });

  ctx.api.get('/stats', async (c) => {
    const parsed = usageRangeSchema.safeParse(c.req.query('range') ?? '30d');
    if (!parsed.success) throw new Fail('bad_request', 400, 'range must be one of 7d, 30d, 90d, 365d, all');
    const rows = await deps.store.queryCounters(parsed.data, deps.now());
    c.header('Cache-Control', 'no-store');
    return c.json({ range: parsed.data, complete: completeStats(rows), speech: speechStats(rows) });
  });

  ctx.api.post('/run', jsonBody(runRequestSchema, { limit: MAX_RUN_BODY_BYTES }), async (c) => {
    const body = c.req.valid('json');
    // A viewer reaches no AI route (the ai category needs operate,
    // kernel/access/types.ts VIEW_OPERATIONS). A commit message reads the
    // machine's staged diff and history: only for whoever may read its
    // repositories there, whatever the AI plugin's grant.
    checkRunPayloadBounds(body);
    if (body.task === 'commit' && !ctx.caller(c).machineLevel(body.machine, 'git', 'git')) throw forbidden();

    // Pure cache-hydration lookups for review never invoke a provider, never
    // occupy a concurrency slot, never emit ai.run audit rows, and never inflate
    // ai_usage_daily request counts.
    if (body.task === 'review' && body.cacheOnly) {
      const chosen = parsePurpose(deps.registry.purposeValue(taskPurpose('review')));
      if (!chosen) throw new ProviderFail('not_configured', 400, {}, { message: 'no model chosen for review' });
      if (!deps.runReview) throw new Fail('provider_unavailable', 503, 'Git review is not enabled in this build');
      const { provider, model } = chosen;
      const ts = linkTaskSignal(c.req.raw.signal, deps.hubSignal(), deps.limits.timeoutMs.review);
      try {
        const res = await deps.runReview(body, {
          provider,
          model,
          signal: ts.signal,
          generate: async () => {
            throw new Fail('internal', 500, 'cacheOnly review cannot invoke provider');
          },
        });
        c.header('Cache-Control', 'no-store');
        return c.json(res);
      } catch (e) {
        if (ts.signal.aborted) throw failForAbort(ts);
        throw failOf(e);
      } finally {
        ts.dispose();
      }
    }

    const started = deps.now();
    const timeoutMs = deps.limits.timeoutMs[body.task];
    const ts = linkTaskSignal(c.req.raw.signal, deps.hubSignal(), timeoutMs);
    let auditProvider = 'none';
    let auditModel = '';
    let outcome: 'ok' | 'error' | 'cancel' = 'error';
    let errorCode: string | undefined;
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheHits = 0;
    let pricing = '';

    try {
      if (body.task === 'complete') {
        const fim = await resolveComplete();
        auditProvider = fim.entry?.id ?? '';
        auditModel = fim.model;
        if (!fim.ok) throw fim.fail;
        const maxTokens = Math.min(body.maxTokens ?? ctx.settings.number('ai.complete.maxTokens' as never), 256);
        const single = body.multiline === false;
        let text: string;
        let modelVersion: string | undefined;
        if (fim.local) {
          // A model not loaded yet: start loading it and answer at once, so
          // that the request's few seconds are not spent on the load.
          if (!deps.llama.isFimLoaded(fim.local.path)) {
            if (!deps.llama.isFimLoading(fim.local.path)) {
              void deps.llama
                .warmFim(fim.local.path, deps.hubSignal() ?? AbortSignal.timeout(120_000))
                .catch((e) => ctx.logger(`ai: loading the completion model: ${(e as Error).message}`));
            }
            throw new ProviderFail('warming', 503, { id: fim.entry.id, model: fim.model }, { message: 'loading the completion model' });
          }
          auditModel = `${fim.model}@${fim.local.version}`;
          const out = await deps.llama.completeFim({
            prefix: body.prefix,
            suffix: body.suffix,
            modelPath: fim.local.path,
            modelVersion: auditModel,
            fimTokens: fim.local.spec.fimTokens ?? { prefix: '<|fim_prefix|>', suffix: '<|fim_suffix|>', middle: '<|fim_middle|>' },
            maxTokens,
            stop: single ? [...FIM_STOPS, '\n'] : FIM_STOPS,
            sessionKey: fimSessionKey(c.var.who, c.var.client, body.sessionId),
            signal: ts.signal,
          });
          text = out.text;
          modelVersion = out.modelVersion;
          inputTokens = out.inputTokens ?? 0;
          outputTokens = out.outputTokens ?? 0;
        } else {
          const release = cloudLane.acquire();
          try {
            const out = await deps.registry.fim(fim.entry.id, {
              model: fim.model,
              prefix: body.prefix,
              suffix: body.suffix,
              maxTokens,
              stop: single ? ['\n'] : ['\n\n\n'],
              signal: ts.signal,
            });
            text = out.text;
            inputTokens = out.inputTokens ?? 0;
            outputTokens = out.outputTokens ?? 0;
          } finally {
            release();
          }
        }
        outcome = 'ok';
        const durationMs = Math.max(0, deps.now() - started);
        const completionId = randomUUID();
        completions.add(completionId, { provider: auditProvider, model: fim.model }, deps.now());
        void Promise.resolve(
          deps.store.addCounters({
            day: utcDay(deps.now()),
            kind: 'complete',
            provider: auditProvider,
            model: fim.model,
            counters: {
              ok: 1,
              ...(text.trim() ? {} : { empty: 1 }),
              output_chars: text.length,
              prompt_bytes: Buffer.byteLength(body.prefix) + Buffer.byteLength(body.suffix),
              input_tokens: inputTokens,
              output_tokens: outputTokens,
              duration_ms: durationMs,
              [`lat_${latencyBucket(durationMs)}`]: 1,
            },
          }),
        ).catch(() => {});
        const resp: TextRunResponse = {
          task: 'complete',
          provider: auditProvider,
          model: auditModel,
          ...(modelVersion ? { modelVersion } : {}),
          text,
          completionId,
          ...(inputTokens > 0 || outputTokens > 0 ? { usage: { inputTokens, outputTokens } } : {}),
          durationMs,
        };
        c.header('Cache-Control', 'no-store');
        return c.json(resp);
      }

      const resolved = await resolveText(body.task, ts.signal);
      auditProvider = resolved.ok ? resolved.exec.provider : resolved.provider;
      auditModel = resolved.ok ? resolved.exec.model : resolved.model;
      if (!resolved.ok) throw resolved.fail;
      const exec = resolved.exec;
      const provider = exec.provider;
      pricing = exec.pricing;

      if (body.task === 'review') {
        if (!deps.runReview) throw new Fail('provider_unavailable', 503, 'Git review is not enabled in this build');
        const release = exec.lane.acquire();
        try {
          const invoke = exec.invoke;
          const res = await deps.runReview(body, {
            provider,
            model: exec.model,
            signal: ts.signal,
            generate: async (gReq) => {
              const g = await invoke(gReq);
              inputTokens += g.inputTokens ?? 0;
              outputTokens += g.outputTokens ?? 0;
              auditModel = g.model || auditModel;
              return g;
            },
          });
          cacheHits = res.items.filter((i) => i.status === 'cached').length;
          if (!body.cacheOnly && res.items.some((i) => i.status === 'ok' && i.summary)) {
            ctx.broadcast({ type: 'cache_changed', scope: 'file' });
          }
          if (res.items.length > 0 && res.items.every((i) => i.status === 'error')) {
            outcome = 'error';
            errorCode = res.items[0]?.reason ?? 'provider_error';
          } else {
            outcome = 'ok';
          }
          c.header('Cache-Control', 'no-store');
          return c.json(res);
        } finally {
          release();
        }
      }

      const release = exec.lane.acquire();
      try {
        let system: string;
        let user: string;
        let truncated: boolean | undefined;
        let stagedFiles: number | undefined;
        let translateNonce: string | undefined;

        if (body.task === 'commit') {
          const m = ctx.machines.get(body.machine);
          if (!m) throw unknownMachine();
          if (m.state().status !== 'ready') throw offline();
          // The settings (ai.commit.*): the format, the user's
          // instructions, the language (else the interface's), the recent
          // commits shown and how much of the staged diff is sent.
          const cs = commitSettings(ctx.settings);
          const [staged, history] = await Promise.all([
            collectStagedDiff(ctx, m, body.repo, ts.signal, { maxDiffBytes: cs.maxDiffBytes }),
            collectRecentSubjects(ctx, m, body.repo, cs.historyCommits, ts.signal),
          ]);
          const prompt = buildCommitPrompt({
            branch: staged.branch,
            diff: staged.diff,
            statSummary: staged.statSummary,
            truncated: staged.truncated,
            language: cs.language || body.language,
            format: cs.format,
            instructions: cs.instructions,
            history,
          });
          system = prompt.system;
          user = prompt.user;
          truncated = staged.truncated || undefined;
          stagedFiles = staged.stagedFiles;
        } else if (body.task === 'explain') {
          const prompt = buildExplainPrompt(body);
          system = prompt.system;
          user = prompt.user;
        } else if (body.task === 'translate') {
          translateNonce = generatePromptNonce();
          const prompt = buildTranslatePrompt(body, translateNonce);
          system = prompt.system;
          user = prompt.user;
        } else {
          const prompt = buildPolishPrompt(body, await deps.store.listHabits(habitsUser(c.var.who), deps.now()));
          system = prompt.system;
          user = prompt.user;
        }

        const gen = await exec.invoke({
          task: body.task,
          model: exec.model,
          system,
          user,
          maxOutputTokens: deps.limits.maxOutputTokens[body.task],
          signal: ts.signal,
        });

        const text =
          body.task === 'translate'
            ? sanitizeTranslateOutput(gen.text, translateNonce)
            : body.task === 'polish'
              ? stripThinkingBlocks(gen.text)
              : gen.text;

        inputTokens = gen.inputTokens ?? 0;
        outputTokens = gen.outputTokens ?? 0;
        auditModel = gen.model || exec.model;
        outcome = 'ok';

        const resp: TextRunResponse = {
          task: body.task,
          provider,
          model: auditModel,
          text,
          ...(truncated ? { truncated } : {}),
          ...(stagedFiles !== undefined ? { stagedFiles } : {}),
          ...(inputTokens > 0 || outputTokens > 0 ? { usage: { inputTokens, outputTokens } } : {}),
          durationMs: Math.max(0, deps.now() - started),
        };
        c.header('Cache-Control', 'no-store');
        return c.json(resp);
      } finally {
        release();
      }
    } catch (e) {
      // Always map task-signal aborts (timeout, client disconnect, hub shutdown)
      // through failForAbort so downstream Fail('cancelled'|'transport') errors
      // never mask a 504 timeout or 503 shutdown.
      const err: Fail = ts.signal.aborted ? failForAbort(ts) : failOf(e);
      errorCode = err.code;
      outcome = err.code === 'cancelled' ? 'cancel' : 'error';
      if (err.status >= 500) {
        ctx.logger(`ai.run task=${body.task} provider=${auditProvider} code=${err.code} ms=${Math.max(0, deps.now() - started)}`);
      }
      throw err;
    } finally {
      ts.dispose();
      const durationMs = Math.max(0, deps.now() - started);
      // Metadata-only audit log: NEVER record prompts, code, responses, or keys.
      ctx.audit.log(c.var.who, 'ai.run', {
        plugin: 'ai',
        task: body.task,
        provider: auditProvider,
        ...(auditModel ? { model: auditModel } : {}),
        duration_ms: durationMs,
        outcome,
        ...(body.task === 'review' ? { cached: cacheHits } : {}),
        ...(errorCode ? { error: errorCode } : {}),
      });
      // Persist long-term usage stats asynchronously.
      void Promise.resolve(
        deps.store.recordUsage({
          day: utcDay(deps.now()),
          task: body.task,
          provider: auditProvider,
          model: auditModel,
          requests: 1,
          ok: outcome === 'ok' ? 1 : 0,
          error: outcome === 'error' ? 1 : 0,
          cancel: outcome === 'cancel' ? 1 : 0,
          cacheHits,
          inputTokens,
          outputTokens,
          durationMs,
          costUsdMicros: pricing ? estimateAiCostMicros(pricing, auditModel, inputTokens, outputTokens) : 0,
        }),
      ).catch(() => {});
      if (body.task === 'complete' && outcome !== 'ok') {
        void Promise.resolve(
          deps.store.addCounters({
            day: utcDay(deps.now()),
            kind: 'complete',
            provider: auditProvider,
            model: auditModel.replace(/@.*$/, ''),
            counters: outcome === 'cancel' ? { cancel: 1 } : { error: 1, ...(errorCode === 'timeout' ? { timeout: 1 } : {}) },
          }),
        ).catch(() => {});
      }
    }
  });

  ctx.api.get('/usage', async (c) => {
    const rawRange = c.req.query('range') ?? '30d';
    const parsed = usageRangeSchema.safeParse(rawRange);
    if (!parsed.success) throw new Fail('bad_request', 400, 'range must be one of 7d, 30d, 90d, 365d, all');
    const summary = await deps.store.queryUsage(parsed.data, deps.now());
    c.header('Cache-Control', 'no-store');
    return c.json(summary);
  });

  ctx.api.get('/cache', async (c) => {
    const machine = c.req.query('machine');
    const repo = c.req.query('repo');
    const paths = c.req.queries('path') ?? [];
    if (machine === undefined && repo === undefined && paths.length === 0) {
      const summary = await deps.store.cacheSummary(deps.now());
      c.header('Cache-Control', 'no-store');
      return c.json(summary);
    }
    // A repository's cached explanations per file (only the given paths).
    const q = cacheFilesQuerySchema.safeParse({ machine, repo, paths });
    if (!q.success) throw new Fail('bad_request', 400, 'machine and repo are required; path is repeated at most 64 times');
    // Explanations of a machine's files: only for whoever may read its repositories.
    if (!ctx.caller(c).machineLevel(q.data.machine, 'git', 'git')) throw forbidden();
    const [summary, listing] = await Promise.all([
      deps.store.cacheSummary(deps.now()),
      deps.store.cacheFiles(q.data.machine, q.data.repo, q.data.paths, deps.now()),
    ]);
    c.header('Cache-Control', 'no-store');
    return c.json({ ...summary, files: listing.files, filesTruncated: listing.truncated });
  });

  ctx.api.delete('/cache', ctx.mutating('cache_clear'), jsonBody(clearCacheSchema), async (c) => {
    const req = c.req.valid('json');
    if (req.scope === 'machine' && !req.machine) throw new Fail('bad_request', 400, 'machine is required');
    if (req.scope === 'repo' && (!req.machine || !req.repo)) throw new Fail('bad_request', 400, 'machine and repo are required');
    if (req.scope === 'file' && (!req.machine || !req.repo || !req.path)) {
      throw new Fail('bad_request', 400, 'machine, repo and path are required');
    }
    if (req.scope === 'hunk' && (!req.machine || !req.repo || !req.path || !req.hunkDigest)) {
      throw new Fail('bad_request', 400, 'machine, repo, path and hunkDigest are required');
    }
    deps.onCacheCleared?.(req);
    const removed = await deps.store.clearCache(req);
    ctx.broadcast({ type: 'cache_changed', scope: req.scope });
    c.var.audit.scope = req.scope;
    c.var.audit.removed = removed;
    c.header('Cache-Control', 'no-store');
    return c.json({ ok: true, removed });
  });

  ctx.api.get('/models', (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json({ models: deps.models.list() });
  });

  ctx.api.post('/models/:id/install', ctx.mutating('model_install'), (c) => {
    const id = c.req.param('id') ?? '';
    const view = deps.models.startInstall(id);
    c.var.audit.model = id;
    c.header('Cache-Control', 'no-store');
    return c.json(view, 202);
  });

  ctx.api.delete('/models/:id/install', ctx.mutating('model_cancel'), (c) => {
    const id = c.req.param('id') ?? '';
    const cancelled = deps.models.cancelInstall(id);
    c.var.audit.model = id;
    c.header('Cache-Control', 'no-store');
    return c.json({ ok: true, cancelled });
  });

  ctx.api.delete('/models/:id', ctx.mutating('model_remove'), async (c) => {
    const id = c.req.param('id') ?? '';
    const removed = await deps.models.remove(id);
    c.var.audit.model = id;
    c.var.audit.removed = removed;
    c.header('Cache-Control', 'no-store');
    return c.json({ ok: true, removed });
  });

  ctx.api.post('/runtime/install', ctx.mutating('runtime_install'), (c) => {
    const status = deps.runtime.startInstall();
    c.var.audit.version = status.version;
    c.header('Cache-Control', 'no-store');
    return c.json(status, 202);
  });

  ctx.api.delete('/runtime/install', ctx.mutating('runtime_cancel'), (c) => {
    const res = deps.runtime.cancelInstall();
    c.var.audit.cancelled = res.cancelled;
    c.header('Cache-Control', 'no-store');
    return c.json({ ok: true, cancelled: res.cancelled });
  });

  ctx.api.delete('/runtime', ctx.mutating('runtime_remove'), async (c) => {
    const res = await deps.runtime.remove();
    c.var.audit.removed = res.removed;
    c.header('Cache-Control', 'no-store');
    return c.json({ ok: true, removed: res.removed });
  });

  ctx.api.get('/speech/ws', ctx.writable, (c) => {
    if (!c.env.upgrade) throw new Fail('upgrade_required', 426);
    const ready = speechReady();
    if (!ready.ok && (ready.code === 'not_configured' || ready.code === 'provider_missing' || ready.code === 'provider_disabled')) {
      throw new ProviderFail(ready.code, 400, {}, { message: 'dictation is not set up' });
    }
    const who = c.var.who;
    const speechModels = resolveSpeechModels();
    return c.env.upgrade(
      (ch) =>
        deps.speech.serveChannel(ch, speechModels, {
          hubSignal: deps.hubSignal(),
          now: deps.now,
          onDone: (info) => {
            ctx.audit.log(who, 'ai.speech', {
              plugin: 'ai',
              provider: 'local_speech',
              model: 'sensevoice-int8',
              duration_ms: info.durationMs,
              audio_ms: info.audioMs,
              chars: info.chars,
              outcome: info.outcome,
              ...(info.errorCode ? { error: info.errorCode } : {}),
            });
            void Promise.resolve(
              deps.store.recordUsage({
                day: utcDay(deps.now()),
                task: 'speech',
                provider: 'local_speech',
                model: 'sensevoice-int8',
                requests: 1,
                ok: info.outcome === 'ok' ? 1 : 0,
                error: info.outcome === 'error' ? 1 : 0,
                cancel: info.outcome === 'cancel' ? 1 : 0,
                audioMs: info.audioMs,
                durationMs: info.durationMs,
              }),
            ).catch(() => {});
            void Promise.resolve(
              deps.store.addCounters({
                day: utcDay(deps.now()),
                kind: 'speech',
                provider: 'local',
                model: 'sensevoice-int8',
                counters: {
                  sessions: 1,
                  [info.outcome]: 1,
                  audio_ms: info.audioMs,
                  chars: info.chars,
                  ...(info.finalMs !== undefined ? { [`lat_${latencyBucket(info.finalMs)}`]: 1, final_ms: info.finalMs } : {}),
                },
              }),
            ).catch(() => {});
          },
        }),
      { compress: false },
    );
  });
}
