// @vitest-environment jsdom
// @vitest-environment-options {"url": "https://veldr.localhost/"}
//
// The browser pane (desktop native WebContentsView):
// forwards are made before pages load on localhost, failures say what happened
// and retry, blank tabs focus the address bar without probing ports, Ports
// (in the pane's header) lazily probes `?probe=1`, groups http(s) ports first,
// collapses other ports, says what pressing each does, and opens the Port
// Forwards panel; the address row says where the page is (machine : port, a
// dropdown of the machine's ports); covers name the next step.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { APP_SLUG } from '@workspace/client-core/brand';
import { fitActions, type ActionBarItem } from '@workspace/ui';
import { withService } from '@test/plugins';
import { CollabLinkService } from '../../../../renderer/src/plugin-host/platform';
import { BROWSER_PRIORITY } from '../BrowserPane';
import { t } from '@host/i18n';
import { ApiError, ClientCode } from '@host/http';
import { frameKey, reloadPage, useFrames } from '../frames';
import { browserPaneMenu } from '../paneMenu';
import type { MachineState } from '@host/machine';
import { browserApi, BrowserError, browserMessage, forwardRequested } from '../api';
import { emitReconnect } from '../../../../renderer/src/lib/reconnect';
import { KEEPALIVE_MS } from '../BrowserLayer';
import { useStore } from '../../../../renderer/src/state/store';
import {
  click,
  createFakeDesktopHost,
  fakeBrowserApi,
  flush,
  json,
  mountPane,
  typeAddress,
  type FakeDesktopHost,
  type Harness,
} from './browserHarness';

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

const text = () => h!.host.querySelector('.browser-slot')?.textContent ?? '';
const button = (label: string) => [...h!.host.querySelectorAll('button')].find((b) => b.textContent === label);
const requests = (calls: { method: string; url: string }[]) => calls.map((c) => `${c.method} ${c.url}`);
const forwardOf = (port: number, local = port) => ({ m: 'a', port, local, created: '', connections: 0 });
const loadedSrc = () => useFrames.getState().pages['a|p1']?.src;
/** The address row's origin (machine : port), as drawn. */
const origin = () => h!.host.querySelector('.browser-bar .browser-origin .ellipsis');
const notice = (name: string) => h!.host.querySelector(`[data-notice="${name}"]`);
const popover = () => document.querySelector<HTMLElement>('.browser-popover');
const portsButton = () => h!.host.querySelector<HTMLButtonElement>(`.pane-header [aria-label="${t('browser.ports')}"]`);

describe('a forwarded page', () => {
  it('makes the forward, then loads the page on localhost at its local port in a native view', async () => {
    let answer!: (r: Response) => void;
    const calls = fakeBrowserApi({ forward: () => new Promise<Response>((r) => (answer = r)) });
    h = await mountPane({ url: 'http://localhost:3000/docs', m: 'a', port: 3000 }, { asked: true });
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(['POST /api/m/a/p/browser/forwards']);
    expect(calls[0].body).toEqual({ port: 3000 });
    expect(desktop!.browserCreates).toEqual([]);
    expect(text()).toBe(t('browser.starting', { machine: 'Box', port: 3000 }));
    await act(async () => answer(json({ m: 'a', port: 3000, local: 41000, created: '', connections: 0 })));
    await flush();
    expect(document.querySelector('iframe')).toBeNull();
    expect(desktop!.browserCreates).toEqual([{ viewId: 'a|p1', url: 'http://localhost:41000/docs', adopt: true, isApp: false }]);
    // Where the page is: the machine's port, and the port here it answers on.
    expect(origin()?.textContent).toBe(t('browser.originLocal', { machine: 'Box', port: 3000, local: 41000 }));
    expect(h.host.querySelector<HTMLInputElement>('.browser-address')!.value).toBe('http://localhost:3000/docs');
  });

  it('shows the machine and port alone when the local port is the same', async () => {
    fakeBrowserApi();
    h = await mountPane({ url: 'http://localhost:3000/', m: 'a', port: 3000 }, { asked: true });
    await flush();
    expect(desktop!.browserCreates).toEqual([{ viewId: 'a|p1', url: 'http://localhost:3000/', adopt: true, isApp: false }]);
    expect(origin()?.textContent).toBe(t('browser.origin', { machine: 'Box', port: 3000 }));
  });

  const failures: Array<[string, () => Response | Promise<Response>, string]> = [
    ['forward_local_only', () => json({ error: 'forward_local_only', message: 'x' }, 403), t('browser.error.forward_local_only')],
    ['offline', () => json({ error: 'offline', message: 'x' }, 409), t('browser.error.offline', { machine: 'Box' })],
    ['too_many', () => json({ error: 'too_many', message: 'x' }, 400), t('browser.error.too_many')],
    ['a network error', () => Promise.reject(new TypeError('Failed to fetch')), t('browser.error.network', { error: 'Failed to fetch' })],
  ];
  for (const [name, answer, message] of failures) {
    it(`says what happened on ${name}, and Retry tries again`, async () => {
      let fail = true;
      const calls = fakeBrowserApi({
        forward: (b) => (fail ? answer() : json({ m: 'a', port: b.port, local: b.port, created: '', connections: 0 })),
      });
      h = await mountPane({ url: 'http://localhost:3000/', m: 'a', port: 3000 }, { asked: true });
      await flush();
      expect(text()).toContain(message);
      expect(loadedSrc()).toBeUndefined();
      fail = false;
      const retry = [...h.host.querySelectorAll('button')].find((b) => b.textContent === t('browser.retry'));
      await click(retry);
      await flush();
      expect(calls.filter((c) => c.method === 'POST').length).toBe(2);
      expect(desktop!.browserCreates.at(-1)?.url).toBe('http://localhost:3000/');
    });
  }

  it('offers where the failure is fixed: Port Forwards for too many, the machine for one offline', async () => {
    fakeBrowserApi({ forward: () => json({ error: 'too_many', message: 'x' }, 400) });
    h = await mountPane({ url: 'http://localhost:3000/', m: 'a', port: 3000 }, { asked: true });
    await flush();
    await click(h.host.querySelector('[data-testid="browser-open-forwards"]'));
    expect(useStore.getState().panel).toBe('browser.forwards');
    h.unmount();
    fakeBrowserApi({ forward: () => json({ error: 'offline', message: 'x' }, 409) });
    h = await mountPane({ url: 'http://localhost:3000/', m: 'a', port: 3000 }, { asked: true });
    await flush();
    expect(h.host.querySelector('[data-testid="browser-open-forwards"]')).toBeNull();
    await click(h.host.querySelector('[data-testid="browser-machine-settings"]'));
    expect(useStore.getState().settingsTab?.view).toMatchObject({ machine: 'a' });
    useStore.getState().openSettings(false);
  });

  it("has its own items in its pane's and tab's menus: reload, the address, outside the app, DevTools", async () => {
    fakeBrowserApi();
    h = await mountPane({ url: 'http://localhost:3000/docs', m: 'a', port: 3000 }, { asked: true });
    await flush();
    const view = { id: 'p1', plugin: 'browser', kind: 'page', url: 'http://localhost:3000/docs', m: 'a', port: 3000 };
    const entries = browserPaneMenu('a', view);
    expect(entries.map((e) => (e === 'sep' ? '-' : e.label))).toEqual([
      t('browser.reload'),
      t('action.copyAddress'),
      t('action.openOutside'),
      t('browser.devtools'),
      t('identity.clearSiteData'),
      '-',
      t('browser.manageProfiles'),
    ]);
    const writes: string[] = [];
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (x: string) => void writes.push(x) } });
    await act(async () => (entries[1] as { run(): void }).run());
    // The address as the user means it, not the forward's.
    expect(writes).toEqual(['http://localhost:3000/docs']);
    await act(async () => (entries[0] as { run(): void }).run());
    expect(desktop!.browserReloads).toEqual(['a|p1']);
  });

  it('is reloaded by the command via host().browser.reload', async () => {
    fakeBrowserApi();
    h = await mountPane({ url: 'http://localhost:3000/', m: 'a', port: 3000 }, { asked: true });
    await flush();
    await act(async () => reloadPage(frameKey('a', 'p1')));
    expect(desktop!.browserReloads).toEqual(['a|p1']);
  });
});

describe('a view found in the layout', () => {
  it('makes no forward: the pane asks, and makes it when the user says so', async () => {
    const calls = fakeBrowserApi();
    h = await mountPane({ url: 'http://localhost:3000/docs', m: 'a', port: 3000 });
    await flush();
    expect(requests(calls)).toEqual(['GET /api/p/browser/forwards']);
    expect(loadedSrc()).toBeUndefined();
    expect(h.host.querySelector('[data-testid="browser-ask"]')).not.toBeNull();
    expect(text()).toBe(
      t('browser.askTitle', { machine: 'Box', port: 3000 }) + t('browser.ask', { machine: 'Box', port: 3000 }) + t('browser.askForward'),
    );
    expect(forwardRequested('a', 3000)).toBe(false);
    await act(async () => reloadPage(frameKey('a', 'p1')));
    await flush();
    expect(calls.filter((c) => c.method === 'POST')).toEqual([]);
    expect(loadedSrc()).toBeUndefined();
    await click(button(t('browser.askForward')));
    await flush();
    expect(forwardRequested('a', 3000)).toBe(true);
    expect(calls.filter((c) => c.method === 'POST').map((c) => [c.url, c.body])).toEqual([['/api/m/a/p/browser/forwards', { port: 3000 }]]);
    expect(desktop!.browserCreates.at(-1)?.url).toBe('http://localhost:3000/docs');
    expect(h.host.querySelector('[data-testid="browser-ask"]')).toBeNull();
  });

  it('uses the forward that exists, without asking', async () => {
    const calls = fakeBrowserApi({
      forwards: () => json({ forwards: [forwardOf(4000), forwardOf(3000, 41000)], available: true }),
      forward: (b) => json(forwardOf(b.port, 41000)),
    });
    h = await mountPane({ url: 'http://localhost:3000/docs', m: 'a', port: 3000 });
    await flush();
    expect(requests(calls)).toEqual(['GET /api/p/browser/forwards', 'POST /api/m/a/p/browser/forwards']);
    expect(desktop!.browserCreates.at(-1)?.url).toBe('http://localhost:41000/docs');
    expect(h.host.querySelector('[data-testid="browser-ask"]')).toBeNull();
    expect(forwardRequested('a', 3000)).toBe(false);
  });

  it('asks when the list has the port of another machine only, or another port', async () => {
    const calls = fakeBrowserApi({
      forwards: () => json({ forwards: [{ ...forwardOf(3000), m: 'b' }, forwardOf(3001)], available: true }),
    });
    h = await mountPane({ url: 'http://localhost:3000/', m: 'a', port: 3000 });
    await flush();
    expect(calls.filter((c) => c.method === 'POST')).toEqual([]);
    expect(h.host.querySelector('[data-testid="browser-ask"]')).not.toBeNull();
  });

  it('makes no request for a port of another machine than its layout’s', async () => {
    const calls = fakeBrowserApi({ forwards: () => json({ forwards: [{ ...forwardOf(3000), m: 'b' }], available: true }) });
    h = await mountPane({ url: 'http://localhost:3000/', m: 'b', port: 3000 }, { asked: true });
    await flush();
    expect(calls).toEqual([]);
    expect(loadedSrc()).toBeUndefined();
    expect(text()).toBe(t('browser.error.other_machine'));
    expect(button(t('browser.retry'))).toBeUndefined();
    expect(button(t('browser.askForward'))).toBeUndefined();
    await act(async () => reloadPage(frameKey('a', 'p1')));
    await flush();
    expect(calls).toEqual([]);
  });

  it('says what happened when the list cannot be read, and Retry reads it again', async () => {
    let fail = true;
    const calls = fakeBrowserApi({
      forwards: () => {
        if (fail) throw new TypeError('Failed to fetch');
        return json({ forwards: [forwardOf(3000)], available: true });
      },
    });
    h = await mountPane({ url: 'http://localhost:3000/', m: 'a', port: 3000 });
    await flush();
    expect(text()).toContain(t('browser.error.network', { error: 'Failed to fetch' }));
    expect(calls.filter((c) => c.method === 'POST')).toEqual([]);
    expect(loadedSrc()).toBeUndefined();
    fail = false;
    await click(button(t('browser.retry')));
    await flush();
    expect(desktop!.browserCreates.at(-1)?.url).toBe('http://localhost:3000/');
  });

  it('does not offer a forward to a client that can use none', async () => {
    const calls = fakeBrowserApi({ forwards: () => json({ forwards: [forwardOf(3000)], available: false }) });
    h = await mountPane({ url: 'http://localhost:3000/', m: 'a', port: 3000 });
    await flush();
    expect(text()).toContain(t('browser.error.forward_local_only'));
    expect(button(t('browser.askForward'))).toBeUndefined();
    expect(calls.filter((c) => c.method === 'POST')).toEqual([]);
  });

  it('is kept in use while its forward exists, and asks once the forward ended', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    try {
      let exists = true;
      const calls = fakeBrowserApi({ forwards: () => json({ forwards: exists ? [forwardOf(3000)] : [], available: true }) });
      h = await mountPane({ url: 'http://localhost:3000/', m: 'a', port: 3000 });
      await flush();
      expect(loadedSrc()).toBe('http://localhost:3000/');
      const posts = () => calls.filter((c) => c.method === 'POST').length;
      expect(posts()).toBe(1);
      await act(async () => void (await vi.advanceTimersByTimeAsync(5 * 60_000 + 1)));
      await flush();
      expect(posts()).toBe(2);
      expect(loadedSrc()).toBe('http://localhost:3000/');
      exists = false;
      await act(async () => void (await vi.advanceTimersByTimeAsync(5 * 60_000 + 1)));
      await flush();
      await flush();
      expect(posts()).toBe(2);
      expect(loadedSrc()).toBeUndefined();
      expect(useFrames.getState().pages).toEqual({});
      expect(h.host.querySelector('[data-testid="browser-ask"]')).not.toBeNull();
      await act(async () => void (await vi.advanceTimersByTimeAsync(15 * 60_000)));
      await flush();
      expect(posts()).toBe(2);
      await click(button(t('browser.askForward')));
      await flush();
      expect(posts()).toBe(3);
      expect(loadedSrc()).toBe('http://localhost:3000/');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the address field', () => {
  it('focuses the address bar on blank tab without scanning ports, navigates natively, and forwards back/forward', async () => {
    const calls = fakeBrowserApi();
    h = await mountPane({ url: '' });
    const addr = h.host.querySelector<HTMLInputElement>('.browser-address')!;
    expect(addr.hasAttribute('data-autofocus')).toBe(true);
    expect(document.activeElement).toBe(addr);
    // Blank tab no longer calls /listening or lists ports.
    expect(calls.some((c) => c.url.includes('/listening'))).toBe(false);
    expect(h.host.querySelector('[data-testid="browser-blank"]')?.textContent).toBe(t('browser.blankHint'));
    expect(forwardRequested('a', 3000)).toBe(false);

    await typeAddress(h.host, '3000');
    expect(h.view()).toMatchObject({ url: 'http://localhost:3000/', m: 'a', port: 3000 });
    expect(forwardRequested('a', 3000)).toBe(true);
    expect(desktop!.browserCreates).toEqual([{ viewId: 'a|p1', url: 'http://localhost:3000/', adopt: true, isApp: false }]);

    await typeAddress(h.host, 'localhost:4000/x');
    expect(h.view()).toMatchObject({ url: 'http://localhost:4000/x', m: 'a', port: 4000 });
    expect(desktop!.browserNavigates).toEqual([{ viewId: 'a|p1', url: 'http://localhost:4000/x' }]);

    await act(async () => {
      desktop!.emitNavState({
        viewId: 'a|p1',
        url: 'http://localhost:4000/x',
        title: 'App',
        favicon: '',
        loading: false,
        canGoBack: true,
        canGoForward: true,
      });
    });
    const back = h.host.querySelector<HTMLButtonElement>('.browser-bar [data-nav="back"]')!;
    const forward = h.host.querySelector<HTMLButtonElement>('.browser-bar [data-nav="forward"]')!;
    expect(back.getAttribute('aria-disabled')).toBeNull();
    expect(forward.getAttribute('aria-disabled')).toBeNull();
    await click(back);
    expect(desktop!.browserBacks).toEqual(['a|p1']);
    await click(forward);
    expect(desktop!.browserForwards).toEqual(['a|p1']);
  });

  it('refuses other schemes and says so', async () => {
    fakeBrowserApi();
    h = await mountPane({ url: '' });
    await typeAddress(h.host, 'javascript:alert(1)');
    expect(notice('refused')?.textContent).toBe(t('browser.refused'));
    expect(h.view().url).toBe('');
    expect(desktop!.browserCreates).toEqual([]);
  });

  it('refuses the app’s own host address on this computer', async () => {
    const calls = fakeBrowserApi();
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    h = await mountPane({ url: '' });
    await act(async () => {
      useStore
        .getState()
        .setMachines([{ id: 'a', label: 'Mac', kind: 'local', status: 'ready', info: { home: '/home/u' } } as unknown as MachineState]);
    });
    for (const typed of [
      `https://${APP_SLUG}.localhost/`,
      `http://${APP_SLUG}.localhost/api/m/a/hc/stop`,
      `https://${APP_SLUG}.localhost./`,
    ]) {
      await typeAddress(h.host, typed);
      expect(notice('refused')?.textContent, typed).toBe(t('browser.refusedOwn'));
      expect(h.view().url, typed).toBe('');
    }
    expect(desktop!.browserCreates).toEqual([]);
    expect(open).not.toHaveBeenCalled();
    expect(calls.filter((c) => c.method === 'POST')).toEqual([]);
    h.unmount();
    h = await mountPane({ url: `https://${APP_SLUG}.localhost/` });
    await flush();
    expect(text()).toBe(t('browser.refusedOwn'));
    expect(desktop!.browserCreates).toEqual([]);
  });

  it('loads external https addresses directly inside the native browser view', async () => {
    fakeBrowserApi();
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    h = await mountPane({ url: '' });
    await typeAddress(h.host, 'example.com/docs');
    expect(open).not.toHaveBeenCalled();
    expect(h.view()).toMatchObject({ url: 'https://example.com/docs' });
    expect(desktop!.browserCreates).toEqual([{ viewId: 'a|p1', url: 'https://example.com/docs', adopt: true, isApp: false }]);
    await click(h.host.querySelector(`[aria-label="${t('action.openOutside')}"]`));
    expect(open).toHaveBeenCalledWith('https://example.com/docs', '_blank', 'noopener,noreferrer');
  });

  it('opens the real address outside, from the toolbar', async () => {
    fakeBrowserApi({ forward: (b) => json({ m: 'a', port: b.port, local: 41000, created: '', connections: 0 }) });
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    h = await mountPane({ url: 'http://localhost:3000/a', m: 'a', port: 3000 }, { asked: true });
    await flush();
    await click(h.host.querySelector(`[aria-label="${t('action.openOutside')}"]`));
    expect(open).toHaveBeenCalledWith('http://localhost:41000/a', '_blank', 'noopener,noreferrer');
  });
});

describe('Ports', () => {
  const route = {
    listening: () =>
      json({
        ports: [
          { port: 5432, process: 'postgres', protocol: 'other' },
          { port: 5174, process: 'node', protocol: 'http' },
          { port: 8443, process: 'caddy', protocol: 'https' },
          { port: 8080, protocol: 'unknown' },
        ],
      }),
    forwards: () => json({ forwards: [{ m: 'a', port: 3000, local: 41000, created: '', connections: 0 }], available: true }),
  };

  it('lazily probes ?probe=1 when opened, lists http(s) ports first, collapses others, and opens the forwards panel from its footer', async () => {
    const calls = fakeBrowserApi(route);
    h = await mountPane({ url: 'http://localhost:3000/', m: 'a', port: 3000 });
    await flush();
    // Not probed until the Ports popover is opened; its button says it
    // opens one, and whether it is open.
    expect(calls.some((c) => c.url.includes('/listening'))).toBe(false);
    expect(portsButton()!.getAttribute('aria-haspopup')).toBe('dialog');
    expect(portsButton()!.getAttribute('aria-expanded')).toBe('false');

    await click(portsButton());
    await flush();
    expect(portsButton()!.getAttribute('aria-expanded')).toBe('true');
    expect(calls.some((c) => c.method === 'GET' && c.url === '/api/m/a/p/browser/listening?probe=1')).toBe(true);

    expect(popover()!.hasAttribute('data-float')).toBe(true);
    // HTTP/HTTPS ports are shown immediately; other/unknown ports are
    // collapsed; each says what pressing it does (none is forwarded yet).
    const visibleButtons = [...popover()!.querySelectorAll<HTMLButtonElement>('button.browser-port')];
    expect(visibleButtons.map((b) => [...b.children].map((c) => c.textContent))).toEqual([
      ['5174', 'node', 'HTTP', t('browser.askForward')],
      ['8443', 'caddy', 'HTTPS', t('browser.askForward')],
    ]);
    // Expanding "Other ports (2)" reveals the remaining ports.
    const toggle = popover()!.querySelector<HTMLButtonElement>('[data-testid="browser-ports-other-toggle"]')!;
    expect(toggle.textContent).toBe(t('browser.portsOther', { n: 2 }));
    await click(toggle);
    const allButtons = [...popover()!.querySelectorAll<HTMLButtonElement>('button.browser-port')];
    expect(allButtons.map((b) => b.querySelector('.browser-port-n')?.textContent)).toEqual(['5174', '8443', '5432', '8080']);

    // Its last item shows the Port Forwards panel, wherever it is placed.
    const manage = popover()!.querySelector<HTMLButtonElement>('[data-testid="browser-manage-forwards"]')!;
    expect(manage.textContent).toBe(t('browser.openForwards'));
    await click(manage);
    expect(useStore.getState().panel).toBe('browser.forwards');
    expect(popover()).toBeNull();

    await click(portsButton());
    await flush();
    expect(forwardRequested('a', 5174)).toBe(false);
    await click(popover()!.querySelector('button.browser-port'));
    await flush();
    expect(h.view()).toMatchObject({ url: 'http://localhost:5174/', m: 'a', port: 5174 });
    expect(forwardRequested('a', 5174)).toBe(true);
    expect(calls.filter((c) => c.method === 'POST').at(-1)?.body).toEqual({ port: 5174 });
    expect(desktop!.browserNavigates.at(-1)).toEqual({ viewId: 'a|p1', url: 'http://localhost:5174/' });
  });

  it('shows empty and error notes when listening ports cannot be read', async () => {
    const open = async () => {
      await click(portsButton());
      await flush();
      return [...popover()!.querySelectorAll('.browser-ports-note')].map((n) => n.textContent);
    };
    fakeBrowserApi({ listening: () => json({ ports: [] }), forwards: () => json({ forwards: [], available: true }) });
    h = await mountPane({ url: 'http://localhost:3000/', m: 'a', port: 3000 });
    await flush();
    expect(await open()).toEqual([t('browser.portsNone')]);
    h.unmount();
    fakeBrowserApi({
      listening: () => json({ error: 'offline', message: 'x' }, 409),
      forwards: () => json({ forwards: [], available: false }),
    });
    h = await mountPane({ url: 'http://localhost:3000/', m: 'a', port: 3000 });
    await flush();
    expect(await open()).toEqual([t('browser.portsFailed')]);
  });

  it('keeps a stopped view closed until Re-forward opens a new local port', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    try {
      let stopped = false;
      let nextLocal = 3000;
      const calls = fakeBrowserApi({
        forwards: () =>
          json({ forwards: stopped ? [] : [{ m: 'a', port: 3000, local: nextLocal, created: '', connections: 0 }], available: true }),
        forward: () => json({ m: 'a', port: 3000, local: nextLocal, created: '', connections: 0 }),
      });
      h = await mountPane({ url: 'http://localhost:3000/', m: 'a', port: 3000 }, { asked: true });
      await flush();
      expect(desktop!.browserCreates).toEqual([{ viewId: 'a|p1', url: 'http://localhost:3000/', adopt: true, isApp: false }]);
      expect(desktop!.liveBrowserViews.has('a|p1')).toBe(true);
      expect(Object.keys(useFrames.getState().pages)).toEqual(['a|p1']);
      const posts = calls.filter((c) => c.method === 'POST').length;

      stopped = true;
      await act(async () => {
        browserMessage('', { t: 'forwards', rev: 2, stopped: [{ m: 'a', port: 3000 }] });
      });
      await flush();
      expect(forwardRequested('a', 3000)).toBe(false);
      expect(useFrames.getState().pages).toEqual({});
      // clearPage destroyed the native view so stateful reparent will not adopt a stale view.
      expect(desktop!.browserDestroys).toContain('a|p1');
      expect(desktop!.liveBrowserViews.has('a|p1')).toBe(false);
      expect(h.host.querySelector('[data-testid="browser-reforward"]')?.textContent).toBe(t('browser.reforward'));

      // Keepalive must NOT rebuild a stopped forward.
      await act(async () => void (await vi.advanceTimersByTimeAsync(15 * 60_000)));
      await flush();
      expect(calls.filter((c) => c.method === 'POST').length).toBe(posts);

      // Clicking Re-forward allocates a new local port (41000) and calls browser.create with it.
      stopped = false;
      nextLocal = 41000;
      await click(h.host.querySelector('[data-testid="browser-reforward"]'));
      await flush();
      expect(forwardRequested('a', 3000)).toBe(true);
      expect(calls.filter((c) => c.method === 'POST').length).toBe(posts + 1);
      expect(desktop!.browserCreates.at(-1)).toEqual({ viewId: 'a|p1', url: 'http://localhost:41000/', adopt: true, isApp: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the forward in use while the pane is mounted', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    try {
      const calls = fakeBrowserApi();
      h = await mountPane({ url: 'http://localhost:3000/', m: 'a', port: 3000 }, { asked: true });
      await act(async () => void (await Promise.resolve()));
      const before = calls.filter((c) => c.method === 'POST').length;
      await act(async () => void (await vi.advanceTimersByTimeAsync(5 * 60_000 + 1)));
      expect(calls.filter((c) => c.method === 'POST').length).toBe(before + 1);
      expect(calls.filter((c) => c.method === 'GET')).toEqual([]);
      expect(Object.keys(useFrames.getState().pages)).toEqual(['a|p1']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps refreshing automatic forwards while hidden and recovers on wake or reconnect by forwardIntent', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const origHidden = Object.getOwnPropertyDescriptor(document, 'hidden');
    const origVis = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    let hidden = false;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });
    const setHidden = async (next: boolean) => {
      hidden = next;
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await flush();
    };
    try {
      // 1. Explicitly requested forward: stays refreshed while hidden; on wake or reconnect
      // after idle reap, attachForward re-establishes and updates the local port.
      let nextLocal = 3000;
      let calls = fakeBrowserApi({
        forward: () => json({ m: 'a', port: 3000, local: nextLocal, created: '', connections: 0 }),
      });
      h = await mountPane({ url: 'http://localhost:3000/app', m: 'a', port: 3000 }, { asked: true });
      await flush();
      expect(loadedSrc()).toBe('http://localhost:3000/app');
      const posts = () => calls.filter((c) => c.method === 'POST').length;
      expect(posts()).toBe(1);

      await setHidden(true);
      await act(async () => void (await vi.advanceTimersByTimeAsync(KEEPALIVE_MS + 1)));
      await flush();
      expect(posts()).toBe(2);
      expect(loadedSrc()).toBe('http://localhost:3000/app');

      // Wake after sleep reap: re-establishes on a fresh local port without unloading.
      nextLocal = 41001;
      await setHidden(false);
      expect(posts()).toBe(3);
      expect(loadedSrc()).toBe('http://localhost:41001/app');

      // Reconnect after reap: re-establishes on a fresh local port as well.
      nextLocal = 41002;
      await act(async () => emitReconnect());
      await flush();
      expect(posts()).toBe(4);
      expect(loadedSrc()).toBe('http://localhost:41002/app');
      h.unmount();
      h = undefined;

      // 2. Restored layout tab (not explicitly requested): wake after reap unloads to Ask without POST.
      let exists = true;
      calls = fakeBrowserApi({
        forwards: () => json({ forwards: exists ? [forwardOf(3000)] : [], available: true }),
      });
      h = await mountPane({ url: 'http://localhost:3000/', m: 'a', port: 3000 });
      await flush();
      expect(loadedSrc()).toBe('http://localhost:3000/');
      expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);

      await setHidden(true);
      exists = false;
      await setHidden(false);
      expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
      expect(loadedSrc()).toBeUndefined();
      expect(h.host.querySelector('[data-testid="browser-ask"]')).not.toBeNull();
      h.unmount();
      h = undefined;

      // 3. Restored layout tab (not requested): reconnect after reap unloads to Ask without POST.
      exists = true;
      calls = fakeBrowserApi({
        forwards: () => json({ forwards: exists ? [forwardOf(3000)] : [], available: true }),
      });
      h = await mountPane({ url: 'http://localhost:3000/', m: 'a', port: 3000 });
      await flush();
      expect(loadedSrc()).toBe('http://localhost:3000/');
      expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);

      exists = false;
      await act(async () => emitReconnect());
      await flush();
      expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
      expect(loadedSrc()).toBeUndefined();
      expect(h.host.querySelector('[data-testid="browser-ask"]')).not.toBeNull();
    } finally {
      if (origHidden) Object.defineProperty(document, 'hidden', origHidden);
      else delete (document as { hidden?: unknown }).hidden;
      if (origVis) Object.defineProperty(document, 'visibilityState', origVis);
      else delete (document as { visibilityState?: unknown }).visibilityState;
      vi.useRealTimers();
    }
  });

  it('distinguishes network failures from cancelled port probes and aborts on close', async () => {
    const aborted = new DOMException('aborted', 'AbortError');
    let captured: AbortSignal | undefined;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (!String(url).includes('/listening')) return json({ forwards: [], available: true });
      const signal = init?.signal;
      if (!signal) throw new TypeError('offline');
      captured = signal;
      return new Promise<Response>((_, reject) => signal.addEventListener('abort', () => reject(aborted), { once: true }));
    });
    const failure = await browserApi.listening('a').catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(ApiError);
    expect(failure).toBeInstanceOf(BrowserError);
    expect(failure).toMatchObject({ name: 'BrowserError', code: ClientCode.Network });

    const ac = new AbortController();
    const pending = browserApi.listening('a', ac.signal, true);
    ac.abort();
    await expect(pending).rejects.toBe(aborted);

    h = await mountPane({ url: '' });
    // Opening the Ports popover starts the lazy probe.
    await click(portsButton());
    expect(captured).toBeDefined();
    expect(captured?.aborted).toBe(false);
    h.unmount();
    h = undefined;
    expect(captured?.aborted).toBe(true);
  });
});

describe('two rows: the pane header with the page’s actions, and the address row', () => {
  it('puts Ports and Open Outside in the header before the pane’s own, and where the page is, the address and the profile in the address row', async () => {
    fakeBrowserApi();
    h = await mountPane({ url: 'http://localhost:3000/', m: 'a', port: 3000 }, { asked: true });
    await flush();
    const header = h.host.querySelector('.pane-header')!;
    const actions = [...header.querySelectorAll<HTMLElement>('.pane-actions [data-action]')].map((b) => b.dataset.action);
    expect(actions.slice(0, 2)).toEqual(['browser.ports', 'action.openOutside']);
    expect(actions.indexOf('pane.splitRight')).toBeGreaterThan(1);
    // The address row: navigation, the origin, the address, the profile.
    const bar = h.host.querySelector('.browser-bar')!;
    expect([...bar.querySelectorAll('[data-nav]')].map((b) => b.getAttribute('data-nav'))).toEqual(['back', 'forward', 'reload']);
    expect(bar.querySelector('.browser-origin')).not.toBeNull();
    expect(bar.querySelector('.browser-address')).not.toBeNull();
    expect(bar.querySelector('.browser-profile')).not.toBeNull();
    // No other row of controls: the pane holds its address row, then its slot.
    const rows = [...h.host.querySelector('.browser-pane')!.children].map((c) => c.className);
    expect(rows).toEqual(['browser-bar', 'browser-slot-wrap']);
  });

  it('folds Open Outside first and Ports after Maximize as the header narrows', () => {
    const items: ActionBarItem[] = [
      { id: 'browser.ports', label: 'Ports', priority: BROWSER_PRIORITY.ports },
      { id: 'action.openOutside', label: 'Outside', priority: BROWSER_PRIORITY.outside },
      { id: 'pane.splitRight', label: 'Split Right', priority: 20 },
      { id: 'pane.splitDown', label: 'Split Down', priority: 20 },
      { id: 'pane.zoom', label: 'Maximize', priority: 30 },
    ];
    const widths = (avail: number) => ({ avail, full: new Map(items.map((i) => [i.id, 24])), least: new Map(), icon: 24, end: 24, gap: 0 });
    // Each step leaves room for one icon fewer (the "⋯" and Close stay).
    const order = [168, 144, 120, 96, 72, 48].map((avail) => [...fitActions(items, widths(avail), true).folded]);
    expect(order.map((f) => f.at(-1) ?? '')).toEqual([
      '',
      'action.openOutside',
      'pane.splitDown',
      'pane.splitRight',
      'pane.zoom',
      'browser.ports',
    ]);
  });

  it('says where the page is as machine : port, a dropdown of the machine’s ports read as the keyboard or the pointer comes, choosing one opening it', async () => {
    const calls = fakeBrowserApi({
      listening: () =>
        json({
          ports: [
            { port: 5174, process: 'vite' },
            { port: 3000, process: 'node' },
          ],
        }),
      forwards: () => json({ forwards: [{ m: 'a', port: 3000, local: 3000, created: '', connections: 0 }], available: true }),
    });
    h = await mountPane({ url: 'http://localhost:3000/', m: 'a', port: 3000 }, { asked: true });
    await flush();
    const button = h.host.querySelector<HTMLButtonElement>('.browser-bar .browser-origin')!;
    expect(button.getAttribute('aria-label')).toBe(t('browser.originLabel', { machine: 'Box', port: 3000 }));
    expect(calls.some((c) => c.url.includes('/listening'))).toBe(false);
    // The keyboard (or the pointer) coming to it reads the machine's ports.
    await act(async () => button.focus());
    await flush();
    expect(calls.filter((c) => c.url === '/api/m/a/p/browser/listening').length).toBe(1);
    await click(button);
    const rows = [...document.querySelectorAll<HTMLElement>('.picker [role="option"]')];
    expect(rows.map((r) => r.dataset.value)).toEqual(['3000', '5174']);
    expect(rows[1].textContent).toContain('vite');
    await click(rows[1]);
    await flush();
    expect(h.view()).toMatchObject({ url: 'http://localhost:5174/', m: 'a', port: 5174 });
    expect(forwardRequested('a', 5174)).toBe(true);
    h.unmount();
    // A page of another site has no origin of a machine's port.
    fakeBrowserApi();
    h = await mountPane({ url: 'https://example.com/' });
    await flush();
    expect(h.host.querySelector('.browser-origin')).toBeNull();
  });

  it('says in the Ports popover what pressing each port does: shown here, open, forward and open', async () => {
    fakeBrowserApi({
      listening: () =>
        json({
          ports: [
            { port: 3000, process: 'node', protocol: 'http' },
            { port: 5174, process: 'vite', protocol: 'http' },
            { port: 8888, process: 'jupyter', protocol: 'http' },
          ],
        }),
      forwards: () =>
        json({
          forwards: [
            { m: 'a', port: 3000, local: 3000, created: '', connections: 0 },
            { m: 'a', port: 5174, local: 5174, created: '', connections: 0 },
          ],
          available: true,
        }),
    });
    h = await mountPane({ url: 'http://localhost:3000/', m: 'a', port: 3000 });
    await flush();
    await click(portsButton());
    await flush();
    const rows = [...popover()!.querySelectorAll<HTMLElement>('button.browser-port')];
    expect(rows.map((r) => [r.dataset.port, r.dataset.state, r.querySelector('.browser-port-action')?.textContent])).toEqual([
      ['3000', 'current', t('browser.portsCurrent')],
      ['5174', 'open', t('browser.portsOpenAction')],
      ['8888', 'forward', t('browser.askForward')],
    ]);
  });

  describe('with Agent Collaboration', () => {
    withService(CollabLinkService, () => ({
      ChatIndicator: () => null,
      BrowserAgentNotice: ({ viewId }: { viewId: string }) => createElement('div', { 'data-agent-notice': viewId }),
    }));

    it('says under the address what the agents do with the page, by its view id', async () => {
      fakeBrowserApi();
      h = await mountPane({ url: 'https://example.com/' });
      await flush();
      const notice = h.host.querySelector<HTMLElement>('[data-agent-notice]')!;
      expect(notice.dataset.agentNotice).toBe('a|p1');
      expect(notice.previousElementSibling?.className).toBe('browser-bar');
    });
  });

  it('covers a page it cannot show with what keeps it and the next step', async () => {
    fakeBrowserApi();
    h = await mountPane({ url: 'http://localhost:3000/', m: 'a', port: 3000 });
    await flush();
    const ask = h.host.querySelector('[data-testid="browser-ask"]')!;
    expect(ask.querySelector('.ui-empty-title')?.textContent).toBe(t('browser.askTitle', { machine: 'Box', port: 3000 }));
    expect(ask.querySelector('button.primary')?.textContent).toBe(t('browser.askForward'));
  });
});
