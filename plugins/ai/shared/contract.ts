/** Text tasks, each a purpose of its own. */
export const AI_TEXT_TASKS = ['commit', 'review', 'explain', 'translate', 'polish'] as const;
export type AiTextTask = (typeof AI_TEXT_TASKS)[number];

export const AI_TASKS = [...AI_TEXT_TASKS, 'complete', 'speech'] as const;
export type AiTaskKind = (typeof AI_TASKS)[number];
export const USAGE_RANGES = ['7d', '30d', '90d', '365d', 'all'] as const;
export type UsageRange = (typeof USAGE_RANGES)[number];
export type SubscriptionIsolation = 'strict' | 'ephemeral_home' | 'opt_in';

export const MAX_SURROUNDING_BYTES = 4 << 10;
export const MAX_COMPLETE_PREFIX_BYTES = 8 << 10;
export const MAX_COMPLETE_SUFFIX_BYTES = 4 << 10;
export const MAX_REVIEW_FILES = 32;
export const MAX_REVIEW_HUNKS_PER_FILE = 64;
export const MAX_REVIEW_TOTAL_HUNKS = 128;
export const MAX_REVIEW_HUNK_BYTES = 16 << 10;
export const MAX_REVIEW_HUNK_LINES = 200;

/** Known binary file extensions skipped before downloading blob pairs. */
const BINARY_EXT_RE =
  /\.(?:png|jpe?g|gif|webp|ico|bmp|tiff?|pdf|zip|tar|gz|tgz|bz2|xz|7z|wasm|woff2?|ttf|otf|eot|mp3|wav|ogg|flac|mp4|mov|webm|avi|exe|dll|so|dylib|a|o|obj|class|jar|pyc|onnx|gguf|bin|dat|sqlite|sqlite3|db)$/i;

export function isKnownBinaryPath(path: string, orig?: string): boolean {
  return BINARY_EXT_RE.test(path) || (orig !== undefined && BINARY_EXT_RE.test(orig));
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

/** The task's own choice that a backup stands in for, and why: what it
 * could not be used for (a reason's code), or how it failed. */
export interface FallbackFrom {
  provider: string;
  model: string;
  reason: string;
}

/** A task's readiness: the provider entry and model it runs on now, its
 * purpose's own or, when that cannot be used, its backup's. Not ready, it
 * names its own choice and why. */
export interface TaskAvailability {
  ready: boolean;
  /** The registry entry's id ('' when none is chosen). */
  provider: string;
  /** The entry's type (API, agent, local). */
  providerType?: string;
  /** Isolation tier when the task uses a coding-agent subscription. */
  isolation?: SubscriptionIsolation;
  model: string;
  reason?: string;
  /** Whether what it sends leaves this computer (an API or a subscription). */
  cloud: boolean;
  /** Set when it runs on its backup. */
  fallbackFrom?: FallbackFrom;
}

export interface AiStatusResponse {
  tasks: Record<AiTaskKind, TaskAvailability>;
  engines: Record<
    'llama' | 'speech',
    { available: boolean; activeBackend?: 'metal' | 'cuda' | 'cpu'; fallback?: boolean; fallbackReason?: string; reason?: string }
  >;
  runtime: RuntimeInstallStatus;
  models: ModelStatusView[];
  cache: {
    entries: number;
    bytes: number;
    maxBytes: number;
    ttlDays: number;
  };
}

export interface TextRunResponse {
  task: Exclude<AiTaskKind, 'speech' | 'review'>;
  provider: string;
  model: string;
  text: string;
  /** A completion's id, which the client's events (shown, accepted) name. */
  completionId?: string;
  truncated?: boolean;
  stagedFiles?: number;
  modelVersion?: string;
  usage?: { inputTokens?: number; outputTokens?: number };
  durationMs: number;
  /** Set when the backup answered (provider and model are the backup's). */
  fallbackFrom?: FallbackFrom;
}

/** A review item's outcome: `ok` computed for this request, `cached` read
 * from the review cache, `joined` computed by a concurrent identical request
 * this one waited for (not a cache hit), `unavailable` (binary, too large, a
 * cacheOnly miss) or `error`. */
export type ReviewItemStatus = 'ok' | 'cached' | 'joined' | 'unavailable' | 'error';

export interface ReviewItemResult {
  path: string;
  hunkId: string;
  contentHash: string;
  status: ReviewItemStatus;
  summary?: string;
  reason?: string;
  /** What the provider said about an `error` item's failure (Fail.detail). */
  detail?: string;
  /** The model that wrote the explanation (items with a summary): the one
   * the provider reported, else the one the purpose names. */
  model?: string;
  /** The entry that wrote it, when not the response's: a `cacheOnly`
   * lookup's explanation the purpose's backup wrote. */
  provider?: string;
  /** When the cached explanation was written (ms since the epoch; `cached` items). */
  createdAt?: number;
}

export interface ReviewRunResponse {
  task: 'review';
  provider: string;
  /** The model the provider reported for this request's explanations, else
   * the one the purpose names ('' for an agent's default model). */
  model: string;
  promptVersion: string;
  items: ReviewItemResult[];
  durationMs: number;
  /** Set when the backup explained the hunks (provider and model are the backup's). */
  fallbackFrom?: FallbackFrom;
}

/** What a client reports of what happened after an answer (POST /events):
 * a completion shown, accepted or dismissed; dictated text inserted,
 * undone or polished. Counts only, never text. */
export const AI_EVENT_TYPES = [
  'complete.shown',
  'complete.accepted',
  'complete.partial',
  'complete.rejected',
  'complete.ignored',
  'dictation.insert',
  'dictation.undo',
  'dictation.polish',
] as const;
export type AiEventType = (typeof AI_EVENT_TYPES)[number];

export const MAX_EVENTS = 64;

export const AI_SURFACES = ['chat', 'terminal', 'editor'] as const;
export interface AiClientEvent {
  type: AiEventType;
  id?: string;
  chars?: number;
  surface?: (typeof AI_SURFACES)[number];
}

export interface UsageTotals<Status extends string = string> {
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
  costs?: Array<{ status: Status; version: string; requests: number; costUsdMicros: number }>;
}

export interface AiUsageResponse<Status extends string = string> {
  range: UsageRange;
  totals: UsageTotals<Status>;
  byDay: Array<UsageTotals<Status> & { day: string }>;
  byTask: Array<UsageTotals<Status> & { task: string }>;
  byModel: Array<UsageTotals<Status> & { provider: string; model: string }>;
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
  bySurface: Record<(typeof AI_SURFACES)[number], { inserts: number; undos: number }>;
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
