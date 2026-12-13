// @vitest-environment jsdom
// @vitest-environment-options {"url": "https://veldr.localhost/"}
//
// Web Apps & Browser Identity Pools UI:
// - App tabs persist IDs ONLY (`app`, `profile?`) and NEVER write `url`/`title` to layout.
// - Unknown App ID or unknown profile ID shows placeholder with "Open with default profile".
// - Switching profile reloads the current URL in the target session and updates tab indicator.
// - Sidebar launcher (`WebAppsSidebar`) appears only when `hostCaps().webApps`, focuses
//   existing tab matching same App + same profile, and exposes context menu actions.
// - Browser client shows desktop-only placeholder for App tabs and desktop-only note for dev
//   pages with a profile.
// - Settings page (`WebAppsSettings`) manages CRUD + 64/64 limits + 4-step delete-profile flow,
//   and removes an App only once confirmed, as the sidebar does.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { t } from '../../../i18n';
import * as L from '../../../workbench/layout';
import { useDialog } from '../../../dialog';
import { closeMenu, isItem, useMenu } from '../../../contextMenu';
import {
  resetWebApps,
  useWebApps,
  openWebApp,
  useBrowserTabIndicator,
  MAX_WEB_APPS,
  MAX_WEB_PROFILES,
  webAppRow,
  WEBAPPS_PAGE,
  type WebApp,
  type WebProfile,
} from '../webApps';
import { WebAppsSidebar } from '../WebAppsSidebar';
import { WebAppsSettings } from '../WebAppsSettings';
import { BrowserSettingsPage } from '../SettingsPage';
import { pageTitle } from '../BrowserPane';
import { SettingsPage } from '../../../components/SettingsPage';
import { useCorePages } from '../../../components/settings/pages';
import { useSettings } from '../../../settings';
import { useStore } from '../../../state/store';
import { tooltipText } from '../../../__tests__/tooltipText';
import { definePlugins } from '../../registry';
import { browserPlugin } from '..';
import {
  createFakeDesktopHost,
  fakeBrowserApi,
  flush,
  json,
  mountPane,
  click,
  type FakeDesktopHost,
  type Harness,
} from '../../../__tests__/browserHarness';

let h: Harness | undefined;
let desktop: FakeDesktopHost | undefined;
let extraRoot: Root | undefined;
let extraHost: HTMLDivElement | undefined;

const WORK = { id: 'work', name: 'Work', color: '#3b82f6' };
const PERSONAL = { id: 'personal', name: 'Personal', color: '#10b981' };
const CONSOLE_APP = { id: 'console', name: 'Console', url: 'https://console.example.com/', profile: 'work' };

const CATALOG = { apps: [CONSOLE_APP], profiles: [WORK, PERSONAL] };

function seedCatalog(apps: WebApp[] = [CONSOLE_APP], profiles: WebProfile[] = [WORK, PERSONAL]) {
  useWebApps.setState({ apps, profiles, rev: 1, loaded: true, deletedProfiles: {} });
}

beforeEach(() => {
  desktop = createFakeDesktopHost();
  desktop.install();
  resetWebApps();
  closeMenu(false);
});

afterEach(() => {
  if (extraRoot) act(() => extraRoot!.unmount());
  extraHost?.remove();
  extraRoot = undefined;
  extraHost = undefined;
  h?.unmount();
  h = undefined;
  desktop?.uninstall();
  desktop = undefined;
  closeMenu(false);
  useDialog.setState({ current: undefined });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('App tabs layout persistence, placeholders & profile switching', () => {
  it('stores IDs only for App tabs and NEVER persists url or title into layout on navigation', async () => {
    fakeBrowserApi();
    h = await mountPane({ app: 'console', profile: 'work' }, { webApps: CATALOG });
    await flush();

    expect(desktop!.browserCreates).toEqual([
      { viewId: 'a|p1', url: 'https://console.example.com/', profile: 'work', isApp: true, app: 'console' },
    ]);
    expect(pageTitle(h.view())).toBe('Console');

    // Emit navigation to a deeper path with a page title and advance past the 400ms dev-page sync debounce.
    vi.useFakeTimers();
    try {
      await act(async () => {
        desktop!.emitNavState({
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
      desktop!.emitNavState({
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
    expect(rows.map((r) => r.textContent)).toEqual([t('browser.profile.default'), 'Work', 'Personal']);
    await click(rows.find((r) => r.textContent === 'Personal'));
    await flush();

    // Layout updated only `profile` (still no url/title) and recreated view in target session with live URL.
    expect(h.view().profile).toBe('personal');
    expect(h.view().url).toBeUndefined();
    expect(h.view().title).toBeUndefined();
    expect(desktop!.browserCreates.at(-1)).toEqual({
      viewId: 'a|p1',
      url: 'https://console.example.com/billing',
      profile: 'personal',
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
    expect(desktop!.browserCreates).toHaveLength(0);
    await click(h.host.querySelector('[data-testid="browser-open-default-profile"]'));
    await flush();
    expect(h.view().app).toBeUndefined();
    expect(h.view().profile).toBeUndefined();
    h.unmount();

    // Unknown Profile ID on a known App
    h = await mountPane({ app: 'console', profile: 'ghost-profile' }, { webApps: CATALOG });
    await flush();
    expect(h.host.querySelector('[data-testid="browser-unknown-profile"]')?.textContent).toContain('ghost-profile');
    expect(desktop!.browserCreates).toHaveLength(0);
    // The cover offers the profiles (Default first) and opens the one chosen.
    const choice = h.host.querySelector<HTMLButtonElement>('[data-testid="browser-unknown-profile"] .browser-profile')!;
    expect(choice.textContent).toBe(t('browser.profile.default'));
    await click(choice);
    await click([...document.querySelectorAll<HTMLElement>('.picker [role="option"]')].find((r) => r.textContent === 'Personal'));
    await click(h.host.querySelector('[data-testid="browser-open-profile"]'));
    await flush();
    expect(h.view().profile).toBe('personal');
    expect(desktop!.browserCreates.at(-1)).toEqual({
      viewId: 'a|p1',
      url: 'https://console.example.com/',
      profile: 'personal',
      isApp: true,
      app: 'console',
    });
    h.unmount();

    // Opened with the Default profile (`profile: ''` overrides App's default 'work').
    h = await mountPane({ app: 'console', profile: 'ghost-profile' }, { webApps: CATALOG });
    await flush();
    await click(h.host.querySelector('[data-testid="browser-open-profile"]'));
    await flush();
    expect(desktop!.browserCreates.at(-1)).toEqual({
      viewId: 'a|p1',
      url: 'https://console.example.com/',
      isApp: true,
      app: 'console',
    });
    h.unmount();

    // A view-only page changes no tab's profile: both say why.
    h = await mountPane({ app: 'console', profile: 'ghost-profile' }, { webApps: CATALOG });
    await act(async () => useStore.getState().setViewOnly(true));
    await flush();
    const cover = h.host.querySelector<HTMLElement>('[data-testid="browser-unknown-profile"]')!;
    const select = cover.querySelector<HTMLElement>('.browser-profile')!;
    const openWith = cover.querySelector<HTMLElement>('[data-testid="browser-open-profile"]')!;
    expect(select.getAttribute('aria-disabled')).toBe('true');
    expect(openWith.getAttribute('aria-disabled')).toBe('true');
    expect(tooltipText(openWith)).toBe(t('ui.disabled.viewOnly'));
    const created = desktop!.browserCreates.length;
    await click(select);
    expect(document.querySelector('.picker [role="option"]')).toBeNull();
    await click(openWith);
    await flush();
    expect(h.view().profile).toBe('ghost-profile');
    expect(desktop!.browserCreates).toHaveLength(created);
    await act(async () => useStore.getState().setViewOnly(false));
  });

  it('returns matching profile color indicator for Browser tab headers', async () => {
    seedCatalog();
    let indicator: { color: string; title?: string } | undefined;
    function Probe({ view }: { view: L.PluginView }) {
      indicator = useBrowserTabIndicator('a', view);
      return null;
    }
    extraHost = document.createElement('div');
    document.body.append(extraHost);
    extraRoot = createRoot(extraHost);
    await act(async () =>
      extraRoot!.render(createElement(Probe, { view: { id: 'p1', plugin: 'browser', kind: 'page', app: 'console', profile: 'work' } })),
    );
    expect(indicator).toEqual({ color: '#3b82f6', title: 'Work' });
  });
});

describe('WebAppsSidebar launcher & deduplicated tab focus', () => {
  it('hides sidebar section when hostCaps().webApps is false', async () => {
    desktop!.uninstall();
    extraHost = document.createElement('div');
    document.body.append(extraHost);
    extraRoot = createRoot(extraHost);
    await act(async () => extraRoot!.render(createElement(WebAppsSidebar)));
    expect(extraHost.querySelector('[data-testid="webapps-sidebar"]')).toBeNull();
  });

  it('opens App with default profile (IDs only), focuses existing matching App+profile tab, and supports context menu', async () => {
    fakeBrowserApi();
    h = await mountPane({ url: '' }, { webApps: CATALOG });
    await flush();

    extraHost = document.createElement('div');
    document.body.append(extraHost);
    extraRoot = createRoot(extraHost);
    await act(async () => extraRoot!.render(createElement(WebAppsSidebar)));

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
      t('browser.webApps.openApp'),
      t('browser.webApps.openWithProfile'),
      t('browser.openOutside'),
      t('browser.copyAddress'),
      t('browser.webApps.edit'),
      t('browser.webApps.remove'),
      t('ui.selection.select'),
    ]);
    expect(entries[1].submenu?.filter(isItem).map((e) => e.label)).toEqual([t('browser.profile.default'), 'Work', 'Personal']);
    // Edit opens Settings at this app.
    await act(async () => entries[4].run!());
    expect(useStore.getState().settingsTab?.view).toMatchObject({ page: WEBAPPS_PAGE, row: webAppRow('app', 'console') });
    await act(async () => useStore.getState().openSettings(false));
  });

  it('selects apps with Ctrl and Shift without opening them, removes them with one Undo, and renames one in place', async () => {
    const calls = fakeBrowserApi();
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
    extraHost = document.createElement('div');
    document.body.append(extraHost);
    extraRoot = createRoot(extraHost);
    await act(async () => extraRoot!.render(createElement(WebAppsSidebar)));
    // The kit's List: its rows carry their ids.
    const items = () => [...extraHost!.querySelectorAll<HTMLElement>('[data-testid="webapps-sidebar"] [role="row"][data-sel-id]')];
    const tabs = h.layout().workspaces[0].tabs.length;
    const ids = items().map((b) => b.dataset.selId);
    await act(async () => void items()[0].dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true })));
    await act(async () => void items()[1].dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true })));
    expect(h.layout().workspaces[0].tabs.length).toBe(tabs);
    expect(items().filter((b) => b.getAttribute('aria-selected') === 'true')).toHaveLength(2);
    await act(async () => void items()[1].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
    const menu = (useMenu.getState().menu?.entries ?? []).filter(isItem);
    expect(menu.map((e) => e.label)).toEqual([t('browser.webApps.removeN', { n: 2 }), t('ui.selection.select')]);
    await act(async () => menu[0].run!());
    await flush();
    const put = () => calls.filter((c) => c.method === 'PUT').at(-1)?.body as { apps: { id: string }[] };
    expect(put().apps.map((a) => a.id)).toEqual(ids.slice(2));
    const undo = useStore.getState().toasts.at(-1)!;
    expect(undo.msg).toBe(t('browser.webApps.removedN', { n: 2 }));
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
    const input = extraHost!.querySelector<HTMLInputElement>('.webapps-item-rename input, input.webapps-item-rename')!;
    expect(input).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'Cloud Console');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => void input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    await flush();
    expect(put().apps.find((a) => a.id === ids[0]) as { name?: string }).toMatchObject({ name: 'Cloud Console' });
  });
});

describe('the Web Apps section of the sidebar', () => {
  it('has a header of a panel: "+" adds an App in place, its menu and its empty space\'s offer it with Manage; rows say where an App is and whether a tab shows it', async () => {
    const calls = fakeBrowserApi();
    h = await mountPane({ url: '' }, { webApps: { apps: [], profiles: [] } });
    await flush();
    extraHost = document.createElement('div');
    document.body.append(extraHost);
    extraRoot = createRoot(extraHost);
    await act(async () => extraRoot!.render(createElement(WebAppsSidebar)));
    const section = extraHost.querySelector<HTMLElement>('[data-testid="webapps-sidebar"]')!;
    // Empty: the next step, Add Web App.
    expect(section.textContent).toContain(t('browser.webApps.empty'));
    expect([...section.querySelectorAll('.empty-note button')].map((b) => b.textContent)).toEqual([t('browser.webApps.addApp')]);
    // Its title's menu.
    await act(
      async () =>
        void section
          .querySelector('.webapps-sidebar-head')!
          .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })),
    );
    expect((useMenu.getState().menu?.entries ?? []).filter(isItem).map((e) => e.label)).toEqual([
      t('browser.webApps.addApp'),
      t('browser.webApps.manage'),
    ]);
    closeMenu(false);
    // "+" is the kit's icon button, as in every panel, and opens the form in place.
    const plus = section.querySelector<HTMLButtonElement>('[data-testid="webapps-sidebar-add"]')!;
    expect(plus.classList.contains('ui-icon-button')).toBe(true);
    await act(async () => plus.click());
    const form = document.querySelector<HTMLFormElement>('.ui-inline-form-popover form')!;
    const [name, url] = [...form.querySelectorAll<HTMLInputElement>('input')];
    const typeIn = (el: HTMLInputElement, v: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, v);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      });
    await typeIn(name, 'Dev server');
    await typeIn(url, 'http://localhost:3000/app');
    await act(async () => void url.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
    await flush();
    const put = calls.filter((c) => c.method === 'PUT').at(-1)?.body as { apps: WebApp[] };
    expect(put.apps).toEqual([{ id: 'dev-server', name: 'Dev server', url: 'http://localhost:3000/app' }]);
    expect(document.querySelector('.ui-inline-form-popover')).toBeNull();
    // Its row: the name, where it is, no dot until a tab shows it.
    const row = () => section.querySelector<HTMLElement>('[data-testid="webapp-launch-dev-server"]')!;
    expect(row().querySelector('.webapps-item-place')?.textContent).toBe('localhost:3000');
    expect(row().querySelector('.ui-dot')).toBeNull();
    await click(row());
    await flush();
    expect(row().querySelector('.ui-dot')).not.toBeNull();
  });
});

describe('WebAppsSettings & 4-step delete-profile flow', () => {
  it('executes 4-step delete-profile flow: confirm with affected apps/tabs -> reassign apps -> deletePartition -> deleted state on open tab', async () => {
    const savedDocs: Array<{ apps: unknown[]; profiles: unknown[] }> = [];
    fakeBrowserApi({
      putWebApps: (body) => {
        savedDocs.push(body as { apps: unknown[]; profiles: unknown[] });
        return json({ ...body, rev: savedDocs.length + 1 });
      },
    });
    // Mount an open App tab using profile 'work'.
    h = await mountPane({ app: 'console', profile: 'work' }, { webApps: CATALOG });
    await flush();

    // Mount Settings page.
    extraHost = document.createElement('div');
    document.body.append(extraHost);
    extraRoot = createRoot(extraHost);
    await act(async () => extraRoot!.render(createElement(WebAppsSettings, { viewOnly: false, visit: 1, section: () => null })));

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

    // Step 2: Console app reassigned to Default (no `profile`) and saved via PUT /api/web-apps + syncProfiles.
    expect(savedDocs).toHaveLength(1);
    expect(savedDocs[0].profiles).toEqual([PERSONAL]);
    expect(savedDocs[0].apps).toEqual([{ id: 'console', name: 'Console', url: 'https://console.example.com/' }]);
    expect(desktop!.profileSyncs).toBeGreaterThanOrEqual(1);

    // Step 3: deletePartition called for 'work'.
    expect(desktop!.profileDeletes).toEqual(['work']);

    // Step 4: open tab using deleted profile shows "This profile was deleted." state.
    expect(h.host.querySelector('[data-testid="browser-deleted-profile"]')?.textContent).toContain(t('browser.profile.deleted'));
    expect(h.host.querySelector('[data-testid="browser-open-profile"]')).not.toBeNull();

    // Re-creating a profile with the same ID ('work') clears stale deletedProfiles
    // and allows tabs using 'work' to load cleanly again.
    await click(extraHost.querySelector('[data-testid="webapps-add-profile"]'));
    const form = extraHost.querySelector<HTMLFormElement>('[data-testid="webapps-profile-form"]')!;
    const nameInput = form.querySelector<HTMLInputElement>('input[type="text"]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(nameInput, 'Work');
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));
      nameInput.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();

    expect(useWebApps.getState().deletedProfiles['work']).toBeUndefined();
    expect(h.host.querySelector('[data-testid="browser-deleted-profile"]')).toBeNull();
    expect(desktop!.browserCreates.at(-1)).toEqual({
      viewId: 'a|p1',
      url: 'https://console.example.com/',
      profile: 'work',
      isApp: true,
      app: 'console',
    });
  });

  it('removes an App at once, with Undo that puts it back where it was', async () => {
    const savedDocs: Array<{ apps: unknown[]; profiles: unknown[] }> = [];
    fakeBrowserApi({
      putWebApps: (body) => {
        savedDocs.push(body as { apps: unknown[]; profiles: unknown[] });
        return json({ ...body, rev: savedDocs.length + 1 });
      },
    });
    seedCatalog();
    useStore.setState({ toasts: [] });
    extraHost = document.createElement('div');
    document.body.append(extraHost);
    extraRoot = createRoot(extraHost);
    await act(async () => extraRoot!.render(createElement(WebAppsSettings, { viewOnly: false, visit: 1, section: () => null })));
    const remove = () =>
      extraHost!.querySelector<HTMLButtonElement>('[data-testid="webapps-app-detail"][data-app="console"] [data-action="remove"]');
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
    expect(toast?.msg).toBe(t('browser.webApps.removed', { name: 'Console' }));
    await act(async () => toast!.action!.run());
    await flush();
    expect(savedDocs).toHaveLength(2);
    expect((savedDocs[1].apps as WebApp[]).map((a) => a.id)).toEqual(['console']);
  });

  it("clears a profile's site data, the Default one's too, only once confirmed", async () => {
    fakeBrowserApi();
    seedCatalog();
    extraHost = document.createElement('div');
    document.body.append(extraHost);
    extraRoot = createRoot(extraHost);
    await act(async () => extraRoot!.render(createElement(WebAppsSettings, { viewOnly: false, visit: 1, section: () => null })));
    await click(extraHost.querySelector('[data-testid="webapps-clear-data-default"]'));
    let dlg = useDialog.getState().current;
    expect(dlg).toMatchObject({
      kind: 'confirm',
      title: t('browser.webApps.clearDataTitle', { profile: t('browser.profile.default') }),
      danger: true,
    });
    await act(async () => {
      if (dlg?.kind === 'confirm') dlg.resolve(false);
    });
    await flush();
    expect(desktop!.profileClears).toEqual([]);
    await click(extraHost.querySelector('[data-testid="webapps-select-profile-work"]'));
    await click(extraHost.querySelector('[data-testid="webapps-profile-detail"][data-profile="work"] [data-action="clearData"]'));
    dlg = useDialog.getState().current;
    await act(async () => {
      if (dlg?.kind === 'confirm') dlg.resolve(true);
    });
    await flush();
    expect(desktop!.profileClears).toEqual(['work']);
  });

  it('enforces 64/64 limits for profiles and Web Apps', async () => {
    fakeBrowserApi();
    const maxProfiles = Array.from({ length: MAX_WEB_PROFILES }, (_, i) => ({ id: `p${i}`, name: `P${i}`, color: '#3b82f6' }));
    const maxApps = Array.from({ length: MAX_WEB_APPS }, (_, i) => ({ id: `a${i}`, name: `A${i}`, url: `https://a${i}.example.com/` }));
    seedCatalog(maxApps, maxProfiles);

    extraHost = document.createElement('div');
    document.body.append(extraHost);
    extraRoot = createRoot(extraHost);
    await act(async () => extraRoot!.render(createElement(WebAppsSettings, { viewOnly: false, visit: 1, section: () => null })));

    // Full: Add says why it cannot act.
    expect(extraHost.querySelector('[data-testid="webapps-add-profile"]')!.getAttribute('aria-disabled')).toBe('true');
    expect(extraHost.querySelector('[data-testid="webapps-add-app"]')!.getAttribute('aria-disabled')).toBe('true');
  });

  it('consolidates Web Apps inside BrowserSettingsPage with deep links from webApps and webapps', async () => {
    fakeBrowserApi();
    seedCatalog();
    // Web Apps is no longer registered as a standalone top-level core page.
    expect(useCorePages.getState().list.some((p) => p.id === 'webApps' || p.id === 'webapps')).toBe(false);

    definePlugins([browserPlugin]);
    useSettings.setState({
      loaded: true,
      sections: [{ id: 'browser', order: 65, plugin: 'browser' }],
      defs: [
        {
          key: 'browser.openLinks',
          type: 'enum',
          enum: ['loopback', 'all', 'external'],
          default: 'loopback',
          owner: 'ui',
          scope: 'app',
          section: 'browser',
          order: 10,
        },
      ],
      values: { 'browser.openLinks': { value: 'loopback', source: 'default' } },
      problems: [],
      file: '',
      uiFile: '',
    });

    try {
      extraHost = document.createElement('div');
      document.body.append(extraHost);
      extraRoot = createRoot(extraHost);

      // Deep link openSettings({ page: 'webapps' }) opens Browser -> Web Apps & Profiles tab directly.
      await act(async () => {
        useStore.getState().openSettings({ page: 'webapps' });
        extraRoot!.render(createElement(SettingsPage));
      });
      await flush();
      expect(extraHost.querySelector('.settings-nav button.on')?.getAttribute('data-page')).toBe('browser');
      expect(extraHost.querySelector('[role="tab"][data-value="webApps"]')?.getAttribute('aria-selected')).toBe('true');
      expect(extraHost.querySelector('[data-testid="webapps-settings"]')).not.toBeNull();

      // Switching to General tab shows Browser settings rows.
      await click(extraHost.querySelector('[role="tab"][data-value="general"]'));
      expect(extraHost.querySelector('[data-key="browser.openLinks"]')).not.toBeNull();
      expect(extraHost.querySelector('[data-testid="webapps-settings"]')).toBeNull();

      // Deep link openSettings({ page: 'webApps' }) switches back to Web Apps & Profiles tab.
      await act(async () => useStore.getState().openSettings({ page: 'webApps' }));
      await flush();
      expect(extraHost.querySelector('[data-testid="webapps-settings"]')).not.toBeNull();

      // Non-desktop client hides Web Apps tabs and renders general Browser settings directly.
      desktop!.uninstall();
      await act(async () =>
        extraRoot!.render(
          createElement(BrowserSettingsPage, {
            viewOnly: false,
            defs: [],
            rows: () => createElement('div', { 'data-testid': 'general-rows' }),
            visit: 0,
          }),
        ),
      );
      expect(extraHost.querySelector('[role="tab"][data-value="webApps"]')).toBeNull();
      expect(extraHost.querySelector('[data-testid="general-rows"]')).not.toBeNull();
    } finally {
      act(() => useStore.getState().openSettings(false));
    }
  });
});
