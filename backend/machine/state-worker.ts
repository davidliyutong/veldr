import { Worker } from 'node:worker_threads';

/** What a state worker thread of the machine executable starts with: the
 * kind of work it serves and its options, structured-cloneable. Each
 * feature declares its own beside its operations; hosts/bun/state-worker.ts
 * maps a kind to them. */
export interface MachineWorkerData {
  readonly kind: string;
}

/** Starts an embedded worker in the compiled executable or its source entry in development. */
export function machineWorker<D extends MachineWorkerData>(data: D): Worker {
  const path = Bun.isStandaloneExecutable ? './state-worker.ts' : '../hosts/bun/source-machine-worker.ts';
  return new Worker(new URL(path, import.meta.url), { workerData: data });
}
