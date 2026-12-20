// @vitest-environment jsdom
// @vitest-environment-options {"url": "https://veldr.localhost/"}
//
// Web Apps' icons and user agents in the UI (docs/features/45-web-apps.md):
// - an app's icon is its detected one (from the desktop shell), its curated
//   lucide symbol or its image, else Globe, in the sidebar, the pane header
//   (iconFor) and the new-tab menu;
// - a picked image is a raster `data:` URL of at most 32 KiB, typed by its bytes;
// - the settings keep one user agent per profile and none for the Default one.

import { describe, expect, it } from 'vitest';
import { act, createElement } from 'react';

import { Globe, Mail } from 'lucide-react';
import { WEB_APP_ICON_NAMES } from '../../shared/contract';
import { CONTRACT_LIMITS, isWebAppIcon } from '../../../../renderer/src/host';
import { definePlugins } from '../../../../renderer/src/plugin-host/registry';
import { webappsPlugin } from '..';
import { browserPlugin } from '../../../browser/ui';
import {
  appIconComponent,
  appIconSource,
  followAppIcons,
  iconFromFile,
  MAX_WEB_APP_ICON_BYTES,
  sniffIconType,
  useAppIcons,
  WEB_APP_LUCIDE_ICONS,
} from '../appIcons';
import {
  deleteProfileWithFlow,
  normalizeWebApp,
  profileUserAgent,
  resetWebApps,
  useWebApps,
  WEB_APP_USER_AGENTS,
  validateWebAppName,
  withAppSaved,
  type WebApp,
} from '../webApps';
import { WebAppsSidebar } from '../WebAppsSidebar';
import { WebAppsSettings } from '../WebAppsSettings';
import { useDialog } from '@workspace/ui/dialogState';
import { webAppFixture, fakeBrowserApi, flush } from '../../../browser/ui/__tests__/browserHarness';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const pngUrl = (bytes: Uint8Array = PNG) => `data:image/png;base64,${btoa(String.fromCharCode(...bytes))}`;
const WORK = { id: 'work', name: 'Work', color: '#3b82f6' };

const fixture = webAppFixture();
describe('Web App icon definitions', () => {
  it('the curated symbols and user agents are the hub’s', () => {
    expect(Object.keys(WEB_APP_LUCIDE_ICONS)).toEqual([...WEB_APP_ICON_NAMES]);
    expect([...WEB_APP_USER_AGENTS]).toEqual(['standard', 'embedded']);
  });

  it('rejects format characters before submission and counts Unicode code points', () => {
    expect(validateWebAppName('a\u200bb')).toBeUndefined();
    expect(validateWebAppName('a\u202eb')).toBeUndefined();
    const name = '🌐'.repeat(64);
    expect(validateWebAppName(' ' + name + ' ')).toBe(name);
    expect(validateWebAppName(name + 'a')).toBeUndefined();
  });

  it('draws an image, then a symbol, then the detected icon, else Globe; never an SVG or an oversized image', () => {
    const app: WebApp = { id: 'a', name: 'A', url: 'https://a.example.com/' };
    expect(appIconSource(app, {})).toEqual({ Icon: Globe });
    expect(appIconSource(app, { a: pngUrl() })).toEqual({ src: pngUrl() });
    expect(appIconSource({ ...app, icon: { kind: 'lucide', name: 'mail' } }, { a: pngUrl() })).toEqual({ Icon: Mail });
    expect(appIconSource({ ...app, icon: { kind: 'lucide', name: 'nope' } }, {})).toEqual({ Icon: Globe });
    expect(appIconSource({ ...app, icon: { kind: 'image', data: pngUrl() } }, {})).toEqual({ src: pngUrl() });
    const svg = `data:image/svg+xml;base64,${btoa('<svg/>')}`;
    expect(appIconSource({ ...app, icon: { kind: 'image', data: svg } }, { a: svg })).toEqual({ Icon: Globe });
    const huge = `data:image/png;base64,${'A'.repeat(CONTRACT_LIMITS.maxWebAppIconLen)}`;
    expect(isWebAppIcon(huge)).toBe(false);
    expect(appIconSource(app, { a: huge })).toEqual({ Icon: Globe });
    // The same component for the same image (the app compares them).
    expect(appIconComponent({ ...app, icon: { kind: 'image', data: pngUrl() } })).toBe(
      appIconComponent({ ...app, id: 'b', icon: { kind: 'image', data: pngUrl() } }),
    );
  });

  it('a picked file becomes an icon only as a raster image of at most 32 KiB, typed by its bytes', async () => {
    expect(await iconFromFile(new Blob([PNG], { type: 'image/svg+xml' }))).toEqual({ data: pngUrl() });
    expect(await iconFromFile(new Blob(['<svg xmlns="http://www.w3.org/2000/svg"/>'], { type: 'image/png' }))).toEqual({
      error: 'badType',
    });
    expect(await iconFromFile(new Blob([new TextEncoder().encode('GIF89a......')]))).toEqual({ error: 'badType' });
    const big = new Uint8Array(MAX_WEB_APP_ICON_BYTES + 1);
    big.set(PNG);
    expect(await iconFromFile(new Blob([big]))).toEqual({ error: 'tooLarge' });
    const exact = new Uint8Array(MAX_WEB_APP_ICON_BYTES);
    exact.set(PNG);
    const res = await iconFromFile(new Blob([exact]));
    expect('data' in res && isWebAppIcon(res.data)).toBe(true);
    expect(sniffIconType(new Uint8Array([0, 0, 1, 0, 1, 0]))).toBe('image/x-icon');
    expect(sniffIconType(new TextEncoder().encode('RIFF\0\0\0\0WEBPVP8 '))).toBe('image/webp');
    expect(sniffIconType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
  });
});

describe('Web App icons in the UI', () => {
  it('keeps newer removals and detaches the previous desktop listener and snapshot', async () => {
    fixture.desktop.appIcons.set('docs', pngUrl());
    followAppIcons();
    fixture.desktop.emitAppIcon({ app: 'docs', icon: '' });
    await Promise.resolve();
    expect(useAppIcons.getState().icons).toEqual({});
    resetWebApps();
    fixture.desktop.appIcons.set('old', pngUrl());
    followAppIcons();
    resetWebApps();
    fixture.desktop.emitAppIcon({ app: 'retired', icon: pngUrl() });
    await Promise.resolve();
    expect(useAppIcons.getState().icons).toEqual({});
  });

  it('the sidebar shows each app’s icon (detected ones as the shell reports them), Globe when there is none', async () => {
    fixture.desktop.appIcons.set('chat', pngUrl());
    useWebApps.setState({
      digest: 'test-digest',
      apps: [
        { id: 'chat', name: 'Chat', url: 'https://chat.example.com/' },
        { id: 'mail', name: 'Mail', url: 'https://mail.example.com/', icon: { kind: 'lucide', name: 'mail' } },
        { id: 'docs', name: 'Docs', url: 'https://docs.example.com/', profile: 'work' },
      ],
      profiles: [WORK],
      loaded: true,
      rev: 1,
      deletedProfiles: {},
    });
    followAppIcons();
    const el = await fixture.render(createElement(WebAppsSidebar));
    await flush();
    expect(el.querySelector<HTMLImageElement>('[data-testid="webapp-launch-chat"] img')?.getAttribute('src')).toBe(pngUrl());
    expect(el.querySelector('[data-testid="webapp-launch-mail"] svg.lucide-mail')).not.toBeNull();
    expect(el.querySelector('[data-testid="webapp-launch-docs"] svg.lucide-globe')).not.toBeNull();
    // The profile's color stays on the app's icon.
    expect(el.querySelector('[data-testid="webapp-launch-docs"] .webapps-item-profile')).not.toBeNull();

    // A newly detected icon replaces Globe; an unsafe one is ignored.
    await act(async () => fixture.desktop.emitAppIcon({ app: 'docs', icon: pngUrl(new Uint8Array([...PNG, 1])) }));
    expect(el.querySelector<HTMLImageElement>('[data-testid="webapp-launch-docs"] img')?.getAttribute('src')).toBe(
      pngUrl(new Uint8Array([...PNG, 1])),
    );
    await act(async () => fixture.desktop.emitAppIcon({ app: 'docs', icon: `data:image/svg+xml;base64,${btoa('<svg/>')}` }));
    expect(useAppIcons.getState().icons.docs).toBe(pngUrl(new Uint8Array([...PNG, 1])));
    // An icon cleared ('') falls back to Globe.
    await act(async () => fixture.desktop.emitAppIcon({ app: 'docs', icon: '' }));
    expect(el.querySelector('[data-testid="webapp-launch-docs"] svg.lucide-globe')).not.toBeNull();
  });

  it('a Web App tab’s pane header and the new-tab menu use the app’s icon', () => {
    useWebApps.setState({
      digest: 'test-digest',
      apps: [
        { id: 'mail', name: 'Mail', url: 'https://mail.example.com/', icon: { kind: 'lucide', name: 'mail' } },
        // Kept out of the new-tab menu by the user.
        { id: 'wiki', name: 'Wiki', url: 'https://wiki.example.com/', newTabMenu: false },
      ],
      profiles: [],
      loaded: true,
      rev: 1,
      deletedProfiles: {},
    });
    definePlugins([webappsPlugin, browserPlugin]);
    const view = browserPlugin.paneViews!.page!;
    expect(view.iconFor!('a', { id: 'p1', plugin: 'browser', kind: 'page', app: 'mail' })).toBe(Mail);
    expect(view.iconFor!('a', { id: 'p2', plugin: 'browser', kind: 'page', url: 'https://x.example.com/' })).toBeUndefined();
    expect(view.iconFor!('a', { id: 'p3', plugin: 'browser', kind: 'page', app: 'unknown' })).toBe(Globe);
    const items = webappsPlugin.newTabItems!('a');
    expect(items.map((i) => [i.id, i.label, i.icon])).toEqual([['webapps.mail', 'Mail', Mail]]);
  });
});

describe('one user agent per profile', () => {
  const chat: WebApp = { id: 'chat', name: 'Chat', url: 'https://chat.example.com/', profile: 'work', userAgent: 'embedded' };
  const mail: WebApp = { id: 'mail', name: 'Mail', url: 'https://mail.example.com/', profile: 'work', userAgent: 'embedded' };
  const docs: WebApp = { id: 'docs', name: 'Docs', url: 'https://docs.example.com/' };

  it('saving an app gives the other apps of its profile its user agent; the Default profile has none', () => {
    const next = withAppSaved([chat, mail, docs], { ...chat, userAgent: undefined });
    expect(next.map((a) => a.userAgent)).toEqual([undefined, undefined, undefined]);
    expect(withAppSaved([chat, mail, docs], { ...docs, userAgent: 'embedded' }).at(-1)).toEqual(docs);
    expect(normalizeWebApp({ ...docs, userAgent: 'embedded', icon: { kind: 'lucide', name: 'mail' } })).toEqual({
      ...docs,
      icon: { kind: 'lucide', name: 'mail' },
    });
    expect(profileUserAgent('work', [chat, mail], 'chat')).toBe('embedded');
    expect(profileUserAgent(undefined, [chat])).toBe('standard');
  });

  it('the settings: the user agent is fixed for the Default profile and saved for every app of a profile', async () => {
    const calls = fakeBrowserApi();
    useWebApps.setState({ digest: 'test-digest', apps: [chat, mail, docs], profiles: [WORK], loaded: true, rev: 1, deletedProfiles: {} });
    const el = await fixture.render(createElement(WebAppsSettings, { visit: 1, section: () => null }));
    await flush();

    // Docs (Default profile), chosen in the list: the user agent is Standard and cannot change.
    await act(async () => el.querySelector<HTMLButtonElement>('[data-testid="webapps-select-app-docs"]')!.click());
    const ua = (value: string) => el.querySelector<HTMLButtonElement>(`[data-testid="webapps-user-agent"] [data-value="${value}"]`)!;
    expect(ua('standard').disabled).toBe(true);
    expect(ua('standard').getAttribute('aria-checked')).toBe('true');

    // Giving it the Work profile takes Work's user agent, saved at once for it.
    await act(async () => el.querySelector<HTMLButtonElement>('[data-testid="webapps-app-profile"] .picker-button')!.click());
    const work = Array.from(document.querySelectorAll<HTMLElement>('.picker [role=option]')).find((r) => r.textContent?.includes('Work'))!;
    await act(async () => work.click());
    await flush();
    expect(ua('embedded').disabled).toBe(false);
    expect(ua('embedded').getAttribute('aria-checked')).toBe('true');

    // Standard for it is Standard for every app of Work.
    await act(async () => ua('standard').click());
    await flush();
    // Pick a symbol as its icon.
    await act(async () => el.querySelector<HTMLButtonElement>('[data-testid="webapps-icon-field"] [data-value="lucide"]')!.click());
    await flush();
    await act(async () => el.querySelector<HTMLButtonElement>('[data-testid="webapps-icon-rocket"]')!.click());
    await flush();
    const put = calls.filter((c) => c.method === 'PUT' && c.url.endsWith('/api/ui/web-apps')).at(-1);
    expect((put?.body as { apps: WebApp[] }).apps).toEqual([
      { id: 'chat', name: 'Chat', url: 'https://chat.example.com/', profile: 'work' },
      { id: 'mail', name: 'Mail', url: 'https://mail.example.com/', profile: 'work' },
      { id: 'docs', name: 'Docs', url: 'https://docs.example.com/', profile: 'work', icon: { kind: 'lucide', name: 'rocket' } },
    ]);
  });

  it('deleting a profile moves its apps to Default without a user agent, keeping their icons', async () => {
    const calls = fakeBrowserApi();
    useWebApps.setState({
      digest: 'test-digest',
      apps: [{ ...chat, icon: { kind: 'image', data: pngUrl() } }, docs],
      profiles: [WORK],
      loaded: true,
      rev: 1,
      deletedProfiles: {},
    });
    const done = deleteProfileWithFlow('work');
    await flush();
    const dlg = useDialog.getState().current;
    expect(dlg?.kind).toBe('confirm');
    if (dlg?.kind === 'confirm') await act(async () => dlg.resolve(true));
    expect(await done).toBe(true);
    const put = calls.find((c) => c.method === 'PUT');
    expect((put?.body as { apps: WebApp[] }).apps[0]).toEqual({
      id: 'chat',
      name: 'Chat',
      url: 'https://chat.example.com/',
      icon: { kind: 'image', data: pngUrl() },
    });
  });
});
