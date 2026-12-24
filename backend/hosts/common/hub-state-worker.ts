// An entry point of the hub for its state worker threads
// (shared/lib/hub-worker.ts): each serves the operations of the store its
// kind names, which the store's feature defines beside the store.
import { sdk } from './workbench-sdk.ts';
import { importModule } from '#shared/plugins/loader.ts';
import { workerData } from 'node:worker_threads';
import { serveStateWorker, stateLog } from '#shared/lib/state-worker.ts';
import { serveStateWorkerPool } from '#shared/lib/state-worker-pool.ts';
import { tidyHubDBs } from '#shared/store/hubdb.ts';
import { forgetStored } from '#kernel/plugins/machines.ts';
import { machineEntries } from './machine-state.ts';
import { pluginOperations, type PluginWorkerData } from './state-workers.ts';

export const maintenance = {
  forget(signal: AbortSignal, settingsFile: string, machine: string) {
    return forgetStored(machineEntries, machine, settingsFile, stateLog, signal);
  },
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

const data = workerData as
  | PluginWorkerData
  | { kind: 'pool' }
  | { kind: 'maintenance' }
  | { kind: 'package'; bytes: Uint8Array; integrity: string; config: unknown };
if (data.kind === 'pool') {
  serveStateWorkerPool((slotData) => pluginOperations(slotData as PluginWorkerData));
} else if (data.kind === 'package') {
  void importModule(data.bytes, data.integrity, sdk).then(({ operations }) => serveStateWorker(operations(data.config)));
} else serveStateWorker(data.kind === 'maintenance' ? maintenance : pluginOperations(data));
