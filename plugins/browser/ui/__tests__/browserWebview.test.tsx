// @vitest-environment jsdom
// @vitest-environment-options {"url": "https://veldr.localhost/"}
//
// The desktop app's native browser view (WebContentsView via host().browser)
// when its page does not load: a name that did not resolve says so and offers
// the system's browser, whose network may reach it; other failures say what
// happened (a notice under the address); a machine's port nothing listens on
// says so in place of the page and opens it once a program listens; and no
// <webview> element is ever mounted.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_SLUG } from '@workspace/client-core/brand';
import { act } from 'react';

import { t } from '@host/i18n';
import { LISTEN_POLL_MS } from '../BrowserPane';
import { click, createFakeDesktopHost, fakeBrowserApi, flush, json, mountPane, type FakeDesktopHost, type Harness } from './browserHarness';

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

const failed = () => h!.host.querySelector<HTMLElement>('[data-notice="load-failed"]');
const failedText = () => failed()?.querySelector('.ui-notice-text')?.textContent;
const systemButton = () => failed()?.querySelector<HTMLButtonElement>('[data-action="open-system"]') ?? null;
const emitNav = (url: string, error?: { code?: number; text: string; url?: string }) =>
  act(async () => {
    desktop!.emitNavState({
      viewId: 'a|p1',
      url,
      title: '',
      favicon: '',
      loading: false,
      canGoBack: false,
      canGoForward: false,
      ...(error ? { error } : {}),
    });
  });

describe('a native desktop browser view whose page does not load', () => {
  it('says that the name did not resolve, opens the address in the system browser, and mounts no <webview>', async () => {
    fakeBrowserApi();
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    h = await mountPane({ url: 'https://intranet.example/docs' });
    await flush();
    expect(document.querySelector('webview')).toBeNull();
    expect(document.querySelector('iframe')).toBeNull();
    expect(desktop!.browserCreates).toEqual([{ viewId: 'a|p1', url: 'https://intranet.example/docs', adopt: true, isApp: false }]);
    expect(failed()).toBeNull();
    await emitNav('https://intranet.example/docs', {
      code: -105,
      text: 'ERR_NAME_NOT_RESOLVED',
      url: 'https://intranet.example/docs',
    });
    expect(failedText()).toBe(t('browser.notResolved', { host: 'intranet.example' }));
    const button = systemButton()!;
    expect(button.textContent).toBe(t('browser.openSystem'));
    await click(button);
    expect(open).toHaveBeenCalledWith('https://intranet.example/docs', '_blank', 'noopener,noreferrer');
    // A subsequent navigation without an error clears the note.
    await emitNav('https://intranet.example/docs');
    expect(failed()).toBeNull();
  });

  it('takes the resolver’s own errors for the name not resolving', async () => {
    fakeBrowserApi();
    h = await mountPane({ url: 'https://a.example/' });
    await flush();
    await emitNav('https://a.example/', { code: -137, text: 'ERR_NAME_RESOLUTION_FAILED', url: 'https://a.example/' });
    expect(failedText()).toBe(t('browser.notResolved', { host: 'a.example' }));
    await emitNav('https://b.example/', { code: -803, text: 'ERR_DNS_TIMED_OUT', url: 'https://b.example/' });
    expect(failedText()).toBe(t('browser.notResolved', { host: 'b.example' }));
  });

  it('says what happened otherwise, and offers the system browser only for a name of another computer', async () => {
    fakeBrowserApi();
    h = await mountPane({ url: 'https://a.example/' });
    await flush();
    await emitNav('https://a.example/', { code: -102, text: 'ERR_CONNECTION_REFUSED', url: 'https://a.example/' });
    expect(failedText()).toBe(t('browser.loadFailed', { error: 'ERR_CONNECTION_REFUSED' }));
    expect(systemButton()).toBeNull();
    await emitNav('http://app.localhost:3000/', { code: -105, text: 'ERR_NAME_NOT_RESOLVED', url: 'http://app.localhost:3000/' });
    expect(failedText()).toBe(t('browser.notResolved', { host: 'app.localhost' }));
    expect(systemButton()).toBeNull();
    h.unmount();
    // A machine's port a program listens on: the browser's failure, as it is.
    fakeBrowserApi({ listening: () => json({ ports: [{ port: 3000, process: 'node' }] }) });
    h = await mountPane({ url: 'http://localhost:3000/', m: 'a', port: 3000 }, { asked: true });
    await flush();
    expect(desktop!.browserCreates.at(-1)).toEqual({ viewId: 'a|p1', url: 'http://localhost:3000/', adopt: true, isApp: false });
    await emitNav('http://localhost:3000/', { code: -324, text: 'ERR_EMPTY_RESPONSE', url: 'http://localhost:3000/' });
    await flush();
    expect(failedText()).toBe(t('browser.loadFailed', { error: 'ERR_EMPTY_RESPONSE' }));
    expect(systemButton()).toBeNull();
  });

  it('says that nothing listens on a machine’s port that refused the page, and opens it once a program does', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let listening: { port: number; process?: string }[] = [];
      const calls = fakeBrowserApi({ listening: () => json({ ports: listening }) });
      h = await mountPane({ url: 'http://localhost:3000/', m: 'a', port: 3000 }, { asked: true });
      await flush();
      await emitNav('http://localhost:3000/', { code: -324, text: 'ERR_EMPTY_RESPONSE', url: 'http://localhost:3000/' });
      await flush();
      const cover = h.host.querySelector('[data-testid="browser-not-listening"]');
      expect(cover?.textContent).toContain(t('browser.notListeningTitle', { machine: 'Box', port: 3000 }));
      expect(failed()).toBeNull();
      // The page is taken off (its view destroyed), so the cover shows.
      expect(desktop!.browserDestroys).toContain('a|p1');
      const creates = desktop!.browserCreates.length;
      // Read again while it shows; once a program listens the page opens.
      await act(async () => void (await vi.advanceTimersByTimeAsync(LISTEN_POLL_MS + 1)));
      await flush();
      expect(desktop!.browserCreates.length).toBe(creates);
      listening = [{ port: 3000, process: 'vite' }];
      await act(async () => void (await vi.advanceTimersByTimeAsync(LISTEN_POLL_MS + 1)));
      await flush();
      expect(h.host.querySelector('[data-testid="browser-not-listening"]')).toBeNull();
      expect(desktop!.browserCreates.at(-1)).toEqual({ viewId: 'a|p1', url: 'http://localhost:3000/', adopt: true, isApp: false });
      expect(calls.filter((c) => c.url === '/api/m/a/p/browser/listening').length).toBeGreaterThanOrEqual(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('offers nothing outside for the hub’s own address', async () => {
    fakeBrowserApi();
    h = await mountPane({ url: 'https://a.example/' });
    await flush();
    await emitNav('https://a.example/', { code: -105, text: 'ERR_NAME_NOT_RESOLVED', url: `https://${APP_SLUG}.localhost/api/x` });
    expect(failedText()).toBe(t('browser.loadFailed', { error: 'ERR_NAME_NOT_RESOLVED' }));
    expect(systemButton()).toBeNull();
  });
});
