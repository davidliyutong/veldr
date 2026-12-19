// The menu (the home list's "⋯") and the pages under it, each a layer over
// the page it was opened from, with a back button: Hubs and pairing,
// notifications, appearance, the chats in no pane, about.
import { activeNamespace } from '../../state/pairing.ts';
import { Bell, Info, MessagesSquare, Palette, RefreshCw, Server } from 'lucide-react';
import { ListRow } from '@workspace/ui/ListRow';
import { useApp } from '../../app/context.ts';
import type { MenuPage } from '../../app/nav.ts';
import { navigate, navigateBack } from '../../app/navigation.ts';
import { useAppearance } from '../../app/appearance.ts';
import { t } from '../../i18n/index.ts';
import { hubLabel } from '../../model/hubName.ts';
import { useMobileStore } from '../../state/mobileStore.ts';
import { Group, Rows } from '../Page.tsx';
import { AboutPage } from './AboutPage.tsx';
import { AppearancePage, ColorThemePage, themeChoiceName } from './AppearancePage.tsx';
import { HubPage } from './HubPage.tsx';
import { HubsPage } from './HubsPage.tsx';
import { NotificationsPage } from './NotificationsPage.tsx';
import { NotOpenPage } from './NotOpenPage.tsx';
import { PairPage } from './PairPage.tsx';
import { MenuFrame, MenuRow } from './MenuFrame.tsx';

function MenuRoot() {
  const { hub } = useApp();
  const appearance = useAppearance((s) => s.appearance);
  const pairing = useMobileStore(activeNamespace);
  const connected = useMobileStore((s) => s.connectionStatus === 'connected');
  const syncing = useMobileStore((s) => s.syncing);
  return (
    <MenuFrame title={t('menu.title')}>
      <Group title={t('menu.hubGroup')}>
        <Rows>
          <MenuRow
            icon={<Server />}
            title={t('menu.hubs')}
            meta={pairing ? hubLabel(pairing) : undefined}
            onOpen={() => navigate({ page: 'menu', menu: 'hubs' })}
            row="hubs"
          />
          <MenuRow
            icon={<MessagesSquare />}
            title={t('menu.notOpen')}
            meta={t('menu.notOpenHint')}
            onOpen={() => navigate({ page: 'menu', menu: 'notOpen' })}
            row="notOpen"
          />
          <ListRow
            icon={<RefreshCw className={syncing ? 'spin' : undefined} />}
            title={t('menu.refresh')}
            meta={t('menu.refreshHint')}
            onOpen={
              connected
                ? () => {
                    void hub.syncAllHubData(true);
                    navigateBack();
                  }
                : undefined
            }
            className={connected ? undefined : 'm-row-plain'}
            data-row="refresh"
          />
        </Rows>
      </Group>
      <Group title={t('menu.appGroup')}>
        <Rows>
          <MenuRow
            icon={<Bell />}
            title={t('menu.notifications')}
            onOpen={() => navigate({ page: 'menu', menu: 'notifications' })}
            row="notifications"
          />
          <MenuRow
            icon={<Palette />}
            title={t('menu.appearance')}
            meta={themeChoiceName(appearance.theme)}
            onOpen={() => navigate({ page: 'menu', menu: 'appearance' })}
            row="appearance"
          />
          <MenuRow icon={<Info />} title={t('menu.about')} onOpen={() => navigate({ page: 'menu', menu: 'about' })} row="about" />
        </Rows>
      </Group>
    </MenuFrame>
  );
}

/** The menu's page named by the stack's entry. */
export function MenuLayer({ menu, hubId, pairingKey }: { readonly menu: MenuPage; readonly hubId?: string; readonly pairingKey?: string }) {
  switch (menu) {
    case 'root':
      return <MenuRoot />;
    case 'hubs':
      return <HubsPage />;
    case 'hub':
      return <HubPage hubId={hubId ?? ''} pairingKey={pairingKey} />;
    case 'pair':
      return <PairPage key={hubId} hubId={hubId} />;
    case 'notifications':
      return <NotificationsPage />;
    case 'appearance':
      return <AppearancePage />;
    case 'colorTheme':
      return <ColorThemePage />;
    case 'notOpen':
      return <NotOpenPage />;
    case 'about':
      return <AboutPage />;
  }
}
