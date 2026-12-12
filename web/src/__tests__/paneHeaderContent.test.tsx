// @vitest-environment jsdom
//
// What a pane's content says in its pane's header (ui/PaneHeaderSlot.tsx):
// a plugin pane's body says its state and its actions, the header (drawn
// apart from it) puts the state beside the title and the actions before
// the pane's own, folding by priority; a body under no header draws them
// on a line of its own. The terminal's plugin buttons fold in the order
// their priorities give (plugins/api.ts HeaderActionEntry), the lazy
// plugins' stubs saying theirs before they load.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Files, Pin, Save } from 'lucide-react';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {} } }));

import { useStore } from '../state/store';
import type { MachineState } from '../lib/machine';
import { PaneHeader } from '../components/PaneHeader';
import { PluginPane } from '../components/PluginPane';
import { isItem, useMenu } from '../contextMenu';
import { FakeHub, settle } from './fakeTerms';
import { definePlugins } from '../plugins/registry';
import { isHeaderActionEntry, type PluginDef, type PaneViewProps } from '../plugins/api';
import { lazyPlugin } from '../plugins/lazy';
import { appPlugins } from '../plugins';
import { agentsPlugin } from '../plugins/agents';
import {
  ActionBar,
  createPaneHeaderStore,
  PaneHeaderActions,
  PaneHeaderSlot,
  Segmented,
  usePaneHeader,
  type ActionBarItem,
  type PaneHeaderConfig,
} from '../ui';
import { t } from '../i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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
  useMenu.setState({ menu: undefined });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const item = (id: string, priority = 0, extra: Partial<ActionBarItem> = {}): ActionBarItem => ({
  id,
  label: id,
  icon: Pin,
  priority,
  ...extra,
});

describe('a pane header store', () => {
  it('draws every part in order, then in the order they spoke, and forgets a part with its owner', () => {
    const store = createPaneHeaderStore();
    const seen: string[][] = [];
    store.subscribe(() => seen.push(store.get().actions.map((i) => i.id)));
    const file = {};
    const pdf = {};
    store.set(file, { actions: [item('download')], order: 1 });
    store.set(pdf, { actions: [item('page')], status: 'p' });
    expect(store.get().actions.map((i) => i.id)).toEqual(['page', 'download']);
    expect(store.get().status).toEqual(['p']);
    // Saying it again keeps its place.
    store.set(file, { actions: [item('download'), item('reveal')], order: 1 });
    expect(store.get().actions.map((i) => i.id)).toEqual(['page', 'download', 'reveal']);
    store.set(pdf, undefined);
    expect(store.get().actions.map((i) => i.id)).toEqual(['download', 'reveal']);
    // Taking away what is not there tells no one.
    const told = seen.length;
    store.set({}, undefined);
    expect(seen.length).toBe(told);
  });

  it('is told by the bodies under it, and drawn by them on a line of their own under none', async () => {
    const store = createPaneHeaderStore();
    const Body = ({ config }: { config: PaneHeaderConfig }) => createElement(PaneHeaderActions, { config, label: 'Pane actions' });
    const config: PaneHeaderConfig = { status: createElement('span', { 'data-status': '' }, 'Unsaved'), actions: [item('save', 50)] };
    await act(async () => root.render(createElement(PaneHeaderSlot.Provider, { value: store }, createElement(Body, { config }))));
    expect(host.querySelector('[data-pane-bar]')).toBeNull();
    expect(store.get().actions.map((i) => i.id)).toEqual(['save']);
    await act(async () => root.render(createElement(Body, { config })));
    // Under no header: its own line, the status then the toolbar.
    expect(store.get().actions).toEqual([]);
    expect(host.querySelector('[data-pane-bar] [data-status]')!.textContent).toBe('Unsaved');
    expect(host.querySelector('[data-pane-bar] [data-action="save"]')).not.toBeNull();
  });
});

describe('a plugin pane’s header', () => {
  let hub: FakeHub;
  beforeEach(async () => {
    hub = new FakeHub();
    hub.machine('m', [], {
      version: 2,
      workspaces: [
        { id: 'w1w1w1w1', name: 'one', cwd: '', tabs: [{ root: { view: { id: 'n1', plugin: 'notes', kind: 'note' } } }], selected: 0 },
      ],
      selected: 0,
    });
    hub.install();
    const s = useStore.getState();
    s.setViewOnly(false);
    s.setMachines([{ id: 'm', label: 'm', kind: 'local', status: 'ready', info: { home: '/home/u' } } as unknown as MachineState]);
    s.selectMachine('m');
    hub.model.subscribe('m');
    await settle();
  });

  /** A body that says it is unsaved and offers Save (stays longest), Pin
   * and a view of three (a segmented control). */
  const Body = (_p: PaneViewProps) => {
    const [mode, setMode] = useState<'a' | 'b' | 'c'>('a');
    usePaneHeader({
      status: createElement('span', { className: 'note-dirty' }, '●'),
      actions: [
        item('pin', 5),
        {
          id: 'view',
          kind: 'custom',
          label: 'View',
          priority: 45,
          render: () =>
            createElement(Segmented<'a' | 'b' | 'c'>, {
              'aria-label': 'View',
              value: mode,
              onChange: setMode,
              options: [
                { value: 'a', label: 'A' },
                { value: 'b', label: 'B' },
                { value: 'c', label: 'C' },
              ],
            }),
        },
        { id: 'save', label: 'Save', icon: Save, priority: 50, shortcut: '⌘S', onPress: () => {} },
      ],
    });
    return createElement('div', { className: 'note-body' }, 'body');
  };
  const notes: PluginDef = {
    id: 'notes',
    title: 'plugins.gui.title',
    icon: Files,
    paneViews: { note: { icon: Files, title: () => 'Note', component: Body } },
  };

  it('puts the body’s state beside the title and its actions before the pane’s own, folding by priority', async () => {
    definePlugins([notes]);
    let bar = 1000;
    let observers: ResizeObserverCallback[] = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private readonly cb: ResizeObserverCallback) {
          observers.push(cb);
        }
        observe() {}
        unobserve() {}
        disconnect() {
          observers = observers.filter((o) => o !== this.cb);
        }
      },
    );
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const h = this as HTMLElement;
      const w = h.classList.contains('ui-action-bar')
        ? bar
        : h.dataset.ghostIcon !== undefined
          ? 24
          : h.classList.contains('ui-action-custom') || h.classList.contains('ui-action-end')
            ? 24 * h.querySelectorAll('button').length
            : 0;
      return { width: w, height: 24, top: 0, left: 0, right: w, bottom: 24, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    });
    const view = { id: 'n1', plugin: 'notes', kind: 'note' };
    await act(async () =>
      root.render(
        createElement(
          'div',
          null,
          createElement(PaneHeader, { m: 'm', pane: 'view:n1', leaf: { view }, ws: 'w1w1w1w1', focused: true, zoomed: false }),
          createElement(PluginPane, { m: 'm', pane: 'view:n1', view, focused: true }),
        ),
      ),
    );
    const header = host.querySelector('.pane-header')!;
    // The state beside the title, before the pane's path; nothing of it in the body.
    expect(header.querySelector('.pane-title + .note-dirty')).not.toBeNull();
    expect(host.querySelector('.note-body')!.parentElement!.querySelector('[data-pane-bar]')).toBeNull();
    const shown = () =>
      [...header.querySelectorAll<HTMLButtonElement>('.pane-actions button')]
        .filter((b) => !b.closest('[data-folded], .ui-action-measure'))
        .map((b) => b.getAttribute('aria-label') ?? b.textContent);
    expect(shown()).toEqual([
      'pin',
      'A',
      'B',
      'C',
      'Save',
      'Split Right',
      'Split Down',
      'Maximize Pane',
      'More Pane Actions',
      'Close Pane',
    ]);
    // Narrower: Pin first, then the splits; the view and Save stay.
    await act(async () => {
      bar = 24 * 7;
      for (const cb of [...observers]) cb([], {} as ResizeObserver);
    });
    expect(shown()).toEqual(['A', 'B', 'C', 'Save', 'Maximize Pane', 'More Pane Actions', 'Close Pane']);
    // The "⋯" has what folded, the view's options checked as chosen.
    await act(async () => header.querySelector<HTMLElement>('[data-action-more]')!.click());
    const entries = useMenu.getState().menu!.entries.filter(isItem);
    expect(entries[0].label).toBe('pin');
    expect(entries.map((e) => e.label)).toContain(t('command.pane.splitRight'));
    useMenu.setState({ menu: undefined });
    // Narrowest: Maximize, then the view; Save stays.
    await act(async () => {
      bar = 24 * 3;
      for (const cb of [...observers]) cb([], {} as ResizeObserver);
    });
    expect(shown()).toEqual(['Save', 'More Pane Actions', 'Close Pane']);
    await act(async () => header.querySelector<HTMLElement>('[data-action-more]')!.click());
    const folded = useMenu.getState().menu!.entries.filter(isItem);
    expect(folded.find((e) => e.label === 'A')?.icon).toBeDefined();
    expect(folded.find((e) => e.label === 'B')?.icon).toBeUndefined();
  });

  it('puts the body’s state after a plugin’s own header too, which knows nothing of it', async () => {
    const Header = () => createElement('span', { className: 'pane-title custom-title' }, 'Custom');
    definePlugins([{ ...notes, paneViews: { note: { ...notes.paneViews!.note!, header: Header } } }]);
    const view = { id: 'n1', plugin: 'notes', kind: 'note' };
    await act(async () =>
      root.render(
        createElement(
          'div',
          null,
          createElement(PaneHeader, { m: 'm', pane: 'view:n1', leaf: { view }, ws: 'w1w1w1w1', focused: true, zoomed: false }),
          createElement(PluginPane, { m: 'm', pane: 'view:n1', view, focused: true }),
        ),
      ),
    );
    const header = host.querySelector('.pane-header')!;
    expect(header.querySelector('.custom-title + .note-dirty')).not.toBeNull();
    expect(header.querySelectorAll('.note-dirty')).toHaveLength(1);
    expect(host.querySelector('.note-body')!.parentElement!.querySelector('[data-pane-bar]')).toBeNull();
  });
});

describe('the toolbar’s keys and checked options', () => {
  it('shows an item’s key in its tooltip and, folded, in its menu item', async () => {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const w = (this as HTMLElement).classList.contains('ui-action-bar') ? 30 : 24;
      return { width: w, height: 24, top: 0, left: 0, right: w, bottom: 24, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    });
    const items: ActionBarItem[] = [item('wrap', 1, { shortcut: '⌥Z' }), item('save', 2, { shortcut: '⌘S' })];
    await act(async () => root.render(createElement(ActionBar, { items, label: 'bar' })));
    await act(async () => host.querySelector<HTMLElement>('[data-action-more]')!.click());
    const entries = useMenu.getState().menu!.entries.filter(isItem);
    expect(entries.map((e) => [e.label, e.hint])).toEqual([
      ['wrap', '⌥Z'],
      ['save', '⌘S'],
    ]);
  });
});

describe('a terminal’s plugin buttons', () => {
  /** The priority of an entry of a plugin's headerActions. */
  const priority = (p: PluginDef | undefined, id: string) => {
    const e = p?.headerActions?.find((x) => isHeaderActionEntry(x) && x.id === id);
    return e && isHeaderActionEntry(e) ? e.priority : undefined;
  };
  const app = (id: string) => appPlugins.find((p) => p.id === id);

  it('fold in a sensible order: VS Code’s first, then Continue in Chat, dictation, the preview, the program windows', async () => {
    const order = [
      priority(app('vscode'), 'vscode.terminal'),
      priority(agentsPlugin, 'agents.continue'),
      priority((await import('../plugins/ai')).aiPlugin, 'ai.dictation'),
      priority(agentsPlugin, 'agents.preview'),
      priority(app('gui'), 'gui.pane'),
    ];
    expect(order.every((n) => typeof n === 'number')).toBe(true);
    expect([...order].sort((a, b) => a! - b!)).toEqual(order);
    // The preview and the windows stay as long as the pane's own buttons (40).
    expect(order[3]).toBeGreaterThan(40);
    // None is pinned: a narrow pane folds them all.
    for (const p of appPlugins) for (const e of p.headerActions ?? []) expect(isHeaderActionEntry(e) && e.keepInNarrow).toBeFalsy();
  });

  it('are known by a lazy plugin before it loads, its priority with them', () => {
    const stub = lazyPlugin(
      { id: 'lazyprio', title: 'plugins.gui.title', icon: Files, headerActions: [{ id: 'lazyprio.x', priority: 7 }] },
      async () => ({
        id: 'lazyprio',
        title: 'plugins.gui.title',
        icon: Files,
      }),
    );
    expect(priority(stub, 'lazyprio.x')).toBe(7);
  });
});
