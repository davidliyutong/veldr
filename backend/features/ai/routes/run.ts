// POST /api/p/ai/run: unified task execution shell handling payload bounds,
// per-machine Git authorization, review cacheOnly fast-path, linked abort
// timeouts, abort-precedence error mapping, metadata-only audit, and usage
// telemetry while delegating task execution to complete.ts and text-tasks.ts.
import { estimateAiCostMicros } from '#shared/pricing/index.ts';
import { Fail, failOf, forbidden } from '#kernel/fail.ts';
import { jsonBody } from '#kernel/http/app.ts';
import { failForAbort, linkTaskSignal } from '../limits.ts';
import { MAX_RUN_BODY_BYTES, checkRunPayloadBounds, runRequestSchema } from '../protocol.ts';
import { utcDay } from '../store.ts';
import { executeCompleteTask, recordCompleteFailure } from './complete.ts';
import { noStoreJson, type AiRouteContext, type RunMetrics } from './context.ts';
import { executeReviewCacheOnly, executeReviewTask, executeTextTask } from './text-tasks.ts';

export function registerRunRoutes(rctx: AiRouteContext): void {
  const { ctx, deps, resolver } = rctx;

  ctx.api.post('/run', jsonBody(runRequestSchema, { limit: MAX_RUN_BODY_BYTES }), async (c) => {
    const body = c.req.valid('json');
    // A viewer reaches no AI route (the ai category needs operate,
    // kernel/access/types.ts VIEW_OPERATIONS). Commit messages read a
    // machine's staged diff and history, and reviews read and write its
    // review cache (live and cacheOnly): only for whoever may use git on
    // that machine, whatever the AI plugin's grant.
    checkRunPayloadBounds(body);
    if ((body.task === 'commit' || body.task === 'review') && !ctx.caller(c).machineLevel(body.machine, 'git', 'git')) {
      throw forbidden();
    }

    // Pure cache-hydration lookups for review never invoke a provider, never
    // occupy a concurrency slot, never emit ai.run audit rows, and never inflate
    // ai_usage_daily request counts.
    if (body.task === 'review' && body.cacheOnly) {
      return executeReviewCacheOnly(c, rctx, body);
    }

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

    try {
      if (body.task === 'complete') {
        const resp = await executeCompleteTask(c, rctx, body, ts.signal, started, metrics);
        return noStoreJson(c, resp);
      }

      const resolved = await resolver.resolveText(body.task, ts.signal);
      metrics.provider = resolved.ok ? resolved.exec.provider : resolved.provider;
      metrics.model = resolved.ok ? resolved.exec.model : resolved.model;
      if (!resolved.ok) throw resolved.fail;
      const exec = resolved.exec;
      metrics.pricing = exec.pricing;

      if (body.task === 'review') {
        const res = await executeReviewTask(rctx, exec, body, ts.signal, metrics);
        return noStoreJson(c, res);
      }

      const resp = await executeTextTask(c, rctx, exec, body, ts.signal, started, metrics);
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
      });
      // Persist long-term usage stats asynchronously.
      void Promise.resolve(
        deps.store.recordUsage({
          day: utcDay(deps.now()),
          task: body.task,
          provider: metrics.provider,
          model: metrics.model,
          requests: 1,
          ok: metrics.outcome === 'ok' ? 1 : 0,
          error: metrics.outcome === 'error' ? 1 : 0,
          cancel: metrics.outcome === 'cancel' ? 1 : 0,
          cacheHits: metrics.cacheHits,
          inputTokens: metrics.inputTokens,
          outputTokens: metrics.outputTokens,
          durationMs,
          costUsdMicros: metrics.pricing
            ? estimateAiCostMicros(metrics.pricing, metrics.model, metrics.inputTokens, metrics.outputTokens)
            : 0,
        }),
      ).catch(() => {});
      if (body.task === 'complete' && metrics.outcome !== 'ok') {
        recordCompleteFailure(rctx, metrics);
      }
    }
  });
}
