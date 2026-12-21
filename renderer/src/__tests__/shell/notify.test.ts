// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';

import { lookedAt, notifyAgent, requestNotifyPermission, updateBadge } from '../../attention/notify';
import { dismissAttentionItem } from '../../state/dismissedAttention';
import * as L from '../../core/layout';
import { builtinDefaults, useSettings, type SettingValue } from '../../core/settings';
import { useStore } from '../../state/store';
import { useTerms } from '../../state/terms';
import { readyMachine } from '../fakeTerms';
import { withNotificationPage } from './notificationPage';
import type { TerminalRecord } from '@workspace/terminal/protocol';

const set = (key: string, value: SettingValue) =>
  useSettings.setState({ values: { ...useSettings.getState().values, [key]: { value, source: 'global' } } });

describe('which notifications show', () => {
  it('defaults to sounds, notifications and the badge, droid silent', () => {
    expect(builtinDefaults['notifications.sound']).toBe(true);
    expect(builtinDefaults['notifications.system']).toBe(true);
    expect(builtinDefaults['notifications.badge']).toBe(true);
    expect(builtinDefaults['notifications.mutedAgents']).toEqual(['droid']);
    expect(builtinDefaults['notifications.mobileWhenDesktop']).toBe('suppress_active');
  });
});

describe('the page', () => {
  const { shown, badge, WebNotice } = withNotificationPage();
  const machine = readyMachine('m', { label: 'gpu' });
  beforeEach(() => {
    useStore.getState().setMachines([machine]);
    const rec = (address: string, agent_status: string) => ({ address, state: 'live', agent: 'claude', agent_status }) as TerminalRecord;
    useTerms.setState({ machines: { m: { terminals: { t1: rec('t1', 'blocked'), t2: rec('t2', 'blocked'), t3: rec('t3', 'working') } } } });
  });

  it('shows the system notification only while it is on', () => {
    notifyAgent('m', { terminal: 't1', agent: 'claude', agent_status: 'blocked', title: 'fix tests' }, false);
    expect(shown).toMatchObject([{ title: 'claude needs your input', body: 'gpu\nfix tests' }]);
    set('notifications.system', false);
    notifyAgent('m', { terminal: 't1', agent: 'claude', agent_status: 'done' }, false);
    expect(shown.length).toBe(1);
    // Silent agents are silent only: their notifications follow the setting.
    set('notifications.system', true);
    notifyAgent('m', { terminal: 't2', agent: 'droid', agent_status: 'done' }, true);
    expect(shown.length).toBe(2);
  });

  it('announces a blocked agent once until the user looks at it', () => {
    const blocked = () => notifyAgent('m', { terminal: 't2', agent: 'agy', agent_status: 'blocked' }, true);
    blocked();
    blocked(); // failing and retrying: still the same wait
    expect(shown.length).toBe(1);
    lookedAt('m|t2');
    blocked();
    expect(shown.length).toBe(2);
  });

  it('notifies nothing of a muted tab or workspace', () => {
    const layout = (tabMuted: boolean, wsMuted: boolean) =>
      L.parseLayout({
        version: 2,
        selected: 0,
        workspaces: [
          {
            id: 'w',
            name: '',
            cwd: '',
            selected: 0,
            ...(wsMuted ? { muted: true } : {}),
            tabs: [{ root: { terminal: 't3' }, focused: 't3', ...(tabMuted ? { muted: true } : {}) }],
          },
        ],
      });
    const terms = useTerms.getState().machines.m;
    for (const [tabMuted, wsMuted] of [
      [true, false],
      [false, true],
    ]) {
      useTerms.setState({ machines: { m: { ...terms, layout: layout(tabMuted, wsMuted) } } });
      notifyAgent('m', { terminal: 't3', agent: 'claude', agent_status: 'done' }, true);
      expect(shown.length).toBe(0);
    }
    useTerms.setState({ machines: { m: { ...terms, layout: layout(false, false) } } });
    notifyAgent('m', { terminal: 't3', agent: 'claude', agent_status: 'done' }, true);
    expect(shown.length).toBe(1);
  });

  it("notifies nothing of, and counts on the badge none of, a terminal in none of the machine's panes", () => {
    const terms = useTerms.getState().machines.m;
    // t1 is a pane; t2, blocked too, is another app's terminal in the core.
    const layout = L.parseLayout({
      version: 2,
      selected: 0,
      workspaces: [{ id: 'w', name: '', cwd: '', selected: 0, tabs: [{ root: { terminal: 't1' }, focused: 't1' }] }],
    });
    useTerms.setState({ machines: { m: { ...terms, layout } } });
    updateBadge(true);
    expect(badge.at(-1)).toBe(1);
    notifyAgent('m', { terminal: 't2', agent: 'claude', agent_status: 'done' }, true);
    expect(shown.length).toBe(0);
    notifyAgent('m', { terminal: 't1', agent: 'claude', agent_status: 'done' }, true);
    expect(shown.length).toBe(1);
    useTerms.setState({ machines: { m: terms } });
  });

  it('asks for the permission only when notifications are on', async () => {
    WebNotice.permission = 'default';
    set('notifications.system', false);
    await requestNotifyPermission();
    expect(WebNotice.requestPermission).not.toHaveBeenCalled();
    set('notifications.system', true);
    await requestNotifyPermission();
    expect(WebNotice.requestPermission).toHaveBeenCalledOnce();
  });

  it('puts the count on the badge and in the title, and takes it off when the badge is turned off', () => {
    updateBadge();
    expect(badge.at(-1)).toBe(2);
    expect(document.title).toMatch(/^\(2\) /);
    set('notifications.badge', false);
    expect(badge.at(-1)).toBe('clear');
    expect(document.title).not.toMatch(/^\(/);
    set('notifications.badge', true);
    expect(badge.at(-1)).toBe(2);
  });

  it('excludes muted tabs and workspaces from the badge and updates immediately on mute toggle', () => {
    const termsState = useTerms.getState().machines.m;
    const base = L.parseLayout({
      version: 2,
      selected: 0,
      workspaces: [
        {
          id: 'w1',
          name: '',
          cwd: '',
          selected: 0,
          tabs: [
            { root: { terminal: 't1' }, focused: 't1' },
            { root: { terminal: 't2' }, focused: 't2' },
          ],
        },
      ],
    });
    useTerms.setState({ machines: { m: { ...termsState, layout: base } } });
    expect(badge.at(-1)).toBe(2);
    expect(document.title).toMatch(/^\(2\) /);

    // Muting one tab immediately drops badge from 2 to 1.
    const tabMuted = L.muteTab(base, 'w1', 0, true);
    useTerms.setState({ machines: { m: { ...termsState, layout: tabMuted } } });
    expect(badge.at(-1)).toBe(1);
    expect(document.title).toMatch(/^\(1\) /);

    // Muting the workspace immediately clears the badge to 0.
    const wsMuted = L.muteWorkspace(base, 'w1', true);
    useTerms.setState({ machines: { m: { ...termsState, layout: wsMuted } } });
    expect(badge.at(-1)).toBe('clear');
    expect(document.title).not.toMatch(/^\(/);

    // Unmuting the workspace immediately restores the badge to 2.
    const unmuted = L.muteWorkspace(wsMuted, 'w1', false);
    useTerms.setState({ machines: { m: { ...termsState, layout: unmuted } } });
    expect(badge.at(-1)).toBe(2);
    expect(document.title).toMatch(/^\(2\) /);
  });

  it('excludes client-dismissed blocked items and offline machines from the badge', () => {
    updateBadge(true);
    expect(badge.at(-1)).toBe(2);
    const t1 = useTerms.getState().machines.m.terminals.t1;
    dismissAttentionItem({ m: 'm', terminal: 't1', record: t1, status: 'blocked' });
    expect(badge.at(-1)).toBe(1);
    expect(document.title).toMatch(/^\(1\) /);

    // The same address may now report a new block or an exited program.
    const replace = (patch: Partial<TerminalRecord>) =>
      useTerms.setState((s) => ({
        machines: { m: { ...s.machines.m, terminals: { ...s.machines.m.terminals, t1: { ...t1, ...patch } } } },
      }));
    replace({ turn: 2 });
    expect(badge.at(-1)).toBe(2);
    replace({ state: 'exited' });
    expect(badge.at(-1)).toBe(1);
    // Offline/disabled machine clears remaining badge immediately.
    useStore.getState().setMachines([{ ...machine, status: 'error', recovery: 'retrying' }]);
    expect(badge.at(-1)).toBe('clear');
    expect(document.title).not.toMatch(/^\(/);
  });
});
