// The menu (the home list's "⋯") and the pages under it, each a layer over
// the page it was opened from, with a back button: Hubs and pairing,
// notifications, appearance, the chats in no pane, about.
import type { ReactNode } from 'react';
import { Bell, ChevronRight, Info, MessagesSquare, Palette, RefreshCw, Server } from 'lucide-react';
import { ListRow } from '../../../../web/src/ui/ListRow.tsx';
import { useApp } from '../../app/context.ts';
import type { MenuPage } from '../../app/nav.ts';
import { navigate, navigateBack } from '../../app/navigation.ts';
import { useAppearance } from '../../app/appearance.ts';
import { t } from '../../i18n/index.ts';
import { hubLabel } from '../../model/hubName.ts';
import { useMobileStore } from '../../state/mobileStore.ts';
import { AppBar, BackButton } from '../AppBar.tsx';
import { UndoNotice } from '../Notices.tsx';
import { Group, Page, Rows } from '../Page.tsx';
import { AboutPage } from './AboutPage.tsx';
import { AppearancePage, ColorThemePage, themeChoiceName } from './AppearancePage.tsx';
import { HubPage } from './HubPage.tsx';
import { HubsPage } from './HubsPage.tsx';
import { NotificationsPage } from './NotificationsPage.tsx';
import { NotOpenPage } from './NotOpenPage.tsx';
import { PairPage } from './PairPage.tsx';
import './menu.css';

/** A page of the menu: its bar, with the way back, over its body. */
export function MenuFrame({
  title,
  children,
  actions,
  keepScroll,
  bar,
  foot,
}: {
  readonly title: string;
  readonly children: ReactNode;
  readonly actions?: ReactNode;
  /** Where the page keeps the place it was scrolled to (Page). */
  readonly keepScroll?: string;
  /** In place of its bar (a list selecting its rows). */
  readonly bar?: ReactNode;
  /** At its foot (the actions on the rows selected). */
  readonly foot?: ReactNode;
}) {
  return (
    <Page
      layer
      label={title}
      {...(keepScroll ? { keepScroll } : {})}
      bar={bar ?? <AppBar leading={<BackButton onBack={navigateBack} />} title={title} actions={actions} below={<UndoNotice />} />}
      foot={foot}
    >
      {children}
    </Page>
  );
}

/** A row that opens a page of the menu. */
export function MenuRow({
  icon,
  title,
  meta,
  onOpen,
  row,
}: {
  readonly icon: ReactNode;
  readonly title: string;
  readonly meta?: string;
  readonly onOpen: () => void;
  readonly row: string;
}) {
  return (
    <ListRow
      icon={icon}
      title={title}
      meta={meta}
      badge={<ChevronRight className="m-chevron" aria-hidden />}
      onOpen={onOpen}
      data-row={row}
    />
  );
}

function MenuRoot() {
  const { hub } = useApp();
  const appearance = useAppearance((s) => s.appearance);
  const pairing = useMobileStore((s) => s.pairings.find((p) => p.hubId === s.activeHubId) ?? null);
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
export function MenuLayer({ menu, hubId }: { readonly menu: MenuPage; readonly hubId?: string }) {
  switch (menu) {
    case 'root':
      return <MenuRoot />;
    case 'hubs':
      return <HubsPage />;
    case 'hub':
      return <HubPage hubId={hubId ?? ''} />;
    case 'pair':
      return <PairPage />;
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
