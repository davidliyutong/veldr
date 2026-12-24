import type { KeyObject } from 'node:crypto';
import { join } from 'node:path';
import { distributedIds, defaultIds } from '../common/distributions.ts';
import { packPlugin, type PackPluginOptions } from './plugin-build.ts';

export const archiveName = (id: string) => 'plugin-' + id + '.zip';

// A development run packs source trees with the same compiler the CLI
// exposes. Released builds carry the immutable ZIPs as individual files.
export async function shippedArchive(id: string, key?: KeyObject, opts?: PackPluginOptions) {
  if (!distributedIds.includes(id)) throw Error('unknown shipped plugin: ' + id);
  if (Bun.isStandaloneExecutable) {
    const blob = Bun.embeddedFiles.find((f) => (f as File).name === archiveName(id));
    if (!blob) throw Error('missing packaged plugin: ' + id);
    return Buffer.from(await blob.arrayBuffer());
  }
  const packed = await packPlugin(join(import.meta.dir, '../../../plugins', id), key, opts);
  if (packed.manifest.id !== id) throw Error('plugin ID mismatch: ' + id);
  return packed.bytes;
}

export async function distributions() {
  const result = [];
  for (const id of distributedIds) result.push({ id, bytes: await shippedArchive(id), defaultInstall: defaultIds.has(id) });
  return result;
}
