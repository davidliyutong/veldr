// Registers the pages of Remote Access & Security, core pages
// (plugin-host/settingsCatalog.ts): Remote Access, which shows the hub's
// remote.* settings itself (their search still finds them), and in the
// desktop app the hubs it paired with.
import { lazy } from 'react';
import type { ResidentInstaller } from '@host/resident';
import { hostCaps } from '@host/desktop';
import { t } from '@host/i18n';
import { HUBS_PAGE, registerCorePage } from '@host/settingsPages';
import { REMOTE_PAGE } from './pages';
import { bindRemoteWork } from './work';

const HubsPage = lazy(() => import('./HubsPage').then((m) => ({ default: m.HubsPage })));
const RemotePage = lazy(() => import('./RemotePage').then((m) => ({ default: m.RemotePage })));

/** The hub's settings section of remote publishing. */
export const REMOTE_SECTION = 'remote';

export const install: ResidentInstaller = (plan) => {
  plan.subscribe(() => {
    const ac = new AbortController();
    bindRemoteWork(ac.signal);
    return () => ac.abort();
  });
  registerCorePage(plan, {
    id: REMOTE_PAGE,
    domain: 'remote',
    order: 80,
    label: () => t('settings.section.remote'),
    component: RemotePage,
    sections: [REMOTE_SECTION],
    // Its tabs, which the settings' search finds it by.
    items: [
      {
        label: 'remote.tab.publishing',
        row: 'publishing',
        keywords: ['wss', 'ssh', 'cloud'],
      },
      { label: 'remote.tab.pairing', row: 'pairing', keywords: ['qr'] },
      { label: 'remote.tab.devices', row: 'devices' },
    ],
  });
  registerCorePage(plan, {
    id: HUBS_PAGE,
    domain: 'remote',
    order: 85,
    label: () => t('settings.section.hubs'),
    component: HubsPage,
    // Only the desktop app pairs with hubs.
    visible: () => hostCaps().hubs,
  });
};
