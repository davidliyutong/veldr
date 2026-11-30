// The browser plugin (docs/features/32-browser-and-ports.md,
// docs/features/45-web-apps.md): embedded browser panes (native WebContentsView
// on desktop, iframe fallback in browsers), Port Forwards right panel, and
// desktop Web Apps & Identity Pools.
import { Globe, Network } from 'lucide-react';
import { actions, current } from '../../actions';
import { useStore } from '../../state/store';
import * as L from '../../term/layout';
import type { PluginDef } from '../api';
import { browserMessage, openBrowserTab } from './api';
import { BrowserPane, pageTitle } from './BrowserPane';
import { ForwardsPanel } from './ForwardsPanel';
import { focusBrowserAddress, frameKey, reloadPage } from './frames';
import { useBrowserTabIndicator } from './webApps';
import { WebAppsSidebar } from './WebAppsSidebar';

/** The focused pane of the tab shown, when it is a browser pane. */
function focusedBrowser(): { m: string; id: string } | undefined {
  const c = current();
  const leaf = c?.tab && c.focused ? L.leafOf(c.tab.root, c.focused) : null;
  return c && leaf && L.isPluginLeaf(leaf) && leaf.view.plugin === 'browser' && leaf.view.kind === 'page'
    ? { m: c.m, id: leaf.view.id }
    : undefined;
}

export const browserPlugin: PluginDef = {
  id: 'browser',
  title: 'browser.title',
  description: 'browser.description',
  icon: Globe,
  settings: { section: 'browser' },
  panels: [
    {
      id: 'browser.forwards',
      title: 'browser.forwardsPanel.title',
      icon: Network,
      command: 'browser.forwards',
      component: ForwardsPanel,
    },
  ],
  sidebar: [{ id: 'web-apps', component: WebAppsSidebar }],
  paneViews: {
    page: {
      icon: Globe,
      title: (_m, v) => pageTitle(v),
      useTabIndicator: useBrowserTabIndicator,
      component: BrowserPane,
    },
  },
  commands: {
    'browser.open': {
      enabled: () => !useStore.getState().viewOnly && !!actions.focusedContext(),
      run() {
        const c = actions.focusedContext();
        if (c) void openBrowserTab(c.m);
      },
    },
    'browser.reload': {
      enabled: () => !!focusedBrowser(),
      run() {
        const f = focusedBrowser();
        if (f) reloadPage(frameKey(f.m, f.id));
      },
    },
    'browser.focusAddress': {
      enabled: () => !!focusedBrowser(),
      run() {
        const f = focusedBrowser();
        if (f) focusBrowserAddress(frameKey(f.m, f.id));
      },
    },
  },
  newTabItems: () => [{ id: 'browser', title: 'browser.title', icon: Globe, run: (m) => void openBrowserTab(m) }],
  onMessage: browserMessage,
};
