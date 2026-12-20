// Lightweight static manifest for the Browser plugin: shared by the lazy shell
// in plugins/index.ts and the full plugin in index.ts.
import { Globe, Network } from 'lucide-react';
import { actions, current } from '@host/workspace';
import { hostCaps } from '@host/desktop';
import { t } from '@host/i18n';

import * as L from '@host/layout';
import type { LazyPluginStub } from '@host/manifest';
import { browserMessage, hostPort, openBrowserWebLink } from './api';
import { WebAppsService } from '@host/contracts';
import { serviceRegistry, useService, useServiceValue } from '@host/services';
import { BROWSER_PLUGIN, BROWSER_VIEW, BrowserCommand, FORWARDS_PANEL, isBrowserView } from './view';
function onWebAppsChange(fn: () => void) {
  let unsubscribe = serviceRegistry.get(WebAppsService)?.subscribe(fn);
  const off = serviceRegistry.subscribe(WebAppsService, (next) => {
    unsubscribe?.();
    unsubscribe = next?.subscribe(fn);
    fn();
  });
  return () => {
    off();
    unsubscribe?.();
  };
}

export function useBrowserTabIndicator(_m: string, view: L.PluginView) {
  const catalog = useService(WebAppsService);
  const profile = useServiceValue(catalog?.store, () => catalog?.profile(catalog.profileId(view)));
  return profile && hostCaps().webApps ? { color: profile.color, title: profile.name } : undefined;
}

/** The focused pane of the tab shown, when it is a browser pane. */
export function focusedBrowser(): { m: string; id: string } | undefined {
  const c = current();
  const leaf = c?.tab && c.focused ? L.leafOf(c.tab.root, c.focused) : null;
  return c && leaf && L.isPluginLeaf(leaf) && isBrowserView(leaf.view) ? { m: c.m, id: leaf.view.id } : undefined;
}

/** Title shown for a browser pane view (web app name, page title, URL host, or default). */
export function pageTitle(view: L.PluginView): string {
  if (typeof view.app === 'string' && view.app) {
    return serviceRegistry.get(WebAppsService)?.app(view.app)?.name ?? t('browser.unknownAppTitle');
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
  settings: { section: 'browser' },
  panels: [{ id: FORWARDS_PANEL, title: 'browser.forwardsPanel.title', icon: Network, command: BrowserCommand.Forwards }],
  paneViews: {
    [BROWSER_VIEW]: {
      icon: Globe,
      iconFor: (_m, v) => (typeof v.app === 'string' && v.app ? serviceRegistry.get(WebAppsService)?.icon(v.app) : undefined),
      title: (_m, v) => pageTitle(v),
      subscribe: onWebAppsChange,
      useTabIndicator: useBrowserTabIndicator,
    },
  },
  commands: {
    [BrowserCommand.Open]: { enabled: () => !!actions.focusedContext() },
    [BrowserCommand.Reload]: { detached: true, enabled: () => !!focusedBrowser() },
    [BrowserCommand.FocusAddress]: { detached: true, captureInEditor: true, enabled: () => !!focusedBrowser() },
  },
  newTabItems: [{ id: BROWSER_PLUGIN, title: 'browser.title', icon: Globe, kind: true }],
  openWebLink: openBrowserWebLink,
  onMessage: browserMessage,
} as const satisfies LazyPluginStub;
