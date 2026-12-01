// HTTP client and wire types for the AI assistant (/api/p/ai/*). Which
// provider and model a task uses is its purpose in the AI provider
// registry (web/src/ai); a failure of a provider carries what the provider
// said (detail), which the error's text shows after the code's.
import { answer, failureCode, jsonInit, PluginError, type AnswerBody } from '../../lib/pluginApi';
import { hasMessage, t, type MessageKey } from '../../i18n';
import { ProviderError, useProviders } from '../../ai/providers';
import { nameOf } from '../../ai/labels';
import type { ProviderErrorDetail } from '../../ai/types';

export class AiError extends PluginError {
  constructor(
    code: string,
    message: string,
    readonly detail?: ProviderErrorDetail,
  ) {
    super(code, message);
  }
}
const fail = (r: Response, j: AnswerBody) =>
  new AiError(
    failureCode(r, j),
    j.message ?? r.statusText,
    j.detail && typeof j.detail === 'object' ? (j.detail as ProviderErrorDetail) : undefined,
  );

export type AiTextTask = 'commit' | 'review' | 'explain' | 'translate' | 'polish';
export type AiTaskKind = AiTextTask | 'complete' | 'speech';
export type UsageRange = '7d' | '30d' | '90d' | '365d' | 'all';

export interface TaskAvailability {
  ready: boolean;
  /** The registry entry's id ('' when none is chosen). */
  provider: string;
  providerType?: string;
  model: string;
  reason?: string;
  cloud: boolean;
}

export type ModelInstallState = 'not_installed' | 'downloading' | 'verifying' | 'installed' | 'error';

export interface ModelStatusView {
  id: string;
  role: 'fim' | 'text' | 'asr' | 'vad';
  title: string;
  version: string;
  sizeBytes: number;
  license: string;
  url: string;
  sha256: string;
  state: ModelInstallState;
  receivedBytes?: number;
  totalBytes?: number;
  error?: string;
  installedVersion?: string;
  recommendedFor?: 'gpu' | 'cpu';
}

export type RuntimeInstallState = 'bundled' | 'installed' | 'downloading' | 'verifying' | 'not_installed' | 'unsupported';

export interface RuntimeInstallStatus {
  platform: string | null;
  supported: boolean;
  version: string;
  state: RuntimeInstallState;
  path?: string;
  sizeBytes?: number;
  received?: number;
  total?: number;
  error?: string;
  canInstall: boolean;
  canRemove: boolean;
}

export interface AiStatusResponse {
  tasks: Record<AiTaskKind, TaskAvailability>;
  engines: {
    llama: { available: boolean; activeBackend?: 'metal' | 'cuda' | 'cpu'; fallback?: boolean; fallbackReason?: string; reason?: string };
    speech: { available: boolean; activeBackend?: 'metal' | 'cuda' | 'cpu'; fallback?: boolean; fallbackReason?: string; reason?: string };
  };
  runtime?: RuntimeInstallStatus;
  models: ModelStatusView[];
  cache: {
    entries: number;
    bytes: number;
    maxBytes: number;
    ttlDays: number;
  };
}

export interface TextRunResponse {
  task: 'commit' | 'explain' | 'translate' | 'polish' | 'complete';
  provider: string;
  model: string;
  text: string;
  /** A completion's id, which its events name (events.ts). */
  completionId?: string;
  truncated?: boolean;
  stagedFiles?: number;
  modelVersion?: string;
  usage?: { inputTokens?: number; outputTokens?: number };
  durationMs: number;
}

export interface UsageTotals {
  requests: number;
  ok: number;
  error: number;
  cancel: number;
  cacheHits: number;
  inputTokens: number;
  outputTokens: number;
  audioMs: number;
  durationMs: number;
  costUsdMicros: number;
}

export interface AiUsageResponse {
  range: UsageRange;
  totals: UsageTotals;
  byDay: Array<UsageTotals & { day: string }>;
  byTask: Array<UsageTotals & { task: string }>;
  byModel: Array<UsageTotals & { provider: string; model: string }>;
}

export interface AiCacheSummary {
  totalEntries: number;
  totalBytes: number;
  maxBytes: number;
  ttlDays: number;
  scopes: Array<{ machine: string; repo: string; entries: number; bytes: number }>;
}

/** A file's cached review explanations (`GET /api/p/ai/cache?machine=&repo=`). */
export interface AiCacheFile {
  path: string;
  entries: number;
  bytes: number;
  /** ms since the epoch */
  lastAccessedAt: number;
}

export interface AiCacheFilesResponse extends AiCacheSummary {
  /** Sorted by path, at most 500. */
  files: AiCacheFile[];
  filesTruncated: boolean;
}

export interface ClearCacheInput {
  scope: 'all' | 'machine' | 'repo' | 'file' | 'hunk';
  machine?: string;
  repo?: string;
  path?: string;
  hunkDigest?: string;
}

export interface ReviewHunkInput {
  hunkId: string;
  contentHash: string;
  contextHash: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  diffText: string;
  contextBefore?: string;
  contextAfter?: string;
  binary?: boolean;
  tooLarge?: boolean;
}

export interface ReviewFileInput {
  path: string;
  mode?: 'worktree' | 'staged' | 'commit' | 'compare';
  rev?: string;
  rev2?: string;
  binary?: boolean;
  tooLarge?: boolean;
  hunks: ReviewHunkInput[];
}

/** `ok` computed for this request, `cached` read from the hub's cache,
 * `joined` computed by a concurrent identical request (shown like `ok`). */
export type ReviewItemStatus = 'ok' | 'cached' | 'joined' | 'unavailable' | 'error';

export interface ReviewItemResult {
  path: string;
  hunkId: string;
  contentHash: string;
  status: ReviewItemStatus;
  summary?: string;
  reason?: string;
  /** The model that wrote the explanation. */
  model?: string;
  /** When a cached explanation was written (ms since the epoch). */
  createdAt?: number;
}

export interface ReviewRunResponse {
  task: 'review';
  provider: string;
  model: string;
  promptVersion: string;
  items: ReviewItemResult[];
  durationMs: number;
}

export function defaultTargetLanguage(uiLocale: string, settingValue?: string): string {
  const custom = (settingValue ?? '').trim();
  if (custom) return custom;
  if (uiLocale.toLowerCase().startsWith('zh')) return 'zh-CN';
  return 'en';
}

/** A failure as the user reads it: the assistant's text for the code (else
 * the registry's), then which provider and model, and what the provider
 * said (its HTTP status and message). */
export function aiErrorText(e: unknown): string {
  if (!(e instanceof PluginError)) return e instanceof Error && e.message ? e.message : t('ai.error.failed');
  const own = `ai.error.${e.code}`;
  const reg = `aiProviders.error.${e.code}`;
  const head = hasMessage(own) ? t(own as MessageKey) : hasMessage(reg) ? t(reg as MessageKey) : e.message || e.code;
  const d = e instanceof AiError || e instanceof ProviderError ? e.detail : undefined;
  if (!d) return head;
  const name = (id: string) => {
    const p = useProviders.getState().providers.find((x) => x.id === id);
    return p ? nameOf(p) : id;
  };
  const who = [d.provider ? name(d.provider) : '', d.model].filter(Boolean).join(' · ');
  const said = [d.status ? `HTTP ${d.status}` : '', d.message ?? d.upstreamCode ?? ''].filter(Boolean).join(': ');
  return [head, who && `(${who})`, said && `— ${said}`].filter(Boolean).join(' ');
}

export function reasonText(code?: string): string {
  if (!code) return '';
  return aiErrorText(new AiError(code, code));
}

function postInit(body: unknown, signal?: AbortSignal): RequestInit {
  return { ...jsonInit('POST', body), signal };
}

function deleteInit(body: unknown, signal?: AbortSignal): RequestInit {
  return { ...jsonInit('DELETE', body), signal };
}

/** The reasons a task cannot run that its settings fix (a model to choose,
 * a provider to turn on or sign in to, a model to download). */
const FIXED_IN_SETTINGS = new Set([
  'not_configured',
  'provider_missing',
  'provider_disabled',
  'model_unavailable',
  'auth_required',
  'model_not_installed',
]);
export const fixedInSettings = (code: string | undefined): boolean => !!code && FIXED_IN_SETTINGS.has(code);

/** Opens Settings › AI at the purpose of task (its model). */
export function openTaskSettings(task: AiTaskKind): void {
  void import('../../state/store').then(({ useStore }) =>
    useStore.getState().openSettings({ page: 'aiproviders', row: `purpose.ai.${task}` }),
  );
}

/** What a task's button says while the task cannot run: why, and that a
 * click opens its settings when they fix it. */
export function notReadyTitle(task: AiTaskKind, reason: string | undefined): string {
  const why = reasonText(reason ?? 'not_configured');
  return fixedInSettings(reason ?? 'not_configured') ? `${why} ${t('ai.setupHint', { task: taskLabel(task) })}` : why;
}

export const aiApi = {
  status: async (signal?: AbortSignal): Promise<AiStatusResponse> =>
    answer<AiStatusResponse>(await fetch('/api/p/ai/status', { signal }), fail),

  runCommit: async (params: { machine: string; repo: string; language?: string }, signal?: AbortSignal): Promise<TextRunResponse> =>
    answer<TextRunResponse>(await fetch('/api/p/ai/run', postInit({ task: 'commit', ...params }, signal)), fail),

  runExplain: async (
    params: {
      text: string;
      language?: string;
      filePath?: string;
      codeLanguage?: string;
      surrounding?: { before?: string; after?: string };
    },
    signal?: AbortSignal,
  ): Promise<TextRunResponse> =>
    answer<TextRunResponse>(await fetch('/api/p/ai/run', postInit({ task: 'explain', ...params }, signal)), fail),

  runTranslate: async (
    params: { text: string; targetLanguage: string; sourceHint?: 'code_comment' | 'chat_message' | 'text'; codeLanguage?: string },
    signal?: AbortSignal,
  ): Promise<TextRunResponse> =>
    answer<TextRunResponse>(await fetch('/api/p/ai/run', postInit({ task: 'translate', ...params }, signal)), fail),

  runPolish: async (
    params: { text: string; language?: string; surface?: 'terminal' | 'chat' | 'editor'; context?: string },
    signal?: AbortSignal,
  ): Promise<TextRunResponse> =>
    answer<TextRunResponse>(await fetch('/api/p/ai/run', postInit({ task: 'polish', ...params }, signal)), fail),

  runComplete: async (
    params: {
      filePath?: string;
      codeLanguage?: string;
      prefix: string;
      suffix?: string;
      maxTokens?: number;
      multiline?: boolean;
      sessionId?: string;
    },
    signal?: AbortSignal,
  ): Promise<TextRunResponse> =>
    answer<TextRunResponse>(await fetch('/api/p/ai/run', postInit({ task: 'complete', ...params }, signal)), fail),

  runReview: async (
    params: {
      machine: string;
      repo: string;
      language?: string;
      scope: 'hunk' | 'file' | 'batch';
      cacheOnly?: boolean;
      files: ReviewFileInput[];
    },
    signal?: AbortSignal,
  ): Promise<ReviewRunResponse> =>
    answer<ReviewRunResponse>(await fetch('/api/p/ai/run', postInit({ task: 'review', ...params }, signal)), fail),

  models: async (signal?: AbortSignal): Promise<{ models: ModelStatusView[] }> =>
    answer<{ models: ModelStatusView[] }>(await fetch('/api/p/ai/models', { signal }), fail),

  installModel: async (id: string, signal?: AbortSignal): Promise<ModelStatusView> =>
    answer<ModelStatusView>(await fetch(`/api/p/ai/models/${encodeURIComponent(id)}/install`, { method: 'POST', signal }), fail),

  cancelModelInstall: async (id: string, signal?: AbortSignal): Promise<{ ok: boolean; cancelled: boolean }> =>
    answer<{ ok: boolean; cancelled: boolean }>(
      await fetch(`/api/p/ai/models/${encodeURIComponent(id)}/install`, { method: 'DELETE', signal }),
      fail,
    ),

  removeModel: async (id: string, signal?: AbortSignal): Promise<{ ok: boolean; removed: boolean }> =>
    answer<{ ok: boolean; removed: boolean }>(
      await fetch(`/api/p/ai/models/${encodeURIComponent(id)}`, { method: 'DELETE', signal }),
      fail,
    ),

  installRuntime: async (signal?: AbortSignal): Promise<RuntimeInstallStatus> =>
    answer<RuntimeInstallStatus>(await fetch('/api/p/ai/runtime/install', { method: 'POST', signal }), fail),

  cancelRuntimeInstall: async (signal?: AbortSignal): Promise<{ ok?: boolean; cancelled: boolean }> =>
    answer<{ ok?: boolean; cancelled: boolean }>(await fetch('/api/p/ai/runtime/install', { method: 'DELETE', signal }), fail),

  removeRuntime: async (signal?: AbortSignal): Promise<{ ok?: boolean; removed: boolean }> =>
    answer<{ ok?: boolean; removed: boolean }>(await fetch('/api/p/ai/runtime', { method: 'DELETE', signal }), fail),

  /** Loads the local completion model ahead of the first completion. */
  warmComplete: async (signal?: AbortSignal): Promise<{ state: 'ready' | 'loading' | 'unavailable'; reason?: string }> =>
    answer(await fetch('/api/p/ai/complete/warm', postInit({}, signal)), fail),

  stats: async (range: UsageRange, signal?: AbortSignal): Promise<AiStatsResponse> =>
    answer<AiStatsResponse>(await fetch(`/api/p/ai/stats?range=${encodeURIComponent(range)}`, { signal }), fail),

  usage: async (range: UsageRange, signal?: AbortSignal): Promise<AiUsageResponse> =>
    answer<AiUsageResponse>(await fetch(`/api/p/ai/usage?range=${encodeURIComponent(range)}`, { signal }), fail),

  cache: async (signal?: AbortSignal): Promise<AiCacheSummary> => answer<AiCacheSummary>(await fetch('/api/p/ai/cache', { signal }), fail),

  /** A repository's cached review explanations per file, only `paths` when given (at most 64). */
  cacheFiles: async (machine: string, repo: string, paths: readonly string[] = [], signal?: AbortSignal): Promise<AiCacheFilesResponse> => {
    const q = new URLSearchParams({ machine, repo });
    for (const p of paths) q.append('path', p);
    return answer<AiCacheFilesResponse>(await fetch(`/api/p/ai/cache?${q}`, { signal }), fail);
  },

  clearCache: async (input: ClearCacheInput, signal?: AbortSignal): Promise<{ ok: boolean; removed: number }> =>
    answer<{ ok: boolean; removed: number }>(await fetch('/api/p/ai/cache', deleteInit(input, signal)), fail),

  /** The user's last dictations, which polishing learns from. */
  habits: async (signal?: AbortSignal): Promise<DictationHabitsResponse> =>
    answer<DictationHabitsResponse>(await fetch('/api/p/ai/dictation/habits', { signal }), fail),

  addHabit: async (habit: Omit<DictationHabit, 'at'>, signal?: AbortSignal): Promise<void> => {
    await answer(await fetch('/api/p/ai/dictation/habits', postInit(habit, signal)), fail);
  },

  clearHabits: async (signal?: AbortSignal): Promise<{ removed: number }> =>
    answer<{ removed: number }>(await fetch('/api/p/ai/dictation/habits', { method: 'DELETE', signal }), fail),
};

/** A dictation the user kept: what was heard and what they kept of it. */
export interface DictationHabit {
  surface: 'chat' | 'terminal' | 'editor';
  raw: string;
  final: string;
  at: number;
}

export interface DictationHabitsResponse {
  habits: DictationHabit[];
  /** How many are kept, at most, and for how many days. */
  limit: number;
  days: number;
}

const utf8Encoder = new TextEncoder();

function codePointUtf8Bytes(cp: number): number {
  if (cp <= 0x7f) return 1;
  if (cp <= 0x7ff) return 2;
  if (cp <= 0xffff) return 3;
  return 4;
}

/** Returns the longest prefix of `text` whose UTF-8 encoding is <= `maxBytes`,
 * without splitting multi-byte characters or UTF-16 surrogate pairs. */
export function sliceUtf8Head(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return '';
  if (utf8Encoder.encode(text).byteLength <= maxBytes) return text;
  let bytes = 0;
  let i = 0;
  while (i < text.length) {
    const cp = text.codePointAt(i)!;
    const w = codePointUtf8Bytes(cp);
    if (bytes + w > maxBytes) break;
    bytes += w;
    i += cp > 0xffff ? 2 : 1;
  }
  return text.slice(0, i);
}

/** Returns the longest suffix of `text` whose UTF-8 encoding is <= `maxBytes`,
 * without splitting multi-byte characters or UTF-16 surrogate pairs. */
export function sliceUtf8Tail(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return '';
  if (utf8Encoder.encode(text).byteLength <= maxBytes) return text;
  let bytes = 0;
  let i = text.length;
  while (i > 0) {
    let prev = i - 1;
    const cu = text.charCodeAt(prev);
    // Walk back across UTF-16 surrogate pair when low surrogate is preceded by high surrogate.
    if (cu >= 0xdc00 && cu <= 0xdfff && prev > 0) {
      const hi = text.charCodeAt(prev - 1);
      if (hi >= 0xd800 && hi <= 0xdbff) prev--;
    }
    const cp = text.codePointAt(prev)!;
    const w = codePointUtf8Bytes(cp);
    if (bytes + w > maxBytes) break;
    bytes += w;
    i = prev;
  }
  return text.slice(i);
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
}

export function formatUsdMicros(micros: number): string {
  if (micros <= 0) return '$0.00';
  const usd = micros / 1_000_000;
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

export function formatTokensCount(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}

export function taskLabel(task: string): string {
  const key = `ai.task.${task}` as MessageKey;
  return t(key);
}

/** Inline completion's counters over a range (GET /stats). */
export interface CompleteTotals {
  requests: number;
  ok: number;
  empty: number;
  cancel: number;
  error: number;
  timeout: number;
  shown: number;
  accepted: number;
  partial: number;
  rejected: number;
  ignored: number;
  acceptedChars: number;
  outputChars: number;
  inputTokens: number;
  outputTokens: number;
  promptBytes: number;
  /** Requests per latency bucket (under 100, 200, 400 … 6400 ms, more). */
  latency: number[];
  p50Ms?: number;
  p90Ms?: number;
  avgMs?: number;
}

export interface SpeechTotals {
  sessions: number;
  ok: number;
  error: number;
  cancel: number;
  audioMs: number;
  chars: number;
  inserts: number;
  insertedChars: number;
  undos: number;
  polished: number;
  bySurface: Record<'chat' | 'terminal' | 'editor', { inserts: number; undos: number }>;
  latency: number[];
  p50Ms?: number;
  p90Ms?: number;
  avgMs?: number;
}

export interface AiStatsResponse {
  range: UsageRange;
  complete: { totals: CompleteTotals; byModel: (CompleteTotals & { provider: string; model: string })[] };
  speech: SpeechTotals;
}
