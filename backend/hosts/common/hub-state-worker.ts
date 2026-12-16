// An entry point of the hub for its state worker threads
// (shared/lib/hub-worker.ts): each serves the operations of the store its
// kind names, which the store's feature defines beside the store.
import { workerData } from 'node:worker_threads';
import { serveStateWorker, stateLog } from '#shared/lib/state-worker.ts';
import { tidyHubDBs } from '#shared/store/hubdb.ts';
import { pluginOperations, type PluginWorkerData } from './state-workers.ts';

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

const data = workerData as PluginWorkerData | { kind: 'maintenance' };
serveStateWorker(data.kind === 'maintenance' ? maintenance : pluginOperations(data));
