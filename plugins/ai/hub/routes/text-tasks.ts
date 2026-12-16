// Task executors for POST /api/p/ai/run: cache-only and live diff review, plus
// text tasks (commit, explain, translate, polish) with prompt assembly and
// output post-processing.
import { stripThinkingBlocks } from '../../../../backend/shared/agents/model-output.ts';
import { ProviderFail } from '../../../providers/hub/errors.ts';
import { parsePurpose } from '../../../providers/shared/purpose.ts';
import { Fail, failOf, offline, unknownMachine } from '../../../../backend/kernel/fail.ts';
import type { Ctx } from '../../../../backend/kernel/http/env.ts';
import { failForAbort, linkTaskSignal } from '../limits.ts';
import {
  buildCommitPrompt,
  buildExplainPrompt,
  buildPolishPrompt,
  buildTranslatePrompt,
  generatePromptNonce,
  sanitizeTranslateOutput,
} from '../prompts.ts';
import type {
  CommitRunRequest,
  ExplainRunRequest,
  PolishRunRequest,
  ReviewItemResult,
  ReviewRunRequest,
  ReviewRunResponse,
  TextRunResponse,
  TranslateRunRequest,
} from '../../protocol.ts';
import type { TextExec } from '../resolver.ts';
import { commitSettings, taskPurpose } from '../../shared/settings.ts';
import { collectRecentSubjects, collectStagedDiff } from '../tasks/commit.ts';
import { habitsUser, noStoreJson, type AiRouteContext, type RunMetrics } from './context.ts';

export type PromptTextRunRequest = CommitRunRequest | ExplainRunRequest | TranslateRunRequest | PolishRunRequest;

export interface BuiltTaskPrompt {
  system: string;
  user: string;
  truncated?: boolean;
  stagedFiles?: number;
  translateNonce?: string;
}

/** Pure cache-hydration lookup for review: never invokes a provider, never
 * occupies a concurrency slot, never emits ai.run audit rows, and never
 * inflates ai_usage_daily request counts. A hunk the purpose's own choice
 * has not explained shows what its backup wrote, naming the backup. */
export async function executeReviewCacheOnly(c: Ctx, rctx: AiRouteContext, body: ReviewRunRequest): Promise<Response> {
  const { deps } = rctx;
  const purpose = taskPurpose('review');
  const chosen = parsePurpose(deps.registry.purposeValue(purpose));
  if (!chosen) throw new ProviderFail('not_configured', 400, {}, { message: 'no model chosen for review' });
  const runReview = deps.runReview;
  if (!runReview) throw new Fail('provider_unavailable', 503, 'Git review is not enabled in this build');
  const ts = linkTaskSignal(c.req.raw.signal, deps.hubSignal(), deps.limits.timeoutMs.review);
  const lookup = (o: { provider: string; model: string }) =>
    runReview(body, {
      ...o,
      signal: ts.signal,
      generate: async () => {
        throw new Fail('internal', 500, 'cacheOnly review cannot invoke provider');
      },
    });
  try {
    const res = await lookup(chosen);
    const backup = deps.registry.hasFallback(purpose) ? parsePurpose(deps.registry.purposeValue(purpose, 'fallback')) : undefined;
    const missed = (i: ReviewItemResult | undefined) => i?.status === 'unavailable' && i.reason === 'cache_miss';
    if (backup && res.items.some(missed)) {
      // The same files and hunks, so the same items in the same order.
      const other = await lookup(backup);
      res.items = res.items.map((item, i) => {
        const b = other.items[i];
        return missed(item) && b?.status === 'cached' && b.hunkId === item.hunkId ? { ...b, provider: backup.provider } : item;
      });
    }
    return noStoreJson(c, res);
  } catch (e) {
    if (ts.signal.aborted) throw failForAbort(ts);
    throw failOf(e);
  } finally {
    ts.dispose();
  }
}

export async function executeReviewTask(
  rctx: AiRouteContext,
  exec: TextExec,
  body: ReviewRunRequest,
  signal: AbortSignal,
  metrics: RunMetrics,
): Promise<ReviewRunResponse> {
  const { ctx, deps } = rctx;
  if (!deps.runReview) throw new Fail('provider_unavailable', 503, 'Git review is not enabled in this build');
  const release = exec.lane.acquire();
  try {
    const invoke = exec.invoke;
    const res = await deps.runReview(body, {
      provider: exec.provider,
      model: exec.model,
      signal,
      generate: async (gReq) => {
        metrics.invoked = true;
        let g;
        try {
          g = await invoke(gReq);
        } catch (e) {
          metrics.missingTokens = true;
          throw e;
        }
        metrics.missingTokens ||= g.inputTokens == null || g.outputTokens == null;
        metrics.inputTokens += g.inputTokens ?? 0;
        metrics.outputTokens += g.outputTokens ?? 0;
        metrics.model = g.model || metrics.model;
        return g;
      },
    });
    metrics.cacheHits = res.items.filter((i) => i.status === 'cached').length;
    if (!body.cacheOnly && res.items.some((i) => i.status === 'ok' && i.summary)) {
      ctx.broadcast({ type: 'cache_changed', scope: 'file' });
    }
    if (res.items.length > 0 && res.items.every((i) => i.status === 'error')) {
      metrics.outcome = 'error';
      metrics.errorCode = res.items[0]?.reason ?? 'provider_error';
    } else {
      metrics.outcome = 'ok';
    }
    return res;
  } finally {
    release();
  }
}

export async function buildTaskPrompt(
  c: Ctx,
  rctx: AiRouteContext,
  body: PromptTextRunRequest,
  signal: AbortSignal,
): Promise<BuiltTaskPrompt> {
  const { ctx, deps } = rctx;
  if (body.task === 'commit') {
    const m = ctx.machines.get(body.machine);
    if (!m) throw unknownMachine();
    if (m.state().status !== 'ready') throw offline();
    // The settings (ai.commit.*): the format, the user's instructions, the
    // language (else the interface's), the recent commits shown and how much
    // of the staged diff is sent.
    const cs = commitSettings(ctx.settings);
    const [staged, history] = await Promise.all([
      collectStagedDiff(ctx, m, body.repo, signal, { maxDiffBytes: cs.maxDiffBytes }),
      collectRecentSubjects(ctx, m, body.repo, cs.historyCommits, signal),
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
    return {
      system: prompt.system,
      user: prompt.user,
      truncated: staged.truncated || undefined,
      stagedFiles: staged.stagedFiles,
    };
  }
  if (body.task === 'explain') {
    const prompt = buildExplainPrompt(body);
    return { system: prompt.system, user: prompt.user };
  }
  if (body.task === 'translate') {
    const translateNonce = generatePromptNonce();
    const prompt = buildTranslatePrompt(body, translateNonce);
    return { system: prompt.system, user: prompt.user, translateNonce };
  }
  const prompt = buildPolishPrompt(body, await deps.store.listHabits(habitsUser(c.var.who), deps.now()));
  return { system: prompt.system, user: prompt.user };
}

export function postProcessTextOutput(task: PromptTextRunRequest['task'], text: string, translateNonce?: string): string {
  if (task === 'translate') return sanitizeTranslateOutput(text, translateNonce);
  if (task === 'polish') return stripThinkingBlocks(text);
  return text;
}

/** Runs a text task on exec. prompt builds the task's prompt once, inside
 * the first attempt's slot, and gives it again to its backup's. */
export async function executeTextTask(
  rctx: AiRouteContext,
  exec: TextExec,
  body: PromptTextRunRequest,
  prompt: () => Promise<BuiltTaskPrompt>,
  signal: AbortSignal,
  started: number,
  metrics: RunMetrics,
): Promise<TextRunResponse> {
  const { deps } = rctx;
  const release = exec.lane.acquire();
  try {
    const { system, user, truncated, stagedFiles, translateNonce } = await prompt();
    metrics.invoked = true;
    const gen = await exec.invoke({
      task: body.task,
      model: exec.model,
      system,
      user,
      maxOutputTokens: deps.limits.maxOutputTokens[body.task],
      signal,
    });

    metrics.missingTokens = gen.inputTokens == null || gen.outputTokens == null;
    metrics.inputTokens = gen.inputTokens ?? 0;
    metrics.outputTokens = gen.outputTokens ?? 0;
    metrics.model = gen.model || exec.model;
    const text = postProcessTextOutput(body.task, gen.text, translateNonce);
    metrics.outcome = 'ok';

    return {
      task: body.task,
      provider: exec.provider,
      model: metrics.model,
      text,
      ...(truncated ? { truncated } : {}),
      ...(stagedFiles !== undefined ? { stagedFiles } : {}),
      ...(metrics.inputTokens > 0 || metrics.outputTokens > 0
        ? { usage: { inputTokens: metrics.inputTokens, outputTokens: metrics.outputTokens } }
        : {}),
      durationMs: Math.max(0, deps.now() - started),
    };
  } finally {
    release();
  }
}
