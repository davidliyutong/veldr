// GET /api/p/ai/status: task readiness, engine/runtime/model state, and review
// cache summary. Deduplicates subscription probe() within a single request.
import { failOf } from '#kernel/fail.ts';
import { failForAbort, linkTaskSignal } from '../limits.ts';
import type { AiTaskKind, StatusResponse, TaskAvailability } from '../protocol.ts';
import type { SubscriptionStatus } from '../providers/subscription.ts';
import { AI_TEXT_TASKS } from '../settings.ts';
import { noStoreJson, type AiRouteContext } from './context.ts';

export function registerStatusRoutes(rctx: AiRouteContext): void {
  const { ctx, deps, resolver } = rctx;

  ctx.api.get('/status', async (c) => {
    const ts = linkTaskSignal(c.req.raw.signal, deps.hubSignal(), 10_000);
    try {
      const cache = await deps.store.cacheSummary(deps.now());
      const tasks = {} as Record<AiTaskKind, TaskAvailability>;
      // Deduplicate subscription probe() within a single /status request even
      // when multiple tasks use agent providers.
      let subPromise: Promise<Map<string, SubscriptionStatus>> | undefined;
      const getSubs = (sig: AbortSignal) => (subPromise ??= resolver.subscriptionStatuses(sig));
      for (const task of AI_TEXT_TASKS) {
        const st = await resolver.taskStatus(task, ts.signal, getSubs);
        tasks[task] = task === 'review' && !deps.runReview ? { ...st, ready: false, reason: 'not_implemented' } : st;
      }
      const fim = await resolver.resolveComplete();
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
      const sp = resolver.speechReady();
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
      return noStoreJson(c, body);
    } catch (e) {
      if (ts.signal.aborted) throw failForAbort(ts);
      throw failOf(e);
    } finally {
      ts.dispose();
    }
  });
}
