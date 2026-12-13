// @vitest-environment jsdom
//
// The command palette drawn with the kit's list (ui/OptionList.tsx), its
// exit (Presence), and opened over objects selected together: how many
// before its field, the commands that act on them all (paletteItems.ts
// paletteTargets, targetedItems), run on them, asking first where a menu
// would hold, and Backspace leaving them out. Without a selection it is the
// palette it always was (palette.test.tsx, paletteItems.test.ts).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {}, retry: () => {} } }));

import { useStore } from '../state/store';
import { FakeHub, settle } from './fakeTerms';
import type { MachineState } from '../lib/machine';
import { Palette } from '../components/Palette';
import { paletteTargets, targetedItems } from '../commands/paletteItems';
import { clearMulti, useMulti, wsKey } from '../state/multiSelect';
import { selectTabRange } from '../state/tabSelection';
import { useDialog } from '../dialog';
import { t } from '../i18n';
import { commandLabel } from '../commands/keymap';
import { isItem } from '../contextMenu';
import { tabsMenu, workspacesMenu } from '../commands/menus';
import '../commands/commands';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const W1 = 'w1w1w1w1';
const W2 = 'w2w2w2w2';

let hub: FakeHub;
let host: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  localStorage.clear();
  clearMulti();
  hub = new FakeHub();
  hub.machine('m', [FakeHub.term('p1'), FakeHub.term('p2'), FakeHub.term('p3')], {
    version: 2,
    workspaces: [
      {
        id: W1,
        name: 'one',
        cwd: '',
        tabs: [
          { root: { terminal: 'p1' }, focused: 'p1' },
          { root: { terminal: 'p2' }, focused: 'p2' },
          { root: { terminal: 'p3' }, focused: 'p3' },
        ],
        selected: 0,
      },
      { id: W2, name: 'two', cwd: '', tabs: [], selected: 0 },
    ],
    selected: 0,
  });
  hub.install();
  useStore.getState().setViewOnly(false);
  useStore.getState().setMachines([{ id: 'm', label: 'box', kind: 'local', status: 'ready' } as unknown as MachineState]);
  useStore.getState().selectMachine('m');
  hub.model.subscribe('m');
  await settle();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(Palette)));
});

afterEach(async () => {
  await act(async () => useStore.getState().setPalette(undefined));
  await act(async () => root.unmount());
  host.remove();
  clearMulti();
  useDialog.setState({ current: undefined });
  document.documentElement.style.removeProperty('--ds-motion-exit');
  vi.useRealTimers();
});

const open = async () => {
  await act(async () => useStore.getState().setPalette('commands'));
  await act(async () => new Promise((r) => setTimeout(r, 0)));
};
const input = () => host.querySelector<HTMLInputElement>('.palette input')!;
const labels = () => [...host.querySelectorAll<HTMLElement>('.palette-item .picker-label')].map((e) => e.textContent);
const key = (k: string) =>
  act(async () => void input().dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })));
const type = (text: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input(), text);
    input().dispatchEvent(new Event('input', { bubbles: true }));
  });

describe('the palette over a selection', () => {
  it('names nothing selected while fewer than two are', () => {
    expect(paletteTargets()).toBeUndefined();
    selectTabRange('m', W1, 'p1', 'p1');
    expect(paletteTargets()).toBeUndefined();
    selectTabRange('m', W1, 'p1', 'p3');
    expect(paletteTargets()).toEqual(['p1', 'p2', 'p3'].map((tab) => ({ kind: 'tab', m: 'm', ws: W1, tab })));
  });

  it('lists the commands that act on all of them, named for how many', () => {
    useMulti.setState({ sel: { kind: 'workspace', selection: [wsKey('m', W1), wsKey('m', W2)] } as never });
    const targets = paletteTargets()!;
    expect(targets).toEqual([
      { kind: 'workspace', m: 'm', ws: W1 },
      { kind: 'workspace', m: 'm', ws: W2 },
    ]);
    const items = targetedItems(targets);
    expect(items.map((i) => i.id)).toEqual(['cmd:workspace.mute', 'cmd:workspace.unmute', 'cmd:workspace.close']);
    expect(items.map((i) => i.label)).toEqual([
      t('menu.muteWorkspaces', { n: 2 }),
      t('menu.unmuteWorkspaces', { n: 2 }),
      t('menu.closeWorkspaces', { n: 2 }),
    ]);
    // None is muted: Unmute cannot run, and is drawn so.
    expect(items.map((i) => !!i.disabled)).toEqual([false, true, false]);
  });

  it('names them as the selection’s menu does: one counted name per command (CommandDef.labelMany)', () => {
    const keys = [wsKey('m', W1), wsKey('m', W2)];
    useMulti.setState({ sel: { kind: 'workspace', selection: keys } as never });
    const named = (entries: ReturnType<typeof workspacesMenu>) => entries.filter(isItem).map((i) => i.label);
    const palette = targetedItems(paletteTargets()!).map((i) => i.label);
    for (const label of named(workspacesMenu(keys))) expect(palette).toContain(label);
    const tabs = ['p1', 'p2'].map((tab) => ({ kind: 'tab' as const, m: 'm', ws: W1, tab }));
    expect(named(tabsMenu('m', W1, ['p1', 'p2']))).toContain(commandLabel('tab.close', tabs));
    expect(targetedItems(tabs).map((i) => i.label)).toEqual([commandLabel('tab.close', tabs)]);
    // One is named as the command.
    expect(commandLabel('tab.close', tabs.slice(0, 1))).toBe(t('command.tab.close'));
    expect(commandLabel('tab.close', tabs)).toBe(t('menu.closeTabs', { n: 2 }));
  });

  it('says how many before its field, runs a command on them, and asks first where a menu would hold', async () => {
    useMulti.setState({ sel: { kind: 'workspace', selection: [wsKey('m', W1), wsKey('m', W2)] } as never });
    await open();
    expect(host.querySelector('.palette-targets')?.textContent).toBe(t('palette.targets', { n: 2 }));
    expect(input().placeholder).toBe(t('palette.placeholderTargets'));
    expect(labels()).toEqual([
      t('menu.muteWorkspaces', { n: 2 }),
      t('menu.unmuteWorkspaces', { n: 2 }),
      t('menu.closeWorkspaces', { n: 2 }),
    ]);
    await key('Enter');
    await act(settle);
    expect(hub.layout('m')!.workspaces.map((w) => !!w.muted)).toEqual([true, true]);
    expect(host.querySelector('.palette')).toBeNull();

    // Closing three tabs ends their terminals: from the keyboard it asks.
    clearMulti();
    selectTabRange('m', W1, 'p1', 'p3');
    await open();
    await type('close');
    expect(labels()).toEqual([t('menu.closeTabs', { n: 3 })]);
    await key('Enter');
    expect(useDialog.getState().current).toMatchObject({ kind: 'confirm', title: t('menu.closeTabs', { n: 3 }), danger: true });
    expect(hub.layout('m')!.workspaces[0].tabs).toHaveLength(3);
  });

  it('leaves them out on Backspace in its empty field, the palette then as always', async () => {
    selectTabRange('m', W1, 'p1', 'p3');
    await open();
    expect(host.querySelector('.palette-targets')).not.toBeNull();
    await key('Backspace');
    expect(host.querySelector('.palette-targets')).toBeNull();
    expect(input().placeholder).toBe(t('palette.placeholder'));
    expect(labels()).toContain(t('command.tab.new'));
  });

  it('opens as always with nothing selected', async () => {
    await open();
    expect(host.querySelector('.palette-targets')).toBeNull();
    expect(labels()).toContain(t('command.tab.new'));
  });
});

describe('the palette', () => {
  it('plays its exit, then leaves the page', async () => {
    vi.useFakeTimers();
    document.documentElement.style.setProperty('--ds-motion-exit', '100ms');
    await act(async () => useStore.getState().setPalette('commands'));
    await act(async () => void vi.advanceTimersByTime(0));
    expect(host.querySelector('.palette-backdrop')?.getAttribute('data-state')).toBe('open');
    await key('Escape');
    expect(useStore.getState().palette).toBeUndefined();
    // Leaving: drawn closed, taking nothing.
    expect(host.querySelector('.palette-backdrop')?.getAttribute('data-state')).toBe('closed');
    await act(async () => void vi.advanceTimersByTime(100));
    expect(host.querySelector('.palette-backdrop')).toBeNull();
  });

  it('draws its items with the kit’s list: the matched characters marked, the keyboard’s row named', async () => {
    await open();
    await type('new tab');
    const row = host.querySelector<HTMLElement>('.palette-item.sel')!;
    expect(row.querySelector('.picker-label')?.textContent).toBe(t('command.tab.new'));
    expect(row.querySelectorAll('mark').length).toBeGreaterThan(0);
    expect(input().getAttribute('aria-activedescendant')).toBe(row.id);
    expect(row.getAttribute('aria-selected')).toBe('true');
  });
});
