// Builds the hub's executable: hosts/bun/main.ts compiled by Bun with the
// payloads (kernel/payloads.ts) embedded as one tar archive.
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
// SHA256SUMS) it carries its platform's pty-holder (`pty-holder.gz`),
// standalone terminal core (`termcore.gz`), and core Rust N-API addon
// (`native.node.gz` — in-process WebRTC, Hublink Noise IK + L1, QUIC, Yamux,
// and byte splice), and a build for Linux carries the GUI helper of its
// architecture (`gui-helper.gz`) and the GPU selection library (`gpupick.so`).
//
// Every executable is compiled without autoloading a .env or bunfig.toml
// of the directory it runs in, and reproducibly for one output path (what
// it embeds is staged beside it).
import { openSigningKey } from '../hosts/bun/plugin-build.ts';
import { iconFile, iconSource } from '../hosts/bun/workbench-icons.ts';
import { archiveName, shippedArchive } from '../hosts/bun/distributions.ts';
import { distributedIds } from '../hosts/common/distributions.ts';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { gunzipSync, gzipSync } from 'node:zlib';
import { keyOfTarget } from '../kernel/machines/transport/builds.ts';
import { writePayloadArchive } from './payload-archive.ts';
import { MAX_EXECUTABLE } from './hcdist.ts';
import { ENCODER_PLATFORMS } from './deps.ts';
import { missingEmbeddedHelper, nativeFile, readNativeSums, verified } from './native.ts';
import { buildChatHostBundle, CHAT_HOST_EMBED_NAME, SDK_MARKER } from './chat-host-bundle.ts';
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
    'plugin-key': { type: 'string' },
    'payload-out': { type: 'string', default: '' },
    hc: { type: 'string', default: '' },
    ext: { type: 'string', default: '' },
    encoder: { type: 'string', default: '' },
    native: { type: 'string', default: '' },
  },
});
if (!o.out) throw new Error('--out is required');
if (o['release-url'] && !/^https:\/\/[^\s"'\\]+$/.test(o['release-url'])) throw new Error('--release-url is an https URL');

/** The platform of the executable: of --target, else this host's. */
function ownKey(target: string): string {
  if (target) return keyOfTarget(target);
  if (process.platform === 'win32') return '';
  return `${process.platform}-${process.arch === 'x64' ? 'amd64' : process.arch}`;
}

const entries: Record<string, Uint8Array> = {};
/** Files embedded beside the payload archive (Bun.embeddedFiles). */
const extra: Record<string, Uint8Array> = {};
const key = ownKey(o.target);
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
if (key && o.native) {
  const sums = readNativeSums(o.native);
  // musl builds get the musl pty-holder, termcore, and native.node addon.
  const embedNative = (embedName: string, file: string) => {
    const raw = verified(o.native, file, sums);
    extra[embedName] = gzipSync(raw, { level: 9 });
    digests[embedName] = sha256Hex(raw);
  };
  embedNative('pty-holder.gz', nativeFile('pty-holder', key));
  embedNative('termcore.gz', nativeFile('termcore', key));
  embedNative('native.node.gz', nativeFile('native', key));
  if (ownPlatform.startsWith('linux-')) {
    const arch = ownPlatform.slice('linux-'.length);
    embedNative('gui-helper.gz', nativeFile('gui-helper', `linux-${arch}`));
    extra['gpupick.so'] = verified(o.native, nativeFile('gpupick', `linux-${arch}`), sums);
  }
} else if (key) console.warn(`${o.out}: no native helpers (--native): its node runs no terminal core of its own`);
if (key) {
  // Standalone ESM chat-host.mjs (node:* built-ins only, zero Agent SDK code),
  // staged to <hostDir>/chat-host.mjs at runtime when an external/managed JS runtime is used.
  const chatHostMjs = await buildChatHostBundle({ version: o.version });
  extra[CHAT_HOST_EMBED_NAME] = gzipSync(chatHostMjs, { level: 9 });
  digests[CHAT_HOST_EMBED_NAME] = sha256Hex(chatHostMjs);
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
extra[iconFile] = gzipSync(await iconSource(), { level: 9 });
const signingKey = o['plugin-key'] === undefined ? undefined : await openSigningKey(o['plugin-key']);
const sums: string[] = [];
if (o['plugins-out']) mkdirSync(o['plugins-out'], { recursive: true });
const packNative = o.native ? { nativeDir: o.native, requireAllNative: true, requireNativeSums: true } : { nativeDir: null };
for (const id of distributedIds) {
  const bytes = await shippedArchive(id, signingKey, packNative);
  extra[archiveName(id)] = bytes;
  if (o['plugins-out']) {
    const name = id + '.zip';
    writeFileSync(join(o['plugins-out'], name), bytes);
    sums.push(sha256Hex(bytes) + '  ' + name);
  }
}
if (o['plugins-out']) writeFileSync(join(o['plugins-out'], 'SHA256SUMS'), sums.join('\n') + '\n');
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
  const args = [
    'build',
    '--compile',
    '--minify-syntax',
    '--no-compile-autoload-dotenv',
    '--no-compile-autoload-bunfig',
    '--entry-naming=[name].[ext]',
    '--asset-naming=[name].[ext]',
    `--define=BUILD_VERSION=${JSON.stringify(o.version)}`,
  ];
  if (o.target) args.push(`--target=${o.target}`);
  const hosts = join(import.meta.dir, '..', 'hosts', 'bun');
  args.push(
    o.main ? resolve(o.main) : join(hosts, 'main.ts'),
    join(hosts, 'state-worker.ts'),
    join(hosts, '..', 'common', 'hub-state-worker.ts'),
    ...files,
    '--outfile',
    resolve(o.out),
  );
  const p = Bun.spawnSync([process.execPath, ...args], { cwd: stage, stdout: 'inherit', stderr: 'inherit' });
  if (p.exitCode !== 0) process.exit(p.exitCode ?? 1);
  // Anthropic's Agent SDK is fetched by the machines that use it, never
  // shipped (features/chat/claudesdk.ts): an executable with its code in it
  // is not one to release.
  const image = readFileSync(o.out);
  if (key && o.native) {
    const missing = missingEmbeddedHelper(image, key, extra);
    if (missing) {
      rmSync(o.out, { force: true });
      throw new Error(`Compiled ${key} executable lacks the staged ${missing}`);
    }
  }
  if (key && extra[CHAT_HOST_EMBED_NAME] && !image.includes(extra[CHAT_HOST_EMBED_NAME])) {
    rmSync(o.out, { force: true });
    throw new Error(`Compiled ${key} executable lacks the staged ${CHAT_HOST_EMBED_NAME}`);
  }
  if (key && extra[EMBEDDED_DIGESTS_NAME] && !image.includes(extra[EMBEDDED_DIGESTS_NAME])) {
    rmSync(o.out, { force: true });
    throw new Error(`Compiled ${key} executable lacks the staged ${EMBEDDED_DIGESTS_NAME}`);
  }
  if (image.includes(SDK_MARKER)) {
    rmSync(o.out, { force: true });
    console.error(`${o.out}: it holds @anthropic-ai/claude-agent-sdk's code (a value import of it outside the tests?); removed`);
    process.exit(1);
  }
  console.log(`${o.out}: ${Object.keys(entries).length} payload files`);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
