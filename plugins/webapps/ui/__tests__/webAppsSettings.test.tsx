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
import { useDialog } from '@workspace/ui/dialogState';
import { isItem, useMenu } from '@workspace/ui/contextMenu';
import { useStore } from '../../../../renderer/src/state/store';
import { loadWebApps, useWebApps, type WebApp, type WebProfile } from '../webApps';
import { WebAppsSettings } from '../WebAppsSettings';
import { click, webAppFixture, fakeBrowserApi, flush } from '../../../browser/ui/__tests__/browserHarness';

const WORK: WebProfile = { id: 'work', name: 'Work', color: '#3b82f6' };
const CONSOLE: WebApp = { id: 'console', name: 'Console', url: 'https://console.example.com/', profile: 'work' };
const MAIL: WebApp = { id: 'mail', name: 'Mail', url: 'https://mail.example.com/' };

const fixture = webAppFixture();
const mount = () => fixture.render(createElement(WebAppsSettings, { visit: 1, section: () => null }));

const seed = (apps: WebApp[] = [CONSOLE, MAIL], profiles: WebProfile[] = [WORK]) =>
  useWebApps.setState({ digest: 'test-digest', apps, profiles, rev: 1, loaded: true, deletedProfiles: {} });

const q = <T extends Element = HTMLElement>(sel: string) => fixture.host.querySelector<T>(sel);

/** The shell's answer to a read of this catalog. */
const catalog = (o: { apps: WebApp[]; profiles: WebProfile[]; rev?: number; digest?: string }) =>
  ({ ok: true, catalog: { version: 1, rev: 1, digest: 'd'.repeat(64), ...o } }) as const;
const saves = () => fixture.desktop.catalogSaves;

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
    let answer!: (r: ReturnType<typeof catalog>) => void;
    fixture.desktop.catalogRead = () => new Promise((r) => (answer = r));
    await mount();
    expect(q('.ui-loading')?.textContent).toContain(t('webapps.loading'));
    expect(fixture.host.textContent).not.toContain(t('webapps.empty'));

    await act(async () => answer(catalog({ apps: [CONSOLE], profiles: [WORK] })));
    await flush();
    expect(q('.ui-loading')).toBeNull();
    expect(rows()).toEqual(['webapps-app-row-console']);
    // Nothing chosen yet: the details say how to choose.
    expect(q('[data-testid="webapps-detail"]')?.textContent).toContain(t('webapps.selectHint'));
  });

  it('says that loading failed, and loads again on retry', async () => {
    let fail = true;
    fixture.desktop.catalogRead = () => (fail ? { ok: false, error: 'unavailable' } : catalog({ apps: [], profiles: [] }));
    await mount();
    await flush();
    expect(q('[role="alert"]')?.textContent).toContain(t('webapps.loadFailed'));

    fail = false;
    await click(q('[role="alert"] button'));
    await flush();
    // Loaded and empty: the empty state, not the failure.
    expect(q('[role="alert"]')).toBeNull();
    expect(fixture.host.textContent).toContain(t('webapps.empty'));
  });

  it('retains drafts but pauses writes when a refresh fails, then permits retry', async () => {
    seed();
    let available = false;
    fixture.desktop.catalogRead = () =>
      available ? catalog({ rev: 2, profiles: [WORK], apps: [MAIL], digest: 'recovered' }) : { ok: false, error: 'web_apps_unavailable' };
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
    expect(fixture.host.textContent).toContain(t('webapps.noMatch', { query: 'nothing-like-it' }));

    // Escape clears it.
    await press(search, 'Escape');
    expect(search.value).toBe('');
    expect(rows()).toEqual(['webapps-app-row-console', 'webapps-app-row-mail']);
  });

  it('shows the chosen app and saves a field edited in place when it is left', async () => {
    fakeBrowserApi();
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
    expect(saves()).toHaveLength(0);

    // Left with another name: saved.
    await type(name, 'Cloud console');
    await leave(name);
    await flush();
    expect(saves()).toHaveLength(1);
    expect(saves()[0]!.apps[0]).toEqual({ ...CONSOLE, name: 'Cloud console' });
    expect(q('[data-testid="webapps-select-app-console"]')?.textContent).toBe('Cloud console');

    // An address that is not one says why, as its row's note, and saves nothing.
    const url = q<HTMLInputElement>('[data-testid="webapps-app-url"]')!;
    await type(url, 'not a url');
    await press(url, 'Enter');
    expect(url.closest('.setting')!.querySelector('[role="alert"]')?.textContent).toBe(t('webapps.invalidUrl'));
    expect(url.getAttribute('aria-invalid')).toBe('true');
    expect(saves()).toHaveLength(1);
  });

  it('draws the chosen app’s fields, and a form’s, as setting rows: name, control, what needs the width under it', async () => {
    fakeBrowserApi();
    seed();
    await mount();
    await click(q('[data-testid="webapps-select-app-console"]'));
    const titles = (sel: string) => Array.from(fixture.host.querySelectorAll(`${sel} .setting-title`)).map((e) => e.textContent);
    expect(titles('[data-testid="webapps-app-detail"]')).toEqual([
      t('webapps.appName'),
      t('webapps.appUrl'),
      t('webapps.appProfile'),
      t('webapps.appUserAgent'),
      t('webapps.appIcon'),
      t('webapps.appNewTabMenu'),
    ]);
    // Each control at its row's end; a hint is its description.
    expect(q('[data-testid="webapps-app-name"]')!.closest('.setting-end')).not.toBeNull();
    expect(q('[data-testid="webapps-app-new-tab-menu"] .setting-desc')?.textContent).toBe(t('webapps.appNewTabMenuHint'));
    expect(q('[data-testid="webapps-app-new-tab-menu"] [role="switch"]')!.getAttribute('aria-describedby')).toBe(
      q('[data-testid="webapps-app-new-tab-menu"] .setting-desc')!.id,
    );
    // A profile's color: the text at the end, the swatches under it.
    await click(q('[data-testid="webapps-select-profile-work"]'));
    expect(titles('[data-testid="webapps-profile-detail"]')).toEqual([
      t('webapps.profileName'),
      t('webapps.profileColor'),
      t('webapps.profileApps'),
    ]);
    expect(q('[data-testid="webapps-profile-detail"] .setting-wide .webapps-swatch')).not.toBeNull();
    // The form adding an app: the same rows.
    await click(q('[data-testid="webapps-add-app"]'));
    expect(titles('[data-testid="webapps-app-form"]')[0]).toBe(t('webapps.appName'));
    expect(document.activeElement).toBe(q('[data-testid="webapps-app-form"] [data-testid="webapps-app-name"]'));
  });

  it('takes an app out of the new-tab menu with its switch, and puts it back', async () => {
    fakeBrowserApi();
    seed();
    await mount();
    await click(q('[data-testid="webapps-select-app-console"]'));
    const toggle = () => q<HTMLButtonElement>('[data-testid="webapps-app-new-tab-menu"] [role="switch"]')!;
    expect(toggle().getAttribute('aria-checked')).toBe('true');

    await click(toggle());
    await flush();
    const saved = () => saves().at(-1)!.apps[0];
    expect(saved()).toEqual({ ...CONSOLE, newTabMenu: false });
    expect(toggle().getAttribute('aria-checked')).toBe('false');

    // Back in the menu: stored as no field.
    await click(toggle());
    await flush();
    expect(saved()).toEqual(CONSOLE);
    expect(toggle().getAttribute('aria-checked')).toBe('true');
  });

  it('edits a profile in place and lists the apps using it', async () => {
    fakeBrowserApi();
    seed();
    await mount();
    await click(q('[data-testid="webapps-select-profile-work"]'));
    expect(q('[data-testid="webapps-profile-detail"]')?.textContent).toContain('Console');

    const name = q<HTMLInputElement>('[data-testid="webapps-profile-name"]')!;
    await type(name, 'Office');
    await press(name, 'Enter');
    await flush();
    expect(saves().at(-1)?.profiles).toEqual([{ ...WORK, name: 'Office' }]);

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
      t('webapps.openApp'),
      t('webapps.openWithProfile'),
      t('action.openOutside'),
      t('action.copyAddress'),
      t('webapps.edit'),
      t('webapps.remove'),
    ]);
    // Edit chooses it on the page.
    await act(async () => app[4].run!());
    expect(q('[data-testid="webapps-app-detail"]')?.getAttribute('data-app')).toBe('console');
    const profile = await menuOf('[data-testid="webapps-profile-row-work"]');
    expect(profile.map((i) => i.label)).toContain(t('webapps.deleteProfile'));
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
    expect(consoleRow().querySelector(`[aria-label="${t('webapps.openApp')}"]`)).not.toBeNull();
    await click(consoleRow().querySelector('[data-row-menu]'));
    expect((useMenu.getState().menu?.entries ?? []).filter(isItem)[0]?.label).toBe(t('webapps.openApp'));
    // The chosen one's actions are a toolbar that does not wrap.
    expect(q('[data-testid="webapps-app-detail"] [role="toolbar"] [data-action="remove"]')?.textContent).toContain(t('webapps.remove'));
  });

  it('adds an app from its form and chooses it', async () => {
    fakeBrowserApi();
    seed([], []);
    await mount();
    expect(fixture.host.textContent).toContain(t('webapps.empty'));

    await click(q('[data-testid="webapps-add-app"]'));
    const form = q<HTMLFormElement>('[data-testid="webapps-app-form"]')!;
    await type(form.querySelector<HTMLInputElement>('[data-testid="webapps-app-name"]')!, 'Docs');
    await type(form.querySelector<HTMLInputElement>('[data-testid="webapps-app-url"]')!, 'https://docs.example.com/');
    await act(async () => form.requestSubmit());
    await flush();

    expect(saves()[0]?.apps).toEqual([{ id: expect.any(String), name: 'Docs', url: 'https://docs.example.com/' }]);
    expect(q('[data-testid="webapps-app-form"]')).toBeNull();
    expect(q('[data-testid="webapps-app-detail"] h3')?.textContent).toBe('Docs');
  });

  it('surfaces catalog save and clear-site-data failures via global toast when Settings unmounts mid-flight', async () => {
    fakeBrowserApi();
    seed();
    useStore.setState({ toasts: [] });
    let finishSave!: (r: { ok: false; error: 'save' }) => void;
    fixture.desktop.catalogSave = () =>
      new Promise((resolve) => {
        finishSave = resolve;
      });

    await mount();
    await click(q('[data-testid="webapps-select-app-console"]'));
    await click(q<HTMLButtonElement>('[data-testid="webapps-app-new-tab-menu"] [role="switch"]'));
    // Unmount Settings while catalog save is in flight.
    await fixture.render(null);
    await act(async () => finishSave({ ok: false, error: 'save' }));
    await flush();
    expect(useStore.getState().toasts.at(-1)).toMatchObject({ kind: 'error', msg: expect.stringContaining('Could not save') });

    // Clear site data fails after Settings unmounts -> global error toast fires.
    useStore.setState({ toasts: [] });
    let finishClear!: (ok: boolean) => void;
    const clearSpy = vi.spyOn(fixture.desktop.ports.profiles, 'clearData').mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          finishClear = resolve;
        }),
    );
    await mount();
    await click(q('[data-testid="webapps-clear-data-default"]'));
    const ask = useDialog.getState().current;
    await act(async () => {
      if (ask?.kind === 'confirm') ask.resolve(true);
    });
    await fixture.render(null);
    await act(async () => finishClear(false));
    await flush();
    expect(useStore.getState().toasts.at(-1)).toMatchObject({
      kind: 'error',
      msg: t('webapps.clearDataFailed', { profile: t('identity.defaultProfile') }),
    });
    clearSpy.mockRestore();
  });
});
