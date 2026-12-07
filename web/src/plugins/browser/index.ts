// The browser plugin (docs/features/32-browser-and-ports.md,
// docs/features/45-web-apps.md): embedded native WebContentsView browser panes,
// Port Forwards right panel, and desktop Web Apps & Identity Pools.
import { Globe, Network } from 'lucide-react';
import { actions, current } from '../../actions';
import { hostCaps } from '../../host';
import { useStore } from '../../state/store';
import * as L from '../../term/layout';
import type { PluginDef } from '../api';
import { browserMessage, openBrowserTab } from './api';
import { BrowserPane, pageTitle } from './BrowserPane';
import { ForwardsPanel } from './ForwardsPanel';
import { focusBrowserAddress, frameKey, reloadPage } from './frames';
import { appIconComponent } from './appIcons';
import { browserPaneMenu } from './paneMenu';
import { BrowserSettingsPage } from './SettingsPage';
import { onWebAppsChange, openWebApp, resolveApp, useBrowserTabIndicator, useWebApps } from './webApps';
import { WebAppsSidebar } from './WebAppsSidebar';
import { BROWSER_PLUGIN, BROWSER_VIEW, BrowserCommand, FORWARDS_PANEL, isBrowserView, WEBAPPS_SIDEBAR } from './view';

/** The focused pane of the tab shown, when it is a browser pane. */
function focusedBrowser(): { m: string; id: string } | undefined {
  const c = current();
  const leaf = c?.tab && c.focused ? L.leafOf(c.tab.root, c.focused) : null;
  return c && leaf && L.isPluginLeaf(leaf) && isBrowserView(leaf.view) ? { m: c.m, id: leaf.view.id } : undefined;
}

export const browserPlugin: PluginDef = {
  id: BROWSER_PLUGIN,
  title: 'browser.title',
  description: 'browser.description',
  icon: Globe,
  settings: { section: 'browser', layout: BrowserSettingsPage },
  panels: [
    {
      id: FORWARDS_PANEL,
      title: 'browser.forwardsPanel.title',
      icon: Network,
      command: BrowserCommand.Forwards,
      component: ForwardsPanel,
    },
  ],
  sidebar: [{ id: WEBAPPS_SIDEBAR, component: WebAppsSidebar }],
  paneViews: {
    [BROWSER_VIEW]: {
      icon: Globe,
      iconFor: (_m, v) => (typeof v.app === 'string' && v.app ? appIconComponent(resolveApp(v.app)) : undefined),
      title: (_m, v) => pageTitle(v),
      subscribe: onWebAppsChange,
      useTabIndicator: useBrowserTabIndicator,
      menu: browserPaneMenu,
      component: BrowserPane,
    },
  },
  commands: {
    [BrowserCommand.Open]: {
      enabled: () => !useStore.getState().viewOnly && !!actions.focusedContext(),
      run() {
        const c = actions.focusedContext();
        if (c) void openBrowserTab(c.m);
      },
    },
    [BrowserCommand.Reload]: {
      enabled: () => !!focusedBrowser(),
      run() {
        const f = focusedBrowser();
        if (f) reloadPage(frameKey(f.m, f.id));
      },
    },
    [BrowserCommand.FocusAddress]: {
      enabled: () => !!focusedBrowser(),
      run() {
        const f = focusedBrowser();
        if (f) focusBrowserAddress(frameKey(f.m, f.id));
      },
    },
  },
  newTabItems: () => [
    { id: BROWSER_PLUGIN, title: 'browser.title', icon: Globe, run: (m) => void openBrowserTab(m) },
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
  onMessage: browserMessage,
  // An agent's page: the user grants a forward it needs (ask).
  openPage: (m, url, o) => openBrowserTab(m, url, { ask: true, ...o }),
};
