// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { isSharedLayout } from '@workspace/hub-contract/layout';
import * as L from '../../core/layout';
import { useStore } from '../../state/store';
import { FakeHub, readyMachine, settle } from '../fakeTerms';
import { layoutOf, splitTab, termTab, workspaceOf } from '../layoutFixtures';

const machines = [readyMachine('local', { kind: 'local' }), readyMachine('other')];
const records = () => ['a', 'b', 'c', 'd', 'e'].map((key) => FakeHub.term(key));
const base = () =>
  L.sharedLayout(
    layoutOf([
      workspaceOf([termTab('a')], { id: 'one' }),
      workspaceOf([termTab('b'), splitTab({ terminal: 'c' }, { terminal: 'd' }), termTab('e')], { id: 'two' }),
    ]),
  );
const writes = (hub: FakeHub) => hub.calls.filter((call) => call.method === 'doc.set');

it('remembers each machine independently across a reload and follows tab and split ids through a remote reorder', async () => {
  const hub = new FakeHub();
  for (const { id } of machines) hub.machine(id, records(), base());
  await hub.mount(...machines);
  const model = hub.model;
  useStore.getState().selectMachine('other');
  model.navigate('other', { workspace: 'two', tab: 1 });
  model.navigate('other', { pane: 'd' });
  model.navigate('other', { split: 'split-c', ratio: 0.7 });
  expect(L.focusedPane(model.layout('local')!)).toBe('a');
  expect(writes(hub)).toHaveLength(0);
  const fm = hub.machines.get('other')!;
  const moved = L.moveTab(L.moveWorkspace(L.parseLayout(fm.layout), 'two', 0), 'two', 1, 2);
  fm.layout = L.sharedLayout(L.swapPanes(moved, 'c', 'd'));
  const read = () => hub.model.layout('other')!;
  hub.event('other', 'doc', '', { name: 'layout', version: ++fm.version });
  await settle();
  expect(read().selected).toBe(0);
  expect(L.selectedWorkspace(read())?.selected).toBe(2);
  expect(L.focusedPane(read())).toBe('d');
  expect(L.selectedTab(read())?.root).toMatchObject({ ratio: 0.7 });
  model.connection.close();
  useStore.setState(useStore.getInitialState());
  const state = useStore.getState();
  state.upsertMachine(machines[0]);
  state.setMachines(machines);
  expect(useStore.getState().machineId).toBe('other');
  const reopened = hub.install();
  for (const { id } of machines) reopened.subscribe(id);
  await settle();
  expect(L.focusedPane(read())).toBe('d');
  expect(L.selectedTab(read())?.root).toMatchObject({ ratio: 0.7 });
  expect(L.focusedPane(reopened.layout('local')!)).toBe('a');
  fm.layout = L.sharedLayout(L.moveTabsToWorkspace(read(), 'two', [2], 'one'));
  hub.event('other', 'doc', '', { name: 'layout', version: ++fm.version });
  await settle();
  expect(L.selectedWorkspace(read())?.id).toBe('one');
  expect(L.focusedPane(read())).toBe('d');
  expect(L.selectedTab(read())?.root).toMatchObject({ ratio: 0.7 });
  expect(writes(hub)).toHaveLength(0);
  reopened.connection.close();
});

it('keeps local navigation through a pending edit, a partial document and an offline resize without a repair write', async () => {
  const hub = new FakeHub();
  const fm = hub.machine('local', records(), base());
  await hub.mount(machines[0]);
  const model = hub.model;
  const held = hub.holdLayoutWrite();
  model.mutate('local', (l) => L.renameWorkspace(l, 'two', 'project'));
  const release = await held;
  model.navigate('local', { pane: 'd' });
  release();
  await settle();
  const confirmed = fm.layout;
  const push = async (value: unknown) => {
    fm.layout = value;
    hub.event('local', 'doc', '', { name: 'layout', version: ++fm.version });
    await settle();
  };
  await push({ version: 4, workspaces: [base().workspaces[0]] });
  expect(model.syncedVersion('local')).toBeUndefined();
  await push(confirmed);
  expect(L.focusedPane(model.layout('local')!)).toBe('d');
  hub.push({ t: 'backend', m: 'local', state: 'error', code: 'machine_offline' });
  model.navigate('local', { split: 'split-c', ratio: 0.25 });
  hub.handle({ t: 'sub', m: 'local' });
  await settle();
  expect(L.selectedTab(model.layout('local')!)?.root).toMatchObject({ ratio: 0.25 });
  const removed = L.closeTab(L.parseLayout(confirmed), 'two', 1);
  await push(L.sharedLayout(removed));
  expect(L.focusedPane(model.layout('local')!)).toBe('e');
  await push(L.sharedLayout(L.closePane(removed, 'e')));
  expect(L.focusedPane(model.layout('local')!)).toBe('b');
  expect(writes(hub)).toHaveLength(1);
});

it('migrates one legacy revision under contention without publishing local choices or changing plugin payloads', async () => {
  const hub = new FakeHub();
  const view = { id: 'v', plugin: 'sample', kind: 'text', selected: 'local', focused: true, ratio: 0.1 };
  const old = {
    version: 2,
    extra: 'keep',
    selected: 1,
    workspaces: [
      { id: 'one', tabs: [] },
      {
        id: 'two',
        selected: 1,
        tabs: [
          { root: { terminal: 'a' } },
          { focused: 'view:v', root: { split: 'horizontal', ratio: 0.4, children: [{ terminal: 'b' }, { view }] } },
        ],
      },
    ],
  };
  const fm = hub.machine('local', records(), old);
  const hold = hub.holdLayoutWrite();
  const model = hub.install();
  useStore.getState().setMachines(machines);
  model.subscribe('local');
  const lose = await hold;
  const winner = L.sharedLayout(L.renameWorkspace(L.parseLayout(old), 'two', 'winner'));
  fm.layout = winner;
  fm.version++;
  lose();
  await settle();
  expect(writes(hub)).toHaveLength(1);
  const value = writes(hub)[0].params.value;
  expect(isSharedLayout(value)).toBe(true);
  expect(value).toEqual(L.sharedLayout(L.parseLayout(old)));
  expect(winner).toMatchObject({ extra: 'keep' });
  expect(L.selectedWorkspace(model.layout('local')!)?.name).toBe('winner');
  expect(L.focusedPane(model.layout('local')!)).toBe('view:v');
  expect(L.selectedTab(model.layout('local')!)?.root).toMatchObject({ ratio: 0.4, children: [{ terminal: 'b' }, { view }] });
  model.connection.close();
});

it('a rejected close does not retire split preferences when the user navigates during the write', async () => {
  const hub = new FakeHub();
  const fm = hub.machine('local', records(), base());
  await hub.mount(machines[0]);
  const model = hub.model;
  model.navigate('local', { pane: 'd' });
  model.navigate('local', { split: 'split-c', ratio: 0.36 });
  const pending = hub.holdLayoutWrite();
  model.mutate('local', (layout) => L.closeTab(layout, 'two', 1));
  const release = await pending;
  model.navigate('local', { workspace: 'one' });
  fm.version++;
  release();
  await settle();
  expect(L.focusedPane(model.layout('local')!)).toBe('a');
  model.navigate('local', { workspace: 'two', tab: 1 });
  expect(L.focusedPane(model.layout('local')!)).toBe('d');
  expect(L.selectedTab(model.layout('local')!)?.root).toMatchObject({ ratio: 0.36 });
});
