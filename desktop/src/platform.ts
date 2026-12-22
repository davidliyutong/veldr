// What differs between macOS, Windows and Linux in the shell, as functions
// of process.platform so that every platform's rules run in the tests.

import { statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DOMAIN, NAME, SLUG } from '../../backend/shared/lib/brand';
import type { OpenedFolders } from '@workspace/desktop-contract';

export type Platform = 'darwin' | 'win32' | 'linux';

/** The app id: macOS's bundle identifier, Windows's AppUserModelID (which
 * its notifications need) and the Linux desktop entry's name: the product's
 * domain reversed (veldr.app → app.veldr) and "desktop"; the same in
 * electron-builder.cjs, and helper/build.mjs's below it. */
export const APP_ID = `${reverseDomain(DOMAIN)}.desktop`;

/** A domain's labels in reverse order, as reverse-DNS identifiers have it. */
export function reverseDomain(domain: string): string {
  return domain.split('.').reverse().join('.');
}

/** The keybindings' platform: macOS, Windows or Linux (renderer/src/keybindings.ts
 * picks the same). */
export function keyPlatform(p: Platform): 'mac' | 'windows' | 'linux' {
  return p === 'darwin' ? 'mac' : p === 'win32' ? 'windows' : 'linux';
}

/** Where the Stage 1 compiled Bun hub executable, the bundled Stage 1
 * machine archives (all platforms + SHA256SUMS), and the optional Hub-only
 * native AI runtime live: inside the packaged app's bundle
 * (Contents/Helpers/<slug> and Contents/Helpers/ai-runtime on macOS so
 * Hardened Runtime signs all native binaries/dylibs cleanly;
 * resources/bin/<slug>[.exe] and resources/ai-runtime on Linux and Windows;
 * and resources/machines/), or in dist/ for unpackaged development. */
export function hubResources(
  resources: string | undefined,
  repo: string,
  platform: Platform = process.platform as Platform,
  arch: string = process.arch,
): { hub: string; machines: string; aiRuntime: string } {
  if (resources) {
    const hub =
      platform === 'darwin' ? join(resources, '..', 'Helpers', SLUG) : join(resources, 'bin', platform === 'win32' ? `${SLUG}.exe` : SLUG);
    const aiRuntime = platform === 'darwin' ? join(resources, '..', 'Helpers', 'ai-runtime') : join(resources, 'ai-runtime');
    return { hub, machines: join(resources, 'machines'), aiRuntime };
  }
  const os = platform === 'win32' ? 'windows' : platform;
  const cpu = arch === 'x64' ? 'amd64' : arch;
  const ext = platform === 'win32' ? '.exe' : '';
  return {
    hub: join(repo, 'dist', `${SLUG}-${os}-${cpu}${ext}`),
    machines: join(repo, 'dist', 'release'),
    aiRuntime: join(repo, 'dist', 'ai-runtime'),
  };
}

/** Where the UI's built files (renderer/dist) are, which the shell serves its
 * windows (uiAssets.ts): app.asar/ui inside the packaged app (appPath is
 * app.getAppPath()), and the repository's renderer/dist when the app runs
 * unpackaged from desktop/. */
export function uiDir(appPath: string, packaged: boolean): string {
  return packaged ? join(appPath, 'ui') : join(appPath, '..', 'renderer', 'dist');
}

/** The release's installer for this system (electron-builder.cjs
 * artifactName, with electron-builder's names of Linux's architectures). An
 * AppImage is followed by an AppImage. */
export function installerName(version: string, p: Platform, arch: string, appImage: boolean): string {
  const kind =
    p === 'darwin'
      ? `mac-${arch}.dmg`
      : p === 'win32'
        ? `win-${arch}.exe`
        : appImage
          ? `linux-${arch === 'x64' ? 'x86_64' : arch}.AppImage`
          : `linux-${arch === 'x64' ? 'amd64' : arch}.deb`;
  return `${NAME}-${version}-${kind}`;
}

/** Whether closing the main window quits: everywhere but macOS, where the
 * app stays in the Dock (with its hub) until it is quit. */
export function quitsWithLastWindow(p: Platform): boolean {
  return p !== 'darwin';
}

/** The folders a command line names (a file manager's Open With on Linux
 * passes them, as paths or file: URLs, to a first or a second launch), and
 * how many other items it names. skip is how many arguments lead the
 * command line (the executable, and the app's directory when Electron runs
 * it unpackaged); switches (-…) are Chromium's or Electron's. */
export function foldersOf(argv: readonly string[], skip: number, cwd: string, isDirectory = directory): OpenedFolders {
  const out: OpenedFolders = { folders: [], skipped: 0 };
  for (const arg of argv.slice(skip)) {
    if (!arg || arg.startsWith('-')) continue;
    let path = arg;
    if (arg.startsWith('file:')) {
      try {
        path = fileURLToPath(arg);
      } catch {
        out.skipped++;
        continue;
      }
    }
    path = isAbsolute(path) ? path : resolve(cwd, path);
    if (isDirectory(path)) out.folders.push(path);
    else out.skipped++;
  }
  return out;
}

function directory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
