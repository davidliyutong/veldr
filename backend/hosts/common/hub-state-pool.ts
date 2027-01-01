import { serveStateWorkerPool } from '#shared/lib/state-worker-pool.ts';
import { configureSharedPoolRetention } from '#shared/store/shared.ts';
import { pluginOperations, type PluginWorkerData } from './state-workers.ts';
import type { Operations } from '#shared/lib/state-worker.ts';

export const WORKER_POOL_IDLE_MS = 30_000;
export function serveHubPool(additional: ReadonlyMap<string, (config: never) => Operations> = new Map()) {
  const retention = configureSharedPoolRetention({ idleMs: WORKER_POOL_IDLE_MS });
  serveStateWorkerPool(
    (data) => {
      const operations = additional.get((data as { kind: string }).kind);
      return operations ? operations(data as never) : pluginOperations(data as PluginWorkerData);
    },
    { onEmpty: () => retention.release() },
  );
}
