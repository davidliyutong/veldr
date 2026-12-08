import { workerData } from 'node:worker_threads';
import { AiStore, type CounterDelta, type DictationHabit, type ReviewCacheEntry, type UsageDelta } from '#features/ai/store.ts';
import type { ClearCacheRequest, UsageRange } from '#features/ai/protocol.ts';
import { Store, type HistoryRecords } from '#features/usage/store.ts';
import type { Kept } from '#features/usage/history.ts';
import { AccessLog } from '#features/vault/accesslog.ts';
import { ModelCacheStore } from '#features/providers/modelcache.ts';
import type { ModelInfo } from '#features/providers/types.ts';
import { WhiteboardStore } from '#features/whiteboard/store.ts';
import type { CreateBoardInput, SaveBoardInput, WhiteboardListFilter, WorkspaceRef } from '#features/whiteboard/types.ts';
import { serveStateWorker, stateLog } from '#shared/lib/state-worker.ts';
import { tidyHubDBs } from '#shared/store/hubdb.ts';

export type HubWorkerData =
  | { kind: 'ai'; path: string; readOnly?: boolean }
  | { kind: 'usage'; path: string }
  | { kind: 'providers'; path: string }
  | { kind: 'whiteboard'; path: string }
  | { kind: 'vault'; options: Omit<ConstructorParameters<typeof AccessLog>[0], 'logger'> }
  | { kind: 'maintenance' };

export function aiOperations(path: string, readOnly = false) {
  const store = new AiStore(path, stateLog, { readOnly });
  return {
    recordUsage: (_signal: AbortSignal, delta: UsageDelta) => store.recordUsage(delta),
    queryUsage: (_signal: AbortSignal, range: UsageRange, nowMs?: number) => store.queryUsage(range, nowMs),
    addCounters: (_signal: AbortSignal, delta: CounterDelta) => store.addCounters(delta),
    queryCounters: (_signal: AbortSignal, range: UsageRange, nowMs?: number) => store.queryCounters(range, nowMs),
    getReviewBatch: (_signal: AbortSignal, keys: readonly string[], nowMs?: number, ro?: boolean) => store.getReviewBatch(keys, nowMs, ro),
    putReviewBatch: (_signal: AbortSignal, entries: readonly ReviewCacheEntry[], nowMs?: number) => store.putReviewBatch(entries, nowMs),
    cacheSummary: (_signal: AbortSignal, nowMs?: number) => store.cacheSummary(nowMs),
    cacheFiles: (_signal: AbortSignal, machine: string, repo: string, paths?: readonly string[], nowMs?: number) =>
      store.cacheFiles(machine, repo, paths, nowMs),
    clearCache: (_signal: AbortSignal, req: ClearCacheRequest) => store.clearCache(req),
    forgetMachine: (_signal: AbortSignal, machine: string) => store.forgetMachine(machine),
    addHabit: (_signal: AbortSignal, user: string, habit: Omit<DictationHabit, 'at'>, nowMs?: number) => store.addHabit(user, habit, nowMs),
    listHabits: (_signal: AbortSignal, user: string, nowMs?: number) => store.listHabits(user, nowMs),
    clearHabits: (_signal: AbortSignal, user: string) => store.clearHabits(user),
    deleteHabit: (_signal: AbortSignal, user: string, id: number) => store.deleteHabit(user, id),
  };
}

export function usageOperations(path: string) {
  const store = new Store(path, stateLog);
  return {
    readHistory: (_signal: AbortSignal) => store.readHistory(),
    writeHistory: (_signal: AbortSignal, history: HistoryRecords, accounts: Kept[]) => store.writeHistory(history, accounts),
    readMachineCosts: (_signal: AbortSignal) => store.readMachineCosts(),
    saveMachineCost: (_signal: AbortSignal, key: string, machine: string, entry: unknown, evicted: readonly string[]) =>
      store.saveMachineCost(key, machine, entry, evicted),
    deleteMachineCosts: (_signal: AbortSignal, machine: string) => store.deleteMachineCosts(machine),
  };
}

export function providersOperations(path: string) {
  const store = new ModelCacheStore(path, stateLog);
  return {
    get: (_signal: AbortSignal, provider: string) => store.get(provider),
    put: (_signal: AbortSignal, provider: string, models: ModelInfo[], fetchedAt: number) => store.put(provider, models, fetchedAt),
    delete: (_signal: AbortSignal, provider: string) => store.delete(provider),
  };
}

export function whiteboardOperations(path: string) {
  const store = new WhiteboardStore(path, stateLog);
  return {
    list: (_signal: AbortSignal, filter?: WhiteboardListFilter) => store.list(filter),
    get: (_signal: AbortSignal, id: string) => store.get(id),
    create: (_signal: AbortSignal, input: CreateBoardInput) => store.create(input),
    save: (_signal: AbortSignal, id: string, input: SaveBoardInput) => store.save(id, input),
    setWorkspaces: (_signal: AbortSignal, id: string, workspaces: WorkspaceRef[], nowMs?: number) =>
      store.setWorkspaces(id, workspaces, nowMs),
    rename: (_signal: AbortSignal, id: string, title: string, nowMs?: number) => store.rename(id, title, nowMs),
    delete: (_signal: AbortSignal, id: string) => store.delete(id),
    forgetMachine: (_signal: AbortSignal, machine: string) => store.forgetMachine(machine),
  };
}

export function accessOperations(options: Omit<ConstructorParameters<typeof AccessLog>[0], 'logger'>) {
  const log = new AccessLog({ ...options, logger: stateLog });
  return {
    add: (_signal: AbortSignal, ...args: Parameters<AccessLog['add']>) => log.add(...args),
    list: (_signal: AbortSignal) => log.list(),
    close: (_signal: AbortSignal) => log.close(),
  };
}

export const maintenance = {
  tidy(_signal: AbortSignal, settings: string): void {
    try {
      const t = tidyHubDBs(settings);
      if (t.old.length) stateLog(`removed the database of earlier releases: ${t.old.join(', ')}`);
      if (t.others.length) stateLog(`removed other hosts' unused databases: ${t.others.join(', ')}`);
    } catch (e) {
      stateLog(`databases of earlier releases or other hosts: ${(e as Error).message}`);
    }
  },
};

const data = workerData as HubWorkerData;
switch (data.kind) {
  case 'ai':
    serveStateWorker(aiOperations(data.path, data.readOnly));
    break;
  case 'usage':
    serveStateWorker(usageOperations(data.path));
    break;
  case 'providers':
    serveStateWorker(providersOperations(data.path));
    break;
  case 'whiteboard':
    serveStateWorker(whiteboardOperations(data.path));
    break;
  case 'vault':
    serveStateWorker(accessOperations(data.options));
    break;
  case 'maintenance':
    serveStateWorker(maintenance);
    break;
}
