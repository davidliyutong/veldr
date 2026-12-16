// Keep the backend working directory and preload even for plugin files
// outside it. An unknown or UI-only plugin must never run the whole suite.
import { join } from 'node:path';
import { backendTestFiles } from './hubtests.ts';

const root = join(import.meta.dir, '..');
const args = process.argv.slice(2);
const hubOnly = args[0] === '--hub';
if (hubOnly) args.shift();
const plugin = args[0] === '--plugin' ? (args.splice(0, 2)[1] ?? '') : undefined;
const files = backendTestFiles(root, hubOnly, plugin);
if (!files.length) throw new Error('No backend tests found' + (plugin ? ' for ' + plugin : ''));
const proc = Bun.spawnSync([process.execPath, 'test', ...args, ...files.map((file) => './' + file)], {
  cwd: root,
  stdout: 'inherit',
  stderr: 'inherit',
});
process.exit(proc.exitCode ?? 1);
