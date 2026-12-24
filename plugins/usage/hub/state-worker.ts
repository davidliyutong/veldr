import { stateLog } from '../../../backend/plugin-api/worker.ts';
import type { Kept } from './history.ts';
import { Store, type HistoryRecords } from './store.ts';

/** What the worker thread of the usage store starts with. */
export interface UsageWorkerData {
  kind: 'usage';
  path: string;
}

export function operations({ path }: UsageWorkerData) {
  const store = new Store(path, stateLog);
  return {
    readHistory: (_signal: AbortSignal) => store.readHistory(),
    writeHistory: (_signal: AbortSignal, history: HistoryRecords, accounts: Kept[]) => store.writeHistory(history, accounts),
    readMachineCosts: (_signal: AbortSignal) => store.readMachineCosts(),
    saveMachineCost: (_signal: AbortSignal, key: string, machine: string, entry: unknown, evicted: readonly string[]) =>
      store.saveMachineCost(key, machine, entry, evicted),
    deleteMachineCosts: (_signal: AbortSignal, machine: string) => store.deleteMachineCosts(machine),
    dispose: () => store.close(),
  };
}
