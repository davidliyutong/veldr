// Inline code completion (FIM) warming, execution, session keying, and counter
// accounting: POST /api/p/ai/complete/warm and the `complete` task of POST /run.
import { randomUUID } from 'node:crypto';
import { ProviderFail } from '#features/providers/errors.ts';
import type { Who } from '#kernel/audit.ts';
import type { Ctx } from '#kernel/http/env.ts';
import type { CompleteRunRequest, TextRunResponse } from '../protocol.ts';
import { latencyBucket } from '../stats.ts';
import { utcDay } from '../store.ts';
import { noStoreJson, type AiRouteContext, type RunMetrics } from './context.ts';

/** The stop strings of a completion: the end of the model's own text,
 * three newlines, and the line's end unless it may go on. */
export const FIM_STOPS = ['<|endoftext|>', '<|file_sep|>', '<|fim_pad|>', '<|repo_name|>', '\n\n\n'];

/** Per-user + per-editor FIM lane key so one user can never cancel another
 * user's in-flight completion by guessing sessionId. */
export function fimSessionKey(who: Who | undefined, client: string, sessionId?: string): string {
  const principal = who?.user ? `u:${encodeURIComponent(who.user)}` : `c:${client}:${encodeURIComponent(who?.remote ?? '')}`;
  return `${principal}:${sessionId || 'default'}`;
}

export function registerCompleteRoutes(rctx: AiRouteContext): void {
  const { ctx, deps, resolver } = rctx;

  // An editor gained focus: load the local completion model now, so that
  // the first completion does not wait for it.
  ctx.api.post('/complete/warm', ctx.writable, async (c) => {
    const fim = await resolver.resolveComplete();
    if (!fim.ok) return noStoreJson(c, { state: 'unavailable', reason: fim.fail.code });
    if (!fim.local) return noStoreJson(c, { state: 'ready' });
    if (deps.llama.isFimLoaded(fim.local.path)) return noStoreJson(c, { state: 'ready' });
    const signal = deps.hubSignal() ?? AbortSignal.timeout(120_000);
    void deps.llama.warmFim(fim.local.path, signal).catch((e) => ctx.logger(`ai: loading the completion model: ${(e as Error).message}`));
    return noStoreJson(c, { state: 'loading' }, 202);
  });
}

export async function executeCompleteTask(
  c: Ctx,
  rctx: AiRouteContext,
  body: CompleteRunRequest,
  signal: AbortSignal,
  started: number,
  metrics: RunMetrics,
): Promise<TextRunResponse> {
  const { ctx, deps, lanes, completions, resolver } = rctx;
  const fim = await resolver.resolveComplete();
  metrics.provider = fim.entry?.id ?? '';
  metrics.model = fim.model;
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
    metrics.model = `${fim.model}@${fim.local.version}`;
    const out = await deps.llama.completeFim({
      prefix: body.prefix,
      suffix: body.suffix,
      modelPath: fim.local.path,
      modelVersion: metrics.model,
      fimTokens: fim.local.spec.fimTokens ?? { prefix: '<|fim_prefix|>', suffix: '<|fim_suffix|>', middle: '<|fim_middle|>' },
      maxTokens,
      stop: single ? [...FIM_STOPS, '\n'] : FIM_STOPS,
      sessionKey: fimSessionKey(c.var.who, c.var.client, body.sessionId),
      signal,
    });
    text = out.text;
    modelVersion = out.modelVersion;
    metrics.inputTokens = out.inputTokens ?? 0;
    metrics.outputTokens = out.outputTokens ?? 0;
  } else {
    const release = lanes.cloud.acquire();
    try {
      const out = await deps.registry.fim(fim.entry.id, {
        model: fim.model,
        prefix: body.prefix,
        suffix: body.suffix,
        maxTokens,
        stop: single ? ['\n'] : ['\n\n\n'],
        signal,
      });
      text = out.text;
      metrics.inputTokens = out.inputTokens ?? 0;
      metrics.outputTokens = out.outputTokens ?? 0;
    } finally {
      release();
    }
  }

  metrics.outcome = 'ok';
  const durationMs = Math.max(0, deps.now() - started);
  const completionId = randomUUID();
  completions.add(completionId, { provider: metrics.provider, model: fim.model }, deps.now());
  void Promise.resolve(
    deps.store.addCounters({
      day: utcDay(deps.now()),
      kind: 'complete',
      provider: metrics.provider,
      model: fim.model,
      counters: {
        ok: 1,
        ...(text.trim() ? {} : { empty: 1 }),
        output_chars: text.length,
        prompt_bytes: Buffer.byteLength(body.prefix) + Buffer.byteLength(body.suffix),
        input_tokens: metrics.inputTokens,
        output_tokens: metrics.outputTokens,
        duration_ms: durationMs,
        [`lat_${latencyBucket(durationMs)}`]: 1,
      },
    }),
  ).catch(() => {});

  return {
    task: 'complete',
    provider: metrics.provider,
    model: metrics.model,
    ...(modelVersion ? { modelVersion } : {}),
    text,
    completionId,
    ...(metrics.inputTokens > 0 || metrics.outputTokens > 0
      ? { usage: { inputTokens: metrics.inputTokens, outputTokens: metrics.outputTokens } }
      : {}),
    durationMs,
  };
}

/** Records a failed or cancelled completion in ai_stats_daily. */
export function recordCompleteFailure(rctx: AiRouteContext, metrics: RunMetrics): void {
  const { deps } = rctx;
  void Promise.resolve(
    deps.store.addCounters({
      day: utcDay(deps.now()),
      kind: 'complete',
      provider: metrics.provider,
      model: metrics.model.replace(/@.*$/, ''),
      counters: metrics.outcome === 'cancel' ? { cancel: 1 } : { error: 1, ...(metrics.errorCode === 'timeout' ? { timeout: 1 } : {}) },
    }),
  ).catch(() => {});
}
