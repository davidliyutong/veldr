// POST /api/p/ai/run: unified task execution shell handling payload bounds,
// review cacheOnly fast-path, linked abort
// timeouts, abort-precedence error mapping, metadata-only audit, and usage
// telemetry while delegating task execution to complete.ts and text-tasks.ts,
// each on the purpose's own choice or its backup (fallback.ts).
import type { ActivePricing } from '../../../pricing/hub/index.ts';
import { bundledPricing, estimateAiCost, type AiCostResult } from '../../../pricing/shared/index.ts';
import { Fail, failOf } from '../../../../backend/kernel/fail.ts';
import { jsonBody } from '../../../../backend/kernel/http/app.ts';
import { failForAbort, linkTaskSignal } from '../limits.ts';
import { MAX_RUN_BODY_BYTES, checkRunPayloadBounds, runRequestSchema, type RunRequest } from '../../protocol.ts';
import type { SubscriptionStatus } from '../../shared/providers/subscription.ts';
import type { TextExec } from '../resolver.ts';
import { utcDay } from '../store.ts';
import { executeCompleteTask, recordCompleteFailure } from './complete.ts';
import { noStoreJson, type AiRouteContext, type RunMetrics } from './context.ts';
import { runWithFallback, type Choice, type OwnFailed } from './fallback.ts';
import {
  buildTaskPrompt,
  executeReviewCacheOnly,
  executeReviewTask,
  executeTextTask,
  type BuiltTaskPrompt,
  type PromptTextRunRequest,
} from './text-tasks.ts';

function computeAiCost(
  active: ActivePricing | undefined,
  provider: string,
  model: string,
  inputTokens?: number,
  outputTokens?: number,
): AiCostResult {
  if (!active) return bundledPricing.aiCost(provider, model, inputTokens, outputTokens);
  if (!active.enabled) {
    if (!provider || provider === 'local_llama' || provider === 'local_speech') {
      return { costStatus: 'not_applicable', costUsdMicros: 0, priceVersion: '' };
    }
    if (inputTokens == null || outputTokens == null || ![inputTokens, outputTokens].every((n) => Number.isSafeInteger(n) && n >= 0)) {
      return { costStatus: 'missing_tokens', costUsdMicros: 0, priceVersion: '' };
    }
    return { costStatus: 'missing_price', costUsdMicros: 0, priceVersion: '' };
  }
  return estimateAiCost(active.snapshot, active.own, provider, model, inputTokens, outputTokens);
}

export function registerRunRoutes(rctx: AiRouteContext): void {
  const { ctx, deps, resolver } = rctx;

  /** One request's usage row (ai_usage_daily). */
  const recordUsage = (pricing: ActivePricing | undefined, task: RunRequest['task'], m: RunMetrics, durationMs: number) =>
    void Promise.resolve(
      deps.store.recordUsage({
        day: utcDay(deps.now()),
        task,
        provider: m.provider,
        model: m.model,
        requests: 1,
        ok: m.outcome === 'ok' ? 1 : 0,
        error: m.outcome === 'error' ? 1 : 0,
        cancel: m.outcome === 'cancel' ? 1 : 0,
        cacheHits: m.cacheHits,
        inputTokens: m.inputTokens,
        outputTokens: m.outputTokens,
        durationMs,
        ...computeAiCost(
          pricing,
          m.invoked ? m.pricing : '',
          m.model,
          m.missingTokens !== false ? undefined : m.inputTokens,
          m.outputTokens,
        ),
      }),
    ).catch(() => {});

  ctx.api.post('/run', jsonBody(runRequestSchema, { limit: MAX_RUN_BODY_BYTES }), async (c) => {
    const body = c.req.valid('json');
    checkRunPayloadBounds(body);

    // Pure cache-hydration lookups for review never invoke a provider, never
    // occupy a concurrency slot, never emit ai.run audit rows, and never inflate
    // ai_usage_daily request counts.
    if (body.task === 'review' && body.cacheOnly) {
      return executeReviewCacheOnly(c, rctx, body);
    }

    const pricing = deps.pricing?.active();
    const started = deps.now();
    const timeoutMs = deps.limits.timeoutMs[body.task];
    const ts = linkTaskSignal(c.req.raw.signal, deps.hubSignal(), timeoutMs);
    const metrics: RunMetrics = {
      provider: 'none',
      model: '',
      pricing: '',
      outcome: 'error',
      inputTokens: 0,
      outputTokens: 0,
      cacheHits: 0,
    };
    // The own choice's failed attempt, when the backup runs: a request of its own.
    const ownFailed: OwnFailed = (m, durationMs) => {
      recordUsage(pricing, body.task, m, durationMs);
      if (body.task === 'complete') recordCompleteFailure(rctx, m);
    };

    try {
      if (body.task === 'complete') {
        const resp = await executeCompleteTask(c, rctx, body, ts.signal, started, metrics, ownFailed);
        return noStoreJson(c, resp);
      }

      // One probe of the subscriptions serves the own choice and its backup.
      let subs: Promise<Map<string, SubscriptionStatus>> | undefined;
      const getSubs = (sig: AbortSignal) => (subs ??= resolver.subscriptionStatuses(sig));
      const task = body.task;
      const choose =
        <T>(run: (exec: TextExec) => Promise<T>) =>
        async (which: 'own' | 'fallback'): Promise<Choice<T>> => {
          const r = await resolver.resolveText(task, ts.signal, getSubs, which);
          if (!r.ok) return { ok: false, provider: r.provider, model: r.model, fail: r.fail };
          const exec = r.exec;
          return {
            ok: true,
            provider: exec.provider,
            model: exec.model,
            pricing: exec.pricing || (exec.providerType === 'local' ? '' : 'unknown'),
            run: () => run(exec),
          };
        };

      if (body.task === 'review') {
        const review = body;
        const res = await runWithFallback(
          rctx,
          task,
          ts.signal,
          metrics,
          choose((exec) => executeReviewTask(rctx, exec, review, ts.signal, metrics)),
          ownFailed,
        );
        return noStoreJson(c, res);
      }

      const text: PromptTextRunRequest = body;
      // Built once (a commit's reads the machine's staged diff), and again only if that failed.
      let built: Promise<BuiltTaskPrompt> | undefined;
      const prompt = () => (built ??= buildTaskPrompt(c, rctx, text, ts.signal));
      const resp = await runWithFallback(
        rctx,
        task,
        ts.signal,
        metrics,
        choose((exec) => executeTextTask(rctx, exec, text, prompt, ts.signal, started, metrics)),
        ownFailed,
      );
      return noStoreJson(c, resp);
    } catch (e) {
      // Always map task-signal aborts (timeout, client disconnect, hub shutdown)
      // through failForAbort so downstream Fail('cancelled'|'transport') errors
      // never mask a 504 timeout or 503 shutdown.
      const err: Fail = ts.signal.aborted ? failForAbort(ts) : failOf(e);
      metrics.errorCode = err.code;
      metrics.outcome = err.code === 'cancelled' ? 'cancel' : 'error';
      if (err.status >= 500) {
        ctx.logger(`ai.run task=${body.task} provider=${metrics.provider} code=${err.code} ms=${Math.max(0, deps.now() - started)}`);
      }
      throw err;
    } finally {
      ts.dispose();
      const durationMs = Math.max(0, deps.now() - started);
      // Metadata-only audit log: NEVER record prompts, code, responses, or keys.
      ctx.audit.log(c.var.who, 'ai.run', {
        plugin: 'ai',
        task: body.task,
        provider: metrics.provider,
        ...(metrics.model ? { model: metrics.model } : {}),
        duration_ms: durationMs,
        outcome: metrics.outcome,
        ...(body.task === 'review' ? { cached: metrics.cacheHits } : {}),
        ...(metrics.errorCode ? { error: metrics.errorCode } : {}),
        ...(metrics.fallbackFrom ? { fallback_from: metrics.fallbackFrom.provider, fallback_reason: metrics.fallbackFrom.reason } : {}),
      });
      // Persist long-term usage stats asynchronously.
      recordUsage(pricing, body.task, metrics, durationMs);
      if (body.task === 'complete' && metrics.outcome !== 'ok') {
        recordCompleteFailure(rctx, metrics);
      }
    }
  });
}
