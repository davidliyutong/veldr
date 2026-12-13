// Pure pinned constants, URL templates, and SHA-256 digest tables for
// code-server releases and default VS Code extensions, shared between
// features/vscode and features/deps without cross-feature coupling.

/** The code-server release installed on machines. */
export const DEFAULT_VERSION = '4.144.0';
/** The release download ({version}, {asset}, {file}). */
export const DEFAULT_TARBALL_URL = 'https://github.com/coder/code-server/releases/download/v{version}/{file}';
/** The Open VSX download ({publisher}, {name}, {version}, {file}). */
export const DEFAULT_EXTENSION_URL = 'https://open-vsx.org/api/{publisher}/{name}/{version}/file/{file}';

/** A marketplace extension installed into code-server. */
export interface Extension {
  /** publisher.name */
  id: string;
  version: string;
}

export const extensionFile = (e: Extension): string => `${e.id}-${e.version}.vsix`;

/** Installed on every machine. */
export const DEFAULT_EXTENSIONS: readonly Extension[] = [{ id: 'mhutchie.git-graph', version: '1.30.0' }];

/** Known-good digests of the default versions, updated together with
 * DEFAULT_VERSION and DEFAULT_EXTENSIONS (from the GitHub release API's
 * "digest" and a verified Open VSX download). */
export const PINNED: Readonly<Record<string, string>> = {
  'code-server-4.144.0-linux-amd64.tar.gz': '710f749c40a0f3d0ab3be09c0de65314e5c2907cc50646f5fbc0f24c0e8fba2d',
  'code-server-4.144.0-linux-arm64.tar.gz': '4404c784f541bd56a2a8d6e2a9474ed0b4e37bc8502aa3a247898ca933434482',
  'code-server-4.144.0-macos-amd64.tar.gz': 'cb03ed6ce12136f9f9d6f32fd5d780b991d96cf0dd1b3d590c16d73accc665c9',
  'code-server-4.144.0-macos-arm64.tar.gz': 'ebd78e944b9e918c0a1ca4239688c0e7a27096955dbf8ea98c3cad9668bc4fcc',
  'mhutchie.git-graph-1.30.0.vsix': 'a6baa3d5b6231035431d6338286e4de7e25ee214b58edee1c7e2c9423bdb552f',
};

/** The code-server builds machines can get. */
export const ALL_ASSETS: readonly string[] = ['linux-amd64', 'linux-arm64', 'macos-amd64', 'macos-arm64'];

/** The release tarball of an asset ("linux-amd64", "macos-arm64", ...). */
export const tarballFile = (version: string, asset: string): string => `code-server-${version}-${asset}.tar.gz`;

/** The asset of a machine's platform, from the os and arch its info
 * reports (linux, darwin; amd64, arm64). */
export function platformAsset(os: string, arch: string): string {
  const sys = os === 'linux' ? 'linux' : os === 'darwin' ? 'macos' : '';
  if (!sys) throw new Error(`code-server has no build for ${os}`);
  if (arch !== 'amd64' && arch !== 'arm64') throw new Error(`code-server has no build for ${sys}/${arch}`);
  return `${sys}-${arch}`;
}

export interface CodeServerPinResolution {
  readonly version: string;
  readonly sha256: Readonly<Record<string, string>>;
  /** Optional single-archive SHA-256 override when per-filename sha256ByFile was omitted. */
  readonly fallbackSha256?: string;
  readonly source?: 'compiled' | 'manifest' | 'override';
}
