// GET /api/p/ai/status: task readiness (what each task runs on now, its
// purpose's own choice or its backup), engine/runtime/model state, and review
// cache summary. Deduplicates subscription probe() within a single request.
import { failOf } from '../../../../backend/plugin-api/errors.ts';
import { failForAbort, linkTaskSignal } from '../limits.ts';
import type { AiTaskKind, StatusResponse, TaskAvailability } from '../../protocol.ts';
import type { SubscriptionStatus } from '../../shared/providers/subscription.ts';
import { AI_TEXT_TASKS } from '../../shared/settings.ts';
import { noStoreJson, type AiRouteContext } from './context.ts';

export function registerStatusRoutes(rctx: AiRouteContext): void {
  const { ctx, deps, resolver } = rctx;

  ctx.http.api.get('/status', async (c) => {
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
      tasks.complete = await resolver.completeStatus();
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
