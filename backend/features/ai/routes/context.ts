// Shared route context, dependency interfaces, and HTTP helpers for Hub AI
// Assistant route modules (/api/p/ai/*).
import type { Registry } from '#features/providers/registry.ts';
import type { Who } from '#kernel/audit.ts';
import type { FeatureContext } from '#kernel/feature.ts';
import type { Ctx } from '#kernel/http/env.ts';
import type { AiLimits } from '../limits.ts';
import type { ModelManager } from '../models/manager.ts';
import type { LlamaWorkerManager } from '../native/llama.ts';
import type { RuntimeInstallStatus } from '../native/runtime-manager.ts';
import type { SpeechWorkerManager } from '../native/speech.ts';
import type { FallbackFrom, ReviewRunRequest, ReviewRunResponse } from '../protocol.ts';
import type { SubscriptionRunner } from '../providers/subscription.ts';
import type { AiLanes, AiResolver } from '../resolver.ts';
import type { CompletionLog } from '../stats.ts';
import type { AiPersistence } from '../store.ts';
import type { ReviewExecContext } from '../tasks/review.ts';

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

export interface AiRouteContext {
  readonly ctx: FeatureContext;
  readonly deps: AiRoutesDeps;
  readonly lanes: AiLanes;
  readonly completions: CompletionLog;
  readonly resolver: AiResolver;
}

/** Per-request telemetry populated by task executors and emitted in POST /run's
 * unified finally block (metadata only: never prompts, code, responses or keys). */
export interface RunMetrics {
  provider: string;
  model: string;
  pricing: string;
  outcome: 'ok' | 'error' | 'cancel';
  errorCode?: string;
  inputTokens: number;
  outputTokens: number;
  cacheHits: number;
  /** The own choice the backup stood in for (provider and model are the backup's). */
  fallbackFrom?: FallbackFrom;
}

/** Whose dictation habits a request reads and adds to: the user of the
 * paired device it came from (its hublink session), "" for the desktop
 * app's own windows, which name none. */
export const habitsUser = (who: Who | undefined): string => who?.user ?? '';

/** Writes a JSON response with `Cache-Control: no-store`. */
export function noStoreJson(c: Ctx, body: unknown, status?: 200 | 202): Response {
  c.header('Cache-Control', 'no-store');
  return status === undefined ? c.json(body) : c.json(body, status);
}
