// The upstream herdr-core release the build embeds for machines
// (docs/features/21-terminal-core.md, "Delivery"): its version and the
// SHA-256 of the archive of each platform, as the release published them.
// Downloads are verified at build time only (fetch-hc.ts); each executable
// of the TypeScript build then carries its platform's.

export const VERSION = '0.1.22';

/** The archive members the build uses; they sit at the archive's root. */
export const EXECUTABLE = 'herdr-core';
export const LICENSE = 'LICENSE';
export const NOTICES = 'THIRD-PARTY-NOTICES';

/** Bounds the executable (releases are about 8 MB); the machine side
 * accepts uploads up to the same size. */
export const MAX_EXECUTABLE = 64 << 20;
/** Bounds a license or notices file (upstream's notices are about 1 MB). */
export const MAX_NOTICE = 16 << 20;

/** A release archive. Names use upstream's OS and architecture
 * vocabulary, not the build's. */
export interface Artifact {
  name: string;
  sha256: string;
}

const ARTIFACTS: Readonly<Record<string, Artifact>> = {
  'linux/amd64': { name: 'herdr-core-linux-x86_64.tar.gz', sha256: '3054ec3992ce80c5715d721caa9dcefa6056721d15dc113f4750afce763ba5df' },
  'linux/arm64': { name: 'herdr-core-linux-aarch64.tar.gz', sha256: '98757985245d45f8d73dd85e68b139b7f167c28488bb89edd9834c3f5a5cf4cf' },
  'darwin/amd64': { name: 'herdr-core-macos-x86_64.tar.gz', sha256: '35144041969e870ddb4edcd2fd08fd26dfe5cee7d18e6b48adb276f90a48aa19' },
  'darwin/arm64': { name: 'herdr-core-macos-aarch64.tar.gz', sha256: '90798daadefa8d126b90ef0bcdbe9c7dda9c6cfbf011a247065ab5da348f350e' },
};

/** The platforms the release has (os/arch). */
export const PLATFORMS = Object.keys(ARTIFACTS);

/** The archive of a platform (os/arch). */
export function forPlatform(platform: string): Artifact {
  const a = ARTIFACTS[platform];
  if (!a) throw new Error(`unsupported herdr-core platform "${platform}" (linux/darwin on amd64/arm64)`);
  return a;
}

/** Where the release publishes an archive. */
export const urlOf = (a: Artifact): string => `https://releases.herdr.dev/core/${VERSION}/${a.name}`;
