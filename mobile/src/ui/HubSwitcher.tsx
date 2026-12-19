// The Hub switcher (the home list's Hub name): the Hubs paired on this
// phone, the active one picked; another connects to it and shows its home
// list. Pairing another and managing them are the menu's.
import { activeNamespace } from '../state/pairing.ts';
import { Plus, Server, Settings2 } from 'lucide-react';
import { StatusDot } from '@workspace/ui/Badge';
import { ListRow } from '@workspace/ui/ListRow';
import { useApp } from '../app/context.ts';
import { writeLastChosenHubId } from '../app/helpers.ts';
import { navigate, navigateBack } from '../app/navigation.ts';
import { t } from '../i18n/index.ts';
import { hubLabel, shortHubFingerprint } from '../model/hubName.ts';
import { CONNECTION_STATUS, connectionStatusLabel } from '../model/status.ts';
import { useMobileStore } from '../state/mobileStore.ts';
import { LOCAL_ACCOUNT_ID } from '../storage/index.ts';
import { AppBar, BackButton } from './AppBar.tsx';
import { Group, Page, Rows } from './Page.tsx';

export function HubSwitcher() {
  const { hub } = useApp();
  const pairings = useMobileStore((s) => s.pairings);
  const selected = useMobileStore(activeNamespace);
  const status = useMobileStore((s) => s.connectionStatus);
  const setActiveHub = useMobileStore((s) => s.setActiveHub);
  return (
    <Page layer label={t('switcher.title')} bar={<AppBar leading={<BackButton onBack={navigateBack} />} title={t('switcher.title')} />}>
      <Group title={t('hubs.title')}>
        <Rows label={t('hubs.title')}>
          {pairings.map((p) => {
            const active = p === selected;
            const s = active ? status : 'disconnected';
            return (
              <ListRow
                key={p.nsKey}
                icon={
                  <span className="m-lead">
                    <StatusDot status={CONNECTION_STATUS[s]} title={connectionStatusLabel(s)} />
                    <Server />
                  </span>
                }
                title={hubLabel(p)}
                meta={[
                  active ? connectionStatusLabel(s) : null,
                  p.accountId === LOCAL_ACCOUNT_ID ? t('hubs.direct') : t('hubs.viaCloud'),
                  shortHubFingerprint(p.hubPubkey),
                ]
                  .filter(Boolean)
                  .join(' · ')}
                selected={active}
                onOpen={() => {
                  writeLastChosenHubId(p.hubId, p.nsKey);
                  // Another Hub: the switch itself goes back to its home list
                  // (app/navigation.ts); it connects when it can (a Hub of the
                  // Cloud needs the account signed in).
                  if (!active) {
                    hub.disconnectActiveHub(false);
                    hub.ops.dropQueued('hub_changed');
                    hub.ops.replaceUncertainActions([]);
                    setActiveHub(p.hubId, p.nsKey);
                    void hub.connectToHub(p);
                    return;
                  }
                  if (status === 'disconnected') void hub.connectToHub(p);
                  navigateBack();
                }}
                data-row={`hub:${p.hubId}`}
              />
            );
          })}
        </Rows>
      </Group>
      <Rows>
        <ListRow
          icon={<Plus />}
          title={t(hub.cloud ? 'home.codePairAction' : 'hubs.pairNew')}
          onOpen={() => navigate({ page: 'menu', menu: 'pair' })}
          data-row="pair"
        />
        <ListRow
          icon={<Settings2 />}
          title={t(hub.cloud ? 'menu.hubs' : 'switcher.manage')}
          onOpen={() => navigate({ page: 'menu', menu: 'hubs' })}
          data-row="manage"
        />
      </Rows>
    </Page>
  );
}
