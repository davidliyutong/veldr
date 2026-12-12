// @vitest-environment jsdom
//
// A browser pane's notice of the agents (BrowserNotice.tsx,
// docs/features/48-agent-browser-cdp.md): an agent's browser_act on the
// page, as this page heard it, says that the agent drives it, with Take
// Over and Stop (asked first while the agent works); the page taken over
// says so with Give Back; nothing once the drive is over, the agent stopped,
// or the plugin off; view only, the actions say why they cannot act.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { useDialog } from '../../../dialog';
import { t } from '../../../i18n';
import { useStore } from '../../../state/store';
import { stubPlugin, withPlugins } from '../../../__tests__/fixtures';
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
  permissions: { tier: 'standard', crossWorkspace: 'always_ask' },
  effectivePermissions: { tier: 'standard', crossWorkspace: 'always_ask' },
  createdAt: 1,
  updatedAt: 1,
  ...over,
});

let host: HTMLDivElement;
let root: Root;
const calls: Array<{ url: string; method?: string }> = [];
const notice = () => host.querySelector<HTMLElement>('[data-notice]');
const action = (name: string) => host.querySelector<HTMLButtonElement>(`[data-action="${name}"]`);

/** What the hub says of an agent's call on a view. */
const act_ = (tool: string, ok = true, view = VIEW) =>
  act(() =>
    collabMessage('m1', {
      kind: 'activity',
      entry: { id: `act_${Math.random()}`, at: 1, sessionId: 'chat_a', nodeId: 'm1', workspaceId: 'ws1', tool, view, ok },
    }),
  );

beforeEach(() => {
  calls.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), method: init?.method });
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }),
  );
  useCollab.setState({ sessions: [session()], takeovers: {}, drives: {}, activity: [] });
  useStore.getState().setViewOnly(false);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  act(() => root.render(createElement(BrowserAgentNotice, { viewId: VIEW })));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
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
    await act(async () => host.querySelector<HTMLButtonElement>(`[data-collab-give-back="${VIEW}"]`)!.click());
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

  it('says why a view-only page can neither take over nor stop', async () => {
    act(() => useStore.getState().setViewOnly(true));
    await act_('browser_act');
    expect(action('take-over')!.getAttribute('aria-disabled')).toBe('true');
    expect(action('stop')!.getAttribute('aria-disabled')).toBe('true');
    await act(async () => action('take-over')!.click());
    expect(calls).toEqual([]);
  });
});
