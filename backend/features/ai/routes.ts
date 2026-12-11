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
//   - Machine-scoped git tasks (commit, review live & cacheOnly) and review
//     cache operations enforce per-machine git authorization (hub-wide git
//     access for scope=all clears; GET /cache filters scopes by git access).
//   - Audit and runtime logs record ONLY metadata (task, provider, model,
//     duration, cached count and outcome/error code) — never prompts, source
//     code, responses or API keys.
import type { FeatureContext } from '#kernel/feature.ts';
import { ConcurrencyLane } from './limits.ts';
import { createAiResolver, type AiLanes } from './resolver.ts';
import { registerAssetRoutes } from './routes/assets.ts';
import { fimSessionKey, registerCompleteRoutes } from './routes/complete.ts';
import type { AiRouteContext, AiRoutesDeps, RuntimeController } from './routes/context.ts';
import { registerRunRoutes } from './routes/run.ts';
import { registerSpeechRoutes } from './routes/speech.ts';
import { registerStatusRoutes } from './routes/status.ts';
import { registerTelemetryRoutes } from './routes/telemetry.ts';
import { CompletionLog } from './stats.ts';
import type { ReviewExecContext } from './tasks/review.ts';

export { fimSessionKey, type AiRoutesDeps, type ReviewExecContext, type RuntimeController };

export function registerAiRoutes(ctx: FeatureContext, deps: AiRoutesDeps): void {
  const lanes: AiLanes = {
    cloud: new ConcurrencyLane(deps.limits.maxCloudConcurrent),
    subscription: new ConcurrencyLane(deps.limits.maxSubscriptionConcurrent),
    // The local engine queues its requests itself; its lane only bounds them.
    local: new ConcurrencyLane(deps.limits.maxCloudConcurrent),
  };
  const completions = new CompletionLog();
  const resolver = createAiResolver(deps, lanes);
  const rctx: AiRouteContext = { ctx, deps, lanes, completions, resolver };

  registerStatusRoutes(rctx);
  registerCompleteRoutes(rctx);
  registerTelemetryRoutes(rctx);
  registerRunRoutes(rctx);
  registerAssetRoutes(rctx);
  registerSpeechRoutes(rctx);
}
