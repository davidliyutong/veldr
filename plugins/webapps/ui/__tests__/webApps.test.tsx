// @vitest-environment jsdom
// @vitest-environment-options {"url": "https://veldr.localhost/"}
//
// Web Apps & Browser Identity Pools UI:
// - App tabs persist IDs ONLY (`app`, `profile?`) and NEVER write `url`/`title` to layout.
// - Unknown App ID or unknown profile ID shows placeholder with "Open with default profile".
// - Switching profile reloads the current URL in the target session and updates tab indicator.
// - The Web Apps panel, a section of the left sidebar (`SidebarPanels`), appears only
//   when `hostCaps().webApps`, focuses an existing tab matching the same App and profile,
//   and exposes context menu actions.
// - Browser client shows desktop-only placeholder for App tabs and desktop-only note for dev
//   pages with a profile.
// - Settings page (`WebAppsSettings`) manages CRUD + 64/64 limits + 4-step delete-profile flow,
//   and removes an App only once confirmed, as the sidebar does.

import { dispatchInput, fillInput } from '@workspace/ui/testing/input';
import { describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';

import { t } from '@host/i18n';
import * as L from '@host/layout';
import { useDialog } from '@workspace/ui/dialogState';
import { closeMenu, isItem, useMenu } from '@workspace/ui/contextMenu';
import {
  deleteProfileWithFlow,
  loadWebApps,
  saveWebApps,
  useWebApps,
  openWebApp,
  MAX_WEB_APPS,
  MAX_WEB_PROFILES,
  webAppRow,
  WEBAPPS_PAGE,
  type WebApp,
  type WebProfile,
} from '../webApps';
import { SidebarPanels } from '../../../../renderer/src/components/SidebarPanels';
import { WebAppsSettings } from '../WebAppsSettings';
import { useBrowserTabIndicator } from '../../../browser/ui/manifest';
import { pageTitle } from '../../../browser/ui/BrowserPane';
import { SettingsPage } from '../../../../renderer/src/components/SettingsPage';
import { useSettings } from '@host/settings';
import { useStore } from '../../../../renderer/src/state/store';

import { definePlugins } from '../../../../renderer/src/plugin-host/registry';
import { webappsPlugin } from '..';
import type { WebAppsCatalogSnapshot } from '@host/desktop';
import { webAppFixture, fakeBrowserApi, flush, mountPane, click, type Harness } from '../../../browser/ui/__tests__/browserHarness';

let h: Harness | undefined;
const fixture = webAppFixture(() => {
  h?.unmount();
  h = undefined;
});

const WORK = { id: 'work', name: 'Work', color: '#3b82f6' };
const PERSONAL = { id: 'personal', name: 'Personal', color: '#10b981' };
const CONSOLE_APP = { id: 'console', name: 'Console', url: 'https://console.example.com/', profile: 'work' };

const CATALOG = { apps: [CONSOLE_APP], profiles: [WORK, PERSONAL] };

function seedCatalog(apps: WebApp[] = [CONSOLE_APP], profiles: WebProfile[] = [WORK, PERSONAL]) {
  useWebApps.setState({ digest: 'test-digest', apps, profiles, rev: 1, loaded: true, deletedProfiles: {} });
}

const snapshot = (o: Partial<WebAppsCatalogSnapshot>): WebAppsCatalogSnapshot => ({
  version: 1,
  apps: [],
  profiles: [],
  digest: 'd'.repeat(64),
  rev: 1,
  ...o,
});

/** The fake shell takes each save: the document over the digest it was
 * read at, at the next revision, with these fields. */
function takeSaves(extra: Partial<WebAppsCatalogSnapshot> = {}) {
  fixture.desktop.catalogSave = ({ apps, profiles, digest }) => ({
    ok: true,
    catalog: snapshot({
      apps: apps as WebAppsCatalogSnapshot['apps'],
      profiles,
      digest,
      rev: fixture.desktop.catalogSaves.length + 1,
      ...extra,
    }),
  });
}

it('does not roll back a successful save when an older catalog read finishes', async () => {
  seedCatalog();
  let respond!: (r: { ok: true; catalog: WebAppsCatalogSnapshot }) => void;
  fixture.desktop.catalogRead = () => new Promise((resolve) => (respond = resolve));
  fixture.desktop.catalogSave = () => ({ ok: true, catalog: snapshot({ ...CATALOG, digest: 'new', rev: 2 }) });
  const reading = loadWebApps({ fresh: true });
  await saveWebApps({ version: 1, ...CATALOG });
  respond({ ok: true, catalog: snapshot({ digest: 'old', rev: 1 }) });
  await reading;
  expect(useWebApps.getState().digest).toBe('new');
  expect(useWebApps.getState().profiles).toEqual(CATALOG.profiles);
});

describe('App tabs layout persistence, placeholders & profile switching', () => {
  it('stores IDs only for App tabs and NEVER persists url or title into layout on navigation', async () => {
    fakeBrowserApi();
    h = await mountPane({ app: 'console', profile: 'work' }, { webApps: CATALOG });
    await flush();

    expect(fixture.desktop.browserCreates).toEqual([
      { viewId: 'a|p1', url: 'https://console.example.com/', profile: 'work', adopt: true, isApp: true, app: 'console' },
    ]);
    expect(pageTitle(h.view())).toBe('Console');

    // Emit navigation to a deeper path with a page title and advance past the 400ms dev-page sync debounce.
    vi.useFakeTimers();
    try {
      await act(async () => {
        fixture.desktop.emitNavState({
          viewId: 'a|p1',
          url: 'https://console.example.com/projects/42',
          title: 'Secret Project 42',
          favicon: '',
          loading: false,
          canGoBack: true,
          canGoForward: false,
        });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(450);
      });
    } finally {
      vi.useRealTimers();
    }
    await flush();

    // Toolbar displays live URL, but layout MUST NOT store url or title!
    expect(h.host.querySelector<HTMLInputElement>('.browser-address')!.value).toBe('https://console.example.com/projects/42');
    const v = h.view();
    expect(v.app).toBe('console');
    expect(v.profile).toBe('work');
    expect(v.url).toBeUndefined();
    expect(v.title).toBeUndefined();
  });

  it('switches profile in toolbar and reloads the current URL in the target session', async () => {
    fakeBrowserApi();
    h = await mountPane({ app: 'console', profile: 'work' }, { webApps: CATALOG });
    await flush();

    // Navigate inside the App tab first.
    await act(async () => {
      fixture.desktop.emitNavState({
        viewId: 'a|p1',
        url: 'https://console.example.com/billing',
        title: 'Billing',
        favicon: '',
        loading: false,
        canGoBack: true,
        canGoForward: false,
      });
    });

    // Open the profile dropdown of the address row and pick "Personal".
    const button = h.host.querySelector<HTMLButtonElement>('.browser-bar .browser-profile')!;
    expect(button.getAttribute('aria-label')).toBe(t('browser.profile.selector', { name: 'Work' }));
    await click(button);
    const list = document.querySelector('.picker')!;
    expect(list.closest('[data-float]')).not.toBeNull();
    // Default first, then every profile, each with its color.
    const rows = [...list.querySelectorAll<HTMLElement>('[role="option"]')];
    expect(rows.map((r) => r.textContent)).toEqual([t('identity.defaultProfile'), 'Work', 'Personal']);
    await click(rows.find((r) => r.textContent === 'Personal'));
    await flush();

    // Layout updated only `profile` (still no url/title) and recreated view in target session with live URL.
    expect(h.view().profile).toBe('personal');
    expect(h.view().url).toBeUndefined();
    expect(h.view().title).toBeUndefined();
    expect(fixture.desktop.browserCreates.at(-1)).toEqual({
      viewId: 'a|p1',
      url: 'https://console.example.com/billing',
      profile: 'personal',
      adopt: true,
      isApp: true,
      app: 'console',
    });
  });

  it('shows placeholder with "Open with default profile" for unknown App ID and unknown profile ID', async () => {
    fakeBrowserApi();

    // Unknown App ID
    h = await mountPane({ app: 'missing-app' }, { webApps: CATALOG });
    await flush();
    expect(h.host.querySelector('[data-testid="browser-unknown-app"]')?.textContent).toContain('missing-app');
    expect(fixture.desktop.browserCreates).toHaveLength(0);
    await click(h.host.querySelector('[data-testid="browser-open-default-profile"]'));
    await flush();
    expect(h.view().app).toBeUndefined();
    expect(h.view().profile).toBeUndefined();
    h.unmount();

    // Unknown Profile ID on a known App
    h = await mountPane({ app: 'console', profile: 'ghost-profile' }, { webApps: CATALOG });
    await flush();
    expect(h.host.querySelector('[data-testid="browser-unknown-profile"]')?.textContent).toContain('ghost-profile');
    expect(fixture.desktop.browserCreates).toHaveLength(0);
    // The cover offers the profiles (Default first) and opens the one chosen.
    const choice = h.host.querySelector<HTMLButtonElement>('[data-testid="browser-unknown-profile"] .browser-profile')!;
    expect(choice.textContent).toBe(t('identity.defaultProfile'));
    await click(choice);
    await click([...document.querySelectorAll<HTMLElement>('.picker [role="option"]')].find((r) => r.textContent === 'Personal'));
    await click(h.host.querySelector('[data-testid="browser-open-profile"]'));
    await flush();
    expect(h.view().profile).toBe('personal');
    expect(fixture.desktop.browserCreates.at(-1)).toEqual({
      viewId: 'a|p1',
      url: 'https://console.example.com/',
      profile: 'personal',
      adopt: true,
      isApp: true,
      app: 'console',
    });
    h.unmount();

    // Opened with the Default profile (`profile: ''` overrides App's default 'work').
    h = await mountPane({ app: 'console', profile: 'ghost-profile' }, { webApps: CATALOG });
    await flush();
    await click(h.host.querySelector('[data-testid="browser-open-profile"]'));
    await flush();
    expect(fixture.desktop.browserCreates.at(-1)).toEqual({
      viewId: 'a|p1',
      url: 'https://console.example.com/',
      adopt: true,
      isApp: true,
      app: 'console',
    });
    h.unmount();
  });

  it('returns matching profile color indicator for Browser tab headers', async () => {
    seedCatalog();
    definePlugins([webappsPlugin]);
    let indicator: { color: string; title?: string } | undefined;
    function Probe({ view }: { view: L.PluginView }) {
      indicator = useBrowserTabIndicator('a', view);
      return null;
    }
    await fixture.render(createElement(Probe, { view: { id: 'p1', plugin: 'browser', kind: 'page', app: 'console', profile: 'work' } }));
    expect(indicator).toEqual({ color: '#3b82f6', title: 'Work' });
  });
});

describe('the Web Apps panel as a launcher, and deduplicated tab focus', () => {
  it('has no section in the left sidebar while hostCaps().webApps is false', async () => {
    fixture.desktop.uninstall();
    definePlugins([webappsPlugin]);
    const extraHost = await fixture.render(createElement(SidebarPanels));
    expect(extraHost.querySelector('[data-panel-section="webapps"]')).toBeNull();
  });

  it('opens App with default profile (IDs only), focuses existing matching App+profile tab, and supports context menu', async () => {
    fakeBrowserApi();
    h = await mountPane({ url: '' }, { webApps: CATALOG });
    await flush();

    const extraHost = await fixture.render(createElement(SidebarPanels));

    const launchBtn = extraHost.querySelector<HTMLButtonElement>('[data-testid="webapp-launch-console"]')!;
    await click(launchBtn);
    await flush();

    // Opened a new tab with IDs only (no url/title).
    expect(h.layout().workspaces[0].tabs.length).toBe(3);
    const openedLeaf = h.layout().workspaces[0].tabs[2].root as L.PluginLeaf;
    expect(openedLeaf.view).toMatchObject({ plugin: 'browser', kind: 'page', app: 'console', profile: 'work' });
    expect(openedLeaf.view.url).toBeUndefined();
    expect(openedLeaf.view.title).toBeUndefined();

    // Switch back to tab 0, click Console again -> focuses existing tab instead of opening a duplicate!
    await act(async () => {
      h!.hub.model.mutate('a', (l) => L.selectTab(l, 'w1', 0));
    });
    await click(launchBtn);
    await flush();
    expect(h.layout().workspaces[0].tabs.length).toBe(3);
    expect(h.layout().workspaces[0].selected).toBe(2);

    // Opening same App with a DIFFERENT profile creates a distinct tab.
    await act(async () => {
      await openWebApp(CONSOLE_APP, 'personal');
    });
    await flush();
    expect(h.layout().workspaces[0].tabs.length).toBe(4);
    expect((h.layout().workspaces[0].tabs[3].root as L.PluginLeaf).view).toMatchObject({ app: 'console', profile: 'personal' });

    // Right-click opens its menu: Open, "Open with profile…", the system's
    // browser, Copy Address, Edit (Settings at this app), Remove.
    await act(async () => {
      launchBtn.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
    });
    const entries = useMenu.getState().menu?.entries.filter(isItem) ?? [];
    expect(entries.map((e) => e.label)).toEqual([
      t('webapps.openApp'),
      t('webapps.openWithProfile'),
      t('action.openOutside'),
      t('action.copyAddress'),
      t('webapps.edit'),
      t('webapps.remove'),
      t('ui.selection.select'),
    ]);
    expect(entries[1].submenu?.filter(isItem).map((e) => e.label)).toEqual([t('identity.defaultProfile'), 'Work', 'Personal']);
    // Edit opens Settings at this app.
    await act(async () => entries[4].run!());
    expect(useStore.getState().settingsTab?.view).toMatchObject({ page: WEBAPPS_PAGE, row: webAppRow('app', 'console') });
    await act(async () => useStore.getState().openSettings(false));
  });

  it('selects apps with Ctrl and Shift without opening them, removes them with one Undo, and renames one in place', async () => {
    fakeBrowserApi();
    const three = {
      ...CATALOG,
      apps: [
        CONSOLE_APP,
        { id: 'mail', name: 'Mail', url: 'https://mail.example.com/' },
        { id: 'docs', name: 'Docs', url: 'https://docs.example.com/' },
      ],
    };
    h = await mountPane({ url: '' }, { webApps: three });
    await flush();
    const extraHost = await fixture.render(createElement(SidebarPanels));
    // The kit's List: its rows carry their ids.
    const items = () => [...extraHost.querySelectorAll<HTMLElement>('[data-testid="webapps-panel"] [role="row"][data-sel-id]')];
    const tabs = h.layout().workspaces[0].tabs.length;
    const ids = items().map((b) => b.dataset.selId);
    await act(async () => void items()[0].dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true })));
    await act(async () => void items()[1].dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true })));
    expect(h.layout().workspaces[0].tabs.length).toBe(tabs);
    expect(items().filter((b) => b.getAttribute('aria-selected') === 'true')).toHaveLength(2);
    await act(async () => void items()[1].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
    const menu = (useMenu.getState().menu?.entries ?? []).filter(isItem);
    expect(menu.map((e) => e.label)).toEqual([t('webapps.removeN', { n: 2 }), t('ui.selection.select')]);
    await act(async () => menu[0].run!());
    await flush();
    const put = () => fixture.desktop.catalogSaves.at(-1)!;
    expect(put().apps.map((a) => a.id)).toEqual(ids.slice(2));
    const undo = useStore.getState().toasts.at(-1)!;
    expect(undo.msg).toBe(t('webapps.removedN', { n: 2 }));
    await act(async () => undo.action!.run());
    await flush();
    expect(put().apps.map((a) => a.id)).toEqual(ids);
    // A double click on the name renames it in place.
    await act(
      async () =>
        void items()[0]
          .querySelector('.ellipsis')!
          .dispatchEvent(new MouseEvent('dblclick', { bubbles: true })),
    );
    const input = extraHost.querySelector<HTMLInputElement>('.webapps-item-rename input, input.webapps-item-rename')!;
    expect(input).not.toBeNull();
    await fillInput(input, 'Cloud Console');
    await act(async () => void input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    await flush();
    expect(put().apps.find((a) => a.id === ids[0]) as { name?: string }).toMatchObject({ name: 'Cloud Console' });
  });
});

describe('the Web Apps section of the left sidebar', () => {
  it('has a header of a panel: "+" adds an App in place, its menu and its empty space\'s offer it with Manage; rows say where an App is and whether a tab shows it; its title folds it', async () => {
    fakeBrowserApi();
    h = await mountPane({ url: '' }, { webApps: { apps: [], profiles: [] } });
    await flush();
    const extraHost = await fixture.render(createElement(SidebarPanels));
    const section = extraHost.querySelector<HTMLElement>('[data-panel-section="webapps"]')!;
    // Empty: the next step, Add Web App.
    expect(section.textContent).toContain(t('webapps.empty'));
    expect([...section.querySelectorAll('.empty-note button')].map((b) => b.textContent)).toEqual([t('webapps.addApp')]);
    // Its title's menu: the panel's own, and nowhere else to go (Web Apps' one place is the left).
    await act(
      async () =>
        void section
          .querySelector('.sidebar-panel-head')!
          .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })),
    );
    expect((useMenu.getState().menu?.entries ?? []).filter(isItem).map((e) => e.label)).toEqual([t('webapps.addApp'), t('webapps.manage')]);
    closeMenu(false);
    // Its header is a panel's, without Open in Pane or Hide.
    const head = section.querySelector<HTMLElement>('.sidebar-panel-head')!;
    const labels = [...head.querySelectorAll('button')].map((b) => b.getAttribute('aria-label'));
    expect(labels).not.toContain(t('ui.panel.openInPane'));
    expect(labels).not.toContain(t('ui.panel.hide'));
    // "+" is the kit's icon button, as in every panel, and opens the form in place.
    const plus = head.querySelector<HTMLButtonElement>(`button[aria-label="${t('webapps.addApp')}"]`)!;
    expect(plus.classList.contains('ui-icon-button')).toBe(true);
    await act(async () => plus.click());
    const form = document.querySelector<HTMLFormElement>('.ui-inline-form-popover form')!;
    const [name, url] = [...form.querySelectorAll<HTMLInputElement>('input')];
    await fillInput(name, 'Dev server');
    await fillInput(url, 'http://localhost:3000/app');
    await act(async () => void url.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
    await flush();
    expect(fixture.desktop.catalogSaves.at(-1)?.apps).toEqual([{ id: 'dev-server', name: 'Dev server', url: 'http://localhost:3000/app' }]);
    expect(document.querySelector('.ui-inline-form-popover')).toBeNull();
    // Its row: the name, where it is, no dot until a tab shows it.
    const row = () => section.querySelector<HTMLElement>('[data-testid="webapp-launch-dev-server"]')!;
    expect(row().querySelector('.webapps-item-place')?.textContent).toBe('localhost:3000');
    expect(row().querySelector('.ui-dot')).toBeNull();
    await click(row());
    await flush();
    expect(row().querySelector('.ui-dot')).not.toBeNull();
    // Its title folds it to its header, which keeps "+", and the fold is kept.
    const toggle = head.querySelector<HTMLButtonElement>('.sidebar-panel-toggle')!;
    await act(async () => toggle.click());
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(section.querySelector<HTMLElement>('.sidebar-panel-body')!.hidden).toBe(true);
    expect(useStore.getState().foldedPanels).toContain('webapps');
    // "+" unfolds it.
    await act(async () => head.querySelector<HTMLButtonElement>(`button[aria-label="${t('webapps.addApp')}"]`)!.click());
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    closeMenu(false);
  });
});

describe('WebAppsSettings & 4-step delete-profile flow', () => {
  const askToDelete = () => {
    let answer!: Promise<boolean>;
    act(() => {
      answer = deleteProfileWithFlow('work');
    });
    return answer;
  };
  const confirm = () =>
    act(async () => {
      const dlg = useDialog.getState().current;
      if (dlg?.kind !== 'confirm') throw new Error('expected confirmation');
      useDialog.setState({ current: undefined });
      dlg.resolve(true);
    });

  it('requires a fresh confirmation when another app inherits the profile in the same pane', async () => {
    fakeBrowserApi();
    const webApps = { ...CATALOG, apps: [CONSOLE_APP, { ...CONSOLE_APP, id: 'docs', name: 'Docs' }] };
    h = await mountPane({ app: 'console' }, { webApps });
    const first = askToDelete();
    await act(async () => void h!.hub.model.mutate('a', (l) => L.setViewFields(l, 'view:p1', { app: 'docs' })));
    const conflict = expect(first).rejects.toMatchObject({ code: 'web_apps_conflict' });
    await confirm();
    await conflict;
    expect(h.view().profile).toBeUndefined();
    expect(fixture.desktop.catalogSaves).toEqual([]);
    expect(fixture.desktop.profileDeletes).toEqual([]);

    const again = askToDelete();
    await confirm();
    expect(await again).toBe(true);
    expect(h.view().profile).toBe('work');
  });

  it('executes 4-step delete-profile flow: confirm with affected apps/tabs -> reassign apps -> deletePartition -> deleted state on open tab', async () => {
    const savedDocs = fixture.desktop.catalogSaves;
    fakeBrowserApi();
    takeSaves({ removedProfile: 'work', removalId: 'a'.repeat(64) });
    // Mount an open App tab using profile 'work'.
    h = await mountPane({ app: 'console', profile: 'work' }, { webApps: CATALOG });
    await flush();

    // Mount Settings page.
    const extraHost = await fixture.render(createElement(WebAppsSettings, { visit: 1, section: () => null }));

    // Choose profile 'work' in the list, then delete it from its details.
    await click(extraHost.querySelector('[data-testid="webapps-select-profile-work"]'));
    await click(extraHost.querySelector('[data-testid="webapps-profile-detail"][data-profile="work"] [data-action="delete"]'));

    // Step 1: confirmation dialog lists affected App ('Console') and affected open tab.
    const dlg = useDialog.getState().current;
    expect(dlg?.kind).toBe('confirm');
    if (dlg?.kind === 'confirm') {
      expect(dlg.message).toContain('Console');
      expect(dlg.message).toContain('1');
      await act(async () => {
        dlg.resolve(true);
      });
    }
    await flush();

    // Step 2: Console app reassigned to Default (no `profile`) and saved through the shell.
    expect(savedDocs).toHaveLength(1);
    expect(savedDocs[0]).toMatchObject({ digest: 'test-digest', rev: 1, deleteProfile: 'work' });
    expect(savedDocs[0].profiles).toEqual([PERSONAL]);
    expect(savedDocs[0].apps).toEqual([{ id: 'console', name: 'Console', url: 'https://console.example.com/' }]);

    // Step 3: deletePartition called for 'work'.
    expect(fixture.desktop.profileDeletes).toEqual(['work']);

    // Step 4: open tab using deleted profile shows "This profile was deleted." state.
    expect(h.host.querySelector('[data-testid="browser-deleted-profile"]')?.textContent).toContain(t('browser.profile.deleted'));
    expect(h.host.querySelector('[data-testid="browser-open-profile"]')).not.toBeNull();

    // Re-creating a profile with the same ID ('work') clears stale deletedProfiles
    // and allows tabs using 'work' to load cleanly again.
    await click(extraHost.querySelector('[data-testid="webapps-add-profile"]'));
    const form = extraHost.querySelector<HTMLFormElement>('[data-testid="webapps-profile-form"]')!;
    const nameInput = form.querySelector<HTMLInputElement>('input[type="text"]')!;
    await act(async () => {
      dispatchInput(nameInput, 'Work');
      nameInput.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();

    expect(useWebApps.getState().deletedProfiles['work']).toBeUndefined();
    expect(h.host.querySelector('[data-testid="browser-deleted-profile"]')).toBeNull();
    expect(fixture.desktop.browserCreates.at(-1)).toEqual({
      viewId: 'a|p1',
      url: 'https://console.example.com/',
      profile: 'work',
      adopt: true,
      isApp: true,
      app: 'console',
    });
  });

  it('removes an App at once, with Undo that puts it back where it was', async () => {
    const savedDocs = fixture.desktop.catalogSaves;
    fakeBrowserApi();
    takeSaves();
    seedCatalog();
    useStore.setState({ toasts: [] });
    const extraHost = await fixture.render(createElement(WebAppsSettings, { visit: 1, section: () => null }));
    const remove = () =>
      extraHost.querySelector<HTMLButtonElement>('[data-testid="webapps-app-detail"][data-app="console"] [data-action="remove"]');
    // Removed from the app's details, once chosen in the list.
    expect(remove()).toBeNull();
    await click(extraHost.querySelector('[data-testid="webapps-select-app-console"]'));

    // No question: only the launcher goes, and Undo brings it back.
    await click(remove());
    await flush();
    expect(useDialog.getState().current).toBeUndefined();
    expect(savedDocs).toHaveLength(1);
    expect(savedDocs[0].apps).toEqual([]);
    expect(savedDocs[0].profiles).toEqual([WORK, PERSONAL]);
    expect(extraHost.querySelector('[data-testid="webapps-app-detail"]')).toBeNull();
    const toast = useStore.getState().toasts.at(-1);
    expect(toast?.msg).toBe(t('webapps.removed', { name: 'Console' }));
    await act(async () => toast!.action!.run());
    await flush();
    expect(savedDocs).toHaveLength(2);
    expect(savedDocs[1].apps.map((a) => a.id)).toEqual(['console']);
  });

  it("clears a profile's site data, the Default one's too, only once confirmed", async () => {
    fakeBrowserApi();
    seedCatalog();
    const extraHost = await fixture.render(createElement(WebAppsSettings, { visit: 1, section: () => null }));
    await click(extraHost.querySelector('[data-testid="webapps-clear-data-default"]'));
    const dlg = useDialog.getState().current;
    expect(dlg).toMatchObject({
      kind: 'confirm',
      title: t('webapps.clearDataTitle', { profile: t('identity.defaultProfile') }),
      danger: true,
    });
    await act(async () => {
      if (dlg?.kind === 'confirm') dlg.resolve(false);
    });
    await flush();
    expect(fixture.desktop.profileClears).toEqual([]);
    await click(extraHost.querySelector('[data-testid="webapps-select-profile-work"]'));
    const clear = () =>
      click(extraHost.querySelector('[data-testid="webapps-profile-detail"][data-profile="work"] [data-action="clearData"]'));
    const request = vi.spyOn(fixture.desktop.ports.profiles, 'clearData');
    await clear();
    act(() => useWebApps.setState({ rev: 3 }));
    await confirm();
    expect(request).not.toHaveBeenCalled();
    await clear();
    await confirm();
    await flush();
    expect(request).toHaveBeenCalledWith({ profileId: 'work', digest: 'test-digest', rev: 3 });
    expect(fixture.desktop.profileClears).toEqual(['work']);
  });

  it('enforces 64/64 limits for profiles and Web Apps', async () => {
    fakeBrowserApi();
    const maxProfiles = Array.from({ length: MAX_WEB_PROFILES }, (_, i) => ({ id: `p${i}`, name: `P${i}`, color: '#3b82f6' }));
    const maxApps = Array.from({ length: MAX_WEB_APPS }, (_, i) => ({ id: `a${i}`, name: `A${i}`, url: `https://a${i}.example.com/` }));
    seedCatalog(maxApps, maxProfiles);

    const extraHost = await fixture.render(createElement(WebAppsSettings, { visit: 1, section: () => null }));

    // Full: Add says why it cannot act.
    expect(extraHost.querySelector('[data-testid="webapps-add-profile"]')!.getAttribute('aria-disabled')).toBe('true');
    expect(extraHost.querySelector('[data-testid="webapps-add-app"]')!.getAttribute('aria-disabled')).toBe('true');
  });

  it('reads the catalog again when the shell says it changed, a save in any window or a hand edit', async () => {
    fakeBrowserApi();
    let reads = 0;
    fixture.desktop.catalogRead = () => (reads++, { ok: true, catalog: snapshot({ ...CATALOG, rev: 2 }) });
    seedCatalog();
    definePlugins([webappsPlugin]);
    fixture.desktop.emitCatalogChanged(2);
    await flush();
    expect(reads).toBe(1);
    expect(useWebApps.getState().rev).toBe(2);
  });

  it('opens settings and edits the desktop catalog with the browser plugin absent', async () => {
    fakeBrowserApi();
    seedCatalog();
    definePlugins([webappsPlugin]);
    useSettings.setState({ loaded: true, sections: [], defs: [], values: {}, problems: [], file: '', uiFile: '' });
    try {
      act(() => useStore.getState().openSettings({ page: WEBAPPS_PAGE, row: webAppRow('app', 'console') }));
      const settings = await fixture.render(createElement(SettingsPage));
      await flush();
      expect(settings.querySelector('.settings-nav button.on')?.getAttribute('data-page')).toBe(WEBAPPS_PAGE);
      expect(settings.querySelector('[data-testid="webapps-app-name"]')).not.toBeNull();
    } finally {
      act(() => useStore.getState().openSettings(false));
    }
  });
});
