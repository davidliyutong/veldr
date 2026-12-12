// HTTP client and wire types for the AI assistant (/api/p/ai/*). Which
// provider and model a task uses is its purpose in the AI provider
// registry (web/src/ai); a failure of a provider carries which entry and
// model and what the provider or its agent said (detail: a usage limit and
// when it resets, a refused key), which the error's text shows after the
// code's.
import { answer, ApiError, errorText, failureCode, failureDetail, jsonInit, request, withDetail, type AnswerBody } from '../../lib/api';
import { t, type MessageKey } from '../../i18n';
import { ProviderError, providerFailureText, providerInfoOf, useProviders } from '../../ai/providers';
import { nameOf } from '../../ai/labels';

/** A failure of the assistant's routes: a provider's failure, with which
 * entry and model (ProviderError's provider) and what was said (detail). */
export class AiError extends ProviderError {}

const fail = (r: Response, j: AnswerBody) =>
  new AiError(failureCode(r, j), j.message ?? r.statusText, providerInfoOf(j), failureDetail(j), r.status);

export type AiTextTask = 'commit' | 'review' | 'explain' | 'translate' | 'polish';
export type AiTaskKind = AiTextTask | 'complete' | 'speech';
export type UsageRange = '7d' | '30d' | '90d' | '365d' | 'all';
export type SubscriptionIsolation = 'strict' | 'ephemeral_home' | 'opt_in';

/** The task's own choice that its backup stands in for, and why (a reason's code). */
export interface FallbackFrom {
  provider: string;
  model: string;
  reason: string;
}

/** What a task runs on now: its purpose's own choice, or its backup's while
 * that cannot be used (fallbackFrom). Not ready, its own choice and why. */
export interface TaskAvailability {
  ready: boolean;
  /** The registry entry's id ('' when none is chosen). */
  provider: string;
  providerType?: string;
  isolation?: SubscriptionIsolation;
  model: string;
  reason?: string;
  cloud: boolean;
  fallbackFrom?: FallbackFrom;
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
  /** Set when the backup answered (provider and model are the backup's). */
  fallbackFrom?: FallbackFrom;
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
  /** What the provider said about an `error` item's failure. */
  detail?: string;
  /** The registry entry that wrote the explanation: the response's
   * provider (set by aiApi.runReview on items with a summary), or the
   * purpose's backup's for a cacheOnly lookup the backup explained. */
  provider?: string;
  /** The purpose's backup wrote it in place of the purpose's own choice. */
  fallback?: boolean;
  /** The model that wrote the explanation: the one the provider reported,
   * else the one the purpose names. */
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
  /** Set when the backup explained the hunks (provider and model are the backup's). */
  fallbackFrom?: FallbackFrom;
}

export function defaultTargetLanguage(uiLocale: string, settingValue?: string): string {
  const custom = (settingValue ?? '').trim();
  if (custom) return custom;
  if (uiLocale.toLowerCase().startsWith('zh')) return 'zh-CN';
  return 'en';
}

/** An entry's name in the registry, else its id. */
export function entryName(id: string): string {
  const p = useProviders.getState().providers.find((x) => x.id === id);
  return p ? nameOf(p) : id;
}

/** Between the entry's name and the model in sourceLabel. */
const SOURCE_SEPARATOR = ' · ';

/** Which entry and model wrote a result, as people read it ("OpenAI ·
 * gpt-4.1-mini"): the entry's name, and the model when it is known (an
 * agent on its own default model may name none), marked when the task's
 * backup wrote it. '' when neither is known. */
export function sourceLabel(provider: string | undefined, model: string | undefined, fallback = false): string {
  const label = [provider ? entryName(provider) : '', model ?? ''].filter(Boolean).join(SOURCE_SEPARATOR);
  return label && fallback ? t('ai.source.fallback', { source: label }) : label;
}

/** The items of a review response, each explanation with the entry that
 * wrote it: the response's (the cache's key holds the entry), or the
 * backup's that a cacheOnly lookup names on the item. */
function withProvider(res: ReviewRunResponse): ReviewRunResponse {
  return {
    ...res,
    items: res.items.map((i) => {
      if (!i.summary) return i;
      if (i.provider) return i.provider === res.provider ? i : { ...i, fallback: true };
      return { ...i, provider: res.provider, ...(res.fallbackFrom ? { fallback: true } : {}) };
    }),
  };
}

/** A failure as the user reads it: the assistant's text for the code (else
 * the registry's, else the common one), then which provider and model, and
 * what the provider or its agent said (its HTTP status and message: their
 * own words about the user's request, such as a usage limit's). */
export function aiErrorText(e: unknown): string {
  if (!(e instanceof ApiError)) return e instanceof Error && e.message ? errorText(e) : t('ai.error.failed');
  return providerFailureText(e, entryName, 'ai.error', 'aiProviders.error');
}

/** Why a reviewed hunk has no explanation: its reason's text, with what
 * the provider said when it failed. */
export function reviewItemText(reason: string, detail?: string): string {
  return withDetail(reasonText(reason), detail);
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
  'opt_in_required',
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

/** The assistant's routes (backend/features/ai). */
const BASE = '/api/p/ai';
const RUN_URL = `${BASE}/run`;
const CACHE_URL = `${BASE}/cache`;
const HABITS_URL = `${BASE}/dictation/habits`;
const RUNTIME_URL = `${BASE}/runtime`;
const modelUrl = (id: string) => `${BASE}/models/${encodeURIComponent(id)}`;

export const aiApi = {
  status: async (signal?: AbortSignal): Promise<AiStatusResponse> =>
    answer<AiStatusResponse>(await request(`${BASE}/status`, { signal }), fail),

  runCommit: async (params: { machine: string; repo: string; language?: string }, signal?: AbortSignal): Promise<TextRunResponse> =>
    answer<TextRunResponse>(await request(RUN_URL, postInit({ task: 'commit', ...params }, signal)), fail),

  runExplain: async (
    params: {
      text: string;
      language?: string;
      filePath?: string;
      codeLanguage?: string;
      surrounding?: { before?: string; after?: string };
    },
    signal?: AbortSignal,
  ): Promise<TextRunResponse> => answer<TextRunResponse>(await request(RUN_URL, postInit({ task: 'explain', ...params }, signal)), fail),

  runTranslate: async (
    params: { text: string; targetLanguage: string; sourceHint?: 'code_comment' | 'chat_message' | 'text'; codeLanguage?: string },
    signal?: AbortSignal,
  ): Promise<TextRunResponse> => answer<TextRunResponse>(await request(RUN_URL, postInit({ task: 'translate', ...params }, signal)), fail),

  runPolish: async (
    params: { text: string; language?: string; surface?: 'terminal' | 'chat' | 'editor'; context?: string },
    signal?: AbortSignal,
  ): Promise<TextRunResponse> => answer<TextRunResponse>(await request(RUN_URL, postInit({ task: 'polish', ...params }, signal)), fail),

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
  ): Promise<TextRunResponse> => answer<TextRunResponse>(await request(RUN_URL, postInit({ task: 'complete', ...params }, signal)), fail),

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
    withProvider(await answer<ReviewRunResponse>(await request(RUN_URL, postInit({ task: 'review', ...params }, signal)), fail)),

  models: async (signal?: AbortSignal): Promise<{ models: ModelStatusView[] }> =>
    answer<{ models: ModelStatusView[] }>(await request(`${BASE}/models`, { signal }), fail),

  installModel: async (id: string, signal?: AbortSignal): Promise<ModelStatusView> =>
    answer<ModelStatusView>(await request(`${modelUrl(id)}/install`, { method: 'POST', signal }), fail),

  cancelModelInstall: async (id: string, signal?: AbortSignal): Promise<{ ok: boolean; cancelled: boolean }> =>
    answer<{ ok: boolean; cancelled: boolean }>(await request(`${modelUrl(id)}/install`, { method: 'DELETE', signal }), fail),

  removeModel: async (id: string, signal?: AbortSignal): Promise<{ ok: boolean; removed: boolean }> =>
    answer<{ ok: boolean; removed: boolean }>(await request(modelUrl(id), { method: 'DELETE', signal }), fail),

  installRuntime: async (signal?: AbortSignal): Promise<RuntimeInstallStatus> =>
    answer<RuntimeInstallStatus>(await request(`${RUNTIME_URL}/install`, { method: 'POST', signal }), fail),

  cancelRuntimeInstall: async (signal?: AbortSignal): Promise<{ ok?: boolean; cancelled: boolean }> =>
    answer<{ ok?: boolean; cancelled: boolean }>(await request(`${RUNTIME_URL}/install`, { method: 'DELETE', signal }), fail),

  removeRuntime: async (signal?: AbortSignal): Promise<{ ok?: boolean; removed: boolean }> =>
    answer<{ ok?: boolean; removed: boolean }>(await request(RUNTIME_URL, { method: 'DELETE', signal }), fail),

  /** Loads the local completion model ahead of the first completion. */
  warmComplete: async (signal?: AbortSignal): Promise<{ state: 'ready' | 'loading' | 'unavailable'; reason?: string }> =>
    answer(await request(`${BASE}/complete/warm`, postInit({}, signal)), fail),

  stats: async (range: UsageRange, signal?: AbortSignal): Promise<AiStatsResponse> =>
    answer<AiStatsResponse>(await request(`${BASE}/stats?range=${encodeURIComponent(range)}`, { signal }), fail),

  usage: async (range: UsageRange, signal?: AbortSignal): Promise<AiUsageResponse> =>
    answer<AiUsageResponse>(await request(`${BASE}/usage?range=${encodeURIComponent(range)}`, { signal }), fail),

  cache: async (signal?: AbortSignal): Promise<AiCacheSummary> => answer<AiCacheSummary>(await request(CACHE_URL, { signal }), fail),

  /** A repository's cached review explanations per file, only `paths` when given (at most 64). */
  cacheFiles: async (machine: string, repo: string, paths: readonly string[] = [], signal?: AbortSignal): Promise<AiCacheFilesResponse> => {
    const q = new URLSearchParams({ machine, repo });
    for (const p of paths) q.append('path', p);
    return answer<AiCacheFilesResponse>(await request(`${CACHE_URL}?${q}`, { signal }), fail);
  },

  clearCache: async (input: ClearCacheInput, signal?: AbortSignal): Promise<{ ok: boolean; removed: number }> =>
    answer<{ ok: boolean; removed: number }>(await request(CACHE_URL, deleteInit(input, signal)), fail),

  /** The user's last dictations, which polishing learns from. */
  habits: async (signal?: AbortSignal): Promise<DictationHabitsResponse> =>
    answer<DictationHabitsResponse>(await request(HABITS_URL, { signal }), fail),

  addHabit: async (habit: Omit<DictationHabit, 'at'>, signal?: AbortSignal): Promise<void> => {
    await answer(await request(HABITS_URL, postInit(habit, signal)), fail);
  },

  clearHabits: async (signal?: AbortSignal): Promise<{ removed: number }> =>
    answer<{ removed: number }>(await request(HABITS_URL, { method: 'DELETE', signal }), fail),

  /** Forgets one, by the id the list gave. */
  deleteHabit: async (id: number, signal?: AbortSignal): Promise<{ removed: boolean }> =>
    answer<{ removed: boolean }>(await request(`${HABITS_URL}/${id}`, { method: 'DELETE', signal }), fail),
};

/** A dictation the user kept: what was heard and what they kept of it. */
export interface DictationHabit {
  surface: 'chat' | 'terminal' | 'editor';
  raw: string;
  final: string;
  at: number;
  /** Its row, to forget it alone; hubs of earlier releases give none. */
  id?: number;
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

export function isolationLabel(tier: SubscriptionIsolation): string {
  return t(`ai.isolation.${tier}` as MessageKey);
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
