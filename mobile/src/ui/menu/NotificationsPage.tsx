// Notifications: the browser's permission to show them while the app is
// open, and the lock-screen notifications of each Hub paired through the
// Cloud (a Hub paired directly sends none; docs/features/53-mobile-pwa.md).
import { Bell } from 'lucide-react';
import { ListRow } from '@workspace/ui/ListRow';
import { useApp } from '../../app/context.ts';
import { t } from '../../i18n/index.ts';
import { hubLabel } from '../../model/hubName.ts';
import { pairingIdentity } from '../../state/pairing.ts';
import { useMobileStore } from '../../state/mobileStore.ts';
import { LOCAL_ACCOUNT_ID } from '../../storage/index.ts';
import { Group, Note, Rows } from '../Page.tsx';
import { PushSwitch } from './HubPage.tsx';
import { MenuFrame } from './MenuFrame.tsx';

export function NotificationsPage() {
  const { hub, auth } = useApp();
  const pairings = useMobileStore((s) => s.pairings);
  const account = useMobileStore((s) => s.account);
  const perm = hub.notifyPerm;
  const viaCloud = pairings.filter((p) => p.accountId !== LOCAL_ACCOUNT_ID && p.accountId === account?.id);
  const direct = pairings.filter((p) => p.accountId === LOCAL_ACCOUNT_ID);
  return (
    <MenuFrame title={t('menu.notifications')}>
      <Group title={t('notify.inApp')}>
        <Rows>
          <ListRow
            icon={<Bell />}
            title={t('notify.permission')}
            meta={t(`notify.permission.${perm}`)}
            actions={
              perm === 'default' ? (
                <button type="button" onClick={() => void auth.handleEnableLocalNotifications()}>
                  {t('notify.allow')}
                </button>
              ) : undefined
            }
            data-row="permission"
          />
        </Rows>
        <Note>{t('notify.inAppHint')}</Note>
      </Group>
      <Group title={t('push.lockScreen')}>
        {viaCloud.map((p) => (
          <div key={pairingIdentity(p)} className="m-push-hub">
            <div className="m-push-hub-name">{hubLabel(p)}</div>
            <PushSwitch pairing={p} />
          </div>
        ))}
        {viaCloud.length === 0 && <Note>{t('push.noCloudHubs')}</Note>}
        {direct.length > 0 && <Note>{t('push.directOnly')}</Note>}
      </Group>
    </MenuFrame>
  );
}
