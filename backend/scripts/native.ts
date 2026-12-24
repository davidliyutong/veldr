// The helpers built from native/ (native/README.md): which files each
// platform gets, and their digests in <dir>/SHA256SUMS, which
// native/build.sh writes beside them. build.ts embeds only files that
// match it.
//
//   bun backend/scripts/native.ts --check   the matrix, the toolchain pins
//                                           and, when built, dist/native
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256Hex } from './script-utils.ts';

export const REPO = join(import.meta.dir, '..', '..');

export type Helper = 'pty-holder' | 'termcore' | 'vt' | 'quic' | 'rtc' | 'gui-helper' | 'gpupick' | 'native';

const DARWIN_LINUX = ['darwin-arm64', 'darwin-amd64', 'linux-amd64', 'linux-arm64'] as const;
const LINUX = ['linux-amd64', 'linux-arm64'] as const;

/** Each helper's platforms, as native/build.sh --print-matrix lists them. */
export const NATIVE_PLATFORMS: Readonly<Record<Helper, readonly string[]>> = {
  'pty-holder': [...DARWIN_LINUX, 'linux-amd64-musl', 'linux-arm64-musl'],
  termcore: [...DARWIN_LINUX, 'linux-amd64-musl', 'linux-arm64-musl'],
  vt: ['wasm32-freestanding'],
  quic: [...DARWIN_LINUX, 'windows-amd64'],
  rtc: [...DARWIN_LINUX, 'windows-amd64'],
  'gui-helper': LINUX,
  gpupick: LINUX,
  native: [...DARWIN_LINUX, 'linux-amd64-musl', 'linux-arm64-musl', 'windows-amd64'],
};

/** The file of a helper for a platform. */
export function nativeFile(helper: Helper, platform: string): string {
  switch (helper) {
    case 'vt':
      return 'ghostty-vt.wasm';
    case 'pty-holder':
    case 'termcore':
    case 'gui-helper':
      return `${helper}-${platform}`;
    case 'quic':
    case 'rtc':
      return platform.startsWith('windows-') ? `${helper}-${platform}.exe` : `${helper}-${platform}`;
    case 'gpupick':
      return `gpupick-${platform}.so`;
    case 'native':
      return `native-${platform}.node`;
  }
}

export interface MatrixEntry {
  helper: Helper;
  platform: string;
  file: string;
}

export const NATIVE_MATRIX: readonly MatrixEntry[] = (Object.keys(NATIVE_PLATFORMS) as Helper[]).flatMap((helper) =>
  NATIVE_PLATFORMS[helper].map((platform) => ({ helper, platform, file: nativeFile(helper, platform) })),
);

/** Verify the staged bytes actually reached the compiled POSIX binary.
 * An input checksum alone cannot detect a missing compiler argument. */
export function missingEmbeddedHelper(image: Buffer, platform: string, extra: Readonly<Record<string, Uint8Array>>): string | undefined {
  const required = ['pty-holder.gz', 'termcore.gz', 'quic.gz', 'rtc.gz'];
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

/** The modules native/go.mod requires (direct and indirect). */
export function goRequirements(root = REPO): string[] {
  const mod = readFileSync(join(root, 'native', 'go.mod'), 'utf8');
  const out: string[] = [];
  let inBlock = false;
  for (const raw of mod.split('\n')) {
    const line = raw.replace(/\/\/.*$/, '').trim();
    if (line === 'require (') inBlock = true;
    else if (inBlock && line === ')') inBlock = false;
    else if (inBlock && line) out.push(line.split(/\s+/).slice(0, 2).join(' '));
    else if (line.startsWith('require ') && !line.endsWith('(')) out.push(line.slice(8).trim().split(/\s+/).slice(0, 2).join(' '));
  }
  return out.sort();
}

/** The third-party registry crates native/rust/Cargo.lock pins ("<name> <version>"). */
export function rustRequirements(root = REPO): string[] {
  const lock = readFileSync(join(root, 'native', 'rust', 'Cargo.lock'), 'utf8');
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
  const goLine = /^go (\S+)$/m.exec(readFileSync(join(root, 'native', 'go.mod'), 'utf8'))?.[1];
  if (goLine !== pins.GO_VERSION) problems.push(`native/go.mod says go ${goLine}, toolchains.env GO_VERSION=${pins.GO_VERSION}`);
  const rustLine = /^rust-version = "([^"]+)"$/m.exec(readFileSync(join(root, 'native', 'rust', 'Cargo.toml'), 'utf8'))?.[1];
  if (rustLine !== pins.RUST_VERSION)
    problems.push(`native/rust/Cargo.toml says rust-version = "${rustLine}", toolchains.env RUST_VERSION=${pins.RUST_VERSION}`);
  const modulesFile = join(root, 'licenses', 'native-go', 'MODULES');
  if (!existsSync(modulesFile)) problems.push(`${modulesFile} is missing; run native/scripts/go-notices.sh`);
  else {
    const listed = new Set(
      readFileSync(modulesFile, 'utf8')
        .split('\n')
        .filter((l) => l !== ''),
    );
    for (const req of goRequirements(root)) {
      if (!listed.has(req)) problems.push(`licenses/native-go/MODULES lacks ${req}; run native/scripts/go-notices.sh`);
    }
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
    const known = new Set(NATIVE_MATRIX.map((e) => e.file));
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
