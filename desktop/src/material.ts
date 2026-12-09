// The window materials (spec/tokens.json `materials`, the setting
// window.material) the shell draws behind its windows' pages: a vibrancy of
// macOS, a system backdrop of Windows 11 22H2 and later (Electron's
// setVibrancy and setBackgroundMaterial), the page's background made
// transparent over it. Linux and earlier Windows have none: there the
// windows keep the page's opaque background whatever the setting says, and
// the page, which the bridge tells what the shell draws (preload.ts
// materials), keeps its own. Kept without Node imports so the sandboxed
// preload can read the same list.

import tokens from '../../spec/tokens.json';

interface Material {
  id: string;
  mac?: string;
  windows?: string;
}

const MATERIALS: readonly Material[] = tokens.materials;

/** The window's own opaque background. */
export const DEFAULT_MATERIAL = MATERIALS[0]!.id;

/** The first build of Windows with system backdrops (Windows 11 22H2). */
export const WINDOWS_BACKDROP_BUILD = 22621;

/** The page's background while a material is drawn behind it. */
export const TRANSPARENT = '#00000000';

/** The vibrancies of macOS a material may name (Electron's). */
export type Vibrancy = 'under-window' | 'window' | 'sidebar' | 'hud' | 'fullscreen-ui' | 'content' | 'under-page' | 'header' | 'titlebar';

/** The system backdrops of Windows a material may name (Electron's). */
export type Backdrop = 'acrylic' | 'mica' | 'tabbed';

/** Whether a system (process.getSystemVersion(): "10.0.22621" on Windows
 * 11 22H2) has Windows' system backdrops. */
function hasBackdrops(systemVersion: string): boolean {
  const [major = 0, , build = 0] = systemVersion.split('.').map(Number);
  return major >= 10 && build >= WINDOWS_BACKDROP_BUILD;
}

/** The materials the shell draws on a system (process.platform and
 * process.getSystemVersion()), the opaque one not among them. */
export function materialsFor(platform: string, systemVersion: string, opts?: { disabled?: boolean }): string[] {
  if (opts?.disabled) return [];
  if (platform === 'darwin') return MATERIALS.filter((m) => m.mac).map((m) => m.id);
  if (platform === 'win32' && hasBackdrops(systemVersion)) return MATERIALS.filter((m) => m.windows).map((m) => m.id);
  return [];
}

/** What the shell draws behind a window for a material: macOS's vibrancy
 * or Windows' backdrop; undefined for the opaque one, an unknown id or a
 * system without it. */
export function windowMaterial(
  platform: string,
  systemVersion: string,
  id: string,
  opts?: { disabled?: boolean },
): { vibrancy?: Vibrancy; backdrop?: Backdrop } | undefined {
  if (!materialsFor(platform, systemVersion, opts).includes(id)) return undefined;
  const m = MATERIALS.find((x) => x.id === id)!;
  return platform === 'darwin' ? { vibrancy: m.mac as Vibrancy } : { backdrop: m.windows as Backdrop };
}
