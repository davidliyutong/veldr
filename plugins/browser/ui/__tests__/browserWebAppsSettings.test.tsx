// @vitest-environment jsdom
// @vitest-environment-options {"url": "https://veldr.localhost/"}
//
// Settings › Browser › Web Apps & Profiles as a master–detail list: a
// loading state (not "none") until the catalog arrives, a failure with a
// retry, the search filtering apps and profiles, the chosen one's details
// edited in place (saved when a field is left, Escape putting it back,
// refused text saving nothing), and adding one choosing it.

import { dispatchInput } from '@workspace/ui/testing/input';
import { describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';

import { t } from '@host/i18n';
import { isItem, useMenu } from '@workspace/ui/contextMenu';
import { loadWebApps, useWebApps, type WebApp, type WebProfile } from '../webApps';
import { WebAppsSettings } from '../WebAppsSettings';
import { click, webAppFixture, fakeBrowserApi, flush, json } from './browserHarness';

const WORK: WebProfile = { id: 'work', name: 'Work', color: '#3b82f6' };
const CONSOLE: WebApp = { id: 'console', name: 'Console', url: 'https://console.example.com/', profile: 'work' };
const MAIL: WebApp = { id: 'mail', name: 'Mail', url: 'https://mail.example.com/' };

const fixture = webAppFixture();
const mount = () => fixture.render(createElement(WebAppsSettings, { visit: 1, section: () => null }));

const seed = (apps: WebApp[] = [CONSOLE, MAIL], profiles: WebProfile[] = [WORK]) =>
  useWebApps.setState({ digest: 'test-digest', apps, profiles, rev: 1, loaded: true, deletedProfiles: {} });

const q = <T extends Element = HTMLElement>(sel: string) => fixture.host.querySelector<T>(sel);

/** Types text into a field as a user does. */
async function type(input: HTMLInputElement, text: string) {
  await act(async () => {
    input.focus();
    dispatchInput(input, text);
  });
}

const leave = (input: HTMLInputElement) => act(async () => input.blur());
const press = (input: HTMLInputElement, key: string) =>
  act(async () => void input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })));

const rows = () => Array.from(fixture.host.querySelectorAll('[data-testid^="webapps-app-row-"]')).map((r) => r.getAttribute('data-testid'));

describe('Web Apps settings: a master–detail list', () => {
  it('shows that it is loading, not that there is none, until the catalog arrives', async () => {
    let answer!: (r: Response) => void;
    vi.stubGlobal('fetch', () => new Promise<Response>((r) => (answer = r)));
    await mount();
    expect(q('.ui-loading')?.textContent).toContain(t('browser.webApps.loading'));
    expect(fixture.host.textContent).not.toContain(t('browser.webApps.empty'));

    await act(async () => answer(json({ version: 1, apps: [CONSOLE], profiles: [WORK], rev: 1 })));
    await flush();
    expect(q('.ui-loading')).toBeNull();
    expect(rows()).toEqual(['webapps-app-row-console']);
    // Nothing chosen yet: the details say how to choose.
    expect(q('[data-testid="webapps-detail"]')?.textContent).toContain(t('browser.webApps.selectHint'));
  });

  it('says that loading failed, and loads again on retry', async () => {
    let fail = true;
    vi.stubGlobal('fetch', async () => {
      if (fail) throw new Error('offline');
      return json({ version: 1, apps: [], profiles: [], rev: 1 });
    });
    await mount();
    await flush();
    expect(q('[role="alert"]')?.textContent).toContain(t('browser.webApps.loadFailed'));

    fail = false;
    await click(q('[role="alert"] button'));
    await flush();
    // Loaded and empty: the empty state, not the failure.
    expect(q('[role="alert"]')).toBeNull();
    expect(fixture.host.textContent).toContain(t('browser.webApps.empty'));
  });

  it('retains drafts but pauses writes when a refresh fails, then permits retry', async () => {
    seed();
    let available = false;
    vi.stubGlobal('fetch', async () =>
      available ? json({ version: 1, rev: 2, profiles: [WORK], apps: [MAIL], digest: 'recovered' }) : new Response(null, { status: 503 }),
    );
    await mount();
    await click(q('[data-testid="webapps-add-profile"]'));
    const field = () => q<HTMLInputElement>('[data-testid="webapps-profile-form"] input[type=text]')!;
    const save = () => q<HTMLButtonElement>('[data-testid="webapps-profile-form"] button[type=submit]')!;
    await type(field(), 'Draft');
    await act(async () => {
      await loadWebApps({ fresh: true });
    });
    expect(q('[role=alert] button')).not.toBeNull();
    expect(rows()).toHaveLength(2);
    expect(field().value).toBe('Draft');
    expect(save().disabled).toBe(true);
    expect(useWebApps.getState().digest).toBeUndefined();
    available = true;
    await click(q('[role=alert] button'));
    await flush();
    expect(q('[role=alert]')).toBeNull();
    expect(rows()).toHaveLength(1);
    expect(field().value).toBe('Draft');
    expect(save().disabled).toBe(false);
    expect(useWebApps.getState().digest).toBe('recovered');
  });

  it('filters apps and profiles by the search, and says when nothing matches', async () => {
    fakeBrowserApi();
    seed();
    await mount();
    const search = q<HTMLInputElement>('[data-testid="webapps-search"]')!;

    await type(search, 'mail');
    expect(rows()).toEqual(['webapps-app-row-mail']);

    // A profile's name finds its apps and the profile.
    await type(search, 'work');
    expect(rows()).toEqual(['webapps-app-row-console']);
    expect(q('[data-testid="webapps-profile-row-work"]')).not.toBeNull();
    expect(q('[data-testid="webapps-profile-row-default"]')).toBeNull();

    await type(search, 'nothing-like-it');
    expect(rows()).toEqual([]);
    expect(fixture.host.textContent).toContain(t('browser.webApps.noMatch', { query: 'nothing-like-it' }));

    // Escape clears it.
    await press(search, 'Escape');
    expect(search.value).toBe('');
    expect(rows()).toEqual(['webapps-app-row-console', 'webapps-app-row-mail']);
  });

  it('shows the chosen app and saves a field edited in place when it is left', async () => {
    const calls = fakeBrowserApi();
    seed();
    await mount();
    await click(q('[data-testid="webapps-select-app-console"]'));
    expect(q('[data-testid="webapps-app-row-console"]')?.hasAttribute('data-selected')).toBe(true);
    expect(q('[data-testid="webapps-app-detail"]')?.getAttribute('data-app')).toBe('console');
    const name = q<HTMLInputElement>('[data-testid="webapps-app-name"]')!;
    expect(name.value).toBe('Console');

    // Escape puts the saved name back; nothing is saved.
    await type(name, 'Scratch');
    await press(name, 'Escape');
    await leave(name);
    expect(name.value).toBe('Console');
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(0);

    // Left with another name: saved.
    await type(name, 'Cloud console');
    await leave(name);
    await flush();
    const puts = calls.filter((c) => c.method === 'PUT');
    expect(puts).toHaveLength(1);
    expect((puts[0]!.body as { apps: WebApp[] }).apps[0]).toEqual({ ...CONSOLE, name: 'Cloud console' });
    expect(q('[data-testid="webapps-select-app-console"]')?.textContent).toBe('Cloud console');

    // An address that is not one says why, as its row's note, and saves nothing.
    const url = q<HTMLInputElement>('[data-testid="webapps-app-url"]')!;
    await type(url, 'not a url');
    await press(url, 'Enter');
    expect(url.closest('.setting')!.querySelector('[role="alert"]')?.textContent).toBe(t('browser.webApps.invalidUrl'));
    expect(url.getAttribute('aria-invalid')).toBe('true');
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(1);
  });

  it('draws the chosen app’s fields, and a form’s, as setting rows: name, control, what needs the width under it', async () => {
    fakeBrowserApi();
    seed();
    await mount();
    await click(q('[data-testid="webapps-select-app-console"]'));
    const titles = (sel: string) => Array.from(fixture.host.querySelectorAll(`${sel} .setting-title`)).map((e) => e.textContent);
    expect(titles('[data-testid="webapps-app-detail"]')).toEqual([
      t('browser.webApps.appName'),
      t('browser.webApps.appUrl'),
      t('browser.webApps.appProfile'),
      t('browser.webApps.appUserAgent'),
      t('browser.webApps.appIcon'),
      t('browser.webApps.appNewTabMenu'),
    ]);
    // Each control at its row's end; a hint is its description.
    expect(q('[data-testid="webapps-app-name"]')!.closest('.setting-end')).not.toBeNull();
    expect(q('[data-testid="webapps-app-new-tab-menu"] .setting-desc')?.textContent).toBe(t('browser.webApps.appNewTabMenuHint'));
    expect(q('[data-testid="webapps-app-new-tab-menu"] [role="switch"]')!.getAttribute('aria-describedby')).toBe(
      q('[data-testid="webapps-app-new-tab-menu"] .setting-desc')!.id,
    );
    // A profile's color: the text at the end, the swatches under it.
    await click(q('[data-testid="webapps-select-profile-work"]'));
    expect(titles('[data-testid="webapps-profile-detail"]')).toEqual([
      t('browser.webApps.profileName'),
      t('browser.webApps.profileColor'),
      t('browser.webApps.profileApps'),
    ]);
    expect(q('[data-testid="webapps-profile-detail"] .setting-wide .webapps-swatch')).not.toBeNull();
    // The form adding an app: the same rows.
    await click(q('[data-testid="webapps-add-app"]'));
    expect(titles('[data-testid="webapps-app-form"]')[0]).toBe(t('browser.webApps.appName'));
    expect(document.activeElement).toBe(q('[data-testid="webapps-app-form"] [data-testid="webapps-app-name"]'));
  });

  it('takes an app out of the new-tab menu with its switch, and puts it back', async () => {
    const calls = fakeBrowserApi();
    seed();
    await mount();
    await click(q('[data-testid="webapps-select-app-console"]'));
    const toggle = () => q<HTMLButtonElement>('[data-testid="webapps-app-new-tab-menu"] [role="switch"]')!;
    expect(toggle().getAttribute('aria-checked')).toBe('true');

    await click(toggle());
    await flush();
    const saved = () => (calls.filter((c) => c.method === 'PUT').at(-1)!.body as { apps: WebApp[] }).apps[0];
    expect(saved()).toEqual({ ...CONSOLE, newTabMenu: false });
    expect(toggle().getAttribute('aria-checked')).toBe('false');

    // Back in the menu: stored as no field.
    await click(toggle());
    await flush();
    expect(saved()).toEqual(CONSOLE);
    expect(toggle().getAttribute('aria-checked')).toBe('true');
  });

  it('edits a profile in place and lists the apps using it', async () => {
    const calls = fakeBrowserApi();
    seed();
    await mount();
    await click(q('[data-testid="webapps-select-profile-work"]'));
    expect(q('[data-testid="webapps-profile-detail"]')?.textContent).toContain('Console');

    const name = q<HTMLInputElement>('[data-testid="webapps-profile-name"]')!;
    await type(name, 'Office');
    await press(name, 'Enter');
    await flush();
    const put = calls.filter((c) => c.method === 'PUT').at(-1);
    expect((put?.body as { profiles: WebProfile[] }).profiles).toEqual([{ ...WORK, name: 'Office' }]);

    // One of its apps opens from there.
    const app = Array.from(fixture.host.querySelectorAll<HTMLButtonElement>('[data-testid="webapps-profile-detail"] button.link')).find(
      (b) => b.textContent === 'Console',
    );
    await click(app);
    expect(q('[data-testid="webapps-app-detail"]')?.getAttribute('data-app')).toBe('console');
  });

  it("offers each row's actions in its menu: an app's, a profile's, the Default profile's", async () => {
    fakeBrowserApi();
    seed();
    await mount();
    const menuOf = async (sel: string) => {
      await act(async () => void q(sel)!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
      return (useMenu.getState().menu?.entries ?? []).filter(isItem);
    };
    const app = await menuOf('[data-testid="webapps-app-row-console"]');
    expect(app.map((i) => i.label)).toEqual([
      t('browser.webApps.openApp'),
      t('browser.webApps.openWithProfile'),
      t('browser.openOutside'),
      t('browser.copyAddress'),
      t('browser.webApps.edit'),
      t('browser.webApps.remove'),
    ]);
    // Edit chooses it on the page.
    await act(async () => app[4].run!());
    expect(q('[data-testid="webapps-app-detail"]')?.getAttribute('data-app')).toBe('console');
    const profile = await menuOf('[data-testid="webapps-profile-row-work"]');
    expect(profile.map((i) => i.label)).toContain(t('browser.webApps.deleteProfile'));
    await act(async () => profile[0].run!());
    expect(q('[data-testid="webapps-profile-detail"]')).not.toBeNull();
  });

  it("draws the apps and profiles as the kit's lists: the chosen row is current, a row's ⋯ opens its menu", async () => {
    fakeBrowserApi();
    seed();
    await mount();
    expect(fixture.host.querySelectorAll('[data-collection="list"]')).toHaveLength(2);
    const consoleRow = () => q('[data-testid="webapps-app-row-console"]')!.closest('[role="row"]')!;
    expect(consoleRow().getAttribute('aria-current')).toBeNull();
    await click(q('[data-testid="webapps-select-app-console"]'));
    expect(consoleRow().getAttribute('aria-current')).toBe('true');
    // Open is the row's own button; its "⋯" opens the row's menu.
    expect(consoleRow().querySelector(`[aria-label="${t('browser.webApps.openApp')}"]`)).not.toBeNull();
    await click(consoleRow().querySelector('[data-row-menu]'));
    expect((useMenu.getState().menu?.entries ?? []).filter(isItem)[0]?.label).toBe(t('browser.webApps.openApp'));
    // The chosen one's actions are a toolbar that does not wrap.
    expect(q('[data-testid="webapps-app-detail"] [role="toolbar"] [data-action="remove"]')?.textContent).toContain(
      t('browser.webApps.remove'),
    );
  });

  it('adds an app from its form and chooses it', async () => {
    const calls = fakeBrowserApi({ putWebApps: (body) => json({ ...body, rev: 2 }) });
    seed([], []);
    await mount();
    expect(fixture.host.textContent).toContain(t('browser.webApps.empty'));

    await click(q('[data-testid="webapps-add-app"]'));
    const form = q<HTMLFormElement>('[data-testid="webapps-app-form"]')!;
    await type(form.querySelector<HTMLInputElement>('[data-testid="webapps-app-name"]')!, 'Docs');
    await type(form.querySelector<HTMLInputElement>('[data-testid="webapps-app-url"]')!, 'https://docs.example.com/');
    await act(async () => form.requestSubmit());
    await flush();

    const put = calls.find((c) => c.method === 'PUT');
    expect((put?.body as { apps: WebApp[] }).apps).toEqual([{ id: expect.any(String), name: 'Docs', url: 'https://docs.example.com/' }]);
    expect(q('[data-testid="webapps-app-form"]')).toBeNull();
    expect(q('[data-testid="webapps-app-detail"] h3')?.textContent).toBe('Docs');
  });
});
