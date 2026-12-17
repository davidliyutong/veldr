// @vitest-environment jsdom
import { mountResidents } from '../../../../renderer/src/plugin-host/platform/resident';
import { installProgramMenu } from '../programMenu';
import { beforeEach, expect, it, vi } from 'vitest';

import { isItem } from '@workspace/ui/contextMenu';
import { FakeHub, settle } from '@test/hub';
import { answerConfirm } from '@test/dialog';
import { startPaneRename, unplacedProgramEntries } from '../../../../renderer/src/terminal/programs';
import { paneMenu } from '../../../../renderer/src/commands/menus';
import { useStore } from '../../../../renderer/src/state/store';
import * as L from '../../../../renderer/src/core/layout';
import { restartArgv, restartTerminal } from '../restart';

beforeEach(() => mountResidents(installProgramMenu));
const session = '0d6e5c3e-6f51-4f6a-9a1d-2b8a4d7f0c11';
const other = '7a1c0f7e-3b9b-4d7e-8f30-5c9e2d4b6a10';
const split = { split: 'vertical', ratio: 0.3, children: [{ terminal: 'p1' }, { terminal: 'p2' }] };
let hub: FakeHub;
const restart = (pane: string) =>
  paneMenu('m', pane)
    .filter(isItem)
    .find((item) => item.label === 'Restart Program')!;
const calls = () => hub.calls.filter((c) => c.method === 'terminal.run' || c.method === 'terminal.kill');

beforeEach(async () => {
  useStore.setState({ toasts: [] });
  hub = new FakeHub();
  hub.machine(
    'm',
    [
      FakeHub.term('a'),
      FakeHub.term('b'),
      FakeHub.term('p1', { cwd: '/src', argv: ['make', 'watch'], labels: { name: 'build' } }),
      FakeHub.term('p2', { foreground: { pid: 3, name: 'vim' } }),
      FakeHub.term('p3', { argv: ['claude', '--resume', other], agent: 'claude', agent_session: session, agent_status: 'working' }),
    ],
    {
      version: 2,
      selected: 0,
      workspaces: [
        {
          id: 'work',
          name: '',
          cwd: '/src',
          selected: 0,
          tabs: [
            { root: split, focused: 'p1' },
            { root: { terminal: 'p3' }, focused: 'p3', name: 'agent' },
          ],
        },
      ],
    },
  );
  hub.install().subscribe('m');
  await settle();
});

it('replaces only the named program in its split before ending the old terminal', async () => {
  const writing = hub.holdLayoutWrite();
  restart('p1').run!();
  const commit = await writing;
  await settle();
  expect(calls().map((c) => c.method)).toEqual(['terminal.run']);
  commit();
  await vi.waitFor(() => expect(calls()).toHaveLength(2));
  expect(hub.calls.filter((c) => c.method.startsWith('terminal.'))).toMatchObject([
    { method: 'terminal.run', params: { argv: ['make', 'watch'], cwd: '/src', workspace: 'work' } },
    { method: 'terminal.label', params: { terminal: 't1', labels: { name: 'build' } } },
    { method: 'terminal.kill', params: { terminal: 'p1' } },
  ]);
  expect(hub.layout('m')!.workspaces[0].tabs[0].root).toEqual({ ...split, children: [{ terminal: 't1' }, { terminal: 'p2' }] });
});

it('asks before stopping active work and resumes only the session the agent actually ran', async () => {
  expect(restart('p2').hold).toContain('1 running program');
  expect(restart('p3').hold).toBeUndefined();
  restart('p3').run!();
  const asked = await answerConfirm(false);
  expect(asked).toMatchObject({ title: 'Restart the program?', confirm: 'Restart Program', danger: true });
  expect(String(asked.message)).toContain('The agent’s current work stops and does not resume.');
  await settle();
  expect(calls()).toEqual([]);
  const pending = restartTerminal('m', 'p3');
  await answerConfirm();
  await pending;
  expect(calls()).toMatchObject([{ params: { argv: ['claude', '--resume', session] } }, { params: { terminal: 'p3' } }]);
  expect(hub.layout('m')!.workspaces[0].tabs[1]).toMatchObject({ root: { terminal: 't1' }, name: 'agent' });
  expect(restartArgv(FakeHub.term('p3', { agent: 'claude' }), ['/usr/local/bin/claude', '--session-id', other])).toEqual(['claude']);
  expect(restartArgv(FakeHub.term('p3', { agent: 'claude', agent_session: session }), ['zsh'])).toEqual(['zsh']);
});

it.each(['reconnect', 'pid reuse', 'foreground change'])('drops a pending restart on %s', async (change) => {
  const pending = restartTerminal('m', 'p2');
  await restartTerminal('m', 'p2', { held: true });
  if (change === 'reconnect') {
    hub.push({ t: 'backend', m: 'm', state: 'error', code: 'machine_offline' });
    hub.handle({ t: 'sub', m: 'm' });
  } else if (change === 'pid reuse') hub.event('m', 'restarted', 'p2', FakeHub.term('p2', { created_ms: 20, restored_shell: true }));
  else hub.event('m', 'foreground', 'p2', { name: 'vim', pid: 42 });
  await settle();
  expect(hub.model.layoutSynced('m')).toBe(true);
  await answerConfirm();
  await pending;
  expect(calls()).toEqual([]);
});

it('retires the menu and its open question when the plugin is replaced', async () => {
  const old = restart('p1');
  const end = () => unplacedProgramEntries('m').filter(isItem)[0].submenu!.filter(isItem).at(-1)!;
  const staleEnd = end();
  startPaneRename('m', 'p1');
  const rename = useStore.getState().renaming!;
  useStore.getState().setRenaming(undefined);
  restart('p3').run!();
  const release = mountResidents(installProgramMenu);
  try {
    await answerConfirm();
    old.run!();
    staleEnd.run!();
    rename.save('stale');
    await settle();
    expect(hub.calls.filter((c) => c.method.startsWith('terminal.'))).toEqual([]);
    expect(restart('p1')).toBeDefined();
    hub.refuse.add('terminal.kill');
    end().run!();
    await settle();
    expect(useStore.getState().toasts.at(-1)).toMatchObject({ kind: 'error', msg: '2 terminals could not be ended.' });
  } finally {
    release();
  }
});

it('recovers the original split on conflict and points to the surviving program if an explicit retry cannot end it', async () => {
  const writing = hub.holdLayoutWrite();
  const pending = restartTerminal('m', 'p1', { held: true });
  const commit = await writing;
  hub.machines.get('m')!.version++;
  commit();
  await pending;
  await settle();
  expect(calls().map((c) => c.method)).toEqual(['terminal.run']);
  expect(hub.model.layout('m')!.workspaces[0].tabs[0].root).toEqual(split);
  expect(useStore.getState().toasts.at(-1)?.kind).toBe('warning');
  hub.refuse.add('terminal.kill');
  await restartTerminal('m', 'p1', { held: true });
  expect(calls().map((c) => c.method)).toEqual(['terminal.run', 'terminal.run', 'terminal.kill']);
  expect(useStore.getState().toasts.at(-1)).toMatchObject({ kind: 'error', msg: expect.stringContaining('Other Terminals') });
});

it('drops pending restart, End Program and End All when a terminal restarts or is recreated with the same pid and created_ms', async () => {
  const pending = restartTerminal('m', 'p2');
  const endP1 = paneMenu('m', 'p1')
    .filter(isItem)
    .find((item) => item.label === 'End Program')!;
  const endAllUnplaced = unplacedProgramEntries('m').filter(isItem)[0].submenu!.filter(isItem).at(-1)!;
  // Same pid (100) and same created_ms (1) on restart / removed+created reuse.
  hub.event('m', 'restarted', 'p2', FakeHub.term('p2', { foreground: { pid: 3, name: 'vim' } }));
  hub.event('m', 'removed', 'p1');
  hub.event('m', 'created', 'p1', FakeHub.term('p1', { cwd: '/src', argv: ['make', 'watch'], labels: { name: 'build' } }));
  hub.event('m', 'restarted', 'a', FakeHub.term('a'));
  await settle();
  await answerConfirm();
  await pending;
  endP1.run!();
  endAllUnplaced.run!();
  await settle();
  expect(calls()).toEqual([]);
});

it('replaces the original pane after its tab reorders while confirming restart', async () => {
  const pending = restartTerminal('m', 'p3');
  await settle();
  hub.model.mutate('m', (l) => L.moveTab(l, 'work', 1, 0));
  expect(hub.layout('m')!.workspaces[0].tabs[0].focused).toBe('p3');
  await answerConfirm();
  await pending;
  await settle();
  expect(calls()).toMatchObject([{ method: 'terminal.run' }, { method: 'terminal.kill', params: { terminal: 'p3' } }]);
  expect(hub.layout('m')!.workspaces[0].tabs[0]).toMatchObject({ root: { terminal: 't1' }, name: 'agent' });
  expect(hub.layout('m')!.workspaces[0].tabs[1].root).toEqual(split);
});
