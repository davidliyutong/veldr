// Build the multi-role runtime and its payload archive once, then link
// that image into the target's Rust executable.
//
//   bun scripts/build.ts --out FILE [--target bun-linux-x64-baseline]
//     [--version V] [--release-url URL] [--hc DIR] [--ext DIR]
//     [--encoder DIR] [--native DIR] [--payload-out DIR]
//
// The executable is both the hub (`serve`, `desktop`) and the machine build
// of its own platform (`node`): it carries its platform's herdr-core
// (embedded as herdr-core.gz, which its node installs), the SHA-256 of
// every herdr-core of --hc (machine/hc.json, which the hub holds the
// machines' builds to), machine/release.json (its version, its platform and
// the release's download URL), the bridge extension (--ext <bridge>.vsix),
// and the Linux video encoders (--encoder encoder-linux-{amd64,arm64}{,-musl}.gz,
// embedded in every hub executable so any hub can provision remote Linux
// machines, and read directly by a Linux machine's carriedEncoder()). From
// --native (dist/native, built by native/build.sh and checked against its
// SHA256SUMS) it carries its platform's veldr-holder (`veldr-holder.gz`),
// standalone terminal core (`termcore.gz`), and core Rust N-API addon
// (`native.node.gz` — in-process WebRTC, Hublink Noise IK + L1, QUIC, Yamux,
// and byte splice), and a build for Linux carries the GUI helper of its
// architecture (`gui-helper.gz`) and the GPU selection library (`gpupick.so`).
//
// Every executable is compiled without autoloading a .env or bunfig.toml
// of the directory it runs in, and reproducibly for one output path (what
// it embeds is staged beside it).
import { machineServiceManifest, packHost, verifyHost } from './host-package.ts';
import { HOLDER_BIN, SLUG } from '../shared/lib/brand.ts';
import { openSigningKey } from '../hosts/bun/plugin-build.ts';
import { iconFile, iconSource } from '../hosts/bun/workbench-icons.ts';
import { shippedArchiveName } from '../shared/plugins/archive.ts';
import { shippedArchive } from '../hosts/bun/distributions.ts';
import { distributedIds } from '../hosts/common/distributions.ts';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { gunzipSync, gzipSync } from 'node:zlib';
import { keyOfTarget } from '../kernel/machines/transport/builds.ts';
import { writePayloadArchive } from './payload-archive.ts';
import { MAX_EXECUTABLE } from './hcdist.ts';
import { ENCODER_PLATFORMS } from './deps.ts';
import { nativeFile, readNativeSums, verified } from './native.ts';
import { buildChatHostBundle, CHAT_HOST_EMBED_NAME } from './chat-host-bundle.ts';
import { EMBEDDED_DIGESTS_NAME } from '../shared/native/index.ts';
import { sha256Hex } from './script-utils.ts';

const { values: o } = parseArgs({
  options: {
    out: { type: 'string' },
    main: { type: 'string' },
    target: { type: 'string', default: '' },
    version: { type: 'string', default: 'dev' },
    'release-url': { type: 'string', default: '' },
    'plugins-out': { type: 'string' },
    'plugins-in': { type: 'string' },
    'shared-stage': { type: 'string' },
    'no-require-all-native': { type: 'boolean', default: false },
    'plugin-key': { type: 'string' },
    'payload-out': { type: 'string', default: '' },
    hc: { type: 'string', default: '' },
    ext: { type: 'string', default: '' },
    encoder: { type: 'string', default: '' },
    native: { type: 'string', default: '' },
  },
});
if (!o.out) throw new Error('--out is required');
if (o['plugins-in'] && o['plugins-out']) throw new Error('--plugins-in and --plugins-out are mutually exclusive');
if (o['release-url'] && !/^https:\/\/[^\s"'\\]+$/.test(o['release-url'])) throw new Error('--release-url is an https URL');

/** Atomically reads or populates a shared compressed asset inside --shared-stage. */
async function cachedSharedAsset(dir: string, filename: string, build: () => Promise<Buffer> | Buffer): Promise<Buffer> {
  mkdirSync(dir, { recursive: true });
  const dest = join(dir, filename);
  if (existsSync(dest)) return readFileSync(dest);
  const bytes = await build();
  const tmp = join(dir, `.${filename}.${process.pid}.${randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, bytes);
    renameSync(tmp, dest);
  } catch (e) {
    rmSync(tmp, { force: true });
    if (existsSync(dest)) return readFileSync(dest);
    throw e;
  }
  return bytes;
}

/** Reads and verifies pre-built plugin ZIP archives from --plugins-in against SHA256SUMS. */
function readPrebuiltPlugins(dir: string): Map<string, Buffer> {
  const sumsPath = join(dir, 'SHA256SUMS');
  if (!existsSync(sumsPath)) throw new Error(`${sumsPath} is missing in --plugins-in`);
  const sums = new Map<string, string>();
  for (const line of readFileSync(sumsPath, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const m = /^([0-9a-f]{64}) {2}([A-Za-z0-9._-]+)$/.exec(line);
    if (!m) throw new Error(`${sumsPath}: malformed line "${line}"`);
    sums.set(m[2]!, m[1]!);
  }
  const out = new Map<string, Buffer>();
  for (const id of distributedIds) {
    const name = id + '.zip';
    const expected = sums.get(name);
    if (!expected) throw new Error(`${sumsPath} does not list ${name}`);
    const file = join(dir, name);
    if (!existsSync(file)) throw new Error(`missing prebuilt plugin archive ${file}`);
    const bytes = readFileSync(file);
    const actual = sha256Hex(bytes);
    if (actual !== expected) throw new Error(`${file}: sha256 ${actual} does not match ${expected}`);
    out.set(id, bytes);
  }
  return out;
}

/** The platform of the executable: of --target, else this host's. */
function ownKey(target: string): string {
  if (target) return keyOfTarget(target);
  if (process.platform === 'win32') return '';
  return `${process.platform}-${process.arch === 'x64' ? 'amd64' : process.arch}`;
}

const windowsPlatform = (target: string): string => {
  if (target) return target.includes('arm64') || target.includes('aarch64') ? 'windows-arm64' : 'windows-amd64';
  return process.arch === 'arm64' ? 'windows-arm64' : 'windows-amd64';
};

const entries: Record<string, Uint8Array> = {};
/** Files embedded beside the payload archive (Bun.embeddedFiles). */
const extra: Record<string, Uint8Array> = {};
const key = ownKey(o.target);
const platform = key || windowsPlatform(o.target);
if (o.native && !key && !(o.target ? o.target.startsWith('bun-windows-') : process.platform === 'win32'))
  throw new Error('No machine platform for native helpers');
// The platform, os-arch, of the herdr-core this build carries.
const ownPlatform = key.replace(/-musl$/, '');
entries['machine/release.json'] = Buffer.from(
  JSON.stringify({ version: o.version, key, ...(o['release-url'] ? { release: o['release-url'].replace(/\/$/, '') } : {}) }),
);
const hcs: Record<string, string> = {};
const digests: Record<string, string> = {};
if (o.hc)
  for (const name of readdirSync(o.hc).sort()) {
    const m = /^hc-([a-z0-9]+-[a-z0-9]+)\.gz$/.exec(name);
    if (!m) continue;
    const compressed = readFileSync(join(o.hc, name));
    const executable = gunzipSync(compressed, { maxOutputLength: MAX_EXECUTABLE });
    if (!executable.length) throw new Error(`Empty herdr-core in ${name}`);
    const sha = sha256Hex(executable);
    hcs[m[1]!] = sha;
    if (m[1] === ownPlatform) {
      extra['herdr-core.gz'] = compressed;
      digests['herdr-core.gz'] = sha;
    }
  }
entries['machine/hc.json'] = Buffer.from(JSON.stringify(hcs));
if (key && o.hc && !extra['herdr-core.gz']) throw new Error(`Missing herdr-core for ${ownPlatform} in ${o.hc}`);
if (key) extra['machine-services.bin'] = machineServiceManifest();
if (key && o.native) {
  const sums = readNativeSums(o.native);
  // musl builds get the musl veldr-holder, termcore, and native.node addon.
  const embedNative = (embedName: string, file: string) => {
    const raw = verified(o.native, file, sums);
    extra[embedName] = gzipSync(raw, { level: 9 });
    digests[embedName] = sha256Hex(raw);
  };
  embedNative(HOLDER_BIN + '.gz', nativeFile(HOLDER_BIN, key));
  embedNative('termcore.gz', nativeFile('termcore', key));
  embedNative('native.node.gz', nativeFile('native', key));
  if (ownPlatform.startsWith('linux-')) {
    const arch = ownPlatform.slice('linux-'.length);
    embedNative('gui-helper.gz', nativeFile('gui-helper', `linux-${arch}`));
    extra['gpupick.so'] = verified(o.native, nativeFile('gpupick', `linux-${arch}`), sums);
  }
} else if (key) {
  // The transition fixture has no internal terminal core. Even this
  // build must use the same verified addon as a packaged node.
  const dir = join(import.meta.dir, '../../dist/native');
  const name = 'native.node.gz';
  const raw = verified(dir, nativeFile('native', key));
  extra[name] = gzipSync(raw, { level: 9 });
  digests[name] = sha256Hex(raw);
}
if (key) {
  // Standalone ESM chat-host.mjs (node:* built-ins only, zero Agent SDK code),
  // staged to <hostDir>/chat-host.mjs at runtime when an external/managed JS runtime is used.
  // Strictly isolated by version when --shared-stage is used because BUILD_VERSION is compiled in.
  if (o['shared-stage']) {
    const safeVersion = o.version.replace(/[^A-Za-z0-9._-]/g, '_');
    const gz = await cachedSharedAsset(o['shared-stage'], `chat-host-${safeVersion}.mjs.gz`, async () =>
      gzipSync(await buildChatHostBundle({ version: o.version }), { level: 9 }),
    );
    const raw = gunzipSync(gz, { maxOutputLength: MAX_EXECUTABLE });
    extra[CHAT_HOST_EMBED_NAME] = gz;
    digests[CHAT_HOST_EMBED_NAME] = sha256Hex(raw);
  } else {
    const chatHostMjs = await buildChatHostBundle({ version: o.version });
    extra[CHAT_HOST_EMBED_NAME] = gzipSync(chatHostMjs, { level: 9 });
    digests[CHAT_HOST_EMBED_NAME] = sha256Hex(chatHostMjs);
  }
}
if (Object.keys(digests).length) {
  const sorted = Object.fromEntries(Object.entries(digests).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  extra[EMBEDDED_DIGESTS_NAME] = Buffer.from(JSON.stringify(sorted));
}
if (o.ext) for (const name of readdirSync(o.ext)) if (name.endsWith('.vsix')) entries[`ext/${name}`] = readFileSync(join(o.ext, name));
if (o.encoder) {
  if (!existsSync(o.encoder)) throw new Error(`${o.encoder} is missing; run 'bun backend/scripts/fetch-deps.ts'`);
  for (const plat of ENCODER_PLATFORMS) {
    const name = `encoder-${plat}.gz`;
    const p = join(o.encoder, name);
    if (!existsSync(p)) throw new Error(`missing ${p}; run 'bun backend/scripts/fetch-deps.ts'`);
    entries[`encoder/${name}`] = readFileSync(p);
  }
}

extra['plugin-rpc.bin'] = readFileSync(join(import.meta.dir, '../../packages/services/src/rpc.ts'));
extra[iconFile] = o['shared-stage']
  ? await cachedSharedAsset(o['shared-stage'], 'icons.js.gz', async () => gzipSync(await iconSource(), { level: 9 }))
  : gzipSync(await iconSource(), { level: 9 });
const requireAllNative = !o['no-require-all-native'];
if (o['plugins-in']) {
  const prebuilt = readPrebuiltPlugins(o['plugins-in']);
  for (const id of distributedIds) extra[shippedArchiveName(id)] = prebuilt.get(id)!;
} else {
  const signingKey = o['plugin-key'] === undefined ? undefined : await openSigningKey(o['plugin-key']);
  const sums: string[] = [];
  if (o['plugins-out']) mkdirSync(o['plugins-out'], { recursive: true });
  const packNative = o.native ? { nativeDir: o.native, requireAllNative, requireNativeSums: true } : { nativeDir: null };
  for (const id of distributedIds) {
    const bytes = await shippedArchive(id, signingKey, packNative);
    extra[shippedArchiveName(id)] = bytes;
    if (o['plugins-out']) {
      const name = id + '.zip';
      writeFileSync(join(o['plugins-out'], name), bytes);
      sums.push(sha256Hex(bytes) + '  ' + name);
    }
  }
  if (o['plugins-out']) writeFileSync(join(o['plugins-out'], 'SHA256SUMS'), sums.join('\n') + '\n');
}
if (o['payload-out'])
  for (const [path, b] of Object.entries(entries)) {
    const f = join(o['payload-out'], path);
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, b);
  }

// Beside the output, at a path of its own: Bun names the files in the
// executable, which then depends on nothing but the output's path. The
// compile runs in it: Bun leaves a .<hash>.bun-build copy of the
// executable in its working directory, which goes with the stage.
const stage = resolve(`${o.out}.files`);
rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
try {
  const payload = writePayloadArchive(stage, entries);
  const files = [payload];
  for (const [name, b] of Object.entries(extra)) {
    writeFileSync(join(stage, name), b);
    files.push(join(stage, name));
  }
  const runtime = join(stage, platform.startsWith('windows-') ? 'runtime.exe' : 'runtime');
  const args = [
    'build',
    '--compile',
    '--minify-syntax',
    '--no-compile-autoload-dotenv',
    '--no-compile-autoload-bunfig',
    '--entry-naming=[name].[ext]',
    '--asset-naming=[name].[ext]',
    `--define=BUILD_PLATFORM=${JSON.stringify(platform)}`,
    `--define=BUILD_VERSION=${JSON.stringify(o.version)}`,
  ];
  if (o.target) args.push(`--target=${o.target}`);
  const hosts = join(import.meta.dir, '..', 'hosts', 'bun');
  args.push(
    o.main ? resolve(o.main) : join(hosts, 'main.ts'),
    join(hosts, 'state-worker.ts'),
    join(hosts, 'workspace-io.ts'),
    join(hosts, '..', 'common', 'hub-state-worker.ts'),
    join(hosts, '..', 'common', 'extension-main.ts'),
    ...files,
    '--outfile',
    runtime,
  );
  const p = Bun.spawnSync([process.execPath, ...args], { cwd: stage, stdout: 'inherit', stderr: 'inherit' });
  if (p.exitCode !== 0) process.exit(p.exitCode ?? 1);
  // Anthropic's Agent SDK is fetched by the machines that use it, never
  // shipped (features/chat/claudesdk.ts): an executable with its code in it
  // is not one to release.
  const host = readFileSync(runtime);
  const sha256 = sha256Hex(host);
  const packed = join(stage, 'host.pack');
  writeFileSync(packed, packHost(host, SLUG, platform, o.version, { ...extra, 'payload.tar': readFileSync(payload) }));
  const core = join(stage, platform.startsWith('windows-') ? 'core.exe' : 'core');
  const build = Bun.spawnSync(['bash', 'native/build.sh', 'core', platform, packed, core], {
    cwd: join(import.meta.dir, '../..'),
    env: { ...process.env, CORE_DIGEST: sha256 },
    stdout: 'inherit',
    stderr: 'inherit',
  });
  if (build.exitCode !== 0) throw new Error('native core build failed');
  const image = readFileSync(core);
  await verifyHost(image, SLUG, platform, Boolean(o.hc && o.native), undefined, { requireAllNative });
  renameSync(core, resolve(o.out));
  console.log(`${o.out}: ${Object.keys(entries).length} payload files`);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
