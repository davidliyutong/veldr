// @vitest-environment jsdom
// @vitest-environment-options {"url": "https://veldr.localhost/"}
//
// The UI lives on https://<slug>.localhost and renders browser panes in
// isolated native WebContentsViews (`host().browser`). Both forwarded remote
// ports and local loopback services load on localhost.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { APP_SLUG } from '../brand';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {} } }));

import type { MachineState } from '../lib/machine';
import { linkPlace, parseAddress } from '../plugins/browser/api';
import { useStore } from '../state/store';
import { createFakeDesktopHost, fakeBrowserApi, flush, json, mountPane, type FakeDesktopHost, type Harness } from './browserHarness';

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
  vi.restoreAllMocks();
});

describe('desktop app browser panes on https://<slug>.localhost', () => {
  it('loads a remote machine’s forwarded port in a native browser view on localhost', async () => {
    fakeBrowserApi({ forward: () => json({ m: 'a', port: 3000, local: 41000, created: '', connections: 0 }) });
    h = await mountPane({ url: 'http://localhost:3000/docs', m: 'a', port: 3000 }, { asked: true });
    await flush();
    expect(document.querySelector('webview')).toBeNull();
    expect(desktop!.browserCreates).toEqual([{ viewId: 'a|p1', url: 'http://localhost:41000/docs', isApp: false }]);
  });

  it('loads a local machine’s loopback page in a native browser view on localhost without a forward', async () => {
    const calls = fakeBrowserApi();
    h = await mountPane({ url: 'http://localhost:8080/x' });
    await act(async () => useStore.setState((s) => ({ machines: { ...s.machines, a: { ...s.machines.a, kind: 'local' } } })));
    await flush();
    expect(desktop!.browserCreates).toEqual([{ viewId: 'a|p1', url: 'http://localhost:8080/x', isApp: false }]);
    expect(calls.filter((c) => c.method === 'POST')).toEqual([]);
  });

  it('routes local and remote loopback links into browser panes', () => {
    useStore
      .getState()
      .setMachines([
        { id: 'a', label: 'Box', kind: 'ssh', status: 'ready' } as unknown as MachineState,
        { id: 'l', label: 'Mac', kind: 'local', status: 'ready' } as unknown as MachineState,
      ]);
    expect(linkPlace('a', 'http://localhost:3000/', 'loopback')).toBe('forward');
    expect(linkPlace('l', 'http://localhost:3000/', 'loopback')).toBe('pane');
    expect(linkPlace('l', 'https://localhost/', 'loopback')).toBe('pane');
  });

  it('refuses only the app’s own host (including trailing-dot FQDN spellings), allowing https://localhost/ on port 443', () => {
    expect(parseAddress(`https://${APP_SLUG}.localhost/`)).toEqual({ kind: 'refused', own: true });
    expect(parseAddress(`http://${APP_SLUG}.localhost/api/x`)).toEqual({ kind: 'refused', own: true });
    expect(parseAddress(`https://${APP_SLUG}.localhost./`)).toEqual({ kind: 'refused', own: true });
    expect(parseAddress(`http://${APP_SLUG}.localhost.:8443/api/x`)).toEqual({ kind: 'refused', own: true });
    expect(parseAddress('https://app.localhost/')).toEqual({ kind: 'page', url: 'https://app.localhost/', loopback: false, port: 443 });
    expect(parseAddress('https://localhost/')).toEqual({ kind: 'page', url: 'https://localhost/', loopback: true, port: 443 });
  });
});
