// Embedded machine workers for storage and installed actions.
import type { PackageWorkerData } from '#machine/package-action.ts';
import { packageActions } from './package-worker.ts';
import { workerData } from 'node:worker_threads';
import { serveJournal } from '../../../plugins/chat/machine/host/journal-worker.ts';
import { historyOperations, type HistoryWorkerData } from '../../../plugins/terminals/machine/operations.ts';
import { importModule, type WorkerProgram } from '#shared/plugins/loader.ts';
import { sdk } from '../machine/workbench-sdk.ts';
import { serveStateWorker } from '#shared/lib/state-worker.ts';

type StateWorkerData = PackageWorkerData | HistoryWorkerData | WorkerProgram | { kind: 'journal' };

const data = workerData as StateWorkerData;
if (data.kind === 'journal') serveJournal();
else if (data.kind === 'plugin') serveStateWorker(packageActions(data));
else if (data.kind === 'package') {
  void importModule(data.bytes, data.integrity, sdk).then(({ operations }) => serveStateWorker(operations(data.config)));
} else serveStateWorker(historyOperations(data.config, { timing: data.timing }));
