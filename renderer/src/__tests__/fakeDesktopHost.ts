import type { ProxyRule } from '@workspace/desktop-contract';
import {
  createDesktopHost,
  setHostForTest,
  type BrowserCreateOptions,
  type BrowserFindInPageArgs,
  type BrowserFoundInPageEvent,
  type BrowserNavState,
  type BrowserPopupClosed,
  type BrowserPopupOpen,
  type BrowserShortcutEvent,
  type BrowserStopFindAction,
  type BrowserViewFocus,
  type BrowserViewResult,
  type DesktopHubs,
  type HostPorts,
  type HubListSnapshot,
  type HubPairProgress,
  type HubStatusEvent,
  type ViewRect,
  type VscodeOpenArgs,
  type VscodeViewFocus,
  type WebAppIconUpdate,
  type WebAppsCatalogSnapshot,
  type WebAppsReadResult,
  type WebAppsSaveRequest,
  type WebAppsSaveResult,
} from '../host';

function event<T>() {
  const listeners = new Set<(value: T) => void>();
  return {
    subscribe(fn: (value: T) => void) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    emit(value: T) {
      for (const fn of listeners) fn(value);
    },
  };
}

export function installHubShell(snapshot: HubListSnapshot, overrides: Partial<DesktopHubs> = {}) {
  const status = event<HubStatusEvent>();
  const progress = event<HubPairProgress>();
  const hubs: DesktopHubs = {
    list: async () => snapshot,
    pairSsh: async () => ({ ok: false, error: 'ssh_failed' }),
    remove: async () => true,
    reconnect: async () => true,
    switchWindowHub: async () => true,
    setNotifications: async () => true,
    onStatus: status.subscribe,
    onPairProgress: progress.subscribe,
    ...overrides,
  };
  setHostForTest(createDesktopHost({ mode: snapshot.activeHubId === 'local' ? 'local' : 'remote', hubs }));
  return { hubs, emitStatus: status.emit, emitPairProgress: progress.emit, uninstall: () => setHostForTest(undefined) };
}

export interface FakeDesktopHost {
  ports: HostPorts;
  browserCreates: BrowserCreateOptions[];
  browserPlaces: Array<{ viewId: string; rect: ViewRect | null }>;
  browserNavigates: Array<{ viewId: string; url: string }>;
  browserReloads: string[];
  browserBacks: string[];
  browserForwards: string[];
  browserDevtools: string[];
  browserShortcuts: string[][];
  browserDestroys: string[];
  browserClosePopups: string[];
  browserFocuses: string[];
  browserFindInPages: BrowserFindInPageArgs[];
  browserStopFindInPages: Array<{ viewId: string; action?: BrowserStopFindAction }>;
  profileDeletes: string[];
  /** Profiles whose site data was cleared ('' the Default one). */
  profileClears: string[];
  /** The Web Apps documents saved, in order. */
  catalogSaves: WebAppsSaveRequest[];
  /** What the fake shell answers a read and a save of the Web Apps catalog
   * with (default: an empty catalog, and every save taken). */
  catalogRead: () => WebAppsReadResult | Promise<WebAppsReadResult>;
  catalogSave: (request: WebAppsSaveRequest) => WebAppsSaveResult | Promise<WebAppsSaveResult>;
  emitCatalogChanged(rev: number): void;
  /** Detected Web App icons the fake main process holds (app id -> data URL). */
  appIcons: Map<string, string>;
  vscodeOpens: VscodeOpenArgs[];
  vscodePlaces: Array<{ viewId: string; rect: ViewRect | null }>;
  vscodeDestroys: string[];
  vscodeFocuses: string[];
  /** Live native browser views currently registered in this window (mirrors BrowserHost). */
  liveBrowserViews: Set<string>;
  createResult: (opts: BrowserCreateOptions) => BrowserViewResult;
  emitNavState(st: BrowserNavState): void;
  /** The shell's proxy rules; this window's hub is 'local'. */
  proxyRules: ProxyRule[];
  emitProxyRulesChanged(): void;
  emitPopupOpen(ev: BrowserPopupOpen): void;
  emitPopupClosed(ev: BrowserPopupClosed): void;
  emitViewFocus(ev: BrowserViewFocus): void;
  emitShortcut(ev: BrowserShortcutEvent): void;
  emitFoundInPage(ev: BrowserFoundInPageEvent): void;
  emitVscodeFocus(ev: VscodeViewFocus): void;
  emitAppIcon(ev: WebAppIconUpdate): void;
  install(): void;
  uninstall(): void;
}

/** Creates an in-memory desktop HostPorts with nativeBrowser, webApps, profiles,
 * and isolatedVscode enabled for deterministic unit testing. */
export function createFakeDesktopHost(): FakeDesktopHost {
  const nav = event<BrowserNavState>();
  const proxyChanged = event<void>();
  const changeRules = async (next: ProxyRule[]) => {
    fake.proxyRules = next;
    proxyChanged.emit();
    return { ok: true } as const;
  };
  const popupOpen = event<BrowserPopupOpen>();
  const popupClosed = event<BrowserPopupClosed>();
  const viewFocus = event<BrowserViewFocus>();
  const shortcut = event<BrowserShortcutEvent>();
  const foundInPage = event<BrowserFoundInPageEvent>();
  const vscodeFocus = event<VscodeViewFocus>();
  const appIcon = event<WebAppIconUpdate>();
  const catalogChanged = event<number>();
  let rev = 0;

  async function open(opts: BrowserCreateOptions) {
    fake.browserCreates.push(opts);
    const res = fake.createResult(opts);
    if (res.ok) fake.liveBrowserViews.add(opts.viewId);
    return res;
  }
  const fake: FakeDesktopHost = {
    browserCreates: [],
    browserPlaces: [],
    browserNavigates: [],
    browserReloads: [],
    browserBacks: [],
    browserForwards: [],
    browserDevtools: [],
    browserShortcuts: [],
    browserDestroys: [],
    browserClosePopups: [],
    browserFocuses: [],
    browserFindInPages: [],
    browserStopFindInPages: [],
    profileDeletes: [],
    profileClears: [],
    catalogSaves: [],
    catalogRead: () => ({ ok: true, catalog: { version: 1, apps: [], profiles: [], rev, digest: '0'.repeat(64) } }),
    catalogSave: ({ version, apps, profiles }) => ({
      ok: true,
      catalog: {
        version,
        apps: apps as WebAppsCatalogSnapshot['apps'],
        profiles: profiles as WebAppsCatalogSnapshot['profiles'],
        rev: ++rev,
        digest: rev.toString(16).padStart(64, '0'),
      },
    }),
    emitCatalogChanged: catalogChanged.emit,
    appIcons: new Map<string, string>(),
    vscodeOpens: [],
    vscodePlaces: [],
    vscodeDestroys: [],
    vscodeFocuses: [],
    liveBrowserViews: new Set<string>(),
    createResult: () => ({ ok: true }),
    emitNavState: nav.emit,
    proxyRules: [],
    emitProxyRulesChanged: proxyChanged.emit,
    emitPopupOpen: popupOpen.emit,
    emitPopupClosed: popupClosed.emit,
    emitViewFocus: viewFocus.emit,
    emitShortcut: shortcut.emit,
    emitFoundInPage: foundInPage.emit,
    emitVscodeFocus: vscodeFocus.emit,
    emitAppIcon(ev) {
      fake.appIcons.set(ev.app, ev.icon);
      appIcon.emit(ev);
    },
    install() {
      setHostForTest(fake.ports);
    },
    uninstall() {
      setHostForTest(undefined);
    },
    ports: {
      ...createDesktopHost(),
      mode: 'local',
      browser: {
        available: true,
        nativeView: true,
        canTrackKeyUp: true,
        create: open,
        open,
        place(viewId, rect) {
          fake.browserPlaces.push({ viewId, rect });
        },
        async navigate(viewId, url) {
          fake.browserNavigates.push({ viewId, url });
          return { ok: true };
        },
        goBack(viewId) {
          fake.browserBacks.push(viewId);
        },
        goForward(viewId) {
          fake.browserForwards.push(viewId);
        },
        reload(viewId) {
          fake.browserReloads.push(viewId);
        },
        stop() {},
        async devtools(viewId) {
          fake.browserDevtools.push(viewId);
          return true;
        },
        setShortcuts(strokes) {
          fake.browserShortcuts.push([...strokes]);
        },
        destroy(viewId) {
          fake.browserDestroys.push(viewId);
          fake.liveBrowserViews.delete(viewId);
        },
        closePopup(viewId) {
          fake.browserClosePopups.push(viewId);
          fake.liveBrowserViews.delete(viewId);
        },
        focus(viewId) {
          fake.browserFocuses.push(viewId);
        },
        findInPage(args) {
          fake.browserFindInPages.push(args);
        },
        stopFindInPage(viewId, action) {
          fake.browserStopFindInPages.push({ viewId, ...(action ? { action } : {}) });
        },
        onKeyUp: () => () => {},
        onNavState: nav.subscribe,
        onPopupOpen: popupOpen.subscribe,
        onPopupClosed: popupClosed.subscribe,
        onViewFocus: viewFocus.subscribe,
        onShortcut: shortcut.subscribe,
        onFoundInPage: foundInPage.subscribe,
        proxyRules: async () => ({ ok: true, hubId: 'local', rules: [...fake.proxyRules] }),
        setProxyRule: ({ replaces, ...rule }) =>
          changeRules([...fake.proxyRules.filter((r) => r.pattern !== (replaces ?? rule.pattern)), { ...rule, hubId: 'local' }]),
        enableProxyRule: (pattern, enabled) => changeRules(fake.proxyRules.map((r) => (r.pattern === pattern ? { ...r, enabled } : r))),
        removeProxyRule: (pattern) => changeRules(fake.proxyRules.filter((r) => r.pattern !== pattern)),
        onProxyRulesChanged: proxyChanged.subscribe,
      },
      profiles: {
        available: true,
        canDeletePartition: true,
        async deletePartition(profileId) {
          fake.profileDeletes.push(profileId);
          return true;
        },
        canClearData: true,
        async clearData(target) {
          fake.profileClears.push(target && target.profileId);
          return true;
        },
        async catalog() {
          return fake.catalogRead();
        },
        async saveCatalog(request) {
          fake.catalogSaves.push(request);
          return fake.catalogSave(request);
        },
        onCatalogChanged: catalogChanged.subscribe,
        async appIcons() {
          return { icons: [...fake.appIcons.entries()].map(([app, icon]) => ({ app, icon })) };
        },
        onAppIcon: appIcon.subscribe,
      },
      vscode: {
        available: true,
        async open(opts) {
          fake.vscodeOpens.push(opts);
          return true;
        },
        place(viewId, rect) {
          fake.vscodePlaces.push({ viewId, rect });
        },
        destroy(viewId) {
          fake.vscodeDestroys.push(viewId);
        },
        focus(viewId) {
          fake.vscodeFocuses.push(viewId);
        },
        onFocus: vscodeFocus.subscribe,
        onCrash() {
          return () => {};
        },
      },
    },
  };

  return fake;
}
