// Registers the pages of Remote Access & Security, core pages
// (components/settings/pages.ts): Remote Access, which shows the hub's
// remote.* settings itself (their search still finds them), and in the
// desktop app the hubs it paired with.
import { hostCaps } from '../../host';
import { t } from '../../i18n';
import { HUBS_PAGE, HubsPage } from '../hubs/HubsPage';
import { registerCorePage } from '../settings/pages';
import { REMOTE_PAGE, RemotePage } from './RemotePage';

/** The hub's settings section of remote publishing. */
export const REMOTE_SECTION = 'remote';

registerCorePage({
  id: REMOTE_PAGE,
  domain: 'remote',
  order: 80,
  label: () => t('settings.section.remote'),
  component: RemotePage,
  sections: [REMOTE_SECTION],
  // Its tabs, which the settings' search finds it by.
  items: [
    { label: 'remote.tab.publishing', row: 'publishing', keywords: ['wss', 'ssh', 'cloud'] },
    { label: 'remote.tab.pairing', row: 'pairing', keywords: ['qr'] },
    { label: 'remote.tab.devices', row: 'devices' },
    { label: 'access.tab.users', row: 'access/users' },
    { label: 'access.tab.grants', row: 'access/grants' },
    { label: 'access.tab.tags', row: 'access/tags' },
  ],
});

registerCorePage({
  id: HUBS_PAGE,
  domain: 'remote',
  order: 85,
  label: () => t('settings.section.hubs'),
  component: HubsPage,
  // Only the desktop app pairs with hubs.
  visible: () => hostCaps().hubs,
});
