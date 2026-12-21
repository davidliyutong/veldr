// State and reference data inventories cover the same production sources.
// Scanners that audit tooling can opt in to more roots.
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { collectTsFiles, isBackendTest } from '../backend/scripts/import-graph.ts';
import { testModule } from './client-boundaries.mts';
import { rendererBuildFiles } from './lib/workspace.mts';

const roots = [
  'plugins',
  'packages',
  'renderer/src',
  'renderer/build',
  'desktop/src',
  'backend/kernel',
  'backend/plugin-api',
  'backend/hosts',
  'backend/machine',
  'backend/shared',
  'mobile/src',
  'cloud/src',
  'cloud/web/src',
  'site/src',
];
export const inventoryTest = (path: string) => isBackendTest(path) || testModule(path);

export function inventorySources(root: string, extra: readonly string[] = []) {
  return [...roots, ...extra]
    .flatMap((base) => collectTsFiles(join(root, base)).map((f) => base + '/' + f))
    .concat(rendererBuildFiles)
    .filter((file) => lstatSync(join(root, file), { throwIfNoEntry: false })?.isFile())
    .sort();
}
