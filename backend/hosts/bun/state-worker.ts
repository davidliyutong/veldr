// Embedded machine workers for storage and installed actions.
import type { PackageWorkerData } from '#machine/package-action.ts';
import { packageActions } from './package-worker.ts';
import { workerData } from 'node:worker_threads';
import { serveJournal } from '../../../plugins/chat/machine/host/journal-worker.ts';
import { historyOperations, type HistoryWorkerData } from '../../../plugins/history/machine/operations.ts';
import { cacheOperations, type CacheWorkerData } from '../../../plugins/usage/machine/cache.ts';
import { serveStateWorker } from '#shared/lib/state-worker.ts';

type StateWorkerData = PackageWorkerData | HistoryWorkerData | CacheWorkerData | { kind: 'journal' };

const data = workerData as StateWorkerData;
if (data.kind === 'journal') serveJournal();
else if (data.kind === 'plugin') serveStateWorker(packageActions(data));
else serveStateWorker(data.kind === 'history' ? historyOperations(data.config, { timing: data.timing }) : cacheOperations(data.base));
