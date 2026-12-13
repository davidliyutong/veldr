// Lightweight static manifest for the Browser plugin: shared by the lazy shell
// in plugins/index.ts and the full plugin in index.ts.
import { Globe, Network } from 'lucide-react';
import { actions, current } from '../../actions';
import { hostCaps } from '../../host';
import { t } from '../../i18n';
import { useStore } from '../../state/store';
import * as L from '../../workbench/layout';
import type { LazyPluginStub } from '../lazy';
import { browserMessage, hostPort, openBrowserWebLink } from './api';
import { appIconComponent } from './appIcons';
import { BROWSER_PLUGIN, BROWSER_VIEW, BrowserCommand, FORWARDS_PANEL, isBrowserView, WEBAPPS_SIDEBAR } from './view';
import { onWebAppsChange, resolveApp, useBrowserTabIndicator } from './webApps';

/** The focused pane of the tab shown, when it is a browser pane. */
export function focusedBrowser(): { m: string; id: string } | undefined {
  const c = current();
  const leaf = c?.tab && c.focused ? L.leafOf(c.tab.root, c.focused) : null;
  return c && leaf && L.isPluginLeaf(leaf) && isBrowserView(leaf.view) ? { m: c.m, id: leaf.view.id } : undefined;
}

/** Title shown for a browser pane view (web app name, page title, URL host, or default). */
export function pageTitle(view: L.PluginView): string {
  if (typeof view.app === 'string' && view.app) {
    return resolveApp(view.app)?.name ?? t('browser.webApps.unknownAppTitle');
  }
  if (typeof view.title === 'string' && view.title) return view.title;
  return typeof view.url === 'string' && view.url ? hostPort(view.url) : t('browser.title');
}

export const browserManifest = {
  id: BROWSER_PLUGIN,
  title: 'browser.title',
  description: 'browser.description',
  icon: Globe,
  activationEvents: ['onStartupFinished'],
  liveViews: true,
  overlays: [{ id: 'browser.layer' }],
  settings: {
    section: 'browser',
    hasLayout: true,
    hasPage: () => hostCaps().webApps,
    aliases: ['webapps', 'webApps'],
    items: [{ label: 'browser.webApps.settingsTitle', row: 'webApps', keywords: ['webapps', 'pwa'], visible: () => hostCaps().webApps }],
  },
  panels: [{ id: FORWARDS_PANEL, title: 'browser.forwardsPanel.title', icon: Network, command: BrowserCommand.Forwards }],
  sidebar: [{ id: WEBAPPS_SIDEBAR, visible: () => hostCaps().webApps }],
  paneViews: {
    [BROWSER_VIEW]: {
      icon: Globe,
      iconFor: (_m, v) => (typeof v.app === 'string' && v.app ? appIconComponent(resolveApp(v.app)) : undefined),
      title: (_m, v) => pageTitle(v),
      subscribe: onWebAppsChange,
      useTabIndicator: useBrowserTabIndicator,
    },
  },
  commands: {
    [BrowserCommand.Open]: { enabled: () => !useStore.getState().viewOnly && !!actions.focusedContext() },
    [BrowserCommand.Reload]: { detached: true, enabled: () => !!focusedBrowser() },
    [BrowserCommand.FocusAddress]: { detached: true, captureInEditor: true, enabled: () => !!focusedBrowser() },
  },
  newTabItems: [{ id: BROWSER_PLUGIN, title: 'browser.title', icon: Globe }],
  openWebLink: openBrowserWebLink,
  onMessage: browserMessage,
} as const satisfies LazyPluginStub;
