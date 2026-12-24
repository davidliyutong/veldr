// Pure Node/Bun worker launcher for standalone chat-host.mjs: the bundle file
// itself serves as the worker entry when workerData.kind === 'journal'.
import { Worker } from 'node:worker_threads';

export interface MachineWorkerData {
  readonly kind: string;
}

export function machineWorker<D extends MachineWorkerData>(data: D): Worker {
  return new Worker(new URL(import.meta.url), { workerData: data });
}
