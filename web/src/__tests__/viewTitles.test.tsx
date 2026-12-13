// @vitest-environment jsdom
//
// What plugins' panes are called (plugins/api.ts PaneViewDef: title,
// iconFor, directory) when it comes from the plugin's state rather than
// the view (a chat renamed, a whiteboard's title): the registry's one
// subscription per pane kind (PaneViewDef.subscribe, onViewChange), and
// every place that draws it (tabs, pane headers, the sidebar's workspaces)
// drawing it again as soon as that state changes, not at the next click.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { create } from 'zustand';
import { Files, Folder } from 'lucide-react';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {}, retry: () => {} } }));
// The terminals' panes are not what this is about.
vi.mock('../components/TerminalView', () => ({ TerminalView: () => null }));

import { useStore } from '../state/store';
import { useSettings } from '../settings';
import { definePlugins, onViewChange } from '../plugins/registry';
import type { PluginDef } from '../plugins/api';
import type { MachineState } from '../lib/machine';
import { FakeHub, settle } from './fakeTerms';
import { withPlugins } from './fixtures';
import { hoverText } from './hoverText';
import { Sidebar } from '../components/Sidebar';
import { Workspace } from '../components/Workspace';
import * as L from '../workbench/layout';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The plugin's own state: its panes' names, directories and whether they
 * show a folder (their icon), by view id. */
const useNamed = create<{ names: Record<string, string>; dirs: Record<string, string>; folder: Record<string, true> }>(() => ({
  names: {},
  dirs: {},
  folder: {},
}));
let subscribed = 0;

const named: PluginDef = {
  id: 'named',
  title: 'plugins.gui.title',
  icon: Files,
  paneViews: {
    thing: {
      icon: Files,
      iconFor: (_m, v) => (useNamed.getState().folder[v.id] ? Folder : undefined),
      title: (_m, v) => useNamed.getState().names[v.id] ?? 'unnamed',
      directory: (_m, v) => useNamed.getState().dirs[v.id],
      subscribe(fn) {
        subscribed++;
        const off = useNamed.subscribe(fn);
        return () => {
          subscribed--;
          off();
        };
      },
      component: ({ view }) => createElement('div', { className: 'thing-pane' }, view.id),
    },
  },
};

const thing = (id: string): L.PluginLeaf => ({ view: { id, plugin: 'named', kind: 'thing' } });
withPlugins([named]);
let hub: FakeHub;

beforeEach(async () => {
  vi.stubGlobal('fetch', () => Promise.resolve(new Response('{}', { status: 200 })));
  useNamed.setState({ names: { v1: 'Draft' }, dirs: { v1: '/srv/alpha' }, folder: {} }, true);
  useSettings.setState({ values: {} });
  hub = new FakeHub();
  // A workspace without a name or directory of its own, its selected tab the
  // plugin's pane (named after its directory), beside a terminal's tab.
  hub.machine('m', [FakeHub.term('t1')], {
    version: 2,
    workspaces: [
      {
        id: 'aaaaaaaa',
        name: '',
        cwd: '',
        tabs: [
          { root: { terminal: 't1' }, focused: 't1' },
          { root: thing('v1'), focused: 'view:v1' },
        ],
        selected: 1,
      },
    ],
    selected: 0,
  });
  hub.install();
  const s = useStore.getState();
  s.setViewOnly(false);
  s.setZoomed(undefined);
  s.setMachines([{ id: 'm', label: 'gpu', kind: 'ssh', status: 'ready', info: { home: '/home/u' } } as unknown as MachineState]);
  s.selectMachine('m');
  hub.model.subscribe('m');
  await settle();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the registry', () => {
  it("subscribes to each pane kind's state once, while anyone listens, and again when the plugins change", () => {
    expect(subscribed).toBe(0);
    const a = vi.fn();
    const b = vi.fn();
    const offA = onViewChange(a);
    const offB = onViewChange(b);
    expect(subscribed).toBe(1);
    useNamed.setState({ names: { v1: 'Final' } });
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
    // A lazy plugin replaced by the one it loaded: taken again, and told.
    definePlugins([named]);
    expect(subscribed).toBe(1);
    expect(a).toHaveBeenCalledTimes(2);
    offA();
    expect(subscribed).toBe(1);
    offB();
    expect(subscribed).toBe(0);
    // One that throws is said in the console and keeps the others.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const odd: PluginDef = {
      ...named,
      id: 'odd',
      paneViews: {
        thing: {
          ...named.paneViews!.thing,
          subscribe() {
            throw new Error('kaput');
          },
        },
      },
    };
    definePlugins([odd, named]);
    const off = onViewChange(a);
    expect(subscribed).toBe(1);
    expect(warn).toHaveBeenCalledTimes(1);
    off();
    warn.mockRestore();
  });
});

describe('drawn', () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it('follows the plugin’s state on its tab and in its header, at once', async () => {
    await act(async () => root.render(createElement(Workspace)));
    const tab = () => host.querySelectorAll<HTMLElement>('.tab[role="tab"]')[1];
    const header = () => host.querySelector<HTMLElement>('.pane-header[data-pane="view:v1"]')!;
    expect(tab().querySelector('.tab-label')!.textContent).toBe('Draft');
    expect(header().querySelector('.pane-title')!.textContent).toBe('Draft');
    const icon = () => tab().querySelector('.tab-kind')!.getAttribute('class');
    const fileIcon = icon();

    // Renamed in the plugin's state alone: the layout is as it was.
    await act(async () => useNamed.setState({ names: { v1: 'Final' } }));
    expect(tab().querySelector('.tab-label')!.textContent).toBe('Final');
    expect(hoverText(tab())).toContain('Final');
    expect(header().querySelector('.pane-title')!.textContent).toBe('Final');
    // Its icon as well.
    await act(async () => useNamed.setState({ folder: { v1: true } }));
    expect(icon()).not.toBe(fileIcon);
    await act(async () => useNamed.setState({ folder: {} }));
    expect(icon()).toBe(fileIcon);
  });

  it('names a workspace after its pane’s directory as it changes', async () => {
    await act(async () => root.render(createElement(Sidebar)));
    const name = () => host.querySelector('.ws-item[data-ws-id="aaaaaaaa"] .ws-name')?.textContent;
    expect(name()).toBe('alpha');
    await act(async () => useNamed.setState({ dirs: { v1: '/srv/beta' } }));
    expect(name()).toBe('beta');
  });
});
