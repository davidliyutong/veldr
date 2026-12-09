// An entry point of the hub for its state worker threads
// (shared/lib/hub-worker.ts): each serves the operations of the store its
// kind names, which the store's feature defines beside the store.
import { workerData } from 'node:worker_threads';
import { aiOperations, type AiWorkerData } from '#features/ai/store-ops.ts';
import { providersOperations, type ProvidersWorkerData } from '#features/providers/modelcache.ts';
import { usageOperations, type UsageWorkerData } from '#features/usage/store-ops.ts';
import { accessOperations, type AccessLogWorkerData } from '#features/vault/accesslog-ops.ts';
import { whiteboardOperations, type WhiteboardWorkerData } from '#features/whiteboard/store-ops.ts';
import { serveStateWorker, stateLog } from '#shared/lib/state-worker.ts';
import { tidyHubDBs } from '#shared/store/hubdb.ts';

type HubWorkerData =
  AiWorkerData | UsageWorkerData | ProvidersWorkerData | WhiteboardWorkerData | AccessLogWorkerData | { kind: 'maintenance' };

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
