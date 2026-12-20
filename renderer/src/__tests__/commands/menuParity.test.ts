// @vitest-environment jsdom
// Exercise menu policy across targets. Individual command and action tests
// own their labels, bindings and execution.
import { installMachineSidebar } from '../../../../plugins/machines/ui/sidebar';
import { mountResidents } from '../../plugin-host/platform/resident';
import { installProgramMenu } from '../../../../plugins/terminals/ui/programMenu';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/conn', () => ({ conn: { setTheme: () => {}, retry: vi.fn(), stop: vi.fn() } }));

import { useStore } from '../../state/store';
import { FakeHub, machineState, readyMachine, seedMachines, settle } from '../fakeTerms';
import { layoutOf, splitTab, termTab, workspaceOf } from '../layoutFixtures';
import { isItem, type MenuEntry, type MenuItem } from '@workspace/ui/contextMenu';
import { machineMenu, machinesMenu } from '../../plugin-host/machineSidebar';
import { newTabMenu, paneMenu, sidebarMenu, surfaceMenu, tabMenu, tabsMenu, workspaceMenu, workspacesMenu } from '../../commands/menus';
import { commandDisabledReason, commandEnabled } from '../../commands/keymap';
import { t } from '../../i18n';
import '../../commands/commands';
import { vscodePlugin } from '../../../../plugins/vscode/ui';
import { vscodeOn } from '../fakeSettings';
import { withPlugins } from '../fixtures';
import { extendTo, tabScope, clearMulti, wsKey } from '../../workbench/multiSelect';
import * as L from '../../core/layout';

beforeAll(() => mountResidents(installMachineSidebar, installProgramMenu));
withPlugins([vscodePlugin]);

const W1 = 'w1w1w1w1';
const W2 = 'w2w2w2w2';
const CODE = L.codeKey('c1');

const layout = () =>
  layoutOf([
    workspaceOf(
      [
        termTab('p1', { name: 'a' }),
        termTab('p2', { name: 'b' }),
        splitTab({ terminal: 'p3' }, { preview: { id: 'pv1', path: '/src/a.md' } }, { focused: 'p3', name: 'd' }),
        { id: 'c1', root: { code: { id: 'c1', folder: '/src' } }, focused: CODE },
      ],
      { id: W1, name: 'one', cwd: '/src' },
    ),
    workspaceOf([termTab('p4')], { id: W2, name: 'two' }),
  ]);

let hub: FakeHub;

beforeEach(async () => {
  vscodeOn();
  clearMulti();
  hub = new FakeHub();
  const term = (a: string, cwd: string) => FakeHub.term(a, { cwd });
  hub.machine('m', [term('p1', '/src'), term('p2', '/src'), term('p3', '/src'), term('p4', '/tmp')], layout());
  hub.install();
  useStore.getState().setZoomed(undefined);
  seedMachines([readyMachine('m', { kind: 'local' }), machineState('gpu', { status: 'disabled', target: 'u@gpu', info: null })], 'm');
  hub.model.subscribe('m');
  await settle();
});

function items(entries: MenuEntry[]): MenuItem[] {
  return entries.flatMap((e) => (isItem(e) ? [e, ...items(e.submenu ?? [])] : []));
}

it('guards destructive actions according to the selected terminals', async () => {
  extendTo(tabScope('m', W1), 'p1', 'p3');
  const both = [wsKey('m', W1), wsKey('m', W2)];
  const danger = (menu: MenuEntry[]) => items(menu).filter((item) => item.danger);
  expect(danger(tabsMenu('m', W1, ['p1', 'p2', 'p3']))).toMatchObject([{ hold: 'Ends 3 terminals.' }]);
  expect(danger(machinesMenu(['m', 'gpu']))).toMatchObject([{ label: 'Remove Machine…' }]);
  const workspaces = () => workspacesMenu(both);
  expect(danger(workspaces())).toMatchObject([{ hold: 'Ends 4 terminals.' }]);
  expect(items(workspaces())[0].label).toBe('Mute 2 Workspaces');
  hub.model.mutate('m', (l) => L.muteWorkspace(L.muteWorkspace(l, W1, true), W2, true));
  await settle();
  expect(items(workspaces())[0].label).toBe('Unmute 2 Workspaces');
  expect(danger(workspaces())).toMatchObject([{ hold: 'Ends 4 terminals.' }]);
});

describe('kernel menus say why an item is disabled', () => {
  /** Include every pane, even background tabs. */
  function menusNow(): Record<string, MenuEntry[]> {
    const layout = hub.layout('m')!;
    const out: Record<string, MenuEntry[]> = {
      newTab: newTabMenu('m', layout.workspaces[0].id),
      sidebar: sidebarMenu(),
      machine: machineMenu('m'),
      machineSsh: machineMenu('gpu'),
      workspaces: workspacesMenu(layout.workspaces.map((w) => wsKey('m', w.id))),
      machines: machinesMenu(['m', 'gpu']),
      surface: surfaceMenu({ ctx: { m: 'm', pane: L.tabPanes(layout.workspaces[0].tabs[0])[0], cwd: '/src' }, paste: () => {} }),
    };
    for (const w of layout.workspaces) {
      out[`workspace ${w.id}`] = workspaceMenu('m', w.id);
      out[`tabs of ${w.id}`] = tabsMenu(
        'm',
        w.id,
        w.tabs.map((tb) => L.tabPanes(tb)[0]),
      );
      w.tabs.forEach((tb, i) => {
        out[`tab ${w.id} ${i}`] = tabMenu('m', w.id, i);
        for (const pane of L.tabPanes(tb)) out[`pane ${pane}`] = paneMenu('m', pane);
      });
    }
    return out;
  }

  it('in every state of the fixtures: each disabled item carries a reason', async () => {
    let disabled = 0;
    const check = (state: string) => {
      for (const [name, entries] of Object.entries(menusNow())) {
        for (const item of items(entries)) {
          if (!item.disabled) continue;
          disabled++;
          expect(item.disabledReason, `${state}: ${name} › ${item.label}`).toBeDefined();
        }
      }
    };
    check('default');
    // A pane maximized, tabs pinned and muted, a machine connecting.
    useStore.getState().setZoomed({ m: 'm', pane: 'p1' });
    hub.model.mutate('m', (l) => L.muteWorkspace(L.muteTab(L.pinTab(l, W1, 1, true), W1, 0, true), W2, true));
    await settle();
    seedMachines([machineState('m', { kind: 'local', status: 'connecting', info: null }), readyMachine('gpu')]);
    check('changed');
    const labels = (entries: MenuEntry[]) => items(entries).map((e) => e.label);
    expect(labels(paneMenu('m', 'p1'))).toContain('Restore Pane');
    expect(labels(tabMenu('m', W1, 0))).toEqual(expect.arrayContaining(['Unpin Tab', 'Unmute Tab']));
    expect(labels(workspaceMenu('m', W2))).toContain('Unmute Workspace');
    // One workspace of one tab left: nothing beside them.
    hub.model.mutate('m', (l) => ({ ...l, workspaces: [{ ...l.workspaces[1] }] }));
    await settle();
    check('alone');
    // Not vacuous: the fixtures do disable items.
    expect(disabled).toBeGreaterThan(10);
  });

  it('as the commands say why on their own (keys, the palette, the application menu)', async () => {
    hub.model.mutate('m', (l) => ({ ...l, workspaces: [{ ...l.workspaces[1] }] }));
    await settle();
    const why = (id: string) => {
      const r = commandDisabledReason(id);
      return r === undefined ? undefined : typeof r === 'object' ? r.text : r;
    };
    // One tab of one pane in one workspace.
    expect(commandEnabled('tab.closeOthers')).toBe(false);
    expect(why('tab.closeOthers')).toBe(t('menu.disabled.noOtherTabs'));
    expect(why('tab.closeRight')).toBe(t('menu.disabled.noTabsRight'));
    expect(why('workspace.closeOthers')).toBe(t('menu.disabled.noOtherWorkspaces'));
    expect(why('workspace.next')).toBe(t('menu.disabled.noOtherWorkspaces'));
    expect(why('tab.next')).toBe(t('menu.disabled.oneTab'));
  });
});
