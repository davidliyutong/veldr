import 'reflect-metadata';
import { serveExtensions } from '#kernel/plugins/extensions/child.ts';
import { pipePort } from './extension-pipe.ts';
import { sdk } from './workbench-sdk.ts';
import { extensions } from './extensions.ts';

// Stdout is the private RPC transport, including in a standalone binary.
console.log = console.info = console.debug = console.warn = console.error;
serveExtensions(pipePort(process.stdin, process.stdout), extensions, () => process.exit(0), sdk);
process.stdin.resume();
