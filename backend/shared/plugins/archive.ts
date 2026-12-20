import { pluginZipLimit } from '../../../packages/hub-contract/src/plugins.ts';
import { digest, signatureFile, verifyPlugin, InvalidPluginSignature } from './signing.ts';
export { digest } from './signing.ts';
import { crc32 } from 'node:zlib';
import { fromBufferPromise } from 'yauzl';
import { modulePath, packageManifest, sides, type PackageManifest, type Side } from './package.ts';

export const MAX_ZIP = pluginZipLimit;
export const MAX_MODULE = 8 << 20;
export const MAX_MANIFEST = 64 << 10;
const MAX_EXPANDED = 24 << 20;
const paths = new Set(['manifest.json', signatureFile, ...sides.map(modulePath)]);
export interface Distribution {
  /** Set only by the local catalog, never parsed from a ZIP. */
  shipped?: boolean;
  signer?: string;
  manifest: PackageManifest;
  digest: string;
  modules: Partial<Record<Side, Uint8Array>>;
}
export type CheckModule = (side: Side, source: string, manifest: PackageManifest) => void;

// Never extract a name supplied by the archive. The exact central and local
// names must agree and the entire file set must be described by the manifest.
export async function readPackage(bytes: Buffer, check?: CheckModule): Promise<Distribution> {
  if (bytes.length > MAX_ZIP) throw Error('plugin archive too large');
  const zip = await fromBufferPromise(bytes, { strictFileNames: true, validateEntrySizes: true });
  const files = new Map<string, Buffer>();
  let expanded = 0;
  try {
    if (zip.entryCount > paths.size) throw Error('too many plugin files');
    for await (const entry of zip.eachEntry()) {
      const { fileName: path, uncompressedSize: size, externalFileAttributes } = entry;
      const type = (externalFileAttributes >>> 16) & 0o170000;
      if (
        !paths.has(path) ||
        files.has(path) ||
        (type && type !== 0o100000) ||
        externalFileAttributes & 16 ||
        entry.isEncrypted() ||
        ![0, 8].includes(entry.compressionMethod) ||
        !entry.fileNameRaw.equals(Buffer.from(path))
      )
        throw Error('invalid plugin ZIP entry');
      if (path === signatureFile && size !== 64) throw new InvalidPluginSignature();
      const max = path === 'manifest.json' ? MAX_MANIFEST : MAX_MODULE;
      if (!Number.isSafeInteger(size) || size <= 0 || size > max || (expanded += size) > MAX_EXPANDED)
        throw Error('invalid plugin file size');
      const local = await zip.readLocalFileHeaderPromise(entry);
      if (
        !local.fileName.equals(entry.fileNameRaw) ||
        local.compressionMethod !== entry.compressionMethod ||
        local.generalPurposeBitFlag !== entry.generalPurposeBitFlag
      )
        throw Error('inconsistent plugin ZIP headers');
      const stream = await zip.openReadStreamPromise(entry);
      const data = Buffer.alloc(size);
      let offset = 0;
      for await (const chunk of stream) {
        if (offset + chunk.byteLength > size) throw Error('plugin file exceeds declared size');
        data.set(chunk, offset);
        offset += chunk.byteLength;
      }
      if (offset !== size || crc32(data) !== entry.crc32) {
        if (path === signatureFile) throw new InvalidPluginSignature();
        throw Error('damaged plugin ZIP entry');
      }
      files.set(path, data);
    }
  } finally {
    zip.close();
  }
  const raw = files.get('manifest.json');
  if (!raw) throw Error('missing manifest.json');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const value = JSON.parse(decoder.decode(raw));
  const signer = verifyPlugin(raw, value?.signingKey, files.get(signatureFile));
  const manifest = packageManifest.parse(value);
  const modules: Distribution['modules'] = {};
  for (const side of sides) {
    const code = files.get(modulePath(side));
    if (!code && !manifest.entrypoints[side]) continue;
    if (!code || digest(code) !== manifest.integrity[side]) throw Error('missing or mismatched plugin module: ' + side);
    check?.(side, decoder.decode(code), manifest);
    modules[side] = code;
  }
  return { manifest, digest: digest(bytes), modules, signer };
}
