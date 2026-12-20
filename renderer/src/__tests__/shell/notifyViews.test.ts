// @vitest-environment jsdom
//
// Agent notifications of plugins' panes (a chat's; plugins/api.ts
// ViewStatusDef): terminal "" and the plugin's own members point to the
// pane, which the notification names, places and shows when clicked; the
// done sound is left out when the user looks at it; the badge counts the
// blocked ones; terminals' notifications are as they were.

import { afterEach, describe, expect, it, vi } from 'vitest';

const played = vi.fn();
vi.mock('../../attention/sound', async (orig) => ({
  ...(await orig<typeof import('../../attention/sound')>()),
  playSound: (k: string) => played(k),
}));

import { notifiedPane, notifyAgent, updateBadge } from '../../attention/notify';
import { useSettings } from '../../core/settings';
import { useStore } from '../../state/store';
import * as L from '../../core/layout';
import { settle } from '../fakeTerms';
import { setViewStatus } from '../viewStatusPlugin';
import { withNotificationViews } from './notificationPage';

const page = withNotificationViews();
const { shown, badge } = page;
afterEach(() => {
  played.mockClear();
});

const chat = (status: 'blocked' | 'done', to = 'v1') => ({
  terminal: '',
  thing: to,
  agent: 'claude',
  display_agent: 'Claude Code',
  agent_status: status,
  title: 'fix tests',
});

describe("a plugin's pane's notification", () => {
  it('names the agent, says where its pane is and shows it when clicked', async () => {
    expect(notifiedPane('m', chat('blocked'))).toBe('view:v1');
    notifyAgent('m', chat('blocked'), false);
    expect(shown.map(({ title, body, tag }) => ({ title, body, tag }))).toEqual([
      { title: 'Claude Code needs your input', body: 'gpu · api · 2\nfix tests', tag: 'm|view:v1' },
    ]);
    shown[0].onclick!();
    await settle();
    const layout = page.hub.model.layout('m')!;
    expect(L.selectedTab(layout)?.focused).toBe('view:v1');
  });

  it('says only the machine when no pane shows it, and shows nothing when clicked', async () => {
    expect(notifiedPane('m', chat('done', 'gone'))).toBeUndefined();
    expect(notifiedPane('m', { terminal: '', agent_status: 'done' })).toBeUndefined();
    notifyAgent('m', chat('done', 'gone'), false);
    expect(shown.map(({ body, tag }) => ({ body, tag }))).toEqual([{ body: 'gpu\nfix tests', tag: undefined }]);
    shown[0].onclick!();
    await settle();
    expect(L.selectedTab(page.hub.model.layout('m')!)?.focused).toBe('t1');
  });

  it('says a blocked pane in a toast while the page is in front', () => {
    page.visible(true);
    const toast = vi.spyOn(useStore.getState(), 'toast');
    notifyAgent('m', chat('blocked'), false);
    expect(shown).toEqual([]);
    expect(toast).toHaveBeenCalledWith(
      'Claude Code needs your input · gpu · api · 2',
      expect.objectContaining({ label: 'Show' }),
      undefined,
      undefined,
    );
  });

  it('plays the done sound unless the user looks at the pane', () => {
    page.visible(true);
    // Its tab is not shown.
    notifyAgent('m', chat('done'), true);
    expect(played.mock.calls).toEqual([['done']]);
    // Its tab is shown, another pane focused.
    page.hub.model.mutate('m', (l) => L.selectTab(l, 'aaaaaaaa', 1));
    notifyAgent('m', chat('done'), true);
    expect(played.mock.calls.length).toBe(2);
    // Shown and focused.
    page.hub.model.mutate('m', (l) => L.focusPane(l, 'view:v1'));
    notifyAgent('m', chat('done'), true);
    expect(played.mock.calls.length).toBe(2);
    // The request sound always plays.
    notifyAgent('m', chat('blocked'), true);
    expect(played.mock.calls.at(-1)).toEqual(['request']);
    // A terminal's done on screen plays none, as before.
    notifyAgent('m', { terminal: 't2', agent: 'claude', agent_status: 'done' }, true);
    expect(played.mock.calls.length).toBe(3);
  });
});

describe('the badge', () => {
  it("counts the blocked plugins' panes with the terminals' agents, as they change", async () => {
    updateBadge();
    expect(document.title).not.toMatch(/^\(/);
    setViewStatus('v1', 'blocked');
    expect(badge.at(-1)).toBe(1);
    expect(document.title).toMatch(/^\(1\) /);
    page.hub.event('m', 'agent', 't2', { agent_status: 'blocked' });
    await settle();
    expect(badge.at(-1)).toBe(2);
    setViewStatus('v1', 'working');
    expect(badge.at(-1)).toBe(1);
    expect(document.title).toMatch(/^\(1\) /);
    // Off, the plugin's panes count no more.
    setViewStatus('v1', 'blocked');
    expect(badge.at(-1)).toBe(2);
    // Muting the tab with the blocked plugin view excludes it from the badge.
    page.hub.model.mutate('m', (l) => L.muteTab(l, 'aaaaaaaa', 1, true));
    await settle();
    expect(badge.at(-1)).toBe('clear');
    // Unmuting restores both blocked panes in tab 1 (t2 + v1).
    page.hub.model.mutate('m', (l) => L.muteTab(l, 'aaaaaaaa', 1, false));
    await settle();
    expect(badge.at(-1)).toBe(2);
    useSettings.setState({ values: { 'plugins.dummy.enabled': { value: false, source: 'global' } } });
    expect(badge.at(-1)).toBe(1);
  });
});
