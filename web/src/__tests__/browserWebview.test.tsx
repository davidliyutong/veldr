// @vitest-environment jsdom
// @vitest-environment-options {"url": "https://veldr.localhost/"}
//
// The desktop app's native browser view (WebContentsView via host().browser)
// when its page does not load: a name that did not resolve says so and offers
// the system's browser, whose network may reach it; other failures say what
// happened; and no <webview> element is ever mounted.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_SLUG } from '../brand';
import { act } from 'react';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {} } }));

import { t } from '../i18n';
import { click, createFakeDesktopHost, fakeBrowserApi, flush, mountPane, type FakeDesktopHost, type Harness } from './browserHarness';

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

const failed = () => h!.host.querySelector<HTMLElement>('.browser-failed');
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
    expect(desktop!.browserCreates).toEqual([{ viewId: 'a|p1', url: 'https://intranet.example/docs', isApp: false }]);
    expect(failed()).toBeNull();
    await emitNav('https://intranet.example/docs', {
      code: -105,
      text: 'ERR_NAME_NOT_RESOLVED',
      url: 'https://intranet.example/docs',
    });
    expect(failed()?.querySelector('span')?.textContent).toBe(t('browser.notResolved', { host: 'intranet.example' }));
    const button = failed()!.querySelector('button')!;
    expect(button.textContent).toBe(t('browser.openSystem'));
    expect(button.title).toBe('https://intranet.example/docs');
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
    expect(failed()?.textContent).toContain(t('browser.notResolved', { host: 'a.example' }));
    await emitNav('https://b.example/', { code: -803, text: 'ERR_DNS_TIMED_OUT', url: 'https://b.example/' });
    expect(failed()?.textContent).toContain(t('browser.notResolved', { host: 'b.example' }));
  });

  it('says what happened otherwise, and offers the system browser only for a name of another computer', async () => {
    fakeBrowserApi();
    h = await mountPane({ url: 'https://a.example/' });
    await flush();
    await emitNav('https://a.example/', { code: -102, text: 'ERR_CONNECTION_REFUSED', url: 'https://a.example/' });
    expect(failed()?.querySelector('span')?.textContent).toBe(t('browser.loadFailed', { error: 'ERR_CONNECTION_REFUSED' }));
    expect(failed()?.querySelector('button')).toBeNull();
    await emitNav('http://app.localhost:3000/', { code: -105, text: 'ERR_NAME_NOT_RESOLVED', url: 'http://app.localhost:3000/' });
    expect(failed()?.textContent).toBe(t('browser.notResolved', { host: 'app.localhost' }));
    expect(failed()?.querySelector('button')).toBeNull();
    h.unmount();
    h = await mountPane({ url: 'http://localhost:3000/', m: 'a', port: 3000 }, { asked: true });
    await flush();
    expect(desktop!.browserCreates.at(-1)).toEqual({ viewId: 'a|p1', url: 'http://localhost:3000/', isApp: false });
    await emitNav('http://localhost:3000/', { code: -324, text: 'ERR_EMPTY_RESPONSE', url: 'http://localhost:3000/' });
    expect(failed()?.textContent).toBe(t('browser.loadFailed', { error: 'ERR_EMPTY_RESPONSE' }));
    expect(failed()?.querySelector('button')).toBeNull();
  });

  it('offers nothing outside for the hub’s own address', async () => {
    fakeBrowserApi();
    h = await mountPane({ url: 'https://a.example/' });
    await flush();
    await emitNav('https://a.example/', { code: -105, text: 'ERR_NAME_NOT_RESOLVED', url: `https://${APP_SLUG}.localhost/api/x` });
    expect(failed()?.textContent).toBe(t('browser.loadFailed', { error: 'ERR_NAME_NOT_RESOLVED' }));
    expect(failed()?.querySelector('button')).toBeNull();
  });
});
