import { actions } from '@host/workspace';
import { BrowserFramesService } from '@host/contracts';
import type { PluginDef } from '@host/contributions';
import { manifestBase } from '@host/manifest';
import { bindForwardReads, openBrowserTab } from './api';
import { BrowserLayer, destroyLiveFrames } from './BrowserLayer';
import { BrowserPane } from './BrowserPane';
import { ForwardsPanel } from './ForwardsPanel';
import { bindForwardsWork } from './forwardsWork';
import { focusBrowserAddress, frameKey, reloadPage, useFrames } from './frames';
import { browserManifest, focusedBrowser } from './manifest';
import { browserPaneMenu } from './paneMenu';
import { bindProxyRules } from './proxyRules';
import { BROWSER_VIEW, BrowserCommand } from './view';

export const browserPlugin: PluginDef = {
  ...manifestBase(browserManifest),
  overlays: [{ ...browserManifest.overlays[0], component: BrowserLayer }],
  activate(ctx) {
    ctx.onDeactivate(bindForwardReads(ctx.signal));
    bindForwardsWork(ctx.signal);
    bindProxyRules(ctx.signal);
    ctx.services.provide(BrowserFramesService, { title: (m, id) => useFrames.getState().nav[frameKey(m, id)]?.title });
    ctx.onDeactivate(destroyLiveFrames);
  },
  panels: [{ ...browserManifest.panels[0], component: ForwardsPanel }],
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
  newTabItems: () => [{ ...browserManifest.newTabItems[0], run: (m) => void openBrowserTab(m) }],
  // Opening an agent's page still asks before creating a listener.
  openPage: (m, url, o) => openBrowserTab(m, url, { ask: true, ...o }),
};
