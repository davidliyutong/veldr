// @vitest-environment jsdom
// The sidebar owns the launch controls and selection. The machines
// plugin owns the form that responds to the Add Machine command.

import { install as installMachines } from '../../../../plugins/machines/ui';
import { mountResidents } from '../../plugin-host/platform/resident';
import { PluginOverlays } from '../../plugin-host/registry';
import { closeTopDialog } from '@workspace/ui/dialogClose';
import { beforeAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { withTestRoot } from '@test/teardown';

import { Sidebar } from '../../components/Sidebar';
import { Dialogs } from '../../components/Dialogs';
import { ContextMenu } from '@workspace/ui/Menu';
import { isItem, useMenu } from '@workspace/ui/contextMenu';
import { useDialog } from '@workspace/ui/dialogState';
import { useStore } from '../../state/store';
import { useMulti, wsKey } from '../../workbench/multiSelect';
import { t } from '../../i18n';
import type { MachineState } from '../../lib/machine';
import { FakeHub, settle } from '../fakeTerms';
// The menus' items are the commands', which the app defines at its start.
import '../../commands/commands';

const ready = (...ids: string[]) =>
  useStore
    .getState()
    .setMachines(
      ids.map(
        (id) => ({ id, label: id.toUpperCase(), kind: 'ssh', status: 'ready', info: { home: `/home/${id}` } }) as unknown as MachineState,
      ),
    );

beforeAll(() => mountResidents(installMachines));
describe('the sidebar', () => {
  const ui = withTestRoot();

  beforeEach(async () => {
    localStorage.clear();
    const s = useStore.getState();
    s.setConnected(true);
    ready('m', 'n');
    s.selectMachine('m');

    await ui.renderAsync(
      <>
        <Sidebar />
        <Dialogs />
        <PluginOverlays />
        <ContextMenu />
      </>,
    );
  });
  afterEach(async () => {
    await act(async () => {
      closeTopDialog();
      useDialog.setState({ current: undefined });
      useMulti.setState({ sel: undefined });
      useMenu.setState({ menu: undefined });
    });
    await ui.unmount();
  });

  it("asks for a new workspace in a dialog, from the head's button and from a machine's menu, never in a row of the tree", async () => {
    // The fake hub's terminals settle on real time.
    const hub = new FakeHub();
    hub.machine('m', [FakeHub.term('t1')], {
      version: 2,
      workspaces: [{ id: 'aaaaaaaa', name: 'api', cwd: '/home/m', tabs: [{ root: { terminal: 't1' }, focused: 't1' }], selected: 0 }],
      selected: 0,
    });
    await act(async () => {
      hub.install();
      hub.model.subscribe('m');
    });
    await act(settle);
    expect(ui.host.querySelector('.ws-item[data-ws-id="aaaaaaaa"]')).not.toBeNull();
    expect(ui.host.querySelector('[data-nav^="new:"]')).toBeNull();
    await act(async () => ui.host.querySelector<HTMLButtonElement>('[data-head-action="workspace.new"]')!.click());
    // Asked without a machine: it starts on one and offers the others.
    let req = useDialog.getState().current;
    expect(req).toMatchObject({ kind: 'workspace', m: 'm' });
    expect(req?.kind === 'workspace' && req.pickMachine).toBeTruthy();
    expect(document.querySelector('[data-workspace-dialog="new"]')).not.toBeNull();
    expect(ui.host.querySelector('.sidebar-scroll form')).toBeNull();
    await act(async () => useDialog.setState({ current: undefined }));
    // A machine's menu: on that machine.
    const machineHead = ui.host.querySelector<HTMLElement>('.machine[data-machine="n"] .machine-head')!;
    await act(async () => void machineHead.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
    const item = (useMenu.getState().menu?.entries ?? []).filter(isItem).find((e) => e.label === t('command.workspace.new'))!;
    await act(async () => useMenu.setState({ menu: undefined }));
    await act(async () => item.run!());
    req = useDialog.getState().current;
    expect(req).toMatchObject({ kind: 'workspace', m: 'n' });
    expect(req?.kind === 'workspace' && req.pickMachine).toBeFalsy();
  });

  it('requests Add Machine from the header and from the empty tree', async () => {
    await import('../../../../plugins/machines/ui/AddMachineDialog');
    expect(ui.host.querySelector('[data-nav="add-machine"]')).toBeNull();
    await act(async () => ui.host.querySelector<HTMLButtonElement>('[data-head-action="app.addMachine"]')!.click());
    expect(document.querySelector('[data-add-machine]')).not.toBeNull();
    expect(ui.host.querySelector('.sidebar-scroll form')).toBeNull();
    await act(async () => {
      closeTopDialog();
      useStore.getState().setMachines([]);
    });
    const empty = ui.host.querySelector<HTMLElement>('.sidebar-empty')!;
    expect(empty.textContent).toContain(t('sidebar.noMachines'));
    await act(async () => empty.querySelector<HTMLButtonElement>('button')!.click());
    expect(document.querySelector('[data-add-machine]')).not.toBeNull();
  });

  it("has the head's three buttons, and its menu: New Workspace, Add Machine, Settings", async () => {
    const head = ui.host.querySelector<HTMLElement>('.sidebar-head')!;
    expect([...head.querySelectorAll('button')].map((b) => b.getAttribute('aria-label'))).toEqual([
      'New Workspace…',
      'Add Machine…',
      'Settings…',
    ]);
    expect(head.querySelectorAll('[title]')).toHaveLength(0);
    const menu = async () => {
      await act(
        async () => void head.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })),
      );
      const labels = (useMenu.getState().menu?.entries ?? []).filter(isItem).map((e) => e.label);
      await act(async () => useMenu.setState({ menu: undefined }));
      return labels;
    };
    expect(await menu()).toEqual(['New Workspace…', 'Add Machine…', 'Settings…']);
  });

  it('shows the bar of the machines or workspaces selected together, which acts on them and clears', async () => {
    await act(async () => useMulti.setState({ sel: { kind: 'machine', selection: ['m', 'n'] } }));
    const bar = () => ui.host.querySelector<HTMLElement>('.sidebar-selection');
    expect(bar()?.textContent).toContain(t('ui.selection.count', { n: 2 }));
    expect(bar()?.textContent).toContain(t('machine.menu.removeMachines', { n: 2 }));
    // A press on the bar keeps the selection.
    await act(async () => void bar()!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })));
    expect(useMulti.getState().sel).toBeDefined();
    await act(async () =>
      bar()!
        .querySelector<HTMLButtonElement>(`[aria-label="${t('ui.selection.clear')}"]`)!
        .click(),
    );
    expect(useMulti.getState().sel).toBeUndefined();
    expect(bar()).toBeNull();
    // One row alone is no selection to show a bar for.
    await act(async () => useMulti.setState({ sel: { kind: 'workspace', selection: [wsKey('m', 'x')] } }));
    expect(bar()).toBeNull();
  });
});
