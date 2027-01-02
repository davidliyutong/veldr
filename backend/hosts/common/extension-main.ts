import 'reflect-metadata';
import { parentPort, workerData } from 'node:worker_threads';
import { bindStore } from '#shared/store/service.ts';
import { serveExtensions } from '#kernel/plugins/extensions/child.ts';
import { workerPort } from './extension-pipe.ts';
import { sdk } from './workbench-sdk.ts';
import { extensions } from './extensions.ts';

if (!parentPort) throw Error('missing workspace worker port');
if (workerData?.store) bindStore(workerData.store);
console.log = console.info = console.debug = console.warn = console.error;
serveExtensions(workerPort(parentPort), extensions, () => process.exit(0), sdk);
