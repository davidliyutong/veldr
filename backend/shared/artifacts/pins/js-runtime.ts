// Pinned managed JS runtime releases (official Bun single-binary archives)
// shared between features/deps and features/chat without cross-feature coupling.
//
// Official Bun releases publish SHA-256 verified archives for all 6 POSIX
// machine targets including official musl Linux builds and baseline x64 CPUs
// (official Node.js does not publish musl builds). Tier 1 probing still accepts
// any pre-installed remote `node >= 22.13.0` or `bun >= 1.4.0` (with unflagged
// `node:sqlite` + `node:worker_threads`); this pin is used only when no
// qualifying existing runtime is found on the machine.
import { posix } from 'node:path';
import semver from 'semver';
import { isMuslLinux } from '#shared/ai-runtime/manifest.ts';

/** All 6 POSIX machine targets supported by the managed JS runtime. */
export const JS_RUNTIME_PLATFORMS = [
  'darwin-arm64',
  'darwin-amd64',
  'linux-amd64',
  'linux-arm64',
  'linux-amd64-musl',
  'linux-arm64-musl',
] as const;
export type JsRuntimePlatform = (typeof JS_RUNTIME_PLATFORMS)[number];

/** Minimum pre-installed Node.js version accepted by Tier 1 probing (unflagged `node:sqlite`). */
export const JS_RUNTIME_MIN_NODE = '22.13.0';
/** Minimum pre-installed Bun version accepted by Tier 1 probing (`node:sqlite` support). */
export const JS_RUNTIME_MIN_BUN = '1.4.0';

/** Default pinned managed JS runtime release (official Bun release). */
export const JS_RUNTIME_DEFAULT_VERSION = '1.4.5';

/** Official upstream archive URL template (`{version}`, `{file}`). */
export const JS_RUNTIME_URL_TEMPLATE = 'https://github.com/oven-sh/bun/releases/download/bun-v{version}/{file}';

/** Subdirectory under `<data dir>` where managed JS runtime versions live (`<data dir>/deps/js-runtime/<version>/`). */
export const JS_RUNTIME_DIR = 'deps/js-runtime';

/** Default executable entry name inside the extracted managed runtime directory. */
export const JS_RUNTIME_BIN_NAME = 'bun';

/** Bounds a managed JS runtime archive download (128 MiB; archives are ~40–52 MiB). */
export const MAX_JS_RUNTIME_ARCHIVE = 128 << 20;

/** Bounds the extracted bytes of a managed JS runtime archive (256 MiB). */
export const MAX_JS_RUNTIME_UNPACKED = 256 << 20;

export interface JsRuntimeArtifact {
  readonly name: string;
  readonly sha256: string;
  readonly sizeBytes?: number;
}

export interface JsRuntimeRelease {
  readonly version: string;
  readonly urlTemplate: string;
  readonly artifacts: Readonly<Record<string, JsRuntimeArtifact>>;
}

/** Pinned official Bun v1.4.5 release archives (verified against official SHASUMS256.txt). */
export const JS_RUNTIME: JsRuntimeRelease = Object.freeze({
  version: JS_RUNTIME_DEFAULT_VERSION,
  urlTemplate: JS_RUNTIME_URL_TEMPLATE,
  artifacts: Object.freeze({
    'darwin-arm64': Object.freeze({
      name: 'bun-darwin-aarch64.zip',
      sha256: 'b5d6bc2e13caf14e57c89661e89efd073ff16165b41bfe43882616410609cd10',
      sizeBytes: 39827261,
    }),
    'darwin-amd64': Object.freeze({
      name: 'bun-darwin-x64-baseline.zip',
      sha256: 'fb0121739a7e80e7511b6bfe4d2116422b48ba18a013acadef0c425348e95891',
      sizeBytes: 43473877,
    }),
    'linux-amd64': Object.freeze({
      name: 'bun-linux-x64-baseline.zip',
      sha256: 'dcb23a18a1c2fff12d57bcef696dbbb42eb67fde29f43816ecb595459a24c463',
      sizeBytes: 51336091,
    }),
    'linux-arm64': Object.freeze({
      name: 'bun-linux-aarch64.zip',
      sha256: '18656a3bf0ea5641f5796ae4213b75255579a70a0fded2f337933785568cdf84',
      sizeBytes: 51133631,
    }),
    'linux-amd64-musl': Object.freeze({
      name: 'bun-linux-x64-musl-baseline.zip',
      sha256: '96fb94108eed872ff623ed39007d6b5699a83a5d0086fcfba84921c18145e3e6',
      sizeBytes: 48273337,
    }),
    'linux-arm64-musl': Object.freeze({
      name: 'bun-linux-aarch64-musl.zip',
      sha256: 'd655765d3a0c0fdf707e27c7aa1a4f2c84f1bbc1f759db7e6e3d3c5be414396c',
      sizeBytes: 47901555,
    }),
  }),
});

/** Default archive filename for a POSIX machine target. */
export function jsRuntimeDefaultArchiveName(platform: JsRuntimePlatform): string {
  return JS_RUNTIME.artifacts[platform]!.name;
}

/** Official download URL for a pinned JS runtime archive. */
export function jsRuntimeUrlOf(artifact: { readonly name: string }, rel: JsRuntimeRelease = JS_RUNTIME): string {
  return (rel.urlTemplate || JS_RUNTIME_URL_TEMPLATE).replaceAll('{version}', rel.version).replaceAll('{file}', artifact.name);
}

/** Directory where managed JS runtime `version` is installed inside data directory `base`. */
export function jsRuntimeDir(base: string, version: string = JS_RUNTIME.version): string {
  return posix.join(base, JS_RUNTIME_DIR, version);
}

/** Path to the executable inside an installed managed JS runtime version directory. */
export function jsRuntimeBin(base: string, version: string = JS_RUNTIME.version, entry: string = JS_RUNTIME_BIN_NAME): string {
  return posix.join(jsRuntimeDir(base, version), entry);
}

/** Detects the supported POSIX machine target key for this host, or null on unsupported platforms. */
export function detectHostJsRuntimePlatform(
  opts: { readonly platform?: NodeJS.Platform; readonly arch?: string; readonly musl?: boolean } = {},
): JsRuntimePlatform | null {
  const plat = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const os = plat === 'darwin' ? 'darwin' : plat === 'linux' ? 'linux' : '';
  const cpu = arch === 'x64' ? 'amd64' : arch === 'arm64' ? 'arm64' : '';
  if (!os || !cpu) return null;
  const musl = os === 'linux' ? (opts.musl ?? isMuslLinux()) : false;
  const key = `${os}-${cpu}${musl ? '-musl' : ''}`;
  return (JS_RUNTIME_PLATFORMS as readonly string[]).includes(key) ? (key as JsRuntimePlatform) : null;
}

/** Maps a machine platform string (`linux/amd64`, `linux/amd64-musl`, `darwin-arm64`)
 * or agent info `{ os, arch, libc? }` to a JsRuntimePlatform. */
export function jsRuntimePlatformFromMachine(
  input: string | { readonly os?: string; readonly arch?: string; readonly libc?: string } | undefined,
): JsRuntimePlatform | null {
  if (!input) return null;
  let normalized: string;
  if (typeof input === 'string') {
    normalized = input.trim().toLowerCase().replace('/', '-');
  } else {
    const os = (input.os ?? '').trim().toLowerCase();
    const rawArch = (input.arch ?? '').trim().toLowerCase();
    const arch = rawArch === 'x64' || rawArch === 'x86_64' ? 'amd64' : rawArch === 'aarch64' ? 'arm64' : rawArch;
    if (!os || !arch) return null;
    normalized = `${os}-${arch}${os === 'linux' && input.libc === 'musl' ? '-musl' : ''}`;
  }
  normalized = normalized.replace('-x64', '-amd64').replace('-aarch64', '-arm64');
  return (JS_RUNTIME_PLATFORMS as readonly string[]).includes(normalized) ? (normalized as JsRuntimePlatform) : null;
}

/** Parses `--version` stdout from `node` (`v22.14.0`) or `bun` (`1.4.5`) into a clean X.Y.Z semver string, or null. */
export function parseRuntimeVersionOutput(kind: 'node' | 'bun', output: string): string | null {
  const firstLine = output.trim().split(/\r?\n/, 1)[0]?.trim() ?? '';
  if (!firstLine) return null;
  const raw = kind === 'node' ? firstLine.replace(/^v/, '') : firstLine;
  // Require strict semver at start (reject shell banners or unrelated output).
  const m = /^(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/.exec(raw);
  if (!m) return null;
  return semver.valid(m[1]!) ? m[1]! : null;
}

/** Whether a parsed runtime version meets the minimum floor (`node >= 22.13.0`, `bun >= 1.4.0`). */
export function isQualifiedRuntimeVersion(kind: 'node' | 'bun', version: string): boolean {
  const clean = semver.valid(version);
  if (!clean) return false;
  const floor = kind === 'node' ? JS_RUNTIME_MIN_NODE : JS_RUNTIME_MIN_BUN;
  return semver.gte(clean, floor);
}

/** Sorts version-manager directory names (e.g. `v24.1.0`, `v22.14.0`, `22.13.1`)
 * descending by SemVer so the newest installed runtime is probed first. */
export function sortRuntimeVersionsDesc(names: readonly string[]): string[] {
  return [...names].sort((a, b) => {
    const va = semver.valid(a.replace(/^v/, ''));
    const vb = semver.valid(b.replace(/^v/, ''));
    if (va && vb) return semver.rcompare(va, vb);
    if (va) return -1;
    if (vb) return 1;
    return b.localeCompare(a);
  });
}
