// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, useState } from 'react';
import { withTestRoot } from '@test/teardown';
import { mockActionWidths } from '@test/panel';
import { Files, Pin, Save } from 'lucide-react';

import { PaneHeader } from '../../components/PaneHeader';
import { PluginPane } from '../../components/PluginPane';
import { isItem, useMenu } from '@workspace/ui/contextMenu';
import { FakeHub, readyMachine } from '../fakeTerms';
import { definePlugins } from '../../plugin-host/registry';
import { isHeaderActionEntry, type PluginDef, type PaneViewProps } from '../../plugin-host/api';
import { lazyPlugin } from '../../plugin-host/lazy';
import { appPlugins } from '../../app/plugins';
import {
  ActionBar,
  createPaneHeaderStore,
  PaneHeaderActions,
  PaneHeaderSlot,
  Segmented,
  usePaneHeader,
  type ActionBarItem,
  type PaneHeaderConfig,
} from '@workspace/ui';
import { t } from '../../i18n';

afterEach(() => {
  useMenu.setState({ menu: undefined });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const ui = withTestRoot();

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
    const config: PaneHeaderConfig = { status: <span data-status="">Unsaved</span>, actions: [item('save', 50)] };
    const body = <PaneHeaderActions config={config} label="Pane actions" />;
    await ui.render(<PaneHeaderSlot.Provider value={store}>{body}</PaneHeaderSlot.Provider>);
    expect(ui.host.querySelector('[data-pane-bar]')).toBeNull();
    expect(store.get().actions.map((i) => i.id)).toEqual(['save']);
    await ui.render(body);
    // Under no header: its own line, the status then the toolbar.
    expect(store.get().actions).toEqual([]);
    expect(ui.host.querySelector('[data-pane-bar] [data-status]')!.textContent).toBe('Unsaved');
    expect(ui.host.querySelector('[data-pane-bar] [data-action="save"]')).not.toBeNull();
  });
});

describe('a plugin pane’s header', () => {
  const view = { id: 'n1', plugin: 'notes', kind: 'note' };
  async function renderNote() {
    const hub = new FakeHub();
    hub.machine('m', [], {
      version: 2,
      workspaces: [{ id: 'w1w1w1w1', name: 'one', cwd: '', tabs: [{ root: { view } }], selected: 0 }],
      selected: 0,
    });
    await hub.mount(readyMachine('m', { kind: 'local' }));
    await ui.render(
      <div>
        <PaneHeader m="m" pane="view:n1" leaf={{ view }} ws="w1w1w1w1" focused zoomed={false} />
        <PluginPane m="m" pane="view:n1" view={view} focused />
      </div>,
    );
    expect(ui.host.querySelector('.note-body')!.parentElement!.querySelector('[data-pane-bar]')).toBeNull();
    return ui.host.querySelector('.pane-header')!;
  }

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
    const resize = mockActionWidths();
    const header = await renderNote();
    // The state beside the title, before the pane's path; nothing of it in the body.
    expect(header.querySelector('.pane-title + .note-dirty')).not.toBeNull();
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
    await resize(24 * 7);
    expect(shown()).toEqual(['A', 'B', 'C', 'Save', 'Maximize Pane', 'More Pane Actions', 'Close Pane']);
    // The "⋯" has what folded, the view's options checked as chosen.
    await act(async () => header.querySelector<HTMLElement>('[data-action-more]')!.click());
    const entries = useMenu.getState().menu!.entries.filter(isItem);
    expect(entries[0].label).toBe('pin');
    expect(entries.map((e) => e.label)).toContain(t('command.pane.splitRight'));
    useMenu.setState({ menu: undefined });
    // Narrowest: Maximize, then the view; Save stays.
    await resize(24 * 3);
    expect(shown()).toEqual(['Save', 'More Pane Actions', 'Close Pane']);
    await act(async () => header.querySelector<HTMLElement>('[data-action-more]')!.click());
    const folded = useMenu.getState().menu!.entries.filter(isItem);
    expect(folded.find((e) => e.label === 'A')?.icon).toBeDefined();
    expect(folded.find((e) => e.label === 'B')?.icon).toBeUndefined();
  });

  it('puts the body’s state after a plugin’s own header too, which knows nothing of it', async () => {
    const Header = () => createElement('span', { className: 'pane-title custom-title' }, 'Custom');
    definePlugins([{ ...notes, paneViews: { note: { ...notes.paneViews!.note!, header: Header } } }]);
    const header = await renderNote();
    expect(header.querySelector('.custom-title + .note-dirty')).not.toBeNull();
    expect(header.querySelectorAll('.note-dirty')).toHaveLength(1);
  });

  it('updates TerminalHeading cwd live and renders lazy-loaded PluginHeading custom header under React Compiler', async () => {
    const hub = new FakeHub();
    const rec = FakeHub.term('t1', { cwd: '/home/u/first' });
    hub.machine('m', [rec], {
      version: 2,
      workspaces: [{ id: 'w1w1w1w1', name: 'one', cwd: '', tabs: [{ root: { terminal: 't1' } }], selected: 0 }],
      selected: 0,
    });
    await hub.mount(readyMachine('m', { kind: 'local', home: '/home/u' }));
    await ui.render(<PaneHeader m="m" pane="t1" leaf={{ terminal: 't1' }} ws="w1w1w1w1" focused zoomed={false} />);
    expect(ui.host.querySelector('.pane-cwd')?.textContent).toBe('~/first');

    // Emit foreground shell cwd change event and flush rAF batching: TerminalHeading must update reactively.
    vi.useFakeTimers();
    try {
      await act(async () => {
        hub.event('m', 'foreground', 't1', { pid: 100, name: 'zsh', cwd: '/home/u/second' });
        vi.advanceTimersToNextFrame();
      });
    } finally {
      vi.useRealTimers();
    }
    expect(ui.host.querySelector('.pane-cwd')?.textContent).toBe('~/second');

    // Lazy plugin initially lacks custom header; once loaded, PluginHeading must mount it reactively.
    const CustomHeader = () => createElement('span', { className: 'pane-title lazy-custom-head' }, 'LoadedHeader');
    let resolveLoad!: (def: PluginDef) => void;
    const loaded = new Promise<PluginDef>((r) => {
      resolveLoad = r;
    });
    const lazyNotes = lazyPlugin(
      {
        id: 'notes',
        title: 'plugins.gui.title',
        icon: Files,
        paneViews: { note: { icon: Files, title: () => 'Note' } },
      },
      () => loaded,
    );
    await ui.unmount();
    definePlugins([lazyNotes]);
    await ui.render(
      <div>
        <PaneHeader m="m" pane="view:n1" leaf={{ view }} ws="w1w1w1w1" focused zoomed={false} />
        <PluginPane m="m" pane="view:n1" view={view} focused />
      </div>,
    );
    expect(ui.host.querySelector('.lazy-custom-head')).toBeNull();

    await act(async () => {
      resolveLoad({ ...notes, paneViews: { note: { ...notes.paneViews!.note!, header: CustomHeader } } });
      await loaded;
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(ui.host.querySelector('.lazy-custom-head')?.textContent).toBe('LoadedHeader');
  });
});

describe('the toolbar’s keys and checked options', () => {
  it('shows an item’s key in its tooltip and, folded, in its menu item', async () => {
    mockActionWidths((el) => (el.classList.contains('ui-action-bar') ? 30 : 24));
    const items: ActionBarItem[] = [item('wrap', 1, { shortcut: '⌥Z' }), item('save', 2, { shortcut: '⌘S' })];
    await ui.render(<ActionBar items={items} label="bar" />);
    await act(async () => ui.host.querySelector<HTMLElement>('[data-action-more]')!.click());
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

  it('fold in a sensible order: VS Code’s first, then Continue in Chat, dictation, the preview, the program windows', () => {
    const order = [
      priority(app('vscode'), 'vscode.terminal'),
      priority(app('agents'), 'agents.continue'),
      priority(app('speech'), 'ai.dictation'),
      priority(app('agents'), 'agents.preview'),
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
