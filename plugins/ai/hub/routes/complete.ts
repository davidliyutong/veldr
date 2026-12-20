// Inline code completion (FIM) warming, execution, session keying, and counter
// accounting: POST /api/p/ai/complete/warm and the `complete` task of POST /run,
// on the purpose's own choice or its backup (fallback.ts). A local model still
// loading is not a failure that moves a completion to the backup.
import { randomUUID } from 'node:crypto';
import { ProviderFail } from '../../../providers/hub/contract.ts';
import type { Who } from '../../../../backend/plugin-api/log.ts';
import type { Ctx } from '../../../../backend/plugin-api/http.ts';
import type { CompleteRunRequest, TextRunResponse } from '../../protocol.ts';
import { pricingOf, modelCall, type CompleteResolution } from '../resolver.ts';
import { latencyBucket } from '../stats.ts';
import { utcDay } from '../store.ts';
import { noStoreJson, type AiRouteContext, type RunMetrics } from './context.ts';
import { runWithFallback, type Choice, type OwnFailed } from './fallback.ts';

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
  ctx.http.api.post('/complete/warm', async (c) => {
    // The model completions run on now: the backup's while the own cannot be used.
    let fim = await resolver.resolveComplete();
    if (!fim.ok && resolver.hasFallback('complete')) {
      const backup = await resolver.resolveComplete('fallback');
      if (backup.ok) fim = backup;
    }
    if (!fim.ok) return noStoreJson(c, { state: 'unavailable', reason: fim.fail.code });
    if (!fim.local) return noStoreJson(c, { state: 'ready' });
    if (deps.llama.isFimLoaded(fim.local.path)) return noStoreJson(c, { state: 'ready' });
    const path = fim.local.path;
    void ctx
      .run((signal) => deps.llama.warmFim(path, signal))
      .catch((e) => ctx.logger(`ai: loading the completion model: ${(e as Error).message}`));
    return noStoreJson(c, { state: 'loading' }, 202);
  });
}

/** What a completion's model answered. */
interface FimOut {
  /** The model as its entry names it. */
  model: string;
  text: string;
  modelVersion?: string;
}

/** Runs a completion on a choice that can be used. */
async function runFim(
  c: Ctx,
  rctx: AiRouteContext,
  body: CompleteRunRequest,
  fim: Extract<CompleteResolution, { ok: true }>,
  signal: AbortSignal,
  metrics: RunMetrics,
): Promise<FimOut> {
  const { ctx, deps, lanes } = rctx;
  const maxTokens = Math.min(body.maxTokens ?? ctx.settings.number('ai.complete.maxTokens' as never), 256);
  const single = body.multiline === false;

  if (fim.local) {
    // A model not loaded yet: start loading it and answer at once, so
    // that the request's few seconds are not spent on the load.
    if (!deps.llama.isFimLoaded(fim.local.path)) {
      if (!deps.llama.isFimLoading(fim.local.path)) {
        const path = fim.local.path;
        void ctx
          .run((signal) => deps.llama.warmFim(path, signal))
          .catch((e) => ctx.logger(`ai: loading the completion model: ${(e as Error).message}`));
      }
      throw new ProviderFail('warming', 503, { id: fim.entry.id, model: fim.model }, { message: 'loading the completion model' });
    }
    metrics.model = `${fim.model}@${fim.local.version}`;
    const out = await modelCall(
      deps.llama.completeFim({
        prefix: body.prefix,
        suffix: body.suffix,
        modelPath: fim.local.path,
        modelVersion: metrics.model,
        fimTokens: fim.local.spec.fimTokens ?? { prefix: '<|fim_prefix|>', suffix: '<|fim_suffix|>', middle: '<|fim_middle|>' },
        maxTokens,
        stop: single ? [...FIM_STOPS, '\n'] : FIM_STOPS,
        sessionKey: fimSessionKey(c.var.who, c.var.client, body.sessionId),
        signal,
      }),
    );
    metrics.missingTokens = out.inputTokens == null || out.outputTokens == null;
    metrics.inputTokens = out.inputTokens ?? 0;
    metrics.outputTokens = out.outputTokens ?? 0;
    return { model: fim.model, text: out.text, ...(out.modelVersion ? { modelVersion: out.modelVersion } : {}) };
  }
  const release = lanes.cloud.acquire();
  try {
    metrics.invoked = true;
    const out = await modelCall(
      deps.registry.fim(fim.entry.id, {
        model: fim.model,
        prefix: body.prefix,
        suffix: body.suffix,
        maxTokens,
        stop: single ? ['\n'] : ['\n\n\n'],
        signal,
      }),
    );
    metrics.missingTokens = out.inputTokens == null || out.outputTokens == null;
    metrics.inputTokens = out.inputTokens ?? 0;
    metrics.outputTokens = out.outputTokens ?? 0;
    return { model: fim.model, text: out.text };
  } finally {
    release();
  }
}

export async function executeCompleteTask(
  c: Ctx,
  rctx: AiRouteContext,
  body: CompleteRunRequest,
  signal: AbortSignal,
  started: number,
  metrics: RunMetrics,
  ownFailed: OwnFailed,
): Promise<TextRunResponse> {
  const { deps, completions, resolver } = rctx;
  const out = await runWithFallback(
    rctx,
    'complete',
    signal,
    metrics,
    async (which): Promise<Choice<FimOut>> => {
      const fim = await resolver.resolveComplete(which);
      const provider = fim.entry?.id ?? '';
      if (!fim.ok) return { ok: false, provider, model: fim.model, fail: fim.fail };
      return {
        ok: true,
        provider,
        model: fim.model,
        pricing: fim.local ? '' : pricingOf(fim.entry) || 'unknown',
        run: () => runFim(c, rctx, body, fim, signal, metrics),
      };
    },
    ownFailed,
  );
  const { text, modelVersion } = out;

  metrics.outcome = 'ok';
  const durationMs = Math.max(0, deps.now() - started);
  const completionId = randomUUID();
  completions.add(completionId, { provider: metrics.provider, model: out.model }, deps.now());
  void deps.telemetry.track(
    Promise.resolve(
      deps.store.addCounters({
        day: utcDay(deps.now()),
        kind: 'complete',
        provider: metrics.provider,
        model: out.model,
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
    ).catch(() => {}),
  );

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
    ...(out.fallbackFrom ? { fallbackFrom: out.fallbackFrom } : {}),
  };
}

/** Records a failed or cancelled completion in ai_stats_daily. */
export function recordCompleteFailure(rctx: AiRouteContext, metrics: RunMetrics): void {
  const { deps } = rctx;
  void deps.telemetry.track(
    Promise.resolve(
      deps.store.addCounters({
        day: utcDay(deps.now()),
        kind: 'complete',
        provider: metrics.provider,
        model: metrics.model.replace(/@.*$/, ''),
        counters: metrics.outcome === 'cancel' ? { cancel: 1 } : { error: 1, ...(metrics.errorCode === 'timeout' ? { timeout: 1 } : {}) },
      }),
    ).catch(() => {}),
  );
}
