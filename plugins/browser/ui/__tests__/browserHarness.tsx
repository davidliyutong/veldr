import { fillInput } from '@workspace/ui/testing/input';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { beforeEach, afterEach, vi } from 'vitest';
import { useDialog } from '@workspace/ui/dialogState';
import { closeMenu } from '@workspace/ui/contextMenu';
import { createFakeDesktopHost } from '@test/desktop';
import { useTerms } from '@host/terminals';
import type { MachineState } from '@host/machine';
import * as L from '@host/layout';
import { definePlugins } from '../../../../renderer/src/plugin-host/registry';
import { browserPlugin } from '..';
import { webappsPlugin } from '../../../webapps/ui';
export { createFakeDesktopHost, type FakeDesktopHost } from '@test/desktop';
import { PaneHeader } from '../../../../renderer/src/components/PaneHeader';
import { PluginPane } from '@host/pluginPane';
import { BrowserLayer } from '../BrowserLayer';
import { resetFrames } from '../frames';
import { resetListening } from '../listening';
import { requestForward, useForwards } from '../api';
import { resetWebApps, useWebApps, type WebApp, type WebProfile } from '../../../webapps/ui/webApps';
import { resetNativeViews } from '@host/nativeViews';
import { FakeHub, readyMachine, settle } from '@test/hub';

export function webAppFixture(releasePane?: () => void) {
  let desktop: ReturnType<typeof createFakeDesktopHost>;
  let host: HTMLDivElement;
  let root: Root | undefined;
  beforeEach(() => {
    desktop = createFakeDesktopHost();
    desktop.install();
    resetWebApps();
    closeMenu(false);
    host = document.createElement('div');
  });
  afterEach(() => {
    if (root) act(() => root!.unmount());
    root = undefined;
    host.remove();
    releasePane?.();
    desktop.uninstall();
    closeMenu(false);
    useDialog.setState({ current: undefined });
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  return {
    get desktop() {
      return desktop;
    },
    get host() {
      return host;
    },
    async render(element: Parameters<Root['render']>[0]) {
      if (!root) {
        document.body.append(host);
        root = createRoot(host);
      }
      await act(async () => root!.render(element));
      return host;
    },
  };
}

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
    if (u.endsWith('/api/ui/web-apps?cleanup=explicit') && method === 'GET') {
      return routes.getWebApps ? routes.getWebApps() : json({ version: 1, apps: [], profiles: [], rev: 0 });
    }
    if (u.endsWith('/api/ui/web-apps') && method === 'PUT') {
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

export async function linkHub(...machines: MachineState[]) {
  const hub = new FakeHub();
  for (const { id } of machines) {
    const layout = L.openTerminal(L.createWorkspace(L.emptyLayout, 'w1', ''), 's1');
    hub.machine(id, [FakeHub.term('s1')], layout);
  }
  await hub.mount(...machines);
  return hub;
}

/** Machine a (an ssh machine called Box) whose only tab, after a
 * terminal's, is a browser pane with these fields; rendered. */
export async function mountPane(
  fields: Record<string, unknown>,
  opts: { asked?: boolean; webApps?: { apps?: WebApp[]; profiles?: WebProfile[] } } = {},
): Promise<Harness> {
  // Retire the previous activation before seeding the next one's state.
  definePlugins([]);
  resetFrames();
  resetListening();
  if (opts.webApps) {
    useWebApps.setState({
      digest: 'test-digest',
      apps: opts.webApps.apps ?? [],
      profiles: opts.webApps.profiles ?? [],
      rev: 1,
      loaded: true,
      deletedProfiles: {},
    });
  } else {
    resetWebApps();
    useWebApps.setState({ digest: 'test-digest', loaded: true });
  }
  resetNativeViews();
  if (opts.asked && typeof fields.m === 'string' && typeof fields.port === 'number') requestForward(fields.m, fields.port);
  useForwards.setState({ forwards: [], available: undefined, rev: 0 });
  definePlugins([webappsPlugin, browserPlugin]);
  const hub = new FakeHub();
  hub.machine('a', [FakeHub.term('s1')], {
    version: 2,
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
  const release = await hub.mount(readyMachine('a', { label: 'Box' }));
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
      release();
      resetNativeViews();
    },
  };
}

/** Lets promises and the model's writes settle. */
export const flush = () => act(async () => void (await settle()));

/** Types into the address field and presses Enter. */
export async function typeAddress(host: HTMLElement, text: string) {
  const input = host.querySelector<HTMLInputElement>('.browser-address')!;
  await fillInput(input, text);
  await act(async () => void input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  await settle();
  await flush();
}

export const click = (el: Element | null | undefined) => act(async () => void (el as HTMLElement).click());
