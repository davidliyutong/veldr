// Hub-side worker proxy for AI usage statistics and review cache persistence,
// offloading synchronous node:sqlite statements onto a dedicated thread.
import { Fail } from '../../../backend/plugin-api/errors.ts';
import { hubWorker, StateWorker, type StateWorkerClient, type StateWorkerPool } from '../../../backend/plugin-api/worker.ts';
import type { Logger } from '../../../backend/plugin-api/log.ts';
import type { ClearCacheRequest, UsageRange } from '../protocol.ts';
import type { AiWorkerData, operations } from './state-worker.ts';
import {
  MemoryAiStore,
  REVIEW_CACHE_MAX_BYTES,
  REVIEW_CACHE_TTL_DAYS,
  type AiPersistence,
  type CacheFilesListing,
  type CacheSummary,
  type CounterDelta,
  type CounterRow,
  type DictationHabit,
  type ReviewCacheEntry,
  type ReviewCacheHit,
  type UsageDelta,
  type UsageSummary,
} from './store.ts';

type Worker = StateWorkerClient<ReturnType<typeof operations>>;

export interface WorkerAiStoreOptions {
  /** Override per-request worker timeout in ms (default 15_000; tests). */
  timeoutMs?: number;
  /** Override StateWorker instance (tests). */
  worker?: Worker;
  /** Shared hub-db state worker pool. */
  pool?: StateWorkerPool;
  openWorker?: typeof hubWorker;
}

const DEFAULT_WORKER_TIMEOUT_MS = 15_000;

export class WorkerAiStore implements AiPersistence {
  private readonly worker?: Worker;
  private readonly fallback?: MemoryAiStore;
  readonly file: string;
  private readonly readOnly: boolean;
  private readonly timeoutMs: number;
  private readonly log: Logger;

  constructor(file: string, log: Logger, readOnly = false, opts: WorkerAiStoreOptions = {}) {
    this.file = file;
    this.log = log;
    this.readOnly = readOnly;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_WORKER_TIMEOUT_MS;
    if (opts.worker) this.worker = opts.worker;
    else if (file) {
      const data: AiWorkerData = { kind: 'ai', path: file, readOnly };
      this.worker = opts.pool?.ownsDomain(file)
        ? opts.pool.open<ReturnType<typeof operations>>(data, { name: 'ai', onLog: log })
        : new StateWorker(() => (opts.openWorker ?? hubWorker)(data), log);
    } else this.fallback = new MemoryAiStore({ readOnly });
  }

  private async use<T>(f: (worker: Worker, signal: AbortSignal) => Promise<T>, fallbackValue: T): Promise<T> {
    if (!this.worker) return fallbackValue;
    try {
      return await f(this.worker, AbortSignal.timeout(this.timeoutMs));
    } catch (e) {
      this.log(`ai store: ${(e as Error).message}`);
      return fallbackValue;
    }
  }

  /** Executes a user-facing mutation (e.g. clearing habits or review cache) on
   * the worker thread without swallowing failures or timeouts into a 200 OK no-op. */
  private async useStrict<T>(f: (worker: Worker, signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.readOnly) throw new Fail('read_only', 403, 'AI store is read-only');
    if (!this.worker) throw new Fail('io', 500, 'AI store worker unavailable');
    const signal = AbortSignal.timeout(this.timeoutMs);
    try {
      return await f(this.worker, signal);
    } catch (e) {
      this.log(`ai store: ${(e as Error).message}`);
      if (e instanceof Fail) throw e;
      if (signal.aborted || (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError'))) {
        throw new Fail('timeout', 504, 'AI store operation timed out');
      }
      throw new Fail('io', 500, 'AI store operation failed');
    }
  }

  async resolvePrices(rates: import('./store.ts').PendingRates | undefined, now: number, cancelled?: Int32Array) {
    if (this.readOnly) return;
    if (this.fallback) return this.fallback.resolvePrices(rates, now, cancelled);
    await this.use((w, signal) => w.write('resolvePrices', signal, rates, now, cancelled), undefined);
  }
  async recordUsage(delta: UsageDelta, cancelled?: Int32Array): Promise<void> {
    if (this.readOnly) return;
    if (this.fallback) {
      this.fallback.recordUsage(delta, cancelled);
      return;
    }
    await this.use((w, signal) => w.write('recordUsage', signal, delta, cancelled), undefined);
  }

  async queryUsage(range: UsageRange, nowMs = Date.now()): Promise<UsageSummary> {
    if (this.fallback) return this.fallback.queryUsage(range, nowMs);
    const empty: UsageSummary = {
      range,
      totals: {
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
      },
      byDay: [],
      byTask: [],
      byModel: [],
    };
    return this.use((w, signal) => w.request('queryUsage', signal, range, nowMs), empty);
  }

  async addCounters(delta: CounterDelta): Promise<void> {
    if (this.readOnly) return;
    if (this.fallback) return this.fallback.addCounters(delta);
    await this.use((w, signal) => w.write('addCounters', signal, delta), undefined);
  }

  async queryCounters(range: UsageRange, nowMs = Date.now()): Promise<CounterRow[]> {
    if (this.fallback) return this.fallback.queryCounters(range, nowMs);
    return this.use((w, signal) => w.request('queryCounters', signal, range, nowMs), []);
  }

  async getReviewBatch(keys: readonly string[], nowMs = Date.now(), readOnly = false): Promise<Record<string, ReviewCacheHit>> {
    const ro = this.readOnly || readOnly;
    if (this.fallback) return this.fallback.getReviewBatch(keys, nowMs, ro);
    return this.use((w, signal) => w.request('getReviewBatch', signal, [...keys], nowMs, ro), {});
  }

  async putReviewBatch(entries: readonly ReviewCacheEntry[], nowMs = Date.now()): Promise<void> {
    if (this.readOnly) return;
    if (this.fallback) {
      this.fallback.putReviewBatch(entries, nowMs);
      return;
    }
    await this.use((w, signal) => w.write('putReviewBatch', signal, [...entries], nowMs), undefined);
  }

  async cacheSummary(nowMs = Date.now()): Promise<CacheSummary> {
    if (this.fallback) return this.fallback.cacheSummary(nowMs);
    return this.use((w, signal) => w.request('cacheSummary', signal, nowMs), {
      totalEntries: 0,
      totalBytes: 0,
      maxBytes: REVIEW_CACHE_MAX_BYTES,
      ttlDays: REVIEW_CACHE_TTL_DAYS,
      scopes: [],
    });
  }

  async cacheFiles(machine: string, repo: string, paths: readonly string[] = [], nowMs = Date.now()): Promise<CacheFilesListing> {
    if (this.fallback) return this.fallback.cacheFiles(machine, repo, paths, nowMs);
    return this.use((w, signal) => w.request('cacheFiles', signal, machine, repo, [...paths], nowMs), { files: [], truncated: false });
  }

  async clearCache(req: ClearCacheRequest): Promise<number> {
    if (this.readOnly) throw new Fail('read_only', 403, 'AI store is read-only');
    if (this.fallback) return this.fallback.clearCache(req);
    return this.useStrict((w, signal) => w.write('clearCache', signal, req));
  }

  async addHabit(user: string, habit: Omit<DictationHabit, 'at'>, nowMs = Date.now()): Promise<void> {
    if (this.readOnly) throw new Fail('read_only', 403, 'AI store is read-only');
    if (this.fallback) return this.fallback.addHabit(user, habit, nowMs);
    await this.useStrict((w, signal) => w.write('addHabit', signal, user, habit, nowMs));
  }

  async listHabits(user: string, nowMs = Date.now()): Promise<DictationHabit[]> {
    if (this.fallback) return this.fallback.listHabits(user, nowMs);
    return this.use((w, signal) => w.request('listHabits', signal, user, nowMs), []);
  }

  async clearHabits(user: string): Promise<number> {
    if (this.readOnly) throw new Fail('read_only', 403, 'AI store is read-only');
    if (this.fallback) return this.fallback.clearHabits(user);
    return this.useStrict((w, signal) => w.write('clearHabits', signal, user));
  }

  async deleteHabit(user: string, id: number): Promise<boolean> {
    if (this.readOnly) throw new Fail('read_only', 403, 'AI store is read-only');
    if (this.fallback) return this.fallback.deleteHabit(user, id);
    return this.useStrict((w, signal) => w.write('deleteHabit', signal, user, id));
  }

  async close(): Promise<void> {
    await this.worker?.close();
  }
}
