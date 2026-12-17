// Shared paired-hub operations for both the HubSwitcher popover and
// Settings › Paired Hubs (plugins/remoteaccess/ui/HubsPage.tsx), keeping
// confirmation, execution, failure feedback and list refresh in one place.
import type { PairedHubSummary } from '@workspace/desktop-contract';
import { confirmDialog } from '@workspace/ui/dialogState';
import { host } from '../../host';
import { t } from '../../i18n';
import { useStore } from '../../state/store';

/** Display name of a paired hub, falling back to its id. */
export function hubDisplayName(hub: Pick<PairedHubSummary, 'id' | 'name'>): string {
  return hub.name || hub.id;
}

/** Confirms and removes a paired hub through the desktop shell.
 *
 * Removing a pairing closes its windows and port forwards, clears its session
 * partition and self-revokes this device on the remote hub; reconnecting later
 * requires a new pairing code approved by an administrator. Always asks for
 * one explicit danger confirmation before calling `host().hubs.remove`. */
export async function removePairedHub(
  hub: Pick<PairedHubSummary, 'id' | 'name'>,
  opts: {
    refresh(): Promise<void>;
    onBusyChange?(busyId: string | null): void;
  },
): Promise<boolean> {
  const name = hubDisplayName(hub);
  if (
    !(await confirmDialog({
      title: t('hubs.removeTitle', { hub: name }),
      message: t('hubs.removeMessage'),
      confirm: t('hubs.remove'),
      danger: true,
    }))
  ) {
    return false;
  }
  opts.onBusyChange?.(hub.id);
  try {
    const ok = await host()
      .hubs.remove(hub.id)
      .catch(() => false);
    if (!ok) useStore.getState().toast(t('hubs.failed.remove', { hub: name }), undefined, undefined, 'error');
    await opts.refresh();
    return Boolean(ok);
  } finally {
    opts.onBusyChange?.(null);
  }
}
