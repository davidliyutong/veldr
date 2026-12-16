// Sole access point to window.desktopShell inside renderer/src/. All other web UI
// modules talk to the desktop shell through renderer/src/host/ ports.
import type { DesktopShell } from '@workspace/desktop-contract';

/** Reads the Electron preload bridge from the global object, or undefined in
 * a frame the preload gives none (a subframe, a test). */
export function readDesktopShell(): DesktopShell | undefined {
  return (globalThis as { desktopShell?: DesktopShell }).desktopShell;
}
