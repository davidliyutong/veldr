import type { PluginSigner } from '#shared/plugins/signing.ts';
import type { KeyObject } from 'node:crypto';
import { join } from 'node:path';
import { distributedIds, packageIds } from '../common/distributions.ts';
import { packPlugin, type PackPluginOptions } from './plugin-build.ts';

import { shippedArchiveName } from '../../shared/plugins/archive.ts';

// A development run packs source trees with the same compiler the CLI
// exposes. Released builds carry the immutable ZIPs as individual files.
export async function shippedArchive(id: string, key?: KeyObject | PluginSigner, opts?: PackPluginOptions) {
  if (!packageIds.includes(id)) throw Error('unknown shipped plugin: ' + id);
  if (Bun.isStandaloneExecutable) {
    const blob = Bun.embeddedFiles.find((f) => (f as File).name === shippedArchiveName(id));
    if (!blob) throw Error('missing packaged plugin: ' + id);
    return Buffer.from(await blob.arrayBuffer());
  }
  const packed = await packPlugin(join(import.meta.dir, '../../../plugins', id), key, opts);
  if (packed.manifest.id !== id) throw Error('plugin ID mismatch: ' + id);
  return packed.bytes;
}

declare const BUILD_ALL_PLUGINS: boolean;
export async function distributions() {
  const selected = typeof BUILD_ALL_PLUGINS !== 'undefined' && BUILD_ALL_PLUGINS ? packageIds : distributedIds;
  return Promise.all(selected.map(async (id) => ({ id, bytes: await shippedArchive(id), defaultInstall: true })));
}
