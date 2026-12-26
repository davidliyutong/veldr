// @state assistant-usage | Hub, UTC day, task and model | new provider attempts or counters | read aggregates with their original prices | retain daily totals across cache clears | Recorded assistant usage
// @state assistant-reviews | Machine, repository, file, hunk and prompt variant | changed lines, provider, model or expiry | reuse a matching explanation or request a review | expire, evict by access or remove by scope | Successful Git review responses
// @state dictation-habits | Hub user | accepted correction or expiry | read recent examples for this user | delete by user, age or count | Original and corrected dictation pairs
// A read-only lookup must never create the database, migrate it or touch
// access times. Explicit mutations report failure even when background
// review and accounting writes can be skipped.
import type {
  AiUsageResponse,
  UsageTotals as WireTotals,
  AiCacheFile as CacheFileStats,
  AiCacheSummary as CacheSummary,
} from '../shared/contract.ts';
export type { CacheSummary };
import { lstatSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import {
  priceWithdrawn,
  createPricing,
  estimateAiCost,
  type PricingSnapshot,
  type UserPrice,
  type CostStatus,
} from '../../pricing/shared/index.ts';
import { Fail } from '../../../backend/plugin-api/errors.ts';
import { DEFAULT_BUSY_TIMEOUT, exists, hubDBBeside, NewerError, openSharedFeature, type DB } from '../../../backend/plugin-api/store.ts';
import type { ClearCacheRequest, UsageRange } from '../protocol.ts';

const FEATURE = 'ai';
const LRU_EVICT_BATCH = 256;
const PENDING_TOUCH_MAX = 4096;
const PENDING_TOUCH_FLUSH_THRESHOLD = 512;
const PENDING_TOUCH_FLUSH_MS = 30_000;

export const REVIEW_CACHE_TTL_DAYS = 30;
export const REVIEW_CACHE_TTL_MS = REVIEW_CACHE_TTL_DAYS * 24 * 60 * 60 * 1000;
export const REVIEW_CACHE_MAX_BYTES = 1024 * 1024 * 1024; // 1024 MiB
/** At most this many files in a repository's per-file cache listing. */
export const CACHE_FILES_LIMIT = 500;

const REVIEW_CACHE_TABLE = `CREATE TABLE ai_review_cache (
		cache_key TEXT PRIMARY KEY,
		machine TEXT NOT NULL,
		repo TEXT NOT NULL,
		path TEXT NOT NULL,
		hunk_digest TEXT NOT NULL,
		language TEXT NOT NULL,
		provider TEXT NOT NULL,
		model TEXT NOT NULL,
		prompt_version TEXT NOT NULL,
		explanation TEXT NOT NULL,
		bytes INTEGER NOT NULL,
		created_at INTEGER NOT NULL,
		last_accessed_at INTEGER NOT NULL,
		expires_at INTEGER NOT NULL
	);
	CREATE INDEX idx_ai_review_cache_scope ON ai_review_cache(machine, repo, path);
	CREATE INDEX idx_ai_review_cache_lru ON ai_review_cache(last_accessed_at);
	CREATE INDEX idx_ai_review_cache_exp ON ai_review_cache(expires_at);`;

const MIGRATIONS = [
  `CREATE TABLE ai_usage_daily (
		day TEXT NOT NULL,
		task TEXT NOT NULL,
		provider TEXT NOT NULL,
		model TEXT NOT NULL,
		requests INTEGER NOT NULL DEFAULT 0,
		ok_count INTEGER NOT NULL DEFAULT 0,
		error_count INTEGER NOT NULL DEFAULT 0,
		cancel_count INTEGER NOT NULL DEFAULT 0,
		cache_hits INTEGER NOT NULL DEFAULT 0,
		input_tokens INTEGER NOT NULL DEFAULT 0,
		output_tokens INTEGER NOT NULL DEFAULT 0,
		audio_ms INTEGER NOT NULL DEFAULT 0,
		duration_ms INTEGER NOT NULL DEFAULT 0,
		cost_usd_micros INTEGER NOT NULL DEFAULT 0,
		PRIMARY KEY (day, task, provider, model)
	);
	CREATE TABLE ai_review_cache (
		cache_key TEXT PRIMARY KEY,
		machine TEXT NOT NULL,
		repo TEXT NOT NULL,
		path TEXT NOT NULL,
		hunk_digest TEXT NOT NULL,
		context_digest TEXT NOT NULL,
		language TEXT NOT NULL,
		provider TEXT NOT NULL,
		model TEXT NOT NULL,
		prompt_version TEXT NOT NULL,
		explanation TEXT NOT NULL,
		bytes INTEGER NOT NULL,
		created_at INTEGER NOT NULL,
		last_accessed_at INTEGER NOT NULL,
		expires_at INTEGER NOT NULL
	);
	CREATE INDEX idx_ai_review_cache_scope ON ai_review_cache(machine, repo, path);
	CREATE INDEX idx_ai_review_cache_lru ON ai_review_cache(last_accessed_at);
	CREATE INDEX idx_ai_review_cache_exp ON ai_review_cache(expires_at);`,
  // Version 2: the cache key no longer covers the hunk's surroundings or
  // the diff's mode (context_digest dropped); entries keyed the old way
  // would never be read again.
  `DROP TABLE ai_review_cache;
	${REVIEW_CACHE_TABLE}`,
  // Version 3: daily counters of inline completion and dictation (requests,
  // shown and accepted completions, latency buckets, dictated characters,
  // inserts and undos), by provider and model; kept like ai_usage_daily.
  `CREATE TABLE ai_stats_daily (
		day TEXT NOT NULL,
		kind TEXT NOT NULL,
		provider TEXT NOT NULL,
		model TEXT NOT NULL,
		name TEXT NOT NULL,
		value INTEGER NOT NULL DEFAULT 0,
		PRIMARY KEY (day, kind, provider, model, name)
	);`,
  // Version 4: each user's last dictations, what the recognizer heard and
  // what the user kept, which polishing learns their habits from (bounded:
  // HABITS_PER_USER, HABITS_MAX_ROWS, HABITS_TTL_DAYS).
  `CREATE TABLE ai_dictation_habits (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		user TEXT NOT NULL,
		surface TEXT NOT NULL,
		raw TEXT NOT NULL,
		final TEXT NOT NULL,
		at INTEGER NOT NULL
	);
	CREATE INDEX ai_dictation_habits_user ON ai_dictation_habits (user, at);`,
  // Retain old amounts without retrospectively assigning a price or rule.
  `ALTER TABLE ai_usage_daily RENAME TO ai_usage_prior;
	CREATE TABLE ai_usage_daily (
		day TEXT NOT NULL,
		task TEXT NOT NULL,
		provider TEXT NOT NULL,
		model TEXT NOT NULL,
		requests INTEGER NOT NULL DEFAULT 0,
		ok_count INTEGER NOT NULL DEFAULT 0,
		error_count INTEGER NOT NULL DEFAULT 0,
		cancel_count INTEGER NOT NULL DEFAULT 0,
		cache_hits INTEGER NOT NULL DEFAULT 0,
		input_tokens INTEGER NOT NULL DEFAULT 0,
		output_tokens INTEGER NOT NULL DEFAULT 0,
		audio_ms INTEGER NOT NULL DEFAULT 0,
		duration_ms INTEGER NOT NULL DEFAULT 0,
		cost_usd_micros INTEGER NOT NULL DEFAULT 0,
		cost_status TEXT NOT NULL DEFAULT 'legacy',
		price_version TEXT NOT NULL DEFAULT '',
		PRIMARY KEY (day, task, provider, model,cost_status,price_version)
	);
	INSERT INTO ai_usage_daily(day,task,provider,model,requests,ok_count,error_count,cancel_count,cache_hits,input_tokens,output_tokens,audio_ms,duration_ms,cost_usd_micros)
    SELECT day,task,provider,model,requests,ok_count,error_count,cancel_count,cache_hits,input_tokens,output_tokens,audio_ms,duration_ms,cost_usd_micros FROM ai_usage_prior;
	DROP TABLE ai_usage_prior;`,
  `CREATE TABLE ai_pending_prices(id INTEGER PRIMARY KEY, at INTEGER NOT NULL, delta TEXT NOT NULL);`,
  // Version 7: maintain exact ai_review_cache total_bytes in O(1) via triggers
  // and add covering/ordered indexes for pending price expiry, dictation habits
  // pruning, LRU eviction, and per-scope cache statistics.
  `CREATE TABLE ai_review_cache_meta (
		id INTEGER PRIMARY KEY CHECK (id = 1),
		total_bytes INTEGER NOT NULL DEFAULT 0
	);
	INSERT INTO ai_review_cache_meta (id, total_bytes)
		VALUES (1, COALESCE((SELECT SUM(bytes) FROM ai_review_cache), 0));
	CREATE TRIGGER trg_ai_review_cache_ins AFTER INSERT ON ai_review_cache BEGIN
		UPDATE ai_review_cache_meta SET total_bytes = total_bytes + NEW.bytes WHERE id = 1;
	END;
	CREATE TRIGGER trg_ai_review_cache_upd AFTER UPDATE OF bytes ON ai_review_cache BEGIN
		UPDATE ai_review_cache_meta SET total_bytes = total_bytes - OLD.bytes + NEW.bytes WHERE id = 1;
	END;
	CREATE TRIGGER trg_ai_review_cache_del AFTER DELETE ON ai_review_cache BEGIN
		UPDATE ai_review_cache_meta SET total_bytes = total_bytes - OLD.bytes WHERE id = 1;
	END;
	CREATE INDEX idx_ai_pending_prices_at ON ai_pending_prices(at);
	CREATE INDEX idx_ai_dictation_habits_at ON ai_dictation_habits(at DESC, id DESC);
	DROP INDEX IF EXISTS idx_ai_review_cache_lru;
	CREATE INDEX idx_ai_review_cache_evict ON ai_review_cache(last_accessed_at ASC, created_at ASC, cache_key, bytes);
	CREATE INDEX idx_ai_review_cache_scope_stats ON ai_review_cache(machine, repo, path, expires_at, bytes, last_accessed_at);`,
];

/** The AI store's schema version (its feature version in store_features). */
export const AI_SCHEMA_VERSION = MIGRATIONS.length;

/** A user's dictations kept for polishing to learn from. */
export const HABITS_PER_USER = 20;
/** Every user's together (the oldest go first). */
export const HABITS_MAX_ROWS = 2000;
export const HABITS_TTL_DAYS = 30;
export const HABITS_TTL_MS = HABITS_TTL_DAYS * 24 * 60 * 60 * 1000;
/** What is kept of each text (heard, kept). */
export const HABIT_MAX_CHARS = 1000;

/** A dictation as polishing learns from it: what the recognizer heard and
 * what the user kept of it, where. */
export interface DictationHabit {
  surface: string;
  raw: string;
  final: string;
  /** When it was kept (ms). */
  at: number;
  /** Its row, to forget it alone (listHabits gives it). */
  id?: number;
}

/** text cut to HABIT_MAX_CHARS characters (code points). */
export const habitText = (text: string) => Array.from(text.trim()).slice(0, HABIT_MAX_CHARS).join('');

export function aiHubDBFile(settingsFile: string): string {
  return hubDBBeside(settingsFile, 'settings');
}

export type PendingRates = { providers: PricingSnapshot['providers']; own?: Readonly<Record<string, UserPrice>> };
function backfill(rates: PendingRates) {
  const snapshot = createPricing(rates.providers);
  return (d: UsageDelta) => {
    const result = estimateAiCost(snapshot, rates.own, d.pending!.provider, d.model, d.inputTokens, d.outputTokens);
    if (result.costStatus !== 'estimated' && result.costStatus !== 'free') return;
    const remove = { ...d, pending: undefined };
    for (const k of ['requests', 'ok', 'error', 'cancel', 'cacheHits', 'inputTokens', 'outputTokens', 'audioMs', 'durationMs'] as const)
      remove[k] = -(d[k] ?? 0);
    return [remove, { ...d, ...result, pending: undefined }];
  };
}
export interface UsageDelta {
  pending?: { provider: string; at: number };
  day: string; // YYYY-MM-DD (UTC)
  task: string;
  provider: string;
  model: string;
  requests?: number;
  ok?: number;
  error?: number;
  cancel?: number;
  cacheHits?: number;
  inputTokens?: number;
  outputTokens?: number;
  audioMs?: number;
  durationMs?: number;
  costUsdMicros?: number;
  costStatus?: CostStatus;
  priceVersion?: string;
}

const discardPrice = (delta: UsageDelta): UsageDelta =>
  delta.priceVersion ? { ...delta, costUsdMicros: 0, priceVersion: '', costStatus: 'missing_price' } : delta;

type UsageTotals = WireTotals<CostStatus>;
export type UsageSummary = AiUsageResponse<CostStatus>;
type UsageDayRow = UsageSummary['byDay'][number];
type UsageTaskRow = UsageSummary['byTask'][number];
type UsageModelRow = UsageSummary['byModel'][number];

export interface ReviewCacheEntry {
  cacheKey: string;
  machine: string;
  repo: string;
  path: string;
  hunkDigest: string;
  language: string;
  provider: string;
  model: string;
  promptVersion: string;
  explanation: string;
}

/** A cached explanation and what the review UI shows about it. */
export interface ReviewCacheHit {
  explanation: string;
  model: string;
  /** When it was written (ms since the epoch). */
  createdAt: number;
}

export interface CacheFilesListing {
  /** Sorted by path, at most CACHE_FILES_LIMIT. */
  files: CacheFileStats[];
  /** More files hold cached explanations than listed. */
  truncated: boolean;
}

type CacheScopeStats = CacheSummary['scopes'][number];

export interface AiStoreLimits {
  maxBytes?: number;
  ttlMs?: number;
  /** When true, never create/migrate the SQLite file or execute any writes. */
  readOnly?: boolean;
}

/** Counters of one kind (complete, speech) for a day, provider and model. */
export interface CounterDelta {
  day: string;
  kind: 'complete' | 'speech';
  provider: string;
  model: string;
  counters: Record<string, number>;
}

/** A counter summed over a range. */
export interface CounterRow {
  kind: string;
  provider: string;
  model: string;
  name: string;
  value: number;
}

export interface AiPersistence {
  readonly file: string;
  recordUsage(delta: UsageDelta, cancelled?: Int32Array): void | Promise<void>;
  resolvePrices(rates: PendingRates | undefined, now: number, cancelled?: Int32Array): void | Promise<void>;
  addCounters(delta: CounterDelta): void | Promise<void>;
  queryCounters(range: UsageRange, nowMs?: number): CounterRow[] | Promise<CounterRow[]>;
  queryUsage(range: UsageRange, nowMs?: number): UsageSummary | Promise<UsageSummary>;
  getReviewBatch(
    keys: readonly string[],
    nowMs?: number,
    readOnly?: boolean,
  ): Record<string, ReviewCacheHit> | Promise<Record<string, ReviewCacheHit>>;
  putReviewBatch(entries: readonly ReviewCacheEntry[], nowMs?: number): void | Promise<void>;
  cacheSummary(nowMs?: number): CacheSummary | Promise<CacheSummary>;
  /** A repository's cached explanations per file (only `paths`, when given). */
  cacheFiles(machine: string, repo: string, paths?: readonly string[], nowMs?: number): CacheFilesListing | Promise<CacheFilesListing>;
  clearCache(req: ClearCacheRequest): number | Promise<number>;
  /** Keeps one of user's dictations ("" for requests that name no user),
   * dropping what is past the bounds. */
  addHabit(user: string, habit: Omit<DictationHabit, 'at'>, nowMs?: number): void | Promise<void>;
  /** user's dictations, the newest first. */
  listHabits(user: string, nowMs?: number): DictationHabit[] | Promise<DictationHabit[]>;
  /** Forgets user's dictations; how many. */
  clearHabits(user: string): number | Promise<number>;
  /** Forgets one of user's dictations; whether it was there. */
  deleteHabit(user: string, id: number): boolean | Promise<boolean>;
  close?(): Promise<void>;
}

const emptyTotals = (): UsageTotals => ({
  requests: 0,
  ok: 0,
  error: 0,
  cancel: 0,
  cacheHits: 0,
  inputTokens: 0,
  outputTokens: 0,
  audioMs: 0,
  durationMs: 0,
  costUsdMicros: 0,
});

function addTotals(dst: UsageTotals, src: UsageTotals): void {
  dst.requests += src.requests;
  dst.ok += src.ok;
  dst.error += src.error;
  dst.cancel += src.cancel;
  dst.cacheHits += src.cacheHits;
  dst.inputTokens += src.inputTokens;
  dst.outputTokens += src.outputTokens;
  dst.audioMs += src.audioMs;
  dst.durationMs += src.durationMs;
  dst.costUsdMicros += src.costUsdMicros;
  for (const row of src.costs ?? []) {
    const costs = (dst.costs ??= []);
    const prev = costs.find((c) => c.status === row.status && c.version === row.version);
    if (prev) {
      prev.requests += row.requests;
      prev.costUsdMicros += row.costUsdMicros;
    } else costs.push({ ...row });
  }
}

export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function cutoffDay(range: UsageRange, nowMs: number): string | undefined {
  const days = range === '7d' ? 7 : range === '30d' ? 30 : range === '90d' ? 90 : range === '365d' ? 365 : 0;
  if (days <= 0) return undefined;
  return utcDay(nowMs - (days - 1) * 24 * 60 * 60 * 1000);
}

interface RawUsageRow {
  day: string;
  task: string;
  provider: string;
  model: string;
  requests: number;
  ok_count: number;
  error_count: number;
  cancel_count: number;
  cache_hits: number;
  input_tokens: number;
  output_tokens: number;
  audio_ms: number;
  duration_ms: number;
  cost_usd_micros: number;
  cost_status?: CostStatus;
  price_version?: string;
}

function aggregateUsageRows(range: UsageRange, rows: readonly RawUsageRow[]): UsageSummary {
  const totals = emptyTotals();
  const byDayMap = new Map<string, UsageDayRow>();
  const byTaskMap = new Map<string, UsageTaskRow>();
  const byModelMap = new Map<string, UsageModelRow>();

  for (const r of rows) {
    const t: UsageTotals = {
      requests: Number(r.requests) || 0,
      ok: Number(r.ok_count) || 0,
      error: Number(r.error_count) || 0,
      cancel: Number(r.cancel_count) || 0,
      cacheHits: Number(r.cache_hits) || 0,
      inputTokens: Number(r.input_tokens) || 0,
      outputTokens: Number(r.output_tokens) || 0,
      audioMs: Number(r.audio_ms) || 0,
      durationMs: Number(r.duration_ms) || 0,
      costUsdMicros: Number(r.cost_usd_micros) || 0,
    };
    t.costs = [{ status: r.cost_status ?? 'legacy', version: r.price_version ?? '', requests: t.requests, costUsdMicros: t.costUsdMicros }];
    addTotals(totals, t);

    let d = byDayMap.get(r.day);
    if (!d) {
      d = { day: r.day, ...emptyTotals() };
      byDayMap.set(r.day, d);
    }
    addTotals(d, t);

    let tk = byTaskMap.get(r.task);
    if (!tk) {
      tk = { task: r.task, ...emptyTotals() };
      byTaskMap.set(r.task, tk);
    }
    addTotals(tk, t);

    const mk = `${r.provider}\0${r.model}`;
    let m = byModelMap.get(mk);
    if (!m) {
      m = { provider: r.provider, model: r.model, ...emptyTotals() };
      byModelMap.set(mk, m);
    }
    addTotals(m, t);
  }

  return {
    range,
    totals,
    byDay: [...byDayMap.values()].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0)),
    byTask: [...byTaskMap.values()].sort((a, b) => b.requests - a.requests || a.task.localeCompare(b.task)),
    byModel: [...byModelMap.values()].sort((a, b) => b.requests - a.requests || a.provider.localeCompare(b.provider)),
  };
}

function entryByteSize(e: ReviewCacheEntry): number {
  return (
    Buffer.byteLength(e.explanation, 'utf8') +
    Buffer.byteLength(e.cacheKey, 'utf8') +
    Buffer.byteLength(e.machine, 'utf8') +
    Buffer.byteLength(e.repo, 'utf8') +
    Buffer.byteLength(e.path, 'utf8') +
    Buffer.byteLength(e.provider, 'utf8') +
    Buffer.byteLength(e.model, 'utf8') +
    128
  );
}

interface RawHitRow {
  cache_key: string;
  machine: string;
  repo: string;
  path: string;
  hunk_digest: string;
  explanation: string;
  model: string;
  created_at: number;
  expires_at: number;
}

interface PendingTouch {
  at: number;
  machine: string;
  repo: string;
  path: string;
  hunkDigest: string;
  expiresAt: number;
}

/** A per-file listing sorted by path, cut at CACHE_FILES_LIMIT. */
function listing(sorted: CacheFileStats[]): CacheFilesListing {
  const truncated = sorted.length > CACHE_FILES_LIMIT;
  return { files: truncated ? sorted.slice(0, CACHE_FILES_LIMIT) : sorted, truncated };
}

interface ReadOnlyDB {
  get<T>(sql: string, ...params: SQLInputValue[]): T | undefined;
  all<T>(sql: string, ...params: SQLInputValue[]): T[];
}

/** SQLite-backed AI store (runs inside the hub state worker thread). */
export class AiStore implements AiPersistence {
  readonly file: string;
  private readonly log: (line: string) => void;
  private readonly maxBytes: number;
  private readonly ttlMs: number;
  private readonly readOnly: boolean;
  private newerTold = false;
  private closed = false;
  readonly #pendingTouches = new Map<string, PendingTouch>();
  #touchTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(file: string, log: (line: string) => void, limits: AiStoreLimits = {}) {
    this.file = file;
    this.log = log;
    this.maxBytes = limits.maxBytes ?? REVIEW_CACHE_MAX_BYTES;
    this.ttlMs = limits.ttlMs ?? REVIEW_CACHE_TTL_MS;
    this.readOnly = Boolean(limits.readOnly);
  }

  #recordPendingTouch(key: string, touch: PendingTouch): void {
    const prev = this.#pendingTouches.get(key);
    if (prev) {
      this.#pendingTouches.delete(key);
      this.#pendingTouches.set(key, prev.at > touch.at ? { ...touch, at: prev.at } : touch);
      return;
    }
    while (this.#pendingTouches.size >= PENDING_TOUCH_MAX) {
      const oldest = this.#pendingTouches.keys().next().value;
      if (oldest === undefined) break;
      this.#pendingTouches.delete(oldest);
    }
    this.#pendingTouches.set(key, touch);
  }

  #clearTouchTimer(): void {
    if (this.#touchTimer !== undefined) {
      clearTimeout(this.#touchTimer);
      this.#touchTimer = undefined;
    }
  }

  #scheduleTouchFlush(): void {
    if (this.#touchTimer !== undefined || this.closed || this.readOnly) return;
    const timer = setTimeout(() => {
      this.#touchTimer = undefined;
      this.#flushPendingTouches();
    }, PENDING_TOUCH_FLUSH_MS);
    timer.unref?.();
    this.#touchTimer = timer;
  }

  #applyPendingTouches(db: DB): Array<[string, number]> {
    const flushed: Array<[string, number]> = [];
    for (const [key, touch] of this.#pendingTouches) {
      db.run('UPDATE ai_review_cache SET last_accessed_at = MAX(last_accessed_at, ?) WHERE cache_key = ?', touch.at, key);
      flushed.push([key, touch.at]);
    }
    return flushed;
  }

  #commitFlushedTouches(flushed: readonly [string, number][]): void {
    for (const [key, at] of flushed) {
      const cur = this.#pendingTouches.get(key);
      if (cur && cur.at <= at) this.#pendingTouches.delete(key);
    }
    if (this.#pendingTouches.size === 0) this.#clearTouchTimer();
  }

  #flushPendingTouchesWithDB(db: DB): void {
    if (this.#pendingTouches.size === 0) return;
    let flushed: Array<[string, number]> = [];
    db.update(() => {
      flushed = this.#applyPendingTouches(db);
    });
    this.#commitFlushedTouches(flushed);
  }

  #flushPendingTouches(): void {
    this.#clearTouchTimer();
    if (this.#pendingTouches.size === 0 || this.readOnly || this.closed) return;
    if (!this.file || !exists(this.file)) {
      this.#pendingTouches.clear();
      return;
    }
    this.use((db, writable) => {
      if (!writable) return;
      this.#flushPendingTouchesWithDB(db);
    });
  }

  private use<T>(fn: (db: DB, writable: boolean) => T): T | undefined {
    if (!this.file || this.readOnly || this.closed) return undefined;
    let db: DB | undefined;
    try {
      const feature = openSharedFeature(this.file, FEATURE, MIGRATIONS);
      db = feature.db;
      if (!feature.writable) this.warnNewer(feature.newer);
      return fn(db, feature.writable);
    } catch (e) {
      this.log(`ai store: ${(e as Error).message}`);
      return undefined;
    } finally {
      db?.close();
    }
  }

  private warnNewer(error: NewerError) {
    if (this.newerTold) return;
    this.newerTold = true;
    this.log(`ai: database schema version ${error.version} is newer than this build; reading only`);
  }

  /** Opens the database for an explicit user mutation (such as clearing habits
   * or review cache) and throws a canonical Fail rather than silently folding
   * DB failures or read-only/newer schemas into a 200 OK no-op. */
  private useStrict<T>(fn: (db: DB) => T): T {
    if (this.readOnly) throw new Fail('read_only', 403, 'AI database is read-only');
    if (this.closed) throw new Fail('io', 500, 'AI database is closed');
    if (!this.file) throw new Fail('io', 500, 'AI database path is not configured');
    let db: DB | undefined;
    try {
      const feature = openSharedFeature(this.file, FEATURE, MIGRATIONS);
      db = feature.db;
      if (!feature.writable) throw feature.newer;
      return fn(db);
    } catch (e) {
      if (e instanceof NewerError) {
        this.warnNewer(e);
        e = new Fail('service_unavailable', 503, `AI database schema version ${e.version} is newer than this build`);
      }
      this.log(`ai store: ${(e as Error).message}`);
      if (e instanceof Fail) throw e;
      const msg = (e as Error)?.message ?? String(e);
      if (/busy|locked/i.test(msg)) throw new Fail('busy', 503, 'AI database is busy');
      throw new Fail('io', 500, 'AI database write failed');
    } finally {
      db?.close();
    }
  }

  /** Opens an existing database purely read-only (PRAGMA query_only = 1),
   * never creating the file, running migrations, or touching metadata. */
  private useReadOnly<T>(fn: (db: ReadOnlyDB) => T): T | undefined {
    if (!this.file || this.closed || !exists(this.file)) return undefined;
    let sqlite: DatabaseSync | undefined;
    try {
      if (!lstatSync(this.file).isFile()) return undefined;
      for (const suffix of ['-wal', '-shm', '-journal']) {
        try {
          if (!lstatSync(this.file + suffix).isFile()) return undefined;
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
        }
      }
      try {
        sqlite = new DatabaseSync(this.file, { timeout: DEFAULT_BUSY_TIMEOUT });
      } catch {
        sqlite = new DatabaseSync(this.file, { readOnly: true, timeout: DEFAULT_BUSY_TIMEOUT });
      }
      sqlite.exec('PRAGMA query_only = 1');
      const hasFeatures = sqlite.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'store_features'").get() as
        { ok?: number } | undefined;
      if (!hasFeatures) return undefined;
      const ver = sqlite.prepare('SELECT version FROM store_features WHERE feature = ?').get(FEATURE) as { version?: number } | undefined;
      // Version 4 already has every table read here. Its usage rows have no price provenance.
      if (!ver || Number(ver.version) < 4) return undefined;
      const ro: ReadOnlyDB = {
        get: <R>(sql: string, ...params: SQLInputValue[]) => sqlite!.prepare(sql).get(...params) as R | undefined,
        all: <R>(sql: string, ...params: SQLInputValue[]) => sqlite!.prepare(sql).all(...params) as R[],
      };
      return fn(ro);
    } catch (e) {
      this.log(`ai store: ${(e as Error).message}`);
      return undefined;
    } finally {
      try {
        sqlite?.close();
      } catch {
        // already closed
      }
    }
  }

  recordUsage(delta: UsageDelta, cancelled?: Int32Array): void {
    if (this.readOnly) return;
    this.use((db, writable) => {
      if (!writable) return;
      const record = (row: UsageDelta) => {
        if (row.pending && row.costStatus === 'missing_price')
          db.run('INSERT INTO ai_pending_prices(at,delta) VALUES(?,?)', row.pending.at, JSON.stringify(row));
        this.addUsage(db, row);
      };
      const retired = new Error('pricing withdrawn');
      try {
        db.update(() => {
          record(delta);
          if (priceWithdrawn(cancelled)) throw retired;
        });
      } catch (error) {
        if (error !== retired) throw error;
        db.update(() => record(discardPrice(delta)));
      }
    });
  }
  resolvePrices(rates: PendingRates | undefined, now: number, cancelled?: Int32Array) {
    if (this.readOnly) return;
    this.use((db, writable) => {
      if (!writable) return;
      db.update(() => {
        db.run('DELETE FROM ai_pending_prices WHERE at<=?', now - 90 * 86400_000);
        if (!rates || priceWithdrawn(cancelled)) return;
        const quote = backfill(rates);
        for (const row of db.all<{ id: number; delta: string }>('SELECT id,delta FROM ai_pending_prices')) {
          const changes = quote(JSON.parse(row.delta));
          if (!changes) continue;
          for (const d of changes) this.addUsage(db, d);
          db.run('DELETE FROM ai_pending_prices WHERE id=?', row.id);
        }
        db.run("DELETE FROM ai_usage_daily WHERE requests=0 AND cost_status='missing_price'");
        if (priceWithdrawn(cancelled)) throw Error('pricing withdrawn');
      });
    });
  }
  private addUsage(db: DB, delta: UsageDelta) {
    db.run(
      `INSERT INTO ai_usage_daily (
            day, task, provider, model,
            requests, ok_count, error_count, cancel_count, cache_hits,
            input_tokens, output_tokens, audio_ms, duration_ms, cost_usd_micros,cost_status,price_version
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,?,?)
          ON CONFLICT(day, task, provider, model,cost_status,price_version) DO UPDATE SET
            requests = requests + excluded.requests,
            ok_count = ok_count + excluded.ok_count,
            error_count = error_count + excluded.error_count,
            cancel_count = cancel_count + excluded.cancel_count,
            cache_hits = cache_hits + excluded.cache_hits,
            input_tokens = input_tokens + excluded.input_tokens,
            output_tokens = output_tokens + excluded.output_tokens,
            audio_ms = audio_ms + excluded.audio_ms,
            duration_ms = duration_ms + excluded.duration_ms,
            cost_usd_micros = cost_usd_micros + excluded.cost_usd_micros`,
      delta.day,
      delta.task,
      delta.provider,
      delta.model,
      delta.requests ?? 0,
      delta.ok ?? 0,
      delta.error ?? 0,
      delta.cancel ?? 0,
      delta.cacheHits ?? 0,
      delta.inputTokens ?? 0,
      delta.outputTokens ?? 0,
      delta.audioMs ?? 0,
      delta.durationMs ?? 0,
      delta.costUsdMicros ?? 0,
      delta.costStatus ?? 'legacy',
      delta.priceVersion ?? '',
    );
  }
  addCounters(delta: CounterDelta): void {
    if (this.readOnly) return;
    const entries = Object.entries(delta.counters).filter(([, v]) => Number.isFinite(v) && v !== 0);
    if (!entries.length) return;
    this.use((db, writable) => {
      if (!writable) return;
      db.update(() => {
        for (const [name, value] of entries) {
          db.run(
            `INSERT INTO ai_stats_daily (day, kind, provider, model, name, value) VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(day, kind, provider, model, name) DO UPDATE SET value = value + excluded.value`,
            delta.day,
            delta.kind,
            delta.provider,
            delta.model,
            name,
            Math.round(value),
          );
        }
      });
    });
  }

  queryCounters(range: UsageRange, nowMs = Date.now()): CounterRow[] {
    const query = (db: ReadOnlyDB) => {
      const since = cutoffDay(range, nowMs) ?? '';
      return db.all<CounterRow>(
        `SELECT kind, provider, model, name, SUM(value) AS value FROM ai_stats_daily
        WHERE day >= ? GROUP BY kind, provider, model, name ORDER BY kind, provider, model, name`,
        since,
      );
    };
    const rows = (this.readOnly ? this.useReadOnly(query) : this.use((db) => query(db))) ?? [];
    return rows.map((r) => ({ ...r, value: Number(r.value) || 0 }));
  }

  queryUsage(range: UsageRange, nowMs = Date.now()): UsageSummary {
    const query = (db: ReadOnlyDB) => {
      const since = cutoffDay(range, nowMs);
      if (since) {
        return db.all<RawUsageRow>('SELECT * FROM ai_usage_daily WHERE day >= ? ORDER BY day ASC', since);
      }
      return db.all<RawUsageRow>('SELECT * FROM ai_usage_daily ORDER BY day ASC');
    };
    const rows = (this.readOnly ? this.useReadOnly(query) : this.use((db) => query(db))) ?? [];
    return aggregateUsageRows(range, rows);
  }

  getReviewBatch(keys: readonly string[], nowMs = Date.now(), readOnly = false): Record<string, ReviewCacheHit> {
    if (keys.length === 0) return {};
    const skipTouch = this.readOnly || readOnly;
    const encodedKeys = JSON.stringify(keys);
    const queryHits = (db: ReadOnlyDB) =>
      db.all<RawHitRow>(
        `SELECT cache_key, machine, repo, path, hunk_digest, explanation, model, created_at, expires_at
         FROM ai_review_cache
         WHERE cache_key IN (SELECT value FROM json_each(?)) AND expires_at > ?`,
        encodedKeys,
        nowMs,
      );
    if (this.readOnly) {
      return (
        this.useReadOnly((db) => {
          const out: Record<string, ReviewCacheHit> = {};
          for (const row of queryHits(db)) {
            out[row.cache_key] = { explanation: row.explanation, model: row.model, createdAt: Number(row.created_at) || 0 };
          }
          return out;
        }) ?? {}
      );
    }
    return (
      this.use((db, writable) => {
        const out: Record<string, ReviewCacheHit> = {};
        for (const row of queryHits(db)) {
          out[row.cache_key] = { explanation: row.explanation, model: row.model, createdAt: Number(row.created_at) || 0 };
          if (writable && !skipTouch) {
            this.#recordPendingTouch(row.cache_key, {
              at: nowMs,
              machine: row.machine,
              repo: row.repo,
              path: row.path,
              hunkDigest: row.hunk_digest,
              expiresAt: Number(row.expires_at) || 0,
            });
          }
        }
        if (writable && !skipTouch && this.#pendingTouches.size > 0) {
          if (this.#pendingTouches.size >= PENDING_TOUCH_FLUSH_THRESHOLD) {
            try {
              this.#flushPendingTouchesWithDB(db);
            } catch (e) {
              this.log(`ai store: ${(e as Error).message}`);
              this.#scheduleTouchFlush();
            }
          } else {
            this.#scheduleTouchFlush();
          }
        }
        return out;
      }) ?? {}
    );
  }

  putReviewBatch(entries: readonly ReviewCacheEntry[], nowMs = Date.now()): void {
    if (entries.length === 0 || this.readOnly) return;
    this.use((db, writable) => {
      if (!writable) return;
      let removed = 0;
      let flushed: Array<[string, number]> = [];
      db.update(() => {
        // Flush deferred read-path touches before selecting LRU eviction victims.
        if (this.#pendingTouches.size > 0) {
          flushed = this.#applyPendingTouches(db);
        }
        const expiresAt = nowMs + this.ttlMs;
        for (const e of entries) {
          const bytes = entryByteSize(e);
          if (bytes > this.maxBytes) continue;
          db.run(
            `INSERT INTO ai_review_cache (
              cache_key, machine, repo, path, hunk_digest,
              language, provider, model, prompt_version, explanation,
              bytes, created_at, last_accessed_at, expires_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(cache_key) DO UPDATE SET
              explanation = excluded.explanation,
              bytes = excluded.bytes,
              created_at = excluded.created_at,
              last_accessed_at = excluded.last_accessed_at,
              expires_at = excluded.expires_at`,
            e.cacheKey,
            e.machine,
            e.repo,
            e.path,
            e.hunkDigest,
            e.language,
            e.provider,
            e.model,
            e.promptVersion,
            e.explanation,
            bytes,
            nowMs,
            nowMs,
            expiresAt,
          );
        }
        // Evict expired rows first, then oldest last_accessed_at in bounded batches.
        const expRes = db.run('DELETE FROM ai_review_cache WHERE expires_at <= ?', nowMs);
        removed += Number(expRes.changes) || 0;
        const totRow = db.get<{ total: number }>('SELECT total_bytes AS total FROM ai_review_cache_meta WHERE id = 1');
        let total = Number(totRow?.total) || 0;
        while (total > this.maxBytes) {
          const victims = db.all<{ cache_key: string; bytes: number }>(
            'SELECT cache_key, bytes FROM ai_review_cache ORDER BY last_accessed_at ASC, created_at ASC LIMIT ?',
            LRU_EVICT_BATCH,
          );
          if (victims.length === 0) break;
          for (const v of victims) {
            if (total <= this.maxBytes) break;
            db.run('DELETE FROM ai_review_cache WHERE cache_key = ?', v.cache_key);
            total -= Number(v.bytes) || 0;
            removed++;
          }
        }
      });
      if (flushed.length > 0) this.#commitFlushedTouches(flushed);
      if (removed > 0) db.reclaim();
    });
  }

  cacheSummary(nowMs = Date.now()): CacheSummary {
    const empty: CacheSummary = {
      totalEntries: 0,
      totalBytes: 0,
      maxBytes: this.maxBytes,
      ttlDays: Math.round(this.ttlMs / (24 * 60 * 60 * 1000)),
      scopes: [],
    };
    const query = (db: ReadOnlyDB) => {
      const rows = db.all<{ machine: string; repo: string; entries: number; bytes: number }>(
        `SELECT machine, repo, COUNT(*) AS entries, COALESCE(SUM(bytes), 0) AS bytes
         FROM ai_review_cache
         WHERE expires_at > ?
         GROUP BY machine, repo
         ORDER BY bytes DESC`,
        nowMs,
      );
      let totalEntries = 0;
      let totalBytes = 0;
      const scopes: CacheScopeStats[] = rows.map((r) => {
        const entries = Number(r.entries) || 0;
        const bytes = Number(r.bytes) || 0;
        totalEntries += entries;
        totalBytes += bytes;
        return { machine: r.machine, repo: r.repo, entries, bytes };
      });
      return { ...empty, totalEntries, totalBytes, scopes };
    };
    return (this.readOnly ? this.useReadOnly(query) : this.use((db) => query(db))) ?? empty;
  }

  cacheFiles(machine: string, repo: string, paths: readonly string[] = [], nowMs = Date.now()): CacheFilesListing {
    const query = (db: ReadOnlyDB): CacheFilesListing => {
      const only = paths.length > 0 ? ` AND path IN (${paths.map(() => '?').join(', ')})` : '';
      const rows = db.all<{ path: string; entries: number; bytes: number; last: number }>(
        `SELECT path, COUNT(*) AS entries, COALESCE(SUM(bytes), 0) AS bytes, MAX(last_accessed_at) AS last
         FROM ai_review_cache
         WHERE machine = ? AND repo = ? AND expires_at > ?${only}
         GROUP BY path
         ORDER BY path
         LIMIT ?`,
        machine,
        repo,
        nowMs,
        ...paths,
        CACHE_FILES_LIMIT + 1,
      );
      let pendingByPath: Map<string, number> | undefined;
      if (this.#pendingTouches.size > 0 && rows.length > 0) {
        for (const touch of this.#pendingTouches.values()) {
          if (touch.machine !== machine || touch.repo !== repo || touch.expiresAt <= nowMs) continue;
          pendingByPath ??= new Map();
          const prev = pendingByPath.get(touch.path) ?? 0;
          if (touch.at > prev) pendingByPath.set(touch.path, touch.at);
        }
      }
      return listing(
        rows.map((r) => ({
          path: r.path,
          entries: Number(r.entries) || 0,
          bytes: Number(r.bytes) || 0,
          lastAccessedAt: Math.max(Number(r.last) || 0, pendingByPath?.get(r.path) ?? 0),
        })),
      );
    };
    return (this.readOnly ? this.useReadOnly(query) : this.use((db) => query(db))) ?? { files: [], truncated: false };
  }

  addHabit(user: string, habit: Omit<DictationHabit, 'at'>, nowMs = Date.now()): void {
    if (this.readOnly) throw new Fail('read_only', 403, 'AI database is read-only');
    const raw = habitText(habit.raw);
    const final = habitText(habit.final);
    if (!raw || !final) return;
    this.useStrict((db) => {
      db.update(() => {
        db.run(
          'INSERT INTO ai_dictation_habits (user, surface, raw, final, at) VALUES (?, ?, ?, ?, ?)',
          user,
          habit.surface,
          raw,
          final,
          nowMs,
        );
        db.run('DELETE FROM ai_dictation_habits WHERE at <= ?', nowMs - HABITS_TTL_MS);
        db.run(
          'DELETE FROM ai_dictation_habits WHERE user = ? AND id NOT IN (SELECT id FROM ai_dictation_habits WHERE user = ? ORDER BY at DESC, id DESC LIMIT ?)',
          user,
          user,
          HABITS_PER_USER,
        );
        db.run(
          'DELETE FROM ai_dictation_habits WHERE id NOT IN (SELECT id FROM ai_dictation_habits ORDER BY at DESC, id DESC LIMIT ?)',
          HABITS_MAX_ROWS,
        );
      });
    });
  }

  listHabits(user: string, nowMs = Date.now()): DictationHabit[] {
    const query = (db: ReadOnlyDB) =>
      db.all<DictationHabit>(
        'SELECT id, surface, raw, final, at FROM ai_dictation_habits WHERE user = ? AND at > ? ORDER BY at DESC, id DESC LIMIT ?',
        user,
        nowMs - HABITS_TTL_MS,
        HABITS_PER_USER,
      );
    const rows = (this.readOnly ? this.useReadOnly(query) : this.use((db) => query(db))) ?? [];
    return rows.map((r) => ({
      id: Number(r.id),
      surface: String(r.surface),
      raw: String(r.raw),
      final: String(r.final),
      at: Number(r.at),
    }));
  }

  clearHabits(user: string): number {
    return this.useStrict((db) => Number(db.run('DELETE FROM ai_dictation_habits WHERE user = ?', user).changes) || 0);
  }

  deleteHabit(user: string, id: number): boolean {
    return this.useStrict((db) => Number(db.run('DELETE FROM ai_dictation_habits WHERE user = ? AND id = ?', user, id).changes) > 0);
  }

  clearCache(req: ClearCacheRequest): number {
    return this.useStrict((db) => {
      let removed = 0;
      db.update(() => {
        if (req.scope === 'all') {
          removed = Number(db.run('DELETE FROM ai_review_cache').changes) || 0;
        } else if (req.scope === 'machine' && req.machine) {
          removed = Number(db.run('DELETE FROM ai_review_cache WHERE machine = ?', req.machine).changes) || 0;
        } else if (req.scope === 'repo' && req.machine && req.repo) {
          removed = Number(db.run('DELETE FROM ai_review_cache WHERE machine = ? AND repo = ?', req.machine, req.repo).changes) || 0;
        } else if (req.scope === 'file' && req.machine && req.repo && req.path) {
          removed =
            Number(
              db.run('DELETE FROM ai_review_cache WHERE machine = ? AND repo = ? AND path = ?', req.machine, req.repo, req.path).changes,
            ) || 0;
        } else if (req.scope === 'hunk' && req.machine && req.repo && req.path && req.hunkDigest) {
          removed =
            Number(
              db.run(
                'DELETE FROM ai_review_cache WHERE machine = ? AND repo = ? AND path = ? AND hunk_digest = ?',
                req.machine,
                req.repo,
                req.path,
                req.hunkDigest,
              ).changes,
            ) || 0;
        }
      });
      if (this.#pendingTouches.size > 0) {
        if (req.scope === 'all') {
          this.#pendingTouches.clear();
        } else {
          for (const [key, touch] of this.#pendingTouches) {
            const match =
              (req.scope === 'machine' && touch.machine === req.machine) ||
              (req.scope === 'repo' && touch.machine === req.machine && touch.repo === req.repo) ||
              (req.scope === 'file' && touch.machine === req.machine && touch.repo === req.repo && touch.path === req.path) ||
              (req.scope === 'hunk' &&
                touch.machine === req.machine &&
                touch.repo === req.repo &&
                touch.path === req.path &&
                touch.hunkDigest === req.hunkDigest);
            if (match) this.#pendingTouches.delete(key);
          }
        }
        if (this.#pendingTouches.size === 0) this.#clearTouchTimer();
      }
      if (removed > 0) {
        try {
          db.reclaim();
        } catch {
          // Rows are already deleted; incremental vacuum is best-effort.
        }
      }
      return removed;
    });
  }

  dispose(): void {
    this.#clearTouchTimer();
    if (!this.closed && !this.readOnly && this.#pendingTouches.size > 0) {
      this.#flushPendingTouches();
    }
    this.#pendingTouches.clear();
    this.closed = true;
  }
}

/** In-memory store for ephemeral hubs (empty settings path) and tests. */
export class MemoryAiStore implements AiPersistence {
  readonly file = '';
  private readonly usage = new Map<string, RawUsageRow>();
  private readonly counters = new Map<string, CounterRow & { day: string }>();
  private readonly cache = new Map<
    string,
    ReviewCacheEntry & { bytes: number; createdAt: number; lastAccessedAt: number; expiresAt: number }
  >();
  private habits: (DictationHabit & { user: string; id: number })[] = [];
  private habitSeq = 0;
  private readonly maxBytes: number;
  private readonly ttlMs: number;
  private readonly readOnly: boolean;

  constructor(limits: AiStoreLimits = {}) {
    this.maxBytes = limits.maxBytes ?? REVIEW_CACHE_MAX_BYTES;
    this.ttlMs = limits.ttlMs ?? REVIEW_CACHE_TTL_MS;
    this.readOnly = Boolean(limits.readOnly);
  }

  private pending: UsageDelta[] = [];
  resolvePrices(rates: PendingRates | undefined, now: number, cancelled?: Int32Array) {
    const quote = (rates && !priceWithdrawn(cancelled) && backfill(rates)) || undefined;
    this.pending = this.pending.filter((d) => {
      if (d.pending!.at <= now - 90 * 86400_000) return false;
      const changes = quote?.(d);
      if (!changes) return true;
      for (const change of changes) this.recordUsage(change);
      return false;
    });
  }
  recordUsage(delta: UsageDelta, cancelled?: Int32Array): void {
    if (this.readOnly) return;
    if (priceWithdrawn(cancelled)) delta = discardPrice(delta);
    if (delta.pending && delta.costStatus === 'missing_price') this.pending.push(delta);
    const cost_status = delta.costStatus ?? 'legacy',
      price_version = delta.priceVersion ?? '';
    const k = JSON.stringify([delta.day, delta.task, delta.provider, delta.model, cost_status, price_version]);
    const cur = this.usage.get(k) ?? {
      day: delta.day,
      task: delta.task,
      provider: delta.provider,
      model: delta.model,
      requests: 0,
      ok_count: 0,
      error_count: 0,
      cancel_count: 0,
      cache_hits: 0,
      input_tokens: 0,
      output_tokens: 0,
      audio_ms: 0,
      duration_ms: 0,
      cost_usd_micros: 0,
      cost_status,
      price_version,
    };
    cur.requests += delta.requests ?? 0;
    cur.ok_count += delta.ok ?? 0;
    cur.error_count += delta.error ?? 0;
    cur.cancel_count += delta.cancel ?? 0;
    cur.cache_hits += delta.cacheHits ?? 0;
    cur.input_tokens += delta.inputTokens ?? 0;
    cur.output_tokens += delta.outputTokens ?? 0;
    cur.audio_ms += delta.audioMs ?? 0;
    cur.duration_ms += delta.durationMs ?? 0;
    cur.cost_usd_micros += delta.costUsdMicros ?? 0;
    if (!cur.requests && cost_status === 'missing_price') this.usage.delete(k);
    else this.usage.set(k, cur);
  }

  queryUsage(range: UsageRange, nowMs = Date.now()): UsageSummary {
    const since = cutoffDay(range, nowMs);
    const rows = [...this.usage.values()].filter((r) => !since || r.day >= since);
    return aggregateUsageRows(range, rows);
  }

  addCounters(delta: CounterDelta): void {
    if (this.readOnly) return;
    for (const [name, value] of Object.entries(delta.counters)) {
      if (!Number.isFinite(value) || value === 0) continue;
      const k = [delta.day, delta.kind, delta.provider, delta.model, name].join('\0');
      const cur = this.counters.get(k) ?? {
        day: delta.day,
        kind: delta.kind,
        provider: delta.provider,
        model: delta.model,
        name,
        value: 0,
      };
      cur.value += Math.round(value);
      this.counters.set(k, cur);
    }
  }

  addHabit(user: string, habit: Omit<DictationHabit, 'at'>, nowMs = Date.now()): void {
    if (this.readOnly) throw new Fail('read_only', 403, 'AI store is read-only');
    const raw = habitText(habit.raw);
    const final = habitText(habit.final);
    if (!raw || !final) return;
    this.habits.push({ user, surface: habit.surface, raw, final, at: nowMs, id: ++this.habitSeq });
    const newest = (a: { at: number; id: number }, b: { at: number; id: number }) => b.at - a.at || b.id - a.id;
    this.habits = this.habits.filter((h) => h.at > nowMs - HABITS_TTL_MS).sort(newest);
    let mine = 0;
    this.habits = this.habits.filter((h) => h.user !== user || ++mine <= HABITS_PER_USER).slice(0, HABITS_MAX_ROWS);
  }

  listHabits(user: string, nowMs = Date.now()): DictationHabit[] {
    return this.habits
      .filter((h) => h.user === user && h.at > nowMs - HABITS_TTL_MS)
      .slice(0, HABITS_PER_USER)
      .map(({ id, surface, raw, final, at }) => ({ id, surface, raw, final, at }));
  }

  clearHabits(user: string): number {
    if (this.readOnly) throw new Fail('read_only', 403, 'AI store is read-only');
    const before = this.habits.length;
    this.habits = this.habits.filter((h) => h.user !== user);
    return before - this.habits.length;
  }

  deleteHabit(user: string, id: number): boolean {
    if (this.readOnly) throw new Fail('read_only', 403, 'AI store is read-only');
    const before = this.habits.length;
    this.habits = this.habits.filter((h) => h.user !== user || h.id !== id);
    return this.habits.length < before;
  }

  queryCounters(range: UsageRange, nowMs = Date.now()): CounterRow[] {
    const since = cutoffDay(range, nowMs);
    const sum = new Map<string, CounterRow>();
    for (const r of this.counters.values()) {
      if (since && r.day < since) continue;
      const k = [r.kind, r.provider, r.model, r.name].join('\0');
      const cur = sum.get(k) ?? { kind: r.kind, provider: r.provider, model: r.model, name: r.name, value: 0 };
      cur.value += r.value;
      sum.set(k, cur);
    }
    return [...sum.values()];
  }

  getReviewBatch(keys: readonly string[], nowMs = Date.now(), readOnly = false): Record<string, ReviewCacheHit> {
    const skipTouch = this.readOnly || readOnly;
    const out: Record<string, ReviewCacheHit> = {};
    for (const k of keys) {
      const hit = this.cache.get(k);
      if (!hit || hit.expiresAt <= nowMs) continue;
      if (!skipTouch) hit.lastAccessedAt = nowMs;
      out[k] = { explanation: hit.explanation, model: hit.model, createdAt: hit.createdAt };
    }
    return out;
  }

  putReviewBatch(entries: readonly ReviewCacheEntry[], nowMs = Date.now()): void {
    if (this.readOnly) return;
    for (const e of entries) {
      const bytes = entryByteSize(e);
      if (bytes > this.maxBytes) continue;
      this.cache.set(e.cacheKey, {
        ...e,
        bytes,
        createdAt: nowMs,
        lastAccessedAt: nowMs,
        expiresAt: nowMs + this.ttlMs,
      });
    }
    for (const [k, v] of this.cache) {
      if (v.expiresAt <= nowMs) this.cache.delete(k);
    }
    let total = 0;
    for (const v of this.cache.values()) total += v.bytes;
    if (total > this.maxBytes) {
      const ordered = [...this.cache.entries()].sort(
        (a, b) => a[1].lastAccessedAt - b[1].lastAccessedAt || a[1].createdAt - b[1].createdAt,
      );
      for (const [k, v] of ordered) {
        if (total <= this.maxBytes) break;
        this.cache.delete(k);
        total -= v.bytes;
      }
    }
  }

  cacheSummary(nowMs = Date.now()): CacheSummary {
    const map = new Map<string, CacheScopeStats>();
    let totalEntries = 0;
    let totalBytes = 0;
    for (const v of this.cache.values()) {
      if (v.expiresAt <= nowMs) continue;
      totalEntries++;
      totalBytes += v.bytes;
      const sk = `${v.machine}\0${v.repo}`;
      const cur = map.get(sk) ?? { machine: v.machine, repo: v.repo, entries: 0, bytes: 0 };
      cur.entries++;
      cur.bytes += v.bytes;
      map.set(sk, cur);
    }
    return {
      totalEntries,
      totalBytes,
      maxBytes: this.maxBytes,
      ttlDays: Math.round(this.ttlMs / (24 * 60 * 60 * 1000)),
      scopes: [...map.values()].sort((a, b) => b.bytes - a.bytes),
    };
  }

  cacheFiles(machine: string, repo: string, paths: readonly string[] = [], nowMs = Date.now()): CacheFilesListing {
    const only = paths.length > 0 ? new Set(paths) : undefined;
    const map = new Map<string, CacheFileStats>();
    for (const v of this.cache.values()) {
      if (v.expiresAt <= nowMs || v.machine !== machine || v.repo !== repo || (only && !only.has(v.path))) continue;
      const cur = map.get(v.path) ?? { path: v.path, entries: 0, bytes: 0, lastAccessedAt: 0 };
      cur.entries++;
      cur.bytes += v.bytes;
      cur.lastAccessedAt = Math.max(cur.lastAccessedAt, v.lastAccessedAt);
      map.set(v.path, cur);
    }
    return listing([...map.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)));
  }

  clearCache(req: ClearCacheRequest): number {
    if (this.readOnly) throw new Fail('read_only', 403, 'AI store is read-only');
    let removed = 0;
    for (const [k, v] of this.cache) {
      const match =
        req.scope === 'all' ||
        (req.scope === 'machine' && v.machine === req.machine) ||
        (req.scope === 'repo' && v.machine === req.machine && v.repo === req.repo) ||
        (req.scope === 'file' && v.machine === req.machine && v.repo === req.repo && v.path === req.path) ||
        (req.scope === 'hunk' &&
          v.machine === req.machine &&
          v.repo === req.repo &&
          v.path === req.path &&
          v.hunkDigest === req.hunkDigest);
      if (match) {
        this.cache.delete(k);
        removed++;
      }
    }
    return removed;
  }
}
