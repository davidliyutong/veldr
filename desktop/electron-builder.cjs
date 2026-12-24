const { execFileSync } = require('node:child_process');
const { existsSync, statSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { Arch } = require('electron-builder');

// Packaging reads the same brand definitions imported by the launcher.
const source = readFileSync(join(__dirname, '../backend/shared/lib/brand.ts'), 'utf8');
function brand(key) {
  const value = source.match(new RegExp(`export const ${key} = '([^']+)'`))?.[1];
  if (!value) throw new Error(`Missing brand constant: ${key}`);
  return value;
}
const slug = brand('SLUG');
const name = brand('NAME');
// The same as APP_ID in src/platform.ts: the domain reversed and "desktop".
const appId = `${brand('DOMAIN').split('.').reverse().join('.')}.desktop`;
const arch = process.env.DESKTOP_ARCH || process.arch;
if (!['arm64', 'x64'].includes(arch)) throw new Error(`Unsupported architecture: ${arch}`);

// Stage 2 inputs staged in ../dist/desktop-stage by scripts/desktop.sh:
//   - bin/<slug>[.exe]: the Stage 1 compiled Bun hub executable for this
//     desktop OS and architecture (placed in Contents/Helpers/<slug> on
//     macOS so Hardened Runtime signs it with JIT entitlements, and in
//     resources/bin/ on Linux and Windows);
//   - machines/: all 6 Stage 1 POSIX release archives (<slug>-<key>.tar.gz)
//     and SHA256SUMS, so every desktop build (release and dev, macOS,
//     Windows and Linux) deploys the exact same verified Stage 1 binaries as
//     the CLI;
//   - licenses/: third-party notices extracted from Stage 1;
//   - ui/: the built web UI without source maps (renderer/dist, or STAGE1_UI),
//     packed into app.asar/ui, from where the shell serves its windows
//     (src/uiAssets.ts); its licenses.md holds the notices of what the UI
//     bundles.
const STAGE = '../dist/desktop-stage';
const ALL_MACHINE_KEYS = ['linux-amd64', 'linux-arm64', 'linux-amd64-musl', 'linux-arm64-musl', 'darwin-amd64', 'darwin-arm64'];

// macOS: the Secure Enclave helper, a universal app bundle helper/build.mjs
// made in dist/helper, placed in the app's Contents/Helpers (src/enclave.ts
// helperPath), where signing the app signs it with the hardened runtime;
// and the haptic feedback module beside it, placed in Contents/Resources
// (src/haptics.ts hapticPath), signed with the app likewise.
const helper = `${name} Enclave.app`;
const helperOf = `dist/helper/${helper}`;
const hapticOf = 'dist/helper/haptic.node';
const withHelper = process.platform === 'darwin';
const developerId = !!(process.env.CSC_LINK || process.env.CSC_NAME);

// The app's version: its hub's (VERSION, from scripts/version.sh), which is
// a tag or git describe's output. A bundle version must be semver, so a
// version without a tag (a bare commit, "dev") becomes a prerelease of 0.0.0.
function appVersion() {
  const v = (process.env.VERSION || require('./package.json').version).replace(/^v/, '');
  return /^\d+\.\d+\.\d+([-+].*)?$/.test(v) ? v : `0.0.0-${v.replace(/[^0-9A-Za-z.-]/g, '-')}`;
}

function homepage() {
  if (process.env.GITHUB_REPOSITORY) return `${process.env.GITHUB_SERVER_URL || 'https://github.com'}/${process.env.GITHUB_REPOSITORY}`;
  try {
    const url = execFileSync('git', ['config', '--get', 'remote.origin.url'], { cwd: __dirname, encoding: 'utf8' }).trim();
    return url.replace(/^git@([^:]+):/, 'https://$1/').replace(/\.git$/, '') || undefined;
  } catch {
    return undefined;
  }
}

const isMac = process.env.DESKTOP_OS === 'mac' || (!process.env.DESKTOP_OS && process.platform === 'darwin');
const hasAiRuntime = existsSync(join(__dirname, `${STAGE}/ai-runtime`));
// The core Rust N-API addon built from native/ (scripts/desktop.sh stages it
// beside the hub as <slug>-native.node): on macOS in Contents/Helpers like the
// hub, elsewhere in resources/bin.
const macNativeAddonFile =
  isMac && existsSync(join(__dirname, `${STAGE}/bin/${slug}-native.node`))
    ? [{ from: `${STAGE}/bin/${slug}-native.node`, to: `Helpers/${slug}-native.node` }]
    : [];
const nonMacBinResource = isMac ? [] : [{ from: `${STAGE}/bin`, to: 'bin' }];
const nonMacAiRuntimeResource = !isMac && hasAiRuntime ? [{ from: `${STAGE}/ai-runtime`, to: 'ai-runtime' }] : [];
// macOS treats Contents/Helpers/ as a nested code-only directory: every file
// inside it must be a signed Mach-O or bundle, so keep non-code text/license
// files out of Helpers/ai-runtime and place them under Resources/licenses/.
const macAiRuntimeFile = hasAiRuntime
  ? [
      {
        from: `${STAGE}/ai-runtime`,
        to: 'Helpers/ai-runtime',
        filter: ['**/*', '!.*', '!LICENSE*', '!THIRD_PARTY_NOTICES*', '!*.txt', '!*.md'],
      },
    ]
  : [];
const macAiRuntimeLicenses =
  isMac && hasAiRuntime ? [{ from: `${STAGE}/ai-runtime`, to: 'licenses/ai-runtime', filter: ['LICENSE*', 'THIRD_PARTY_NOTICES*'] }] : [];

module.exports = {
  appId,
  productName: name,
  artifactName: '${productName}-${version}-${os}-${arch}.${ext}',
  directories: { output: '../dist/desktop' },
  files: [
    'dist/main.cjs',
    'dist/preload.cjs',
    'dist/frames.cjs',
    'dist/extension-host.cjs',
    'assets/icon.png',
    'package.json',
    { from: `${STAGE}/ui`, to: 'ui', filter: ['**/*', '!**/*.map'] },
  ],
  extraMetadata: {
    name: `${slug}-desktop`,
    version: appVersion(),
    homepage: homepage(),
    desktopName: `${slug}.desktop`,
    // Where the release serves its files; only its builds look for updates.
    releaseUrl: process.env.RELEASE_URL || undefined,
  },
  extraResources: [
    { from: `${STAGE}/licenses/herdr-core`, to: 'licenses/herdr-core' },
    { from: `${STAGE}/licenses/herdr-detect`, to: 'licenses/herdr-detect' },
    { from: `${STAGE}/licenses/encoder`, to: 'licenses/encoder' },
    ...macAiRuntimeLicenses,
    { from: '../LICENSE', to: 'LICENSE' },
    { from: '../THIRD_PARTY_NOTICES.md', to: 'THIRD_PARTY_NOTICES.md' },
    { from: `${STAGE}/ui/licenses.md`, to: 'licenses.md' },
    { from: `${STAGE}/machines`, to: 'machines' },
    ...nonMacBinResource,
    ...nonMacAiRuntimeResource,
  ],
  beforePack: async (context) => {
    const packing = Arch[context.arch];
    if (packing !== arch) {
      throw new Error(`Packaging ${packing} with ${arch} stage; set DESKTOP_ARCH=${packing} (scripts/desktop.sh does)`);
    }
    const hubFile = context.electronPlatformName === 'win32' ? `${STAGE}/bin/${slug}.exe` : `${STAGE}/bin/${slug}`;
    const needed = [
      'dist/main.cjs',
      'dist/preload.cjs',
      'dist/frames.cjs',
      'dist/extension-host.cjs',
      hubFile,
      `${STAGE}/machines/SHA256SUMS`,
      `${STAGE}/licenses/herdr-core/LICENSE`,
      `${STAGE}/ui/index.html`,
      `${STAGE}/ui/licenses.md`,
      ...ALL_MACHINE_KEYS.map((k) => `${STAGE}/machines/${slug}-${k}.tar.gz`),
    ];
    if (context.electronPlatformName === 'darwin' && withHelper) needed.push(`${helperOf}/Contents/MacOS/${name} Enclave`, hapticOf);
    for (const file of needed) {
      const full = join(__dirname, file);
      if (!existsSync(full)) throw new Error(`Missing ${file}; build it with scripts/desktop.sh`);
    }
    if (context.electronPlatformName !== 'win32') {
      const st = statSync(join(__dirname, `${STAGE}/bin/${slug}`));
      if (!(st.mode & 0o111)) throw new Error(`${STAGE}/bin/${slug} is not executable`);
    }
  },
  asar: true,
  npmRebuild: false,
  mac: {
    icon: 'assets/icon.icns',
    category: 'public.app-category.developer-tools',
    target: ['dmg', 'zip'],
    identity: developerId ? undefined : '-',
    notarize: developerId && !!process.env.APPLE_ID,
    hardenedRuntime: true,
    entitlements: 'entitlements.mac.plist',
    entitlementsInherit: 'entitlements.mac.plist',
    extraFiles: [
      { from: `${STAGE}/bin/${slug}`, to: `Helpers/${slug}` },
      ...macNativeAddonFile,
      ...macAiRuntimeFile,
      ...(withHelper
        ? [
            { from: helperOf, to: `Helpers/${helper}` },
            { from: hapticOf, to: 'Resources/haptic.node' },
          ]
        : []),
    ],
    extendInfo: {
      NSMicrophoneUsageDescription: `${name} uses the microphone for local on-device voice dictation.`,
      CFBundleDocumentTypes: [
        { CFBundleTypeName: 'Folder', CFBundleTypeRole: 'Viewer', LSHandlerRank: 'None', LSItemContentTypes: ['public.folder'] },
      ],
    },
  },
  dmg: {
    icon: 'assets/icon.icns',
    contents: [
      { x: 140, y: 180, type: 'file' },
      { x: 420, y: 180, type: 'link', path: '/Applications' },
    ],
  },
  win: {
    icon: 'assets/icon.ico',
    target: ['nsis'],
  },
  linux: {
    category: 'Development',
    target: ['AppImage', 'deb'],
    executableName: slug,
    syncDesktopName: true,
    maintainer: `${name} contributors`,
    mimeTypes: ['inode/directory'],
  },
  deb: {
    depends: [
      'libgtk-3-0',
      'libnotify4',
      'libnss3',
      'libxss1',
      'libxtst6',
      'xdg-utils',
      'libatspi2.0-0',
      'libuuid1',
      'libsecret-1-0',
      'libasound2',
    ],
    recommends: ['openssh-client'],
  },
};
