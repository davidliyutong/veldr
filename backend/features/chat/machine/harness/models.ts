// Maintained model context-window limits and variant helpers used by
// AgentHarnessCompiler. Always prefers runtime-reported model metadata when
// available and fails closed (returns undefined) for unknown models so we
// never advertise a context window larger than the provider supports.
import type { CoreHarnessConfig } from './types.ts';

/** Known Codex / OpenAI model maximum context windows (in tokens).
 * Prefix/exact entries ordered from most specific to least specific. */
export const CODEX_MODEL_MAX_WINDOWS: ReadonlyArray<readonly [string, number]> = [
  // 1M-class models
  ['gpt-5.4', 1_000_000],
  ['gpt-4.1', 1_000_000],
  // 400k-class Codex / GPT-5 models
  ['gpt-5.3-codex', 400_000],
  ['gpt-5.3', 400_000],
  ['gpt-5.2-codex', 400_000],
  ['gpt-5.2', 400_000],
  ['gpt-5.1-codex', 400_000],
  ['gpt-5.1', 400_000],
  ['gpt-5-codex', 400_000],
  ['gpt-5', 400_000],
  // 200k-class reasoning / mini Codex models
  ['codex-mini', 200_000],
  ['o4-mini', 200_000],
  ['o3', 200_000],
  // 128k-class models
  ['gpt-4o', 128_000],
];

/** Resolves the maximum supported context window for a Codex model. Prefers a
 * positive runtime-reported value (e.g. from Codex `model/list` if provided);
 * falls back to CODEX_MODEL_MAX_WINDOWS; returns undefined when unknown. */
export function codexModelMaxWindow(model?: string, runtimeMax?: number): number | undefined {
  if (typeof runtimeMax === 'number' && Number.isFinite(runtimeMax) && runtimeMax > 0) {
    return Math.trunc(runtimeMax);
  }
  if (!model || !model.trim()) return undefined;
  let norm = model.trim().toLowerCase();
  const slash = norm.indexOf('/');
  if (slash >= 0) norm = norm.slice(slash + 1);
  for (const [prefix, limit] of CODEX_MODEL_MAX_WINDOWS) {
    if (norm === prefix || norm.startsWith(`${prefix}-`) || norm.startsWith(`${prefix}.`)) {
      return limit;
    }
  }
  return undefined;
}

/** Extracts an optional runtime context-window limit from a Codex app-server
 * Model object (future-proof for newer app-server builds that expose it). */
export function runtimeCodexModelMaxWindow(modelObj: unknown): number | undefined {
  if (!modelObj || typeof modelObj !== 'object') return undefined;
  const o = modelObj as Record<string, unknown>;
  for (const key of ['contextWindow', 'context_window', 'maxContextTokens', 'max_context_tokens', 'modelContextWindow'] as const) {
    const v = o[key];
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) return Math.trunc(v);
  }
  return undefined;
}

export interface CodexContextLimits {
  readonly modelContextWindow?: number;
  readonly modelAutoCompactTokenLimit?: number;
  readonly contextStatus: 'native' | 'unsupported';
  readonly contextDetail?: string;
  readonly compactStatus: 'native' | 'unsupported';
  readonly compactDetail?: string;
}

/** Computes clamped Codex `model_context_window` and
 * `model_auto_compact_token_limit` for `model`. When the target model's max
 * window is unknown and a cap/ratio was requested, emits NEITHER field and
 * reports `unsupported` so Codex never assumes space the provider rejects. */
export function resolveCodexContextLimits(model: string | undefined, core: CoreHarnessConfig, runtimeMax?: number): CodexContextLimits {
  const wantWindow =
    typeof core.contextWindowTokens === 'number' && core.contextWindowTokens > 0 ? Math.trunc(core.contextWindowTokens) : 0;
  const wantRatio = typeof core.autoCompactRatio === 'number' && core.autoCompactRatio > 0 ? core.autoCompactRatio : 0;
  const maxWin = codexModelMaxWindow(model, runtimeMax);

  if (wantWindow === 0 && wantRatio === 0) {
    return {
      contextStatus: 'native',
      contextDetail: 'default',
      compactStatus: 'native',
      compactDetail: 'default',
    };
  }

  if (maxWin === undefined) {
    return {
      contextStatus: wantWindow > 0 ? 'unsupported' : 'native',
      contextDetail: wantWindow > 0 ? 'unknown_model_max_window' : 'default',
      compactStatus: wantRatio > 0 ? 'unsupported' : 'native',
      compactDetail: wantRatio > 0 ? 'unknown_model_max_window' : 'default',
    };
  }

  const effective = wantWindow > 0 ? Math.min(wantWindow, maxWin) : maxWin;
  const modelContextWindow = wantWindow > 0 ? effective : undefined;
  const modelAutoCompactTokenLimit = wantRatio > 0 ? Math.floor(effective * wantRatio) : undefined;

  return {
    ...(modelContextWindow !== undefined ? { modelContextWindow } : {}),
    ...(modelAutoCompactTokenLimit !== undefined ? { modelAutoCompactTokenLimit } : {}),
    contextStatus: 'native',
    contextDetail:
      modelContextWindow !== undefined
        ? modelContextWindow < wantWindow
          ? `clamped:${modelContextWindow}`
          : `${modelContextWindow}`
        : 'default',
    compactStatus: 'native',
    compactDetail: modelAutoCompactTokenLimit !== undefined ? `${modelAutoCompactTokenLimit}` : 'default',
  };
}

/** Whether a concrete Claude model id/alias supports the `[1m]` 1M context suffix.
 * Never matches `'default'` because `'default[1m]'` is not a valid Claude Code model id. */
export function claudeSupports1m(model: string): boolean {
  const m = model.trim().toLowerCase();
  if (!m) return false;
  if (m.endsWith('[1m]')) return true;
  if (m === 'sonnet' || m === 'opus') return true;
  return /^claude-(?:sonnet|opus)-(?:4|5)(?:[.-]|$)/.test(m) || /^claude-(?:4|5)-/.test(m);
}

/** Resolves Claude's effective model when `contextWindowTokens >= 1_000_000`.
 * Leaves `effectiveModel` unset when `model` is omitted or `'default'` so we
 * never hijack the user's default model (e.g. Opus) to `'sonnet[1m]'` or emit
 * an invalid `'default[1m]'` id before a concrete model is resolved. */
export function resolveClaudeModel(
  model: string | undefined,
  contextWindowTokens: number | undefined,
): { effectiveModel?: string; applied1m: boolean; status: 'native' | 'unsupported'; detail: string } {
  const want = typeof contextWindowTokens === 'number' && contextWindowTokens > 0 ? Math.trunc(contextWindowTokens) : 0;
  const trimmed = model?.trim() ?? '';
  if (want === 0) {
    return { ...(trimmed ? { effectiveModel: trimmed } : {}), applied1m: false, status: 'native', detail: 'default' };
  }
  if (want >= 1_000_000) {
    if (!trimmed || trimmed.toLowerCase() === 'default') {
      return { applied1m: false, status: 'unsupported', detail: 'model_default_pending' };
    }
    if (claudeSupports1m(trimmed)) {
      const effectiveModel = trimmed.toLowerCase().endsWith('[1m]') ? trimmed : `${trimmed}[1m]`;
      return { effectiveModel, applied1m: true, status: 'native', detail: effectiveModel };
    }
    return { effectiveModel: trimmed, applied1m: false, status: 'unsupported', detail: 'model_no_1m_variant' };
  }
  return {
    ...(trimmed ? { effectiveModel: trimmed } : {}),
    applied1m: false,
    status: 'unsupported',
    detail: 'arbitrary_window_unsupported',
  };
}
