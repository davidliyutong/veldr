import { stateLog } from '../../../backend/plugin-api/worker.ts';
import type { ModelInfo } from '../shared/types.ts';
import { ModelCacheStore } from './modelcache.ts';

/** What the worker thread of the table starts with. */
export interface ProvidersWorkerData {
  kind: 'providers';
  path: string;
}

/** The table's operations on the hub's state worker thread
 * (hosts/common/hub-state-worker.ts runs them for the kind 'providers'). */
export function operations({ path }: ProvidersWorkerData) {
  const store = new ModelCacheStore(path, stateLog);
  return {
    get: (_signal: AbortSignal, provider: string, source: string) => store.get(provider, source),
    put: (_signal: AbortSignal, provider: string, models: ModelInfo[], fetchedAt: number, source: string) =>
      store.put(provider, models, fetchedAt, source),
    delete: (_signal: AbortSignal, provider: string) => store.delete(provider),
    dispose: () => store.close(),
  };
}
