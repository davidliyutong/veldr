// @vitest-environment jsdom
//
// A browser pane's notice of the agents (BrowserNotice.tsx,
// docs/features/48-agent-browser-cdp.md): an agent's browser_act on the
// page, as this page heard it, says that the agent drives it, with Take
// Over and Stop (asked first while the agent works); the page taken over
// says so with Give Back; nothing once the drive is over, the agent stopped,
// or the plugin off.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';
import { useDialog } from '@workspace/ui/dialogState';
import { t } from '@host/i18n';
import { stubPlugin, withPlugins } from '@test/plugins';
import { useSettings } from '@host/settings';
import { collabMessage, useCollab, type CollabSession } from '../api';
import { BrowserAgentNotice, DRIVE_MS } from '../BrowserNotice';

withPlugins([stubPlugin('collab', { title: 'plugins.collab.title' })]);

const VIEW = 'm1|bview_1';
const session = (over: Partial<CollabSession> = {}): CollabSession => ({
  sessionId: 'chat_a',
  hubId: 'hub_1',
  nodeId: 'm1',
  workspaceId: 'ws1',
  workspaceKey: 'hub_1/m1/ws1',
  agentKind: 'claude',
  cwd: '/repo',
  status: 'active',
  state: 'working',
  running: true,
  chat: true,
  nickname: 'Fixer',
  wakeEnabled: true,
  createdAt: 1,
  updatedAt: 1,
  ...over,
});

const ui = withTestRoot();
const calls: Array<{ url: string; method?: string }> = [];
const notice = () => ui.host.querySelector<HTMLElement>('[data-notice]');
const action = (name: string) => ui.host.querySelector<HTMLButtonElement>(`[data-action="${name}"]`);

/** What the hub says of an agent's call on a view. */
const act_ = (tool: string, ok = true, view = VIEW) =>
  act(() =>
    collabMessage('m1', {
      kind: 'activity',
      entry: { id: `act_${Math.random()}`, at: 1, sessionId: 'chat_a', nodeId: 'm1', workspaceId: 'ws1', tool, view, ok },
    }),
  );

beforeEach(() => {
  useSettings.setState({ values: { 'plugins.collab.enabled': { value: true, source: 'global' } } });
  calls.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), method: init?.method });
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }),
  );
  useCollab.setState({ sessions: [session()], takeovers: {}, drives: {}, activity: [] });

  ui.render(createElement(BrowserAgentNotice, { viewId: VIEW }));
});

afterEach(() => {
  ui.unmount();
  useDialog.setState({ current: undefined });
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('BrowserAgentNotice', () => {
  it('says nothing until an agent acts on the page, nor for its reads, its failures or another page', async () => {
    expect(notice()).toBeNull();
    await act_('read_browser');
    await act_('browser_act', false);
    await act_('browser_act', true, 'm1|other');
    expect(notice()).toBeNull();
    await act_('browser_act');
    expect(notice()?.dataset.notice).toBe('agent');
    expect(notice()?.textContent).toContain(t('collab.takeover.drives', { agent: 'Fixer' }));
  });

  it('takes the page over: the hub is told, and the notice offers to give it back, its card kept away', async () => {
    await act_('browser_act');
    await act(async () => action('take-over')!.click());
    await act(async () => {});
    expect(calls).toContainEqual({ url: `/api/p/collab/browser/${encodeURIComponent(VIEW)}/takeover`, method: 'POST' });
    expect(useCollab.getState().takeovers[VIEW]?.kept).toBe(true);
    // The hub's event of it keeps it kept (no card in the notifications).
    act(() => collabMessage('m1', { kind: 'browser_takeover', viewId: VIEW, takenOver: true, reason: 'explicit', at: 2 }));
    expect(useCollab.getState().takeovers[VIEW]?.kept).toBe(true);
    expect(notice()?.dataset.notice).toBe('taken-over');
    await act(async () => ui.host.querySelector<HTMLButtonElement>(`[data-collab-give-back="${VIEW}"]`)!.click());
    await act(async () => {});
    expect(calls).toContainEqual({ url: `/api/p/collab/browser/${encodeURIComponent(VIEW)}/reauthorize`, method: 'POST' });
    expect(useCollab.getState().takeovers[VIEW]).toBeUndefined();
  });

  it('stops the agent, asking first while it works', async () => {
    await act_('browser_act');
    await act(async () => action('stop')!.click());
    const asked = useDialog.getState().current;
    expect(asked?.kind).toBe('confirm');
    await act(async () => {
      useDialog.setState({ current: undefined });
      if (asked?.kind === 'confirm') asked.resolve(true);
    });
    await act(async () => {});
    expect(calls).toContainEqual({ url: '/api/m/m1/p/chat/close?chat=chat_a', method: 'POST' });
  });

  it('offers no Stop for another client’s agent, and goes once the agent stops or the drive is over', async () => {
    useCollab.setState({ sessions: [session({ chat: false, running: false, status: 'active' })] });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    await act_('browser_act');
    expect(action('take-over')).not.toBeNull();
    expect(action('stop')).toBeNull();
    await act(async () => void vi.advanceTimersByTime(DRIVE_MS + 100));
    expect(notice()).toBeNull();
    await act_('browser_act');
    expect(notice()).not.toBeNull();
    act(() => useCollab.setState({ sessions: [session({ chat: false, state: undefined, status: 'closed' })] }));
    expect(notice()).toBeNull();
  });
});
