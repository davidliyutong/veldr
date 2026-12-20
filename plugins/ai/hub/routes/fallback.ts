// A task's backup (docs/features/43-ai-assistant.md): a task runs on its
// purpose's own choice; when that cannot be used now, or its model's call
// fails (canFallBack), it runs once more on the backup the user chose for
// it, when one is set. The own attempt is counted as a failed request of
// its own; the response, the audit record and the usage then name the
// backup and what it stood in for.
import type { Which } from '../../../providers/hub/contract.ts';
import { failOf, type Fail } from '../../../../backend/plugin-api/errors.ts';
import type { FallbackFrom } from '../../protocol.ts';
import { canFallBack } from '../resolver.ts';
import type { AiTextTask } from '../../shared/settings.ts';
import type { AiRouteContext, RunMetrics } from './context.ts';

/** One of a task's choices, resolved: how it runs, or why it cannot. */
export type Choice<T> =
  | { ok: true; provider: string; model: string; pricing: string; run(): Promise<T> }
  | { ok: false; provider: string; model: string; fail: Fail };

/** What is done with the own attempt's failure when the backup runs (its
 * metrics, and how long it took). */
export type OwnFailed = (own: RunMetrics, durationMs: number) => void;

/** Runs a task on its own choice, else on its backup. Without a backup, or
 * when the backup cannot be used either, the own failure is the task's;
 * once the backup runs, its failure is. */
export async function runWithFallback<T extends object>(
  rctx: AiRouteContext,
  task: AiTextTask | 'complete',
  signal: AbortSignal,
  metrics: RunMetrics,
  choose: (which: Which) => Promise<Choice<T>>,
  ownFailed: OwnFailed,
): Promise<T & { fallbackFrom?: FallbackFrom }> {
  const started = rctx.deps.now();
  const own = await choose('own');
  metrics.provider = own.provider;
  metrics.model = own.model;
  let failure: Fail;
  if (own.ok) {
    metrics.pricing = own.pricing;
    try {
      return await own.run();
    } catch (e) {
      if (!canFallBack(e, signal) || !rctx.resolver.hasFallback(task)) throw e;
      failure = failOf(e);
    }
  } else {
    if (!rctx.resolver.hasFallback(task)) throw own.fail;
    failure = own.fail;
  }
  const backup = await choose('fallback');
  if (!backup.ok) throw failure;
  const fallbackFrom: FallbackFrom = { provider: own.provider, model: own.model, reason: failure.code };
  ownFailed({ ...metrics, outcome: 'error', errorCode: failure.code }, Math.max(0, rctx.deps.now() - started));
  Object.assign(metrics, {
    provider: backup.provider,
    model: backup.model,
    pricing: backup.pricing,
    invoked: false,
    missingTokens: undefined,
    inputTokens: 0,
    outputTokens: 0,
    cacheHits: 0,
    fallbackFrom,
  } satisfies Partial<RunMetrics>);
  return { ...(await backup.run()), fallbackFrom };
}
