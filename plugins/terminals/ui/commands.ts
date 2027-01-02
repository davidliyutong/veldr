// Host commands can open the Terminal settings row without loading its UI.
import { host, hostCaps } from '@host/desktop';
import type { CommandDef } from '@host/contributions';
import { localMachine } from '@host/localMachine';
import { useStore } from '@host/windowState';
import { fetchPrivacy, missing, type Permission } from './privacyApi';

/** Whether this page can ask for macOS permissions: the desktop app there. */
export function permissionsAvailable(): boolean {
  return hostCaps().privacy;
}

/** The settings' row of a permission, which says what to restart, and System
 * Settings at its list with the programs that lack it. */
const grant = (permission: Permission): CommandDef => ({
  shown: permissionsAvailable,
  enabled: permissionsAvailable,
  async run() {
    useStore.getState().openSettings({ page: 'terminal', row: permission });
    const m = localMachine();
    if (m) host().privacy.grant({ permission, programs: missing(await fetchPrivacy(m), permission) });
  },
});

export const commands = {
  'app.fullDiskAccess': grant('fullDiskAccess'),
  'app.accessibility': grant('accessibility'),
} satisfies Record<string, CommandDef>;
