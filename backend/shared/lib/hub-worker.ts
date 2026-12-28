import { workerStore } from '../store/service.ts';
import { Worker } from 'node:worker_threads';

/** What a hub's state worker thread starts with: the kind of store it
 * serves and that store's options, structured-cloneable. Each feature
 * declares its own beside its store's operations;
 * hosts/common/hub-state-worker.ts maps a kind to them. */
export interface HubWorkerData {
  readonly kind: string;
}

export function hubWorker<D extends HubWorkerData>(data: D): Worker {
  const runtime = globalThis as { Bun?: { isStandaloneExecutable?: boolean } };
  const filename = runtime.Bun?.isStandaloneExecutable ? './hub-state-worker.ts' : '../../hosts/common/source-state-worker.ts';
  const store = workerStore();
  return new Worker(
    new URL(filename, import.meta.url),
    store ? { workerData: { ...data, store }, transferList: [store.port] } : { workerData: data },
  );
}
