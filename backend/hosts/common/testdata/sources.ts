import 'reflect-metadata';
import { fileURLToPath } from 'node:url';
import { serveExtensions } from '#kernel/plugins/extensions/child.ts';
import { pipePort } from '../extension-pipe.ts';
import { extensionHostFor } from '../extension-process.ts';
import { extensions } from '../source-fixtures.ts';
import { sdk } from '../workbench-sdk.ts';

export const extensionHost = extensionHostFor(extensions, [fileURLToPath(import.meta.url)]);
if (import.meta.main) {
  console.log = console.info = console.debug = console.warn = console.error;
  serveExtensions(pipePort(process.stdin, process.stdout), extensions, () => process.exit(0), sdk);
  process.stdin.resume();
}
