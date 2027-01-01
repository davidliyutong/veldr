import { pluginZipLimit } from '../../../packages/hub-contract/src/plugins.ts';
import { digest, signatureFile, verifyPlugin, InvalidPluginSignature } from './signing.ts';
export { digest } from './signing.ts';
import { crc32 } from 'node:zlib';
import { fromBufferPromise } from 'yauzl';
import { HUB_NATIVE_PLATFORMS, MAX_PLUGIN_NATIVE_BYTES, pluginNativeZipPath, type NativePlatform } from './native.ts';
import { modulePath, packageManifest, sides, type PackageManifest, type Side } from './package.ts';

export const shippedArchiveName = (id: string) => 'plugin-' + id + '.zip';
export const MAX_ZIP = pluginZipLimit;
export const MAX_MODULE = 8 << 20;
export const MAX_NATIVE_MODULE = MAX_PLUGIN_NATIVE_BYTES;
export const MAX_MANIFEST = 64 << 10;
const MAX_EXPANDED = 64 << 20;
const paths = new Set(['manifest.json', signatureFile, ...sides.map(modulePath)]);
const NATIVE_ENTRY_RE = /^native\/[a-z][a-z0-9]*-(?:darwin-(?:arm64|amd64)|linux-(?:amd64|arm64)(?:-musl)?|windows-(?:amd64|arm64))\.node$/;
const MAX_ENTRIES = paths.size + HUB_NATIVE_PLATFORMS.length;

export interface Distribution {
  /** Set only by the local catalog, never parsed from a ZIP. */
  shipped?: boolean;
  signer?: string;
  manifest: PackageManifest;
  digest: string;
  modules: Partial<Record<Side, Uint8Array>>;
  native?: Partial<Record<NativePlatform, Uint8Array>>;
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
    if (zip.entryCount > MAX_ENTRIES) throw Error('too many plugin files');
    for await (const entry of zip.eachEntry()) {
      const { fileName: path, uncompressedSize: size, externalFileAttributes } = entry;
      const type = (externalFileAttributes >>> 16) & 0o170000;
      const isNative = NATIVE_ENTRY_RE.test(path);
      if (
        (!paths.has(path) && !isNative) ||
        files.has(path) ||
        (type && type !== 0o100000) ||
        externalFileAttributes & 16 ||
        entry.isEncrypted() ||
        ![0, 8].includes(entry.compressionMethod) ||
        !entry.fileNameRaw.equals(Buffer.from(path))
      )
        throw Error('invalid plugin ZIP entry');
      if (path === signatureFile && size !== 64) throw new InvalidPluginSignature();
      const max = path === 'manifest.json' ? MAX_MANIFEST : isNative ? MAX_NATIVE_MODULE : MAX_MODULE;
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
  const expectedNativePaths = new Set<string>();
  let native: Partial<Record<NativePlatform, Uint8Array>> | undefined;
  if (manifest.nativeArtifacts) {
    native = {};
    for (const [platform, spec] of Object.entries(manifest.nativeArtifacts) as [
      NativePlatform,
      { path: string; integrity: string; size: number } | undefined,
    ][]) {
      if (!spec) continue;
      const expectedPath = pluginNativeZipPath(manifest.id, platform);
      if (spec.path !== expectedPath) throw Error('invalid plugin native path: ' + spec.path);
      expectedNativePaths.add(expectedPath);
      const bin = files.get(expectedPath);
      if (!bin || bin.length !== spec.size || digest(bin) !== spec.integrity)
        throw Error('missing or mismatched plugin native addon: ' + platform);
      native[platform] = bin;
    }
  }
  for (const path of files.keys()) {
    if (NATIVE_ENTRY_RE.test(path) && !expectedNativePaths.has(path)) {
      throw Error('undeclared plugin native ZIP entry: ' + path);
    }
  }
  return { manifest, digest: digest(bytes), modules, ...(native && { native }), signer };
}
