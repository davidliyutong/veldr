// Keep the record inside the linked image. Trailers can be stripped by
// platform signing tools. A release verifier must work without executing it.
import { join } from 'node:path';
import { HOST_API } from '../shared/plugins/package.ts';
import { MACHINE_NATIVE_PLATFORMS } from '../shared/plugins/native.ts';
import { manifests } from './contributions.ts';
import { OPEN_SOCK } from '../shared/proto/agentproto/open.ts';
import { gunzipSync } from 'node:zlib';
import { distributedIds } from '../hosts/common/distributions.ts';
import { iconFile } from '../hosts/bun/workbench-icons.ts';
import { readPackage, digest, shippedArchiveName } from '../shared/plugins/archive.ts';
import { nativePlatformsFor } from '../shared/plugins/native.ts';
import { EMBEDDED_DIGESTS_NAME } from '../shared/native/index.ts';
import { verifyBinary } from './binary.ts';
import { MAX_EXECUTABLE } from './hcdist.ts';
import { ENV_PREFIX, HOLDER_BIN } from '../shared/lib/brand.ts';
import { SDK_MARKER } from './chat-host-bundle.ts';

const magic = '\0HOST-PACK-1\n';

export function machineServiceManifest() {
  const machines = manifests(join(import.meta.dir, '../..')).filter((p) => p.machine && (!p.api || p.service));
  return Buffer.from(
    JSON.stringify({
      prefix: ENV_PREFIX,
      api: HOST_API,
      platforms: MACHINE_NATIVE_PLATFORMS,
      holder: HOLDER_BIN,
      links: machines.flatMap((p) => p.machineLinks ?? []),
      sockets: [OPEN_SOCK, ...machines.flatMap((p) => p.machineSockets ?? [])],
      linked: machines.filter((p) => !p.api).map((p) => p.id),
      services: Object.fromEntries(machines.filter((p) => p.machineService).map((p) => [p.id, p.machineService])),
    }),
  );
}

export function packHost(host: Buffer, slug: string, target: string, version: string, assets: Record<string, Uint8Array>) {
  const files = Object.entries(assets).map(([name, bytes]) => {
    const offset = host.indexOf(bytes);
    if (!bytes.byteLength || offset < 0 || host.indexOf(bytes, offset + 1) !== -1)
      throw new Error(`missing or duplicate host asset: ${name}`);
    return { name, offset, size: bytes.byteLength, sha256: digest(bytes) };
  });
  const record = { slug, version, target, sha256: digest(host), size: host.byteLength, files };
  return Buffer.concat([Buffer.from(magic + JSON.stringify(record) + '\n'), host]);
}

export async function verifyHost(
  image: Buffer,
  slug: string,
  target: string,
  release: boolean,
  probe?: (holder: Buffer) => Promise<void>,
  opts?: { requireAllNative?: boolean; embeddedIds?: readonly string[] },
) {
  const marker = magic + '{"slug":';
  const start = image.indexOf(marker);
  if (start < 0 || image.indexOf(marker, start + 1) !== -1) throw new Error('missing or duplicate embedded host');
  const end = image.indexOf(10, start + magic.length);
  if (end < 0 || end - start > 1 << 20) throw new Error('invalid host record');
  const record = JSON.parse(image.toString('utf8', start + magic.length, end));
  if (record.target !== target || record.slug !== slug || !record.version) throw new Error('wrong host identity');
  const host = image.subarray(end + 1, end + 1 + record.size);
  if (!host.length || host.length !== record.size || digest(host) !== record.sha256) throw new Error('host digest mismatch');
  if (image.includes(SDK_MARKER)) throw new Error('core contains restricted Agent SDK');
  verifyBinary(image, target, 'core');
  verifyBinary(host, target, 'runtime');
  const files = new Map<string, Buffer>();
  let last = 0;
  for (const { name, offset, size, sha256 } of record.files.sort((a: { offset: number }, b: { offset: number }) => a.offset - b.offset)) {
    if (
      typeof name !== 'string' ||
      files.has(name) ||
      !Number.isSafeInteger(offset) ||
      !Number.isSafeInteger(size) ||
      offset < last ||
      size <= 0 ||
      offset + size > host.length
    )
      throw new Error('invalid host asset range or duplicate name');
    const bytes = host.subarray(offset, offset + size);
    if (digest(bytes) !== sha256 || host.indexOf(bytes) !== offset || host.indexOf(bytes, offset + 1) !== -1)
      throw new Error(`corrupt or duplicate asset: ${name}`);
    last = offset + size;
    files.set(name, bytes);
  }
  if (!release) return record.sha256 as string;
  const take = (name: string) => {
    const bytes = files.get(name);
    if (!bytes) throw Error('missing host asset: ' + name);
    files.delete(name);
    return bytes;
  };
  const unzip = (bytes: Buffer) => {
    const result = gunzipSync(bytes, { maxOutputLength: MAX_EXECUTABLE });
    if (!result.length || result.includes(SDK_MARKER)) throw Error('empty or restricted host asset');
    return result;
  };
  let holder: Buffer | undefined;
  if (!target.startsWith('windows-')) {
    if (!take('machine-services.bin').equals(machineServiceManifest())) throw Error('wrong machine service manifest');
    const checksums = JSON.parse(take(EMBEDDED_DIGESTS_NAME).toString());
    const unpack = (name: string) => {
      const result = unzip(take(name));
      if (checksums[name] !== digest(result)) throw Error('wrong unpacked digest for ' + name);
      delete checksums[name];
      return result;
    };
    holder = unpack(HOLDER_BIN + '.gz');
    verifyBinary(holder, target, HOLDER_BIN);
    verifyBinary(unpack('termcore.gz'), target, 'termcore');
    verifyBinary(unpack('native.node.gz'), target, 'native.node', 'addon');
    verifyBinary(unpack('herdr-core.gz'), target, 'herdr-core', 'portable-program');
    if (target.startsWith('linux-')) {
      verifyBinary(unpack('gui-helper.gz'), target, 'gui-helper', 'portable-program');
      verifyBinary(take('gpupick.so'), target, 'gpupick', 'portable-library');
    }
    if (Object.keys(checksums).length) throw Error('unexpected embedded digest');
  }
  take('plugin-rpc.bin');
  unzip(take(iconFile));
  for (const id of opts?.embeddedIds ?? distributedIds) {
    const zip = take(shippedArchiveName(id));
    const { manifest, native, modules } = await readPackage(zip);
    if (manifest.id !== id) throw Error('wrong plugin: ' + id);
    for (const mod of Object.values(modules)) if (Buffer.from(mod).includes(SDK_MARKER)) throw Error('restricted Agent SDK in ' + id);
    if (manifest.native)
      for (const platform of nativePlatformsFor(manifest.native.targets)) {
        const addon = native?.[platform];
        if (!addon) {
          if (opts?.requireAllNative === false && platform !== target) continue;
          throw Error(`missing native plugin: ${id} (${platform})`);
        }
        verifyBinary(Buffer.from(addon), platform, id, 'addon');
      }
  }
  const payload = await new Bun.Archive(take('payload.tar')).files();
  const info = await payload.get('machine/release.json')?.json();
  if (info?.version !== record.version || info?.key !== (target.startsWith('windows-') ? '' : target))
    throw Error('payload release identity mismatch');
  if (!payload.has('machine/hc.json')) throw Error('missing core inventory');
  for (const [path, asset] of payload) {
    if (!/^(?:machine\/(?:release|hc)\.json|encoder\/encoder-[a-z0-9-]+\.gz|ext\/[^/]+\.vsix)$/.test(path))
      throw Error('unexpected payload: ' + path);
    if (path.endsWith('.gz')) unzip(Buffer.from(await asset.arrayBuffer()));
  }
  if (files.size) throw Error('unexpected host assets: ' + [...files.keys()].join(', '));
  if (holder && probe) await probe(holder);
  return record.sha256 as string;
}
