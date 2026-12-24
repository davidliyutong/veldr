// The helpers built from native/ (native/README.md): which files each
// platform gets, and their digests in <dir>/SHA256SUMS, which
// native/build.sh writes beside them. build.ts embeds only files that
// match it.
//
//   bun backend/scripts/native.ts --check   the matrix, the toolchain pins
//                                           and, when built, dist/native
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NativeTarget } from '#shared/plugins/manifest.ts';
import { nativePlatformsFor, pluginNativeFile } from '#shared/plugins/native.ts';
import { sha256Hex } from './script-utils.ts';

export const REPO = join(import.meta.dir, '..', '..');

export type CoreHelper = 'pty-holder' | 'termcore' | 'vt' | 'native' | 'gui-helper' | 'gpupick';
export type Helper = CoreHelper | (string & {});

export interface NativePluginEntry {
  readonly id: string;
  readonly rust: string;
  readonly targets: readonly NativeTarget[];
}

const DARWIN_LINUX = ['darwin-arm64', 'darwin-amd64', 'linux-amd64', 'linux-arm64'] as const;
const LINUX = ['linux-amd64', 'linux-arm64'] as const;

/** Each core helper's platforms, as native/build.sh --print-matrix lists them. */
export const NATIVE_PLATFORMS: Readonly<Record<CoreHelper, readonly string[]>> = {
  'pty-holder': [...DARWIN_LINUX, 'linux-amd64-musl', 'linux-arm64-musl'],
  termcore: [...DARWIN_LINUX, 'linux-amd64-musl', 'linux-arm64-musl'],
  vt: ['wasm32-freestanding'],
  native: [...DARWIN_LINUX, 'linux-amd64-musl', 'linux-arm64-musl', 'windows-amd64'],
  'gui-helper': LINUX,
  gpupick: LINUX,
};

/** Reads declared plugin native crates from `spec/generated/registry.json`. */
export function readNativePlugins(root = REPO): readonly NativePluginEntry[] {
  const regPath = join(root, 'spec', 'generated', 'registry.json');
  if (!existsSync(regPath)) return [];
  const doc = JSON.parse(readFileSync(regPath, 'utf8')) as { nativePlugins?: NativePluginEntry[] };
  return doc.nativePlugins ?? [];
}

/** The file of a helper (core or plugin native addon) for a platform. */
export function nativeFile(helper: Helper, platform: string): string {
  switch (helper) {
    case 'vt':
      return 'ghostty-vt.wasm';
    case 'pty-holder':
    case 'termcore':
    case 'gui-helper':
      return `${helper}-${platform}`;
    case 'gpupick':
      return `gpupick-${platform}.so`;
    case 'native':
      return `native-${platform}.node`;
    default:
      return pluginNativeFile(helper, platform as Parameters<typeof pluginNativeFile>[1]);
  }
}

export interface MatrixEntry {
  helper: Helper;
  platform: string;
  file: string;
}

/** Full native helper matrix for `root`: core helpers plus every declared plugin
 * native Rust addon from `spec/generated/registry.json`. */
export function nativeMatrix(root = REPO): MatrixEntry[] {
  const core: MatrixEntry[] = (Object.keys(NATIVE_PLATFORMS) as CoreHelper[]).flatMap((helper) =>
    NATIVE_PLATFORMS[helper].map((platform) => ({ helper, platform, file: nativeFile(helper, platform) })),
  );
  const plugins: MatrixEntry[] = readNativePlugins(root).flatMap((p) =>
    nativePlatformsFor(p.targets).map((platform) => ({
      helper: p.id,
      platform,
      file: pluginNativeFile(p.id, platform),
    })),
  );
  return [...core, ...plugins];
}

export const NATIVE_MATRIX: readonly MatrixEntry[] = nativeMatrix(REPO);

/** Verify the staged bytes actually reached the compiled POSIX binary.
 * An input checksum alone cannot detect a missing compiler argument. */
export function missingEmbeddedHelper(image: Buffer, platform: string, extra: Readonly<Record<string, Uint8Array>>): string | undefined {
  const required = ['pty-holder.gz', 'termcore.gz', 'native.node.gz'];
  if ('herdr-core.gz' in extra) required.push('herdr-core.gz');
  if (platform.startsWith('linux-')) required.push('gui-helper.gz', 'gpupick.so');
  return required.find((name) => {
    const bytes = extra[name];
    return !bytes?.length || !image.includes(bytes);
  });
}

const LINE = /^([0-9a-f]{64}) {2}([A-Za-z0-9._-]+)$/;

/** <dir>/SHA256SUMS as file name → digest; throws on a malformed line. */
export function readNativeSums(dir: string): Map<string, string> {
  const path = join(dir, 'SHA256SUMS');
  if (!existsSync(path)) throw new Error(`${path} is missing; run 'native/build.sh release'`);
  const sums = new Map<string, string>();
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (line === '') continue;
    const m = LINE.exec(line);
    if (!m) throw new Error(`${path}: malformed line "${line}"`);
    sums.set(m[2]!, m[1]!);
  }
  return sums;
}

/** A helper's bytes, refused unless SHA256SUMS of its directory names them. */
export function verified(dir: string, file: string, sums: Map<string, string> = readNativeSums(dir)): Buffer {
  const want = sums.get(file);
  if (!want) throw new Error(`${join(dir, 'SHA256SUMS')} does not list ${file}; run 'native/build.sh release'`);
  const path = join(dir, file);
  if (!existsSync(path)) throw new Error(`${path} is missing; run 'native/build.sh release'`);
  const b = readFileSync(path);
  if (sha256Hex(b) !== want) throw new Error(`${path} is not the one ${join(dir, 'SHA256SUMS')} records; run 'native/build.sh release'`);
  return b;
}

/** The key=value lines of native/scripts/toolchains.env. */
export function toolchainPins(root = REPO): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of readFileSync(join(root, 'native', 'scripts', 'toolchains.env'), 'utf8').split('\n')) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m) out[m[1]!] = m[2]!;
  }
  return out;
}

function parseCargoLockRequirements(lockPath: string): string[] {
  const lock = readFileSync(lockPath, 'utf8');
  const out: string[] = [];
  let name = '';
  let version = '';
  let isRegistry = false;
  const flush = () => {
    if (name && version && isRegistry) out.push(`${name} ${version}`);
    name = '';
    version = '';
    isRegistry = false;
  };
  for (const raw of lock.split('\n')) {
    const line = raw.trim();
    if (line === '[[package]]') {
      flush();
      continue;
    }
    const nm = /^name = "([^"]+)"$/.exec(line);
    if (nm) name = nm[1]!;
    const vm = /^version = "([^"]+)"$/.exec(line);
    if (vm) version = vm[1]!;
    if (line.startsWith('source = "registry+')) isRegistry = true;
  }
  flush();
  return out;
}

/** The third-party registry crates `native/rust/Cargo.lock` and every declared
 * plugin native `Cargo.lock` pin ("<name> <version>"). */
export function rustRequirements(root = REPO): string[] {
  const locks = [join(root, 'native', 'rust', 'Cargo.lock'), ...readNativePlugins(root).map((p) => join(root, p.rust, 'Cargo.lock'))];
  const out: string[] = [];
  for (const lock of locks) out.push(...parseCargoLockRequirements(lock));
  return [...new Set(out)].sort();
}

/** What --check finds wrong; empty when nothing. */
export function checkNative(root = REPO): string[] {
  const problems: string[] = [];
  const pins = toolchainPins(root);
  const hex64 = /^[0-9a-f]{64}$/;
  for (const [k, v] of Object.entries(pins)) {
    if (k.includes('_SHA256_') && !hex64.test(v)) problems.push(`toolchains.env: ${k} is not a SHA-256`);
    if (k.includes('_URL_') && !/^https:\/\/[^\s"'\\]+$/.test(v)) problems.push(`toolchains.env: ${k} is not an https URL`);
  }
  const rustManifests = ['native/rust/Cargo.toml', ...readNativePlugins(root).map((p) => `${p.rust}/Cargo.toml`)];
  for (const rel of rustManifests) {
    const rustLine = /^rust-version = "([^"]+)"$/m.exec(readFileSync(join(root, rel), 'utf8'))?.[1];
    if (rustLine !== pins.RUST_VERSION)
      problems.push(`${rel} says rust-version = "${rustLine}", toolchains.env RUST_VERSION=${pins.RUST_VERSION}`);
  }
  const cratesFile = join(root, 'licenses', 'native-rust', 'CRATES');
  if (!existsSync(cratesFile)) problems.push(`${cratesFile} is missing; run native/scripts/rust-notices.sh`);
  else {
    const listed = new Set(
      readFileSync(cratesFile, 'utf8')
        .split('\n')
        .filter((l) => l !== ''),
    );
    for (const req of rustRequirements(root)) {
      if (!listed.has(req)) problems.push(`licenses/native-rust/CRATES lacks ${req}; run native/scripts/rust-notices.sh`);
    }
  }
  const dir = join(root, 'dist', 'native');
  if (existsSync(join(dir, 'SHA256SUMS'))) {
    let sums: Map<string, string>;
    try {
      sums = readNativeSums(dir);
    } catch (e) {
      problems.push((e as Error).message);
      return problems;
    }
    const known = new Set(nativeMatrix(root).map((e) => e.file));
    for (const file of sums.keys()) {
      if (!known.has(file)) problems.push(`dist/native/SHA256SUMS lists ${file}, which no helper builds`);
      else if (existsSync(join(dir, file))) {
        try {
          verified(dir, file, sums);
        } catch (e) {
          problems.push((e as Error).message);
        }
      }
    }
  }
  return problems;
}

if (import.meta.main) {
  if (!process.argv.includes('--check')) {
    console.error('usage: bun backend/scripts/native.ts --check');
    process.exit(2);
  }
  const problems = checkNative();
  for (const p of problems) console.error(p);
  process.exit(problems.length ? 1 : 0);
}
