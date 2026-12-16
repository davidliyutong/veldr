// Host commands can open the Terminal settings row without loading its UI.
import { host, hostCaps } from '@host/desktop';
import type { CommandDef } from '@host/contributions';
import { useStore } from '@host/windowState';

/** The settings row's id, which Open Full Disk Access Settings… shows. */
export const FDA_ROW = 'fullDiskAccess';

/** Whether this page can ask for Full Disk Access: the desktop app on macOS. */
export function fullDiskAccessAvailable(): boolean {
  return hostCaps().fullDiskAccess;
}

/** Open Full Disk Access Settings…: System Settings at the list, and the
 * settings' row, which says what to turn on there and what to restart. */
function openFullDiskAccess() {
  const fda = host().fullDiskAccess;
  if (!fda.available) return;
  useStore.getState().openSettings({ page: 'terminal', row: FDA_ROW });
  fda.openFullDiskAccess();
}

export const commands = {
  'app.fullDiskAccess': { shown: fullDiskAccessAvailable, enabled: fullDiskAccessAvailable, run: openFullDiskAccess },
} satisfies Record<string, CommandDef>;
