// Single Node-clean source of truth for pinned Hub-only local AI runtime
// releases (llama.cpp + sherpa-onnx workers), shared between build scripts
// (backend/scripts/deps.ts) and the Hub's runtime download manager
// (backend/features/ai/native/runtime-manager.ts).
import { existsSync, readFileSync } from 'node:fs';

export const AI_RUNTIME_OWNER = 'davidliyutong';
// Fixed upstream repository prefix on GitHub (stays unchanged if a fork
// renames the downstream product with scripts/rename.sh).
const UPSTREAM = ['vel', 'dr'].join('');

/** Bounds a Hub-only AI runtime archive download (CUDA builds are ~715 MB). */
export const MAX_AI_RUNTIME_ARCHIVE = 1024 << 20;

export const AI_RUNTIME_PLATFORMS = ['darwin-arm64', 'darwin-amd64', 'linux-amd64', 'linux-arm64', 'windows-amd64'] as const;
export type AiRuntimePlatform = (typeof AI_RUNTIME_PLATFORMS)[number];

export interface AiRuntimeArtifact {
  readonly name: string;
  readonly sha256: string;
  /** Expected archive byte length when known (enforced against MAX_AI_RUNTIME_ARCHIVE regardless). */
  readonly sizeBytes?: number;
}

export interface AiRuntimeRelease {
  readonly repo: string;
  readonly version: string;
  readonly artifacts: Readonly<Record<string, AiRuntimeArtifact>>;
}

export const AI_RUNTIME: AiRuntimeRelease = {
  repo: `${UPSTREAM}-ai-runtime`,
  version: '0.1.0',
  artifacts: {
    'darwin-amd64': {
      name: `${UPSTREAM}-ai-runtime-darwin-amd64.tar.gz`,
      sha256: '5d6adebf47bd107d3a2c16e1473ffcf23c6615c0495241ee06a700b97ccd478d',
      sizeBytes: 14890602,
    },
    'darwin-arm64': {
      name: `${UPSTREAM}-ai-runtime-darwin-arm64.tar.gz`,
      sha256: 'd60ff7ff26ae7fd9fbaa1a4e7dd62851867d759c91df0684181137a51da31f55',
      sizeBytes: 12913077,
    },
    'linux-amd64': {
      name: `${UPSTREAM}-ai-runtime-linux-amd64.tar.gz`,
      sha256: '398cd3c7bd9023080336ffba36ded26e943143a10a9722423f53ebf646c17f4b',
      sizeBytes: 714160595,
    },
    'linux-arm64': {
      name: `${UPSTREAM}-ai-runtime-linux-arm64.tar.gz`,
      sha256: '13e247d5a5b6a95c7d5a08e9695fa4db39285a86cc3fed78db74531765550c7c',
      sizeBytes: 706027545,
    },
    'windows-amd64': {
      name: `${UPSTREAM}-ai-runtime-windows-amd64.zip`,
      sha256: 'a265bbee0f299b056f5c4914a9d5ee2547b0a39aeba5a1e433c2ce77d3acbc0a',
      sizeBytes: 679217267,
    },
  },
};

/** Default release archive filename for a host AI runtime platform. */
export function aiRuntimeDefaultArchiveName(platform: AiRuntimePlatform): string {
  return AI_RUNTIME.artifacts[platform]!.name;
}

/** GitHub release asset URL for a pinned AI runtime archive. */
export function aiRuntimeUrlOf(a: { readonly name: string }, rel: AiRuntimeRelease = AI_RUNTIME): string {
  return `https://github.com/${AI_RUNTIME_OWNER}/${rel.repo}/releases/download/v${rel.version}/${a.name}`;
}

/** Detects whether the current Linux host uses musl libc (unsupported by the
 * glibc+CUDA Linux AI runtime archives). Pure Node/fs, zero subprocesses. */
export function isMuslLinux(): boolean {
  if (process.platform !== 'linux') return false;
  try {
    const maps = readFileSync('/proc/self/maps', 'utf8');
    if (maps.includes('ld-musl-') || maps.includes('libc.musl-')) return true;
    if (maps.includes('libc.so.6') || maps.includes('ld-linux-')) return false;
  } catch {
    // Fall through to report/filesystem checks.
  }
  try {
    const report = (process as { report?: { getReport?: () => unknown } }).report?.getReport?.() as
      { header?: { glibcVersionRuntime?: string } } | undefined;
    if (report?.header) {
      return !report.header.glibcVersionRuntime;
    }
  } catch {
    // Fall through to filesystem check.
  }
  if (existsSync('/etc/alpine-release')) return true;
  const muslLd = process.arch === 'arm64' ? '/lib/ld-musl-aarch64.so.1' : '/lib/ld-musl-x86_64.so.1';
  const glibcLd = process.arch === 'arm64' ? '/lib/ld-linux-aarch64.so.1' : '/lib64/ld-linux-x86-64.so.2';
  return existsSync(muslLd) && !existsSync(glibcLd);
}

/** Detects the supported Hub-only AI runtime platform key for this host, or
 * returns null on musl Linux or unsupported OS/architecture combinations. */
export function detectHostAiRuntimePlatform(
  opts: { platform?: NodeJS.Platform; arch?: string; musl?: boolean } = {},
): AiRuntimePlatform | null {
  const plat = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  if (plat === 'linux' && (opts.musl ?? isMuslLinux())) return null;
  const os = plat === 'darwin' ? 'darwin' : plat === 'win32' ? 'windows' : plat === 'linux' ? 'linux' : '';
  const cpu = arch === 'x64' ? 'amd64' : arch === 'arm64' ? 'arm64' : '';
  if (!os || !cpu) return null;
  const key = `${os}-${cpu}`;
  return (AI_RUNTIME_PLATFORMS as readonly string[]).includes(key) ? (key as AiRuntimePlatform) : null;
}
