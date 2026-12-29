// Foreign file headers and small, valid data archives for release tests.
// Construct every digest from the fixture so a wrong-target helper has
// valid checksums, exactly as in a build staging error.
import { buffer } from 'node:stream/consumers';
import { gzipSync } from 'node:zlib';
import { ZipFile } from 'yazl';
import { distributedIds } from '../hosts/common/distributions.ts';
import { iconFile } from '../hosts/bun/workbench-icons.ts';
import { digest, shippedArchiveName } from '../shared/plugins/archive.ts';
import { EMBEDDED_DIGESTS_NAME } from '../shared/native/index.ts';
import { HOLDER_BIN } from '../shared/lib/brand.ts';
import { CHAT_HOST_EMBED_NAME } from './chat-host-bundle.ts';
import { machineServiceManifest, packHost } from './host-package.ts';

function executable(key: string, name: string) {
  const head = Buffer.alloc(128);
  const arm = key.includes('arm64');
  const musl = key.endsWith('-musl');
  const addon = name === 'native.node' || name === 'gpupick.so';
  if (key.startsWith('darwin')) {
    head.writeUInt32LE(0xfeedfacf);
    head.writeUInt32LE(arm ? 0x100000c : 0x1000007, 4);
    head.writeUInt32LE(addon ? 6 : 2, 12);
  } else if (key.startsWith('windows-')) {
    const pe = 64;
    head.writeUInt16LE(0x5a4d, 0);
    head.writeUInt32LE(pe, 60);
    head.writeUInt32LE(0x4550, pe);
    head.writeUInt16LE(arm ? 0xaa64 : 0x8664, pe + 4);
    head.writeUInt16LE(addon ? 0x2000 : 0, pe + 22);
    head.writeUInt16LE(0x20b, pe + 24);
    return Buffer.concat([head, Buffer.from(name)]);
  } else {
    head.writeUInt32LE(0x464c457f);
    head[4] = 2;
    head[5] = 1;
    head.writeUInt16LE(addon ? 3 : 2, 16);
    head.writeUInt16LE(arm ? 183 : 62, 18);
    head.writeUInt32LE(64, 32);
    head.writeUInt16LE(56, 54);
    head.writeUInt16LE(1, 56);
    if (!musl && !addon && !['herdr-core', 'gui-helper'].includes(name)) {
      head.writeUInt32LE(3, 64);
      head.writeUInt32LE(128, 72);
      const loader = Buffer.from(arm ? '/lib/ld-linux-aarch64.so.1\0' : '/lib64/ld-linux-x86-64.so.2\0');
      head.writeUInt32LE(loader.length, 96);
      return Buffer.concat([head, loader, Buffer.from(name)]);
    }
  }
  return Buffer.concat([head, Buffer.from(name + (musl ? '\0libc.so\0' : '\0libc.so.6\0'))]);
}

async function testPlugin(id: string) {
  const zip = new ZipFile();
  const code = Buffer.from('export function activate(){}');
  zip.addBuffer(code, 'dist/hub.mjs');
  zip.addBuffer(
    Buffer.from(
      JSON.stringify({
        format: 1,
        id,
        version: '1.2.3',
        engines: { host: '^1.0.0' },
        entrypoints: { hub: 'dist/hub.mjs' },
        integrity: { hub: digest(code) },
      }),
    ),
    'manifest.json',
  );
  const result = buffer(zip.outputStream);
  zip.end();
  return [shippedArchiveName(id), await result] as const;
}
const plugins = Promise.all(distributedIds.map(testPlugin));

export async function syntheticCore(slug: string, key: string, options: { holder?: string; omit?: string; chat?: string } = {}) {
  const assets: Record<string, Buffer> = Object.fromEntries(await plugins);
  const sums: Record<string, string> = {};
  const embed = (name: string, data: Buffer) => {
    assets[name] = gzipSync(data);
    sums[name] = digest(data);
  };
  const isWindows = key.startsWith('windows-');
  if (!isWindows) {
    for (const helper of [HOLDER_BIN, 'termcore', 'native.node', 'herdr-core']) {
      embed(helper + '.gz', executable(helper === HOLDER_BIN ? (options.holder ?? key) : key, helper));
    }
    if (key.startsWith('linux-')) {
      embed('gui-helper.gz', executable(key, 'gui-helper'));
      assets['gpupick.so'] = executable(key, 'gpupick.so');
    }
    embed(CHAT_HOST_EMBED_NAME, Buffer.from(options.chat ?? 'export const chat=true'));
    assets[EMBEDDED_DIGESTS_NAME] = Buffer.from(JSON.stringify(sums));
    assets['machine-services.bin'] = machineServiceManifest();
  }
  assets[iconFile] = gzipSync('icons');
  assets['plugin-rpc.bin'] = Buffer.from('export const rpc=true');
  assets['payload.tar'] = Buffer.from(
    await new Bun.Archive({
      'machine/release.json': JSON.stringify({ version: 'test', key: isWindows ? '' : key }),
      'machine/hc.json': '{}',
    }).bytes(),
  );
  if (options.omit) delete assets[options.omit];
  const payload = Buffer.concat([executable(key, 'runtime'), ...Object.values(assets)]);
  return Buffer.concat([executable(key, 'core'), packHost(payload, slug, key, 'test', assets)]);
}
