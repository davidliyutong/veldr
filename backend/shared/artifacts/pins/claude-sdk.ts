// Pure pinned constants, URL rules, and digest helpers for Anthropic's Agent
// SDK (@anthropic-ai/claude-agent-sdk), shared between features/chat and
// features/deps without cross-feature coupling.
//
// No executable or app of the product bundles the SDK itself: machines fetch
// the pinned tarball from the npm registry (or an operator seed dir / hub
// cache) and verify its SHA-512 SRI integrity and entry SHA-256 before loading.
import { posix } from 'node:path';
import semver from 'semver';
import { testedSdk } from './claude-sdk-tested.ts' with { type: 'macro' };

/** A package of the npm registry, pinned. */
export interface NpmTarball {
  name: string;
  version: string;
  /** The tarball's name: in the registry's URL, an operator's directory
   * and the hub's cache. */
  file: string;
  /** Subresource Integrity of the tarball, as the registry and the lockfile
   * have it. */
  integrity: string;
  /** The module loaded, and its SHA-256 (hex), checked again before each
   * process loads it. */
  entry: string;
  entrySha256: string;
  /** What is unpacked of it, below its top directory. */
  files: readonly string[];
}

const tested = testedSdk();

/** The version the adapter is built and tested with: backend/package.json's
 * devDependency, which has its types and runs in the tests. */
export const CLAUDE_SDK: NpmTarball = Object.freeze({
  name: '@anthropic-ai/claude-agent-sdk',
  file: `claude-agent-sdk-${tested.version}.tgz`,
  entry: 'sdk.mjs',
  files: Object.freeze(['package.json', 'sdk.mjs', 'LICENSE.md', 'README.md']),
  ...tested,
});

/** Whether an update may go from current to version: a newer release of the
 * series the adapter is written for (0.3.x while the tested one is 0.3.y). */
export const isSdkUpdate = (version: string, current: string): boolean =>
  semver.satisfies(version, `^${CLAUDE_SDK.version}`) && semver.gt(version, current);

/** The npm registry the hub and the machines download from (--npm-registry
 * names a mirror). */
export const NPM_REGISTRY = 'https://registry.npmjs.org';

/** The tarball's URL in a registry: <registry>/<name>/-/<file>. */
export const tarballURL = (t: NpmTarball, registry = NPM_REGISTRY): string => `${registry.replace(/\/+$/, '')}/${t.name}/-/${t.file}`;

/** Bounds the tarball and what is unpacked of it. */
export const MAX_SDK_TARBALL = 32 << 20;
export const MAX_SDK_UNPACKED = 64 << 20;

/** The directory of the SDK's versions in a machine's data directory. */
export const SDK_DIR = 'claude-agent-sdk';

/** Where version t of the SDK is unpacked in data directory base. */
export const sdkDir = (base: string, t: NpmTarball = CLAUDE_SDK): string => posix.join(base, SDK_DIR, t.version);

/** The SHA-512 (base64) the integrity t pins; "" for one of another
 * algorithm. */
export function pinnedSha512(t: NpmTarball): string {
  return t.integrity.startsWith('sha512-') ? t.integrity.slice('sha512-'.length) : '';
}

/** Why a tarball of SHA-512 digest (base64) is not t's; "" when it is. */
export function integrityRefusal(t: NpmTarball, digest: string): string {
  const want = pinnedSha512(t);
  if (want === '') return `${t.file}: the pinned integrity is no sha512`;
  return digest === want ? '' : `${t.file}: its sha512 ${digest} is not the pinned ${want}`;
}
