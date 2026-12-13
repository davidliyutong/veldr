// Shared by the browser plugin's tests: a machine with a layout holding a
// browser pane, the pane and the frame layer rendered as the app does,
// fake hub routes, and a fake desktop HostPorts builder for native
// WebContentsView / Profiles / VS Code testing.

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { vi } from 'vitest';
import { useStore } from '../state/store';
import { useTerms } from '../state/terms';
import type { MachineState } from '../lib/machine';
import * as L from '../workbench/layout';
import { definePlugins } from '../plugins/registry';
import { browserPlugin } from '../plugins/browser';
import { PaneHeader } from '../components/PaneHeader';
import { PluginPane } from '../components/PluginPane';
import { BrowserLayer } from '../plugins/browser/BrowserLayer';
import { resetFrames } from '../plugins/browser/frames';
import { resetListening } from '../plugins/browser/listening';
import { grantForward, resetGrants, useForwards } from '../plugins/browser/api';
import { resetWebApps, useWebApps, type WebApp, type WebProfile } from '../plugins/browser/webApps';
import { resetNativeViews } from '../lib/nativeViews';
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
  type HostPorts,
  type ViewRect,
  type VscodeOpenArgs,
  type VscodeViewFocus,
  type WebAppIconUpdate,
} from '../host';
import { FakeHub, settle } from './fakeTerms';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

export interface Call {
  method: string;
  url: string;
  body?: Record<string, unknown>;
}

/** What the hub answers; a function may return a promise or throw. */
export interface Routes {
  forward?: (body: { port: number }) => Response | Promise<Response>;
  setForward?: (port: number, body: Record<string, unknown>) => Response | Promise<Response>;
  listening?: (probe: boolean, url: string) => Response;
  stopProcess?: (port: number, body: Record<string, unknown>) => Response | Promise<Response>;
  forwards?: () => Response;
  stop?: (port: number) => Response;
  getWebApps?: () => Response;
  putWebApps?: (body: Record<string, unknown>) => Response;
}

export const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

export function fakeBrowserApi(routes: Routes = {}) {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const u = String(url);
    calls.push({ method, url: u, body });
    if (u.endsWith('/api/web-apps') && method === 'GET') {
      return routes.getWebApps ? routes.getWebApps() : json({ version: 1, apps: [], profiles: [], rev: 0 });
    }
    if (u.endsWith('/api/web-apps') && method === 'PUT') {
      return routes.putWebApps ? routes.putWebApps(body) : json({ ...body, rev: 1 });
    }
    if (u.endsWith('/p/browser/forwards') && method === 'POST') {
      return routes.forward ? routes.forward(body) : json({ m: 'a', port: body.port, local: body.port, created: '', connections: 0 });
    }
    const putMatch = /\/p\/browser\/forwards\/(\d+)$/.exec(u);
    if (putMatch && method === 'PUT') {
      const port = Number(putMatch[1]);
      return routes.setForward
        ? routes.setForward(port, body)
        : json({
            m: 'a',
            port,
            local: (body?.local as number | undefined) ?? port,
            mode: body?.mode ?? 'manual',
            label: body?.label ?? undefined,
            created: '',
            connections: 0,
          });
    }
    const delMatch = /\/p\/browser\/forwards\/(\d+)$/.exec(u);
    if (delMatch && method === 'DELETE') {
      return routes.stop ? routes.stop(Number(delMatch[1])) : json({ ok: true });
    }
    const stopMatch = /\/p\/browser\/listening\/(\d+)\/stop$/.exec(u);
    if (stopMatch && method === 'POST') {
      return routes.stopProcess ? routes.stopProcess(Number(stopMatch[1]), body) : json({ ok: true, pid: body?.pid });
    }
    if (u.includes('/p/browser/listening')) {
      const probe = u.includes('probe=1');
      return routes.listening ? routes.listening(probe, u) : json({ ports: [] });
    }
    if (u.endsWith('/p/browser/forwards')) {
      return routes.forwards ? routes.forwards() : json({ forwards: [], available: true, rev: 0 });
    }
    return json({ error: 'unknown' }, 404);
  });
  return calls;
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
  browserReparents: Array<{ viewId: string; target: unknown }>;
  profileDeletes: string[];
  /** Profiles whose site data was cleared ('' the Default one). */
  profileClears: string[];
  profileSyncs: number;
  /** Detected Web App icons the fake main process holds (app id -> data URL). */
  appIcons: Map<string, string>;
  vscodeOpens: VscodeOpenArgs[];
  vscodePlaces: Array<{ viewId: string; rect: ViewRect | null }>;
  vscodeDestroys: string[];
  vscodeFocuses: string[];
  /** Live native browser views currently registered in this window (mirrors BrowserHost). */
  liveBrowserViews: Set<string>;
  createResult: (opts: BrowserCreateOptions) => BrowserViewResult;
  reparentResult: boolean | ((args: { viewId: string; target: unknown }) => boolean);
  emitNavState(st: BrowserNavState): void;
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
  const navListeners = new Set<(st: BrowserNavState) => void>();
  const popupOpenListeners = new Set<(ev: BrowserPopupOpen) => void>();
  const popupClosedListeners = new Set<(ev: BrowserPopupClosed) => void>();
  const viewFocusListeners = new Set<(ev: BrowserViewFocus) => void>();
  const shortcutListeners = new Set<(ev: BrowserShortcutEvent) => void>();
  const foundInPageListeners = new Set<(ev: BrowserFoundInPageEvent) => void>();
  const vscodeFocusListeners = new Set<(ev: VscodeViewFocus) => void>();
  const appIconListeners = new Set<(ev: WebAppIconUpdate) => void>();

  const base = createDesktopHost();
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
    browserReparents: [],
    profileDeletes: [],
    profileClears: [],
    profileSyncs: 0,
    appIcons: new Map<string, string>(),
    vscodeOpens: [],
    vscodePlaces: [],
    vscodeDestroys: [],
    vscodeFocuses: [],
    liveBrowserViews: new Set<string>(),
    createResult: () => ({ ok: true }),
    // Mirror real desktop/src/browserHost.ts:495: reparent({ window: 'self' })
    // returns true whenever `viewId` is still registered in this window.
    reparentResult: (args) => fake.liveBrowserViews.has(args.viewId),
    emitNavState(st) {
      for (const fn of navListeners) fn(st);
    },
    emitPopupOpen(ev) {
      for (const fn of popupOpenListeners) fn(ev);
    },
    emitPopupClosed(ev) {
      for (const fn of popupClosedListeners) fn(ev);
    },
    emitViewFocus(ev) {
      for (const fn of viewFocusListeners) fn(ev);
    },
    emitShortcut(ev) {
      for (const fn of shortcutListeners) fn(ev);
    },
    emitFoundInPage(ev) {
      for (const fn of foundInPageListeners) fn(ev);
    },
    emitVscodeFocus(ev) {
      for (const fn of vscodeFocusListeners) fn(ev);
    },
    emitAppIcon(ev) {
      fake.appIcons.set(ev.app, ev.icon);
      for (const fn of appIconListeners) fn(ev);
    },
    ports: null as unknown as HostPorts,
    install() {
      setHostForTest(fake.ports);
    },
    uninstall() {
      setHostForTest(undefined);
    },
  };

  fake.ports = {
    ...base,
    mode: 'local',
    browser: {
      available: true,
      nativeView: true,
      canTrackKeyUp: true,
      async create(opts) {
        fake.browserCreates.push(opts);
        const res = fake.createResult(opts);
        if (res.ok) fake.liveBrowserViews.add(opts.viewId);
        return res;
      },
      async open(opts) {
        fake.browserCreates.push(opts);
        const res = fake.createResult(opts);
        if (res.ok) fake.liveBrowserViews.add(opts.viewId);
        return res;
      },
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
      async reparent(args) {
        fake.browserReparents.push(args);
        return typeof fake.reparentResult === 'function' ? fake.reparentResult(args) : fake.reparentResult;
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
      onNavState(fn) {
        navListeners.add(fn);
        return () => navListeners.delete(fn);
      },
      onPopupOpen(fn) {
        popupOpenListeners.add(fn);
        return () => popupOpenListeners.delete(fn);
      },
      onPopupClosed(fn) {
        popupClosedListeners.add(fn);
        return () => popupClosedListeners.delete(fn);
      },
      onViewFocus(fn) {
        viewFocusListeners.add(fn);
        return () => viewFocusListeners.delete(fn);
      },
      onShortcut(fn) {
        shortcutListeners.add(fn);
        return () => shortcutListeners.delete(fn);
      },
      onFoundInPage(fn) {
        foundInPageListeners.add(fn);
        return () => foundInPageListeners.delete(fn);
      },
    },
    profiles: {
      available: true,
      canDeletePartition: true,
      async deletePartition(profileId) {
        fake.profileDeletes.push(profileId);
        return true;
      },
      canClearData: true,
      async clearData(profileId) {
        fake.profileClears.push(profileId);
        return true;
      },
      async syncProfiles() {
        fake.profileSyncs++;
        return { ok: true, profiles: [] };
      },
      async appIcons() {
        return { icons: [...fake.appIcons.entries()].map(([app, icon]) => ({ app, icon })) };
      },
      onAppIcon(fn) {
        appIconListeners.add(fn);
        return () => appIconListeners.delete(fn);
      },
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
      async reparent() {
        return false;
      },
      onFocus(fn) {
        vscodeFocusListeners.add(fn);
        return () => vscodeFocusListeners.delete(fn);
      },
      onCrash() {
        return () => {};
      },
    },
  };

  return fake;
}

export interface Harness {
  hub: FakeHub;
  host: HTMLElement;
  root: Root;
  view(): L.PluginView;
  /** The layout of machine a. */
  layout(): L.Layout;
  unmount(): void;
}

/** The pane while its tab is the one shown, as the workspace draws it (its
 * header, where the page's actions are, and its body), and the frame layer,
 * which is always there. */
function Host() {
  const layout = useTerms((s) => s.machines.a?.layout);
  const leaf = layout && L.findLeaf(layout, 'view:p1');
  const tab = layout && L.selectedTab(layout);
  const on = leaf && L.isPluginLeaf(leaf) && tab && L.panesOf(tab.root).includes('view:p1');
  return createElement(
    'div',
    null,
    on ? createElement(PaneHeader, { m: 'a', pane: 'view:p1', leaf, ws: 'w1', focused: true, zoomed: false }) : null,
    on ? createElement(PluginPane, { m: 'a', pane: 'view:p1', view: leaf.view, focused: true }) : null,
    createElement(BrowserLayer),
  );
}

/** Machine a (an ssh machine called Box) whose only tab, after a
 * terminal's, is a browser pane with these fields; rendered. */
export async function mountPane(
  fields: Record<string, unknown>,
  opts: { asked?: boolean; webApps?: { apps?: WebApp[]; profiles?: WebProfile[] } } = {},
): Promise<Harness> {
  resetFrames();
  resetGrants();
  resetListening();
  if (opts.webApps) {
    useWebApps.setState({
      apps: opts.webApps.apps ?? [],
      profiles: opts.webApps.profiles ?? [],
      rev: 1,
      loaded: true,
      deletedProfiles: {},
    });
  } else {
    resetWebApps();
    useWebApps.setState({ loaded: true });
  }
  resetNativeViews();
  if (opts.asked && typeof fields.m === 'string' && typeof fields.port === 'number') grantForward(fields.m, fields.port);
  useForwards.setState({ forwards: [], available: undefined, rev: 0 });
  definePlugins([browserPlugin]);
  const hub = new FakeHub();
  hub.machine('a', [FakeHub.term('s1')], {
    version: 1,
    workspaces: [
      {
        id: 'w1',
        name: '',
        cwd: '',
        tabs: [
          { root: { terminal: 's1' }, focused: 's1' },
          { root: { view: { id: 'p1', plugin: 'browser', kind: 'page', ...fields } }, focused: 'view:p1' },
        ],
        selected: 1,
      },
    ],
    selected: 0,
  });
  hub.install();
  const s = useStore.getState();
  s.setViewOnly(false);
  s.setMachines([{ id: 'a', label: 'Box', kind: 'ssh', status: 'ready', info: { home: '/home/u' } } as unknown as MachineState]);
  s.selectMachine('a');
  hub.model.subscribe('a');
  await settle();
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(Host)));
  return {
    hub,
    host,
    root,
    layout: () => hub.model.layout('a')!,
    view: () => {
      const leaf = L.findLeaf(hub.model.layout('a')!, 'view:p1');
      return (leaf as L.PluginLeaf).view;
    },
    unmount() {
      act(() => root.unmount());
      host.remove();
      resetNativeViews();
    },
  };
}

/** Lets promises and the model's writes settle. */
export const flush = () => act(async () => void (await settle()));

/** Types into the address field and presses Enter. */
export async function typeAddress(host: HTMLElement, text: string) {
  const input = host.querySelector<HTMLInputElement>('.browser-address')!;
  await act(async () => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    set.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => void input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  await settle();
  await flush();
}

export const click = (el: Element | null | undefined) => act(async () => void (el as HTMLElement).click());
