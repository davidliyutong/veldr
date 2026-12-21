// Shared paired-hub operations for both the HubSwitcher popover and
// Settings › Paired Hubs (plugins/remoteaccess/ui/HubsPage.tsx), keeping
// confirmation, execution, failure feedback and list refresh in one place.
import type { DesktopCloudCommand, DesktopCloudResult, PairedHubSummary } from '@workspace/desktop-contract';
import { choiceDialog, confirmDialog } from '@workspace/ui/dialogState';
import { host } from '../../host';
import { t } from '../../i18n';
import { useStore } from '../../state/store';

/** Display name of a paired hub, falling back to its id. */
export function hubDisplayName(hub: Pick<PairedHubSummary, 'id' | 'name'>): string {
  return hub.name || hub.id;
}

export async function cloudCommand(args: DesktopCloudCommand): Promise<DesktopCloudResult> {
  const cloud = host().hubs.cloud;
  if (!cloud) return { phase: 'error', error: 'unavailable' };
  return cloud(args).catch(() => ({ phase: 'error' as const, error: 'unavailable' }));
}

export async function signOutDesktopCloud() {
  if (
    !(await confirmDialog({
      title: t('hubs.cloud.signOut'),
      message: t('hubs.cloud.logoutHint'),
      confirm: t('hubs.cloud.signOut'),
      danger: true,
    }))
  )
    return;
  return cloudCommand({ action: 'logout' });
}

async function removeCloud(id: string, name: string) {
  for (;;) {
    const result = await cloudCommand({ action: 'remove', id });
    if (result.phase === 'removed') return true;
    const { answer } = await choiceDialog({
      title: t('hubs.removeTitle', { hub: name }),
      message: t('hubs.cloud.revokeFailed'),
      confirm: t('ui.retry'),
      alt: t('hubs.cloud.forget'),
      danger: true,
    });
    if (answer === 'alt') return (await cloudCommand({ action: 'forget', id })).phase === 'removed';
    if (answer !== 'confirm') return;
  }
}

export async function removePairedHub(
  hub: Pick<PairedHubSummary, 'id' | 'name' | 'address'>,
  opts: {
    refresh(): Promise<void>;
    onBusyChange?(busyId: string | null): void;
  },
): Promise<boolean> {
  const name = hubDisplayName(hub);
  if (
    !(await confirmDialog({
      title: t('hubs.removeTitle', { hub: name }),
      message: t(hub.address.kind === 'rtc' ? 'hubs.cloud.removeMessage' : 'hubs.removeMessage'),
      confirm: t('hubs.remove'),
      danger: true,
    }))
  ) {
    return false;
  }
  opts.onBusyChange?.(hub.id);
  try {
    const ok =
      hub.address.kind === 'rtc'
        ? await removeCloud(hub.id, name)
        : await host()
            .hubs.remove(hub.id)
            .catch(() => false);
    if (ok === false) useStore.getState().toast(t('hubs.failed.remove', { hub: name }), undefined, undefined, 'error');
    await opts.refresh();
    return Boolean(ok);
  } finally {
    opts.onBusyChange?.(null);
  }
}
