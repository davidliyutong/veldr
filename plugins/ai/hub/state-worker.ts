import { stateLog } from '../../../backend/plugin-api/worker.ts';
import type { ClearCacheRequest, UsageRange } from '../protocol.ts';
import { AiStore, type CounterDelta, type DictationHabit, type ReviewCacheEntry, type UsageDelta } from './store.ts';

/** What the worker thread of the AI store starts with. */
export interface AiWorkerData {
  kind: 'ai';
  path: string;
  readOnly?: boolean;
}

export function operations({ path, readOnly = false }: AiWorkerData) {
  const store = new AiStore(path, stateLog, { readOnly });
  return {
    resolvePrices: (_signal: AbortSignal, rates: import('./store.ts').PendingRates | undefined, now: number, cancelled?: Int32Array) =>
      store.resolvePrices(rates, now, cancelled),
    recordUsage: (_signal: AbortSignal, delta: UsageDelta, cancelled?: Int32Array) => store.recordUsage(delta, cancelled),
    queryUsage: (_signal: AbortSignal, range: UsageRange, nowMs?: number) => store.queryUsage(range, nowMs),
    addCounters: (_signal: AbortSignal, delta: CounterDelta) => store.addCounters(delta),
    queryCounters: (_signal: AbortSignal, range: UsageRange, nowMs?: number) => store.queryCounters(range, nowMs),
    getReviewBatch: (_signal: AbortSignal, keys: readonly string[], nowMs?: number, ro?: boolean) => store.getReviewBatch(keys, nowMs, ro),
    putReviewBatch: (_signal: AbortSignal, entries: readonly ReviewCacheEntry[], nowMs?: number) => store.putReviewBatch(entries, nowMs),
    cacheSummary: (_signal: AbortSignal, nowMs?: number) => store.cacheSummary(nowMs),
    cacheFiles: (_signal: AbortSignal, machine: string, repo: string, paths?: readonly string[], nowMs?: number) =>
      store.cacheFiles(machine, repo, paths, nowMs),
    clearCache: (_signal: AbortSignal, req: ClearCacheRequest) => store.clearCache(req),
    addHabit: (_signal: AbortSignal, user: string, habit: Omit<DictationHabit, 'at'>, nowMs?: number) => store.addHabit(user, habit, nowMs),
    listHabits: (_signal: AbortSignal, user: string, nowMs?: number) => store.listHabits(user, nowMs),
    clearHabits: (_signal: AbortSignal, user: string) => store.clearHabits(user),
    deleteHabit: (_signal: AbortSignal, user: string, id: number) => store.deleteHabit(user, id),
    dispose: () => store.dispose(),
  };
}
