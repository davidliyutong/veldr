// Rust already launched the workspace host. Its package worker isolates
// module globals without a second Bun installation or a launcher process.
import { Worker as NodeWorker } from 'node:worker_threads';
import { workerStore } from '#shared/store/service.ts';
import { extensions } from './extensions.ts';
import type { ExtensionHostProvider } from '#kernel/plugins/extensions/contract.ts';
import { workerPort } from './extension-pipe.ts';

export const extensionHost: ExtensionHostProvider = {
  supports: (key, id) => extensions.get(key)?.id === id,
  spawn(log) {
    const store = workerStore();
    const worker = new NodeWorker(
      new URL('./extension-main.ts', import.meta.url),
      store ? { workerData: { store }, transferList: [store.port] } : {},
    );
    worker.on('error', (error) => log(String(error)));
    const exited = new Promise<void>((resolve) => worker.once('exit', () => resolve()));
    return {
      port: workerPort(worker),
      pid: process.pid,
      exited,
      kill: () => {
        void worker.terminate();
      },
    };
  },
};
