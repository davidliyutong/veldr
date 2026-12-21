// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act } from 'react';
import { closeMenu, isItem, useMenu } from '@workspace/ui/contextMenu';
import { useSettings } from '../core/settings';
import { createWorkspace, renameWorkspace } from '../core/layout';
import { lazyPlugin } from '../plugin-host/lazy';
import { definePlugins, ensurePluginLoaded } from '../plugin-host/registry';
import { Workspace } from '../components/Workspace';
import { t } from '../i18n';
import { FakeHub, readyMachine, settle } from './fakeTerms';
import { stubPlugin, withPlugins } from './fixtures';
import { withTestRoot } from './teardown';

vi.mock('../terminal/desktopView', () => ({ registerTerminalRenderer: () => () => {}, TerminalView: () => null }));

const ui = withTestRoot();
let hub: FakeHub;
const run = vi.fn();
const contribution = (id: string, ...labels: string[]) =>
  stubPlugin(id, {
    newTabItems: () => labels.map((label) => ({ id: label, title: 'command.tab.new' as const, label, icon: () => null, run })),
  });
withPlugins([contribution('first', 'One', 'Two'), contribution('empty'), contribution('last', 'Three')]);
const disable = (id: string) =>
  act(() => useSettings.setState((s) => ({ values: { ...s.values, [`plugins.${id}.enabled`]: { value: false, source: 'global' } } })));
const button = () => ui.host.querySelector<HTMLElement>('[data-new-tab]')!;
const chevron = () => ui.host.querySelector<HTMLElement>('[data-new-tab-kinds]');
const menu = () => useMenu.getState().menu?.entries ?? [];
const labels = () => menu().map((e) => (isItem(e) ? e.label : '-'));
const show = (type = 'contextmenu', init: MouseEventInit = {}) =>
  act(() => void button().dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, ...init })));
const terminal = t('tab.newKind.terminal');

beforeEach(async () => {
  run.mockClear();
  vi.stubGlobal('fetch', async () => Response.json({}));
  hub = new FakeHub();
  hub.machine('m', [FakeHub.term('p1')], {
    version: 2,
    workspaces: [{ id: 'w1w1w1w1', name: 'one', cwd: '/src', tabs: [{ root: { terminal: 'p1' }, focused: 'p1' }], selected: 0 }],
    selected: 0,
  });
  await hub.mount(readyMachine('m'));
  await ui.renderAsync(<Workspace />);
});
afterEach(() => {
  closeMenu(false);
  vi.unstubAllGlobals();
});

it('opens a terminal directly on a plain click', async () => {
  await act(async () => button().click());
  await settle();
  expect(hub.calls.filter((c) => c.method === 'terminal.run')).toHaveLength(1);
  expect(hub.model.layout('m')!.workspaces[0].tabs).toHaveLength(2);
  expect(menu()).toEqual([]);
});

it('groups contributions in plugin order and dispatches to the displayed workspace', async () => {
  for (const open of [
    () => show('click', { metaKey: true }),
    () => show('click', { ctrlKey: true }),
    () => show(),
    () => act(() => chevron()!.click()),
  ]) {
    await open();
    expect(labels()).toEqual([terminal, '-', 'One', 'Two', '-', 'Three']);
    act(() => closeMenu(false));
  }
  expect(hub.calls.some((c) => c.method === 'terminal.run')).toBe(false);
  await show();
  menu().filter(isItem).at(-1)!.run!();
  expect(run).toHaveBeenCalledExactlyOnceWith('m', 'w1w1w1w1');
});

it('hides the chevron after the last contribution leaves', async ({ onTestFinished }) => {
  const { values } = useSettings.getState();
  onTestFinished(() => useSettings.setState({ values }));
  disable('last');
  await show();
  expect(labels()).toEqual([terminal, '-', 'One', 'Two']);
  act(() => closeMenu(false));
  disable('first');
  await act(settle);
  expect(chevron()).toBeNull();
  await show();
  expect(labels()).toEqual([terminal]);
});

it('retires both open menu choices and a loading plugin when another workspace is shown', async () => {
  const cold = contribution('cold', 'Cold');
  const { id, title, icon } = cold;
  const load = vi.fn(async () => cold);
  const lazy = lazyPlugin({ id, title, icon, newTabItems: cold.newTabItems!('m') }, load);
  act(() => definePlugins([contribution('first', 'First'), lazy]));
  await show();
  const [terminal, first, loading] = menu().filter(isItem);
  expect(first?.label).toBe('First');
  expect(loading?.label).toBe(t('command.tab.new'));
  expect(load).not.toHaveBeenCalled();
  await act(async () => {
    loading!.run!();
    expect(load).toHaveBeenCalledOnce();
    hub.model.mutate('m', (layout) => createWorkspace(layout, 'w2w2w2w2', 'two'));
    await ensurePluginLoaded(id);
    terminal!.run!();
    first!.run!();
    await settle();
  });
  expect(run).not.toHaveBeenCalled();
  expect(hub.calls.some((c) => c.method === 'terminal.run')).toBe(false);

  // A rename changes the layout but keeps the target.
  await show();
  const choice = menu().filter(isItem).at(-1)!;
  act(() => void hub.model.mutate('m', (layout) => renameWorkspace(layout, 'w2w2w2w2', 'renamed')));
  choice.run!();
  expect(run).toHaveBeenCalledExactlyOnceWith('m', 'w2w2w2w2');
});
