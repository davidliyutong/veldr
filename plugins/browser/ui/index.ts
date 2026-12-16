// The browser plugin (docs/features/32-browser-and-ports.md,
// docs/features/45-web-apps.md): embedded native WebContentsView browser panes,
// Port Forwards right panel, and desktop Web Apps & Identity Pools.
import { actions } from '@host/workspace';
import { hostCaps } from '@host/desktop';
import { onReconnect } from '@host/reconnect';
import { onUiEvent } from '@host/uiChannel';
import type { PluginDef } from '@host/contributions';
import { manifestBase } from '@host/manifest';
import { bindForwardReads, openBrowserTab } from './api';
import { appIconComponent } from './appIcons';
import { BrowserLayer, destroyLiveFrames } from './BrowserLayer';
import { BrowserPane } from './BrowserPane';
import { ForwardsPanel } from './ForwardsPanel';
import { focusBrowserAddress, frameKey, reloadPage } from './frames';
import { browserManifest, focusedBrowser } from './manifest';
import { browserPaneMenu } from './paneMenu';
import { BrowserSettingsPage } from './SettingsPage';
import { BROWSER_PLUGIN, BROWSER_VIEW, BrowserCommand } from './view';
import { bindCatalogReads, loadWebApps, openWebApp, useWebApps } from './webApps';
import { WebAppsSidebar } from './WebAppsSidebar';

export const browserPlugin: PluginDef = {
  ...manifestBase(browserManifest, { layout: BrowserSettingsPage }),
  overlays: [{ ...browserManifest.overlays[0], component: BrowserLayer }],
  activate(ctx) {
    ctx.onDeactivate(bindForwardReads(ctx.signal));
    bindCatalogReads(ctx.signal);
    if (hostCaps().webApps) {
      if (!useWebApps.getState().loaded) void loadWebApps();
      ctx.onDeactivate(onReconnect(() => void loadWebApps({ fresh: true })));
      ctx.onDeactivate(onUiEvent('webApps', () => void loadWebApps({ fresh: true })));
    }
    ctx.onDeactivate(destroyLiveFrames);
  },
  panels: [{ ...browserManifest.panels[0], component: ForwardsPanel }],
  sidebar: [{ id: browserManifest.sidebar[0].id, component: WebAppsSidebar }],
  paneViews: {
    [BROWSER_VIEW]: {
      ...browserManifest.paneViews[BROWSER_VIEW],
      menu: browserPaneMenu,
      component: BrowserPane,
    },
  },
  commands: {
    [BrowserCommand.Open]: {
      ...browserManifest.commands[BrowserCommand.Open],
      run() {
        const c = actions.focusedContext();
        if (c) void openBrowserTab(c.m);
      },
    },
    [BrowserCommand.Reload]: {
      ...browserManifest.commands[BrowserCommand.Reload],
      run() {
        const f = focusedBrowser();
        if (f) reloadPage(frameKey(f.m, f.id));
      },
    },
    [BrowserCommand.FocusAddress]: {
      ...browserManifest.commands[BrowserCommand.FocusAddress],
      run() {
        const f = focusedBrowser();
        if (f) focusBrowserAddress(frameKey(f.m, f.id));
      },
    },
  },
  newTabItems: () => [
    { ...browserManifest.newTabItems[0], run: (m) => void openBrowserTab(m) },
    // The desktop app's Web Apps, each with its icon and its name: those
    // the user keeps in the menu (the sidebar's Web Apps lists them all).
    ...(hostCaps().webApps
      ? useWebApps
          .getState()
          .apps.filter((app) => app.newTabMenu !== false)
          .map((app) => ({
            id: `${BROWSER_PLUGIN}.app.${app.id}`,
            title: 'browser.webApps.title' as const,
            label: app.name,
            icon: appIconComponent(app),
            run: (m: string) => void openWebApp(app, undefined, m),
          }))
      : []),
  ],
  // Opening an agent's page still asks before creating a listener.
  openPage: (m, url, o) => openBrowserTab(m, url, { ask: true, ...o }),
};
