// @vitest-environment jsdom
// @vitest-environment-options {"url": "https://veldr.localhost/"}
//
// Cmd/Ctrl+click on a URL in a terminal (terminal/links.ts openLink): by
// default a loopback address in a browser pane of a new tab (a remote
// machine's through its forward), any other address outside the app; with
// browser.openLinks at all, every address a pane can show in one.

import { emitReconnect } from '@host/reconnect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_SLUG } from '@workspace/client-core/brand';

import { useStore } from '@host/windowState';
import * as L from '@host/layout';
import { useSettings } from '@host/settings';
import { browserPlugin } from '..';
import { applyRemoteForwardsEvent, browserApi, browserMessage, forwardRequested, loadForwards, useForwards } from '../api';
import { BrowserCommand } from '../view';
import { resetFrames } from '../frames';
import { dispatchUiEvent } from '@host/uiChannel';
import { isCommandCapturedInEditor, isDetachedCommandAllowed } from '../../../../renderer/src/plugin-host/registry';
import { pluginHost } from '../../../../renderer/src/plugin-host/platform';
import { openLink } from '@host/openLink';
import { type FakeHub, readyMachine, settle } from '@test/hub';
import { withPlugins } from '@test/plugins';
import { createFakeDesktopHost, fakeBrowserApi, linkHub, json, type FakeDesktopHost } from './browserHarness';

let hub: FakeHub;
let open: ReturnType<typeof vi.spyOn>;
let desktop: FakeDesktopHost | undefined;
const tabs = () => hub.model.layout('a')!.workspaces[0].tabs;
const views = () => L.pluginViews(hub.model.layout('a')!.workspaces[0], 'browser', 'page').map((v) => v.view);
const set = (key: string, value: unknown) =>
  useSettings.setState((s) => ({ values: { ...s.values, [key]: { value, source: 'global' } } }) as Partial<typeof s>);
const click = async (text: string, m = 'a') => {
  openLink({ kind: 'url', text }, { m });
  await settle();
  await settle();
};
withPlugins([browserPlugin]);

beforeEach(async () => {
  desktop = undefined;
  open = vi.spyOn(window, 'open').mockReturnValue(null);
  set('plugins.browser.enabled', true);
  set('browser.openLinks', 'loopback');
  resetFrames();
  useForwards.setState({ forwards: [], available: true });
  hub = await linkHub(readyMachine('a'), readyMachine('l', { kind: 'local' }));
});

afterEach(() => {
  desktop?.uninstall();
  desktop = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('a loopback URL in a terminal of a remote machine', () => {
  it('opens a new tab with a browser pane of that machine’s port', async () => {
    await click('http://localhost:3000/docs?x=1');
    expect(tabs().length).toBe(2);
    expect(views()).toMatchObject([{ url: 'http://localhost:3000/docs?x=1', m: 'a', port: 3000 }]);
    expect(open).not.toHaveBeenCalled();
    // The click is the user asking for that port: its pane makes the forward.
    expect(forwardRequested('a', 3000)).toBe(true);
    expect(forwardRequested('a', 8080)).toBe(false);
    // Every loopback name is the machine's own; the port is the URL's.
    await click('http://127.0.0.1:8080/');
    await click('http://0.0.0.0:5174/a');
    await click('http://[::1]:9000/');
    expect(views().map((v) => [v.url, v.port])).toEqual([
      ['http://localhost:3000/docs?x=1', 3000],
      ['http://localhost:8080/', 8080],
      ['http://localhost:5174/a', 5174],
      ['http://localhost:9000/', 9000],
    ]);
    expect(tabs().length).toBe(5);
  });

  it('opens outside when forwards are not available to this client', async () => {
    useForwards.setState({ available: false });
    await click('http://localhost:3000/');
    expect(open).toHaveBeenCalledWith('http://localhost:3000/', '_blank', 'noopener,noreferrer');
    expect(tabs().length).toBe(1);
    expect(forwardRequested('a', 3000)).toBe(false);
  });

  it('opens nothing for the app’s own address, under any scheme and port', async () => {
    // The UI is at https://<slug>.localhost, which the desktop shell answers.
    for (const url of [
      `https://${APP_SLUG}.localhost/api/m/a/hc/stop`,
      `http://${APP_SLUG}.localhost:5173/`,
      `https://h1.hub.${APP_SLUG}.localhost/x`,
    ])
      await click(url);
    expect(open).not.toHaveBeenCalled();
    expect(tabs().length).toBe(1);
  });

  it('does not open a stale link in either browser when the plugin restarts during lookup', async () => {
    useForwards.setState({ available: undefined });
    let finish!: (r: Response) => void;
    const request = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    const fetcher = vi.fn(() => request);
    vi.stubGlobal('fetch', fetcher);
    openLink({ kind: 'url', text: 'http://localhost:3000/' }, { m: 'a' });
    expect(fetcher).toHaveBeenCalledTimes(1);
    set('plugins.browser.enabled', false);
    set('plugins.browser.enabled', true);
    finish(json({ forwards: [], available: true }));
    await settle();
    await settle();
    expect(open).not.toHaveBeenCalled();
    expect(tabs()).toHaveLength(1);
  });

  it('asks the hub whether forwards are available when it does not know yet', async () => {
    useForwards.setState({ available: undefined });
    const calls = fakeBrowserApi({ forwards: () => json({ forwards: [], available: false }) });
    await click('http://localhost:3000/');
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(['GET /api/p/browser/forwards']);
    expect(open).toHaveBeenCalledTimes(1);
    expect(tabs().length).toBe(1);
  });
});

describe('a loopback URL in a terminal of the local machine', () => {
  it('opens a browser pane without a forward when the UI is on a loopback host', async () => {
    useStore.getState().selectMachine('l');
    await click('http://localhost:3000/x', 'l');
    const [v] = L.pluginViews(hub.model.layout('l')!.workspaces[0], 'browser', 'page');
    expect(v.view.url).toBe('http://localhost:3000/x');
    expect(v.view.m).toBeUndefined();
    expect(v.view.port).toBeUndefined();
    expect(open).not.toHaveBeenCalled();
    // No forward is involved, so none is asked for.
    expect(forwardRequested('l', 3000)).toBe(false);
  });
});

describe('a URL below localhost', () => {
  it('is a remote machine’s port, as its other loopback names', async () => {
    await click('http://app.localhost:3000/x');
    expect(views()).toMatchObject([{ url: 'http://localhost:3000/x', m: 'a', port: 3000 }]);
    expect(forwardRequested('a', 3000)).toBe(true);
    expect(open).not.toHaveBeenCalled();
  });

  it('opens in a pane as written for the local machine', async () => {
    useStore.getState().selectMachine('l');
    const local = () => L.pluginViews(hub.model.layout('l')!.workspaces[0], 'browser', 'page').map((v) => v.view);
    await click('http://app.localhost:3000/x', 'l');
    expect(open).not.toHaveBeenCalled();
    expect(local()).toMatchObject([{ url: 'http://app.localhost:3000/x' }]);
    expect(local()[0].m).toBeUndefined();
  });
});

describe('any other URL', () => {
  it('opens outside in the system’s browser by default', async () => {
    for (const url of ['https://example.com/a', 'http://192.168.1.5:3000/', 'http://intranet.corp/x']) await click(url);
    expect(open.mock.calls.map((c: unknown[]) => c[0])).toEqual([
      'https://example.com/a',
      'http://192.168.1.5:3000/',
      'http://intranet.corp/x',
    ]);
    expect(tabs().length).toBe(1);
  });

  it('opens in a browser pane with the setting at all', async () => {
    set('browser.openLinks', 'all');
    await click('https://example.com/a');
    expect(open).not.toHaveBeenCalled();
    expect(views()).toMatchObject([{ url: 'https://example.com/a' }]);
    expect(views()[0].m).toBeUndefined();
    // Loopback addresses as by default.
    await click('http://localhost:3000/');
    expect(views().map((v) => [v.url, v.m, v.port])).toEqual([
      ['https://example.com/a', undefined, undefined],
      ['http://localhost:3000/', 'a', 3000],
    ]);
  });

  it('never opens other schemes in a pane', async () => {
    desktop = createFakeDesktopHost();
    desktop.install();
    set('browser.openLinks', 'all');
    await click('mailto:a@example.com');
    expect(open).toHaveBeenCalledWith('mailto:a@example.com', '_blank', 'noopener,noreferrer');
    await click('javascript:alert(1)');
    expect(open).toHaveBeenCalledTimes(1);
    expect(tabs().length).toBe(1);
  });
});

describe('the setting', () => {
  it('opens everything outside at external, and with the plugin off', async () => {
    desktop = createFakeDesktopHost();
    desktop.install();
    set('browser.openLinks', 'external');
    await click('http://localhost:3000/');
    await click('https://example.com/');
    expect(open).toHaveBeenCalledTimes(2);
    expect(tabs().length).toBe(1);
    set('browser.openLinks', 'all');
    set('plugins.browser.enabled', false);
    await click('http://localhost:3000/');
    await click('https://example.com/');
    expect(open).toHaveBeenCalledTimes(4);
    expect(tabs().length).toBe(1);
    // Disabling clears the old availability and consent. Ask the hub again.
    const calls = fakeBrowserApi({ forwards: () => json({ forwards: [], available: true }) });
    set('plugins.browser.enabled', true);
    await click('http://localhost:3000/');
    expect(calls.some((c) => c.url.endsWith('/p/browser/forwards'))).toBe(true);
    expect(open).toHaveBeenCalledTimes(4);
    expect(tabs().length).toBe(2);
  });

  it('reads a value it does not know, as pane of earlier versions, as the default', async () => {
    desktop = createFakeDesktopHost();
    desktop.install();
    for (const value of ['pane', undefined, 'tab']) {
      set('browser.openLinks', value);
      await click('https://example.com/');
    }
    expect(open).toHaveBeenCalledTimes(3);
    await click('http://localhost:3000/');
    expect(views()).toMatchObject([{ url: 'http://localhost:3000/', m: 'a', port: 3000 }]);
  });
});

describe('browser plugin boundary hooks', () => {
  it('declares detached & editor-capture command flags', () => {
    expect(isDetachedCommandAllowed(BrowserCommand.Reload)).toBe(true);
    expect(isDetachedCommandAllowed(BrowserCommand.FocusAddress)).toBe(true);
    expect(isDetachedCommandAllowed(BrowserCommand.Open)).toBe(false);
    expect(isCommandCapturedInEditor(BrowserCommand.FocusAddress)).toBe(true);
    expect(isCommandCapturedInEditor(BrowserCommand.Reload)).toBe(false);
  });

  it('takes a complete desktop event over a pending list and refreshes a reconnect overtaken by a change', async () => {
    const list = vi
      .spyOn(browserApi, 'forwards')
      .mockResolvedValueOnce({ forwards: [], available: false, rev: 1 })
      .mockResolvedValueOnce({ forwards: [], available: true, rev: 2 })
      .mockResolvedValue({ forwards: [], available: false, rev: 3 });
    const pending = loadForwards();
    applyRemoteForwardsEvent({ hubId: 'remote', rev: 2, forwards: [] });
    await pending;
    expect(useForwards.getState()).toMatchObject({ rev: 2, available: true });

    emitReconnect();
    expect(list).toHaveBeenCalledTimes(2);
    browserMessage('', { t: 'forwards', rev: 3 });
    await loadForwards();
    expect(list).toHaveBeenCalledTimes(3);
    expect(useForwards.getState()).toMatchObject({ rev: 3, available: false });
  });

  it('refreshes Web Apps on uiChannel webApps events while activated', async () => {
    desktop = createFakeDesktopHost();
    desktop.install();
    const calls = fakeBrowserApi();
    pluginHost.deactivate('browser');
    await pluginHost.activate('browser');
    const before = calls.filter((c) => c.url.endsWith('/api/web-apps?cleanup=explicit')).length;
    dispatchUiEvent({ t: 'webApps', rev: 2 });
    await settle();
    expect(calls.filter((c) => c.url.endsWith('/api/web-apps?cleanup=explicit')).length).toBeGreaterThan(before);
  });
});
