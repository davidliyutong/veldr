import { hubWorker, StateWorker, type StateWorkerClient, type StateWorkerPool } from '../../../backend/plugin-api/worker.ts';
import type { Logger } from '../../../backend/plugin-api/log.ts';
import type { Kept } from './history.ts';
import type { UsageWorkerData, operations } from './state-worker.ts';
import type { HistoryRecords, UsageStore } from './store.ts';

type Worker = StateWorkerClient<ReturnType<typeof operations>>;

/** Hub-side access to usage history and retained cost reports. */
export class WorkerStore implements UsageStore {
  private readonly worker?: Worker;
  readonly file: string;
  private readonly log: Logger;
  private readonly lifetime?: AbortSignal;

  constructor(file: string, log: Logger, pool?: StateWorkerPool, lifetime?: AbortSignal) {
    this.lifetime = lifetime;
    this.file = file;
    this.log = log;
    if (file) {
      const data: UsageWorkerData = { kind: 'usage', path: file };
      this.worker = pool?.ownsDomain(file)
        ? pool.open<ReturnType<typeof operations>>(data, { name: 'usage', onLog: log })
        : new StateWorker(() => hubWorker<UsageWorkerData>(data), log);
    }
  }

  private async use<T>(f: (worker: Worker, signal: AbortSignal) => Promise<T>, cancel?: AbortSignal): Promise<T | undefined> {
    if (!this.worker) return;
    try {
      const timeout = AbortSignal.timeout(15_000);
      return await f(this.worker, cancel ? AbortSignal.any([cancel, timeout]) : timeout);
    } catch (e) {
      if (!cancel?.aborted) this.log((e as Error).message);
    }
  }

  readHistory() {
    return this.use((worker, signal) => worker.request('readHistory', signal), this.lifetime);
  }

  writeHistory(history: HistoryRecords, accounts: Iterable<Kept>) {
    return this.use((worker, signal) =>
      worker.write('writeHistory', signal, { windows: history.windows, alerts: history.alerts }, [...accounts]),
    );
  }

  readMachineCosts() {
    return this.use((worker, signal) => worker.request('readMachineCosts', signal), this.lifetime);
  }

  saveMachineCost(key: string, machine: string, entry: unknown, evicted: readonly string[]) {
    return this.use((worker, signal) => worker.write('saveMachineCost', signal, key, machine, entry, evicted));
  }

  deleteMachineCosts(machine: string) {
    return this.use((worker, signal) => worker.write('deleteMachineCosts', signal, machine));
  }

  async close(): Promise<void> {
    await this.worker?.close();
  }
}
