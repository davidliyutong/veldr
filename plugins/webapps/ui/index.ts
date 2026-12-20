import { createElement } from 'react';
import { PanelsTopLeft } from 'lucide-react';
import { WebAppsService } from '@host/contracts';
import type { PluginDef } from '@host/contributions';
import { hostCaps } from '@host/desktop';
import { onReconnect } from '@host/reconnect';
import { onUiEvent } from '@host/uiChannel';
import { useStore } from '@host/windowState';
import { appIconComponent } from './appIcons';
import { WebAppsSidebar } from './WebAppsSidebar';
import { WebAppsSettings } from './WebAppsSettings';
import {
  bindCatalogReads,
  confirmAndClearProfileData,
  effectiveProfileId,
  loadWebApps,
  markProfileDeleted,
  onWebAppsChange,
  openWebApp,
  profileFieldForView,
  resolveApp,
  resolveProfile,
  useWebApps,
  WEBAPPS_PAGE,
  webAppRow,
} from './webApps';

export const webappsPlugin: PluginDef = {
  id: 'webapps',
  title: 'webapps.settingsTitle',
  icon: PanelsTopLeft,
  enableSetting: null,
  settings: {
    section: WEBAPPS_PAGE,
    hasPage: () => hostCaps().webApps,
    keywords: ['webapps', 'pwa'],
    layout: ({ visit }) => createElement(WebAppsSettings, { visit, section: () => null }),
  },
  sidebar: [{ id: 'web-apps', component: WebAppsSidebar }],
  activate(ctx) {
    bindCatalogReads(ctx.signal);
    if (!hostCaps().webApps) return;
    ctx.services.provide(WebAppsService, {
      store: useWebApps,
      app: resolveApp,
      icon: (id) => appIconComponent(resolveApp(id)),
      subscribe: onWebAppsChange,
      profile: resolveProfile,
      profileId: effectiveProfileId,
      profileField: profileFieldForView,
      deleted: markProfileDeleted,
      clear: confirmAndClearProfileData,
      manage: (app) => useStore.getState().openSettings({ page: WEBAPPS_PAGE, row: app ? webAppRow('app', app) : undefined }),
    });
    if (!useWebApps.getState().loaded) void loadWebApps();
    ctx.onDeactivate(onReconnect(() => void loadWebApps({ fresh: true })));
    ctx.onDeactivate(onUiEvent('webApps', () => void loadWebApps({ fresh: true })));
  },
  newTabItems: () =>
    hostCaps().webApps
      ? useWebApps
          .getState()
          .apps.filter((app) => app.newTabMenu !== false)
          .map((app) => ({
            id: 'webapps.' + app.id,
            title: 'webapps.title' as const,
            label: app.name,
            icon: appIconComponent(app),
            run: (m: string) => void openWebApp(app, undefined, m),
          }))
      : [],
};
