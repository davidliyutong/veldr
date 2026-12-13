// @vitest-environment jsdom
// @vitest-environment-options {"url": "https://veldr.localhost/"}
//
// A window that a page shown in a pane opens (the desktop app's native browser
// view reports it; plugins/browser/api.ts openNativePopup) becomes a browser
// tab. A page asked for it, not the user: it leads into no machine. A loopback
// address is this computer's own, an address on a forward's local port is
// that forward's while it exists, and no forward is made for either.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_SLUG } from '../../../brand';

import { useStore } from '../../../state/store';
import type { MachineState } from '../../../lib/machine';
import * as L from '../../../workbench/layout';
import { browserPlugin } from '..';
import { forwardGranted, grantForward, openBrowserTab, openNativePopup, resetGrants, revokeForward, useForwards } from '../api';
import { definePlugins } from '../../../plugins/registry';
import { bindPopupView, boundPopupViews, resetFrames, useFrames } from '../frames';
import { pluginHost } from '../../platform';
import { t } from '../../../i18n';
import { FakeHub, settle } from '../../../__tests__/fakeTerms';
import { withPlugins } from '../../../__tests__/fixtures';
import {
  click,
  createFakeDesktopHost,
  fakeBrowserApi,
  flush,
  json,
  mountPane,
  type Call,
  type FakeDesktopHost,
  type Harness,
} from '../../../__tests__/browserHarness';

let hub: FakeHub;
let calls: Call[];
const tabs = (m: string) => hub.model.layout(m)!.workspaces[0].tabs;
const views = (m: string) => L.pluginViews(hub.model.layout(m)!.workspaces[0], 'browser', 'page').map((v) => v.view);
const machine = (id: string, kind: 'local' | 'ssh') =>
  ({ id, label: id, kind, status: 'ready', info: { home: '/home/u' } }) as unknown as MachineState;
let popupSeq = 0;
const popup = async (url: string, profile?: string) => {
  await openNativePopup({ viewId: `popup-${++popupSeq}`, openerViewId: 'a|opener', url, ...(profile ? { profile } : {}) });
  await settle();
};

describe('a popup of a page in a pane', () => {
  withPlugins([browserPlugin]);

  beforeEach(async () => {
    popupSeq = 0;
    resetFrames();
    resetGrants();
    useForwards.setState({ forwards: [], available: true });
    calls = fakeBrowserApi();
    hub = new FakeHub();
    for (const id of ['a', 'b'])
      hub.machine(id, [FakeHub.term('s1')], {
        version: 1,
        workspaces: [{ id: 'w1', name: '', cwd: '', tabs: [{ root: { terminal: 's1' }, focused: 's1' }], selected: 0 }],
        selected: 0,
      });
    hub.install();
    const s = useStore.getState();
    s.setViewOnly(false);
    s.setMachines([machine('a', 'ssh'), machine('b', 'ssh')]);
    s.selectMachine('a');
    hub.model.subscribe('a');
    hub.model.subscribe('b');
    await settle();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('opens a loopback address as this computer’s own, never as a port of the machine shown', async () => {
    // The machine shown is a remote one: the same address typed by the
    // user would be its port 2375, through a forward.
    await popup('http://localhost:2375/containers/json');
    await popup('http://127.0.0.1:9229/json');
    await popup('http://[::1]:8500/v1/kv/?recurse');
    expect(views('a').map((v) => [v.url, v.m, v.port])).toEqual([
      ['http://localhost:2375/containers/json', undefined, undefined],
      ['http://localhost:9229/json', undefined, undefined],
      ['http://localhost:8500/v1/kv/?recurse', undefined, undefined],
    ]);
    expect(tabs('a').length).toBe(4);
    for (const port of [2375, 9229, 8500]) expect(forwardGranted('a', port)).toBe(false);
    // The hub was asked for nothing.
    expect(calls).toEqual([]);
    // The user's own way to the same address is the machine's port.
    await openBrowserTab('a', 'http://localhost:2375/containers/json');
    expect(views('a').at(-1)).toMatchObject({ url: 'http://localhost:2375/containers/json', m: 'a', port: 2375 });
    expect(forwardGranted('a', 2375)).toBe(true);
  });

  it('opens an agent’s page (openPage) behind, as the pane the hub named, its machine’s port forwarded only once the user says so', async () => {
    const key = await browserPlugin.openPage!('a', 'http://localhost:3000/app', { id: 'bview_1', workspace: 'w1', select: false });
    await settle();
    expect(key).toBe('view:bview_1');
    expect(views('a').at(-1)).toMatchObject({ id: 'bview_1', url: 'http://localhost:3000/app', m: 'a', port: 3000 });
    expect(forwardGranted('a', 3000)).toBe(false);
    // Behind: the tab shown stays.
    expect(tabs('a').length).toBe(2);
    expect(hub.model.layout('a')!.workspaces[0].selected).toBe(0);
    expect(calls).toEqual([]);
  });

  it('opens an address on the local port of a forward that exists as that forward’s machine and port', async () => {
    useForwards.setState({
      forwards: [
        { m: 'a', port: 3000, local: 41000, created: '', connections: 0 },
        { m: 'b', port: 8000, local: 42000, created: '', connections: 0 },
      ],
    });
    await popup('http://localhost:41000/docs?x=1#top');
    expect(views('a').map((v) => [v.url, v.m, v.port])).toEqual([['http://localhost:3000/docs?x=1#top', 'a', 3000]]);
    // Another machine's forward: a tab of that machine, whose layout the
    // view is then in.
    await popup('http://127.0.0.1:42000/');
    expect(views('b').map((v) => [v.url, v.m, v.port])).toEqual([['http://localhost:8000/', 'b', 8000]]);
    expect(useStore.getState().machineId).toBe('b');
    // Bound to the forward, which the page did not get to make again.
    expect(forwardGranted('a', 3000)).toBe(false);
    expect(forwardGranted('b', 8000)).toBe(false);
    expect(calls).toEqual([]);
    // A forward's own port on the machine is not its local one.
    useStore.getState().selectMachine('a');
    await popup('http://localhost:3000/');
    expect(views('a').at(-1)).toMatchObject({ url: 'http://localhost:3000/' });
    expect(views('a').at(-1)!.m).toBeUndefined();
    expect(views('a').at(-1)!.port).toBeUndefined();
  });

  it('opens any other address as it is', async () => {
    await popup('https://example.com/a?b#c');
    await popup('http://192.168.1.5:8080/');
    expect(views('a').map((v) => [v.url, v.m, v.port])).toEqual([
      ['https://example.com/a?b#c', undefined, undefined],
      ['http://192.168.1.5:8080/', undefined, undefined],
    ]);
    expect(calls).toEqual([]);
  });

  it('opens nothing for what is no http(s) page, nor for the hub’s own address', async () => {
    for (const url of [
      'javascript:alert(1)',
      'file:///etc/passwd',
      'data:text/html,<script>alert(1)</script>',
      'about:blank',
      `blob:https://${APP_SLUG}.localhost/x`,
      'ws://localhost:3000/',
      '',
      'not a url',
      // The UI is at the app's own https://<slug>.localhost.
      `https://${APP_SLUG}.localhost/`,
      `http://${APP_SLUG}.localhost:5173/api/m/a/hc/stop`,
      `https://h1.hub.${APP_SLUG}.localhost/`,
    ])
      await popup(url);
    expect(tabs('a').length).toBe(1);
    expect(tabs('b').length).toBe(1);
    expect(calls).toEqual([]);
  });
});

describe('the pane of a popup’s view', () => {
  let h: Harness | undefined;
  let desktop: FakeDesktopHost | undefined;
  beforeEach(() => {
    desktop = createFakeDesktopHost();
    desktop.install();
  });
  afterEach(() => {
    h?.unmount();
    h = undefined;
    desktop?.uninstall();
    desktop = undefined;
    vi.unstubAllGlobals();
  });

  it('loads a loopback address from this computer, with no forward and no question', async () => {
    const calls = fakeBrowserApi();
    // Machine a of the harness is a remote one.
    h = await mountPane({ url: 'http://localhost:2375/containers/json' });
    await flush();
    expect(desktop!.browserCreates.at(-1)?.url).toBe('http://localhost:2375/containers/json');
    expect(h.host.querySelector('.browser-chip')).toBeNull();
    expect(calls).toEqual([]);
  });

  it('asks before it makes the forward again, once the forward it was bound to ended', async () => {
    const calls = fakeBrowserApi({ forward: (b) => json({ m: 'a', port: b.port, local: 41000, created: '', connections: 0 }) });
    h = await mountPane({ url: 'http://localhost:3000/', m: 'a', port: 3000 });
    await flush();
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(['GET /api/p/browser/forwards']);
    expect(desktop!.browserCreates).toEqual([]);
    expect(h.host.querySelector('.browser-slot')?.textContent).toContain(t('browser.ask', { machine: 'Box', port: 3000 }));
    await click([...h.host.querySelectorAll('button')].find((b) => b.textContent === t('browser.askForward')));
    await flush();
    expect(desktop!.browserCreates.at(-1)?.url).toBe('http://localhost:41000/');
  });

  it('tears down live views and pre-bound popup views on browserPlugin deactivate', async () => {
    fakeBrowserApi();
    definePlugins([browserPlugin]);
    await pluginHost.activate('browser');
    useFrames.setState({ frames: { 'a|f1': { m: 'a', id: 'f1', load: 0 } } });
    // Pre-bound popup whose BrowserPane has not called showPage yet.
    bindPopupView('a|pop-early', 'popup-view-99', 'a|f1');
    expect(boundPopupViews()).toEqual([['a|pop-early', 'popup-view-99']]);

    pluginHost.deactivate('browser');
    expect(desktop!.browserDestroys).toContain('a|f1');
    expect(desktop!.browserClosePopups).toContain('popup-view-99');
    expect(boundPopupViews()).toEqual([]);
    expect(useFrames.getState().frames).toEqual({});
  });
});

describe('a forward the user stopped', () => {
  it('is asked for again: stopping takes the port back', () => {
    resetGrants();
    grantForward('a', 3000);
    expect(forwardGranted('a', 3000)).toBe(true);
    revokeForward('a', 3000);
    expect(forwardGranted('a', 3000)).toBe(false);
    // Another machine's same port is another grant.
    grantForward('b', 3000);
    revokeForward('a', 3000);
    expect(forwardGranted('b', 3000)).toBe(true);
  });
});
