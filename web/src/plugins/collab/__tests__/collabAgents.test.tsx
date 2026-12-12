// @vitest-environment jsdom
//
// Collaborating agents as the user sees them (docs/features/47): every
// agent and terminal an agent made opens in a tab of its workspace, behind
// the one shown unless it was to be focused, and the hub hears once the
// layout holds it (plugins/collab/openings.ts); the Agents tab shows each
// agent under the one that started it with its nickname and live state,
// and shows, stops, deletes or removes it; the Activity tab lists what
// agents did.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const openTarget = vi.fn(async (_target: unknown, _o?: unknown) => 'view:chat-pane');
const openPage = vi.fn(async (_m: string, _url: string, o: { id: string }) => `view:${o.id}`);
vi.mock('../../../lib/conn', () => ({ conn: { api: () => Promise.resolve({}), setTheme: () => {}, send: () => {}, connected: true } }));

import * as L from '../../../term/layout';
import { terms, useTerms } from '../../../state/terms';
import { useStore } from '../../../state/store';
import { useDialog } from '../../../dialog';
import { setLocale, t } from '../../../i18n';
import { actions } from '../../../actions';
import { definePlugins } from '../../registry';
import { filesPlugin } from '../../files';
import { stubPlugin, withPlugins } from '../../../__tests__/fixtures';
import { inPanel } from '../../../__tests__/inPanel';
import { collabMessage, useCollab, type CollabSession } from '../api';
import '../openings';
import { CollabPanel } from '../CollabPanel';
import { CollabOverlays } from '../Approvals';

const chatStub = stubPlugin('chat', { viewStatus: { openTarget } as never });
const browserStub = stubPlugin('browser', { openPage } as never);
withPlugins([chatStub, browserStub, filesPlugin]);

const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
};

const answerConfirm = async (ok: boolean) => {
  const req = useDialog.getState().current;
  expect(req?.kind).toBe('confirm');
  await act(async () => {
    useDialog.setState({ current: undefined });
    if (req?.kind === 'confirm') req.resolve(ok);
  });
  await act(flush);
};

/** A layout of machine m with workspaces ws1 (tab t1) and ws2 (tab t2), ws1 shown. */
function seedLayout(m: string) {
  let layout: L.Layout = {
    version: 2,
    selected: 0,
    workspaces: [
      { id: 'ws1', name: 'one', cwd: '/a', selected: 0, tabs: [{ root: { terminal: 't1' }, focused: 't1' }] },
      { id: 'ws2', name: 'two', cwd: '/b', selected: 0, tabs: [{ root: { terminal: 't2' }, focused: 't2' }] },
    ],
  };
  vi.spyOn(terms, 'layout').mockImplementation((x) => (x === m ? layout : undefined));
  vi.spyOn(terms, 'mutate').mockImplementation((x, fn) => {
    if (x !== m) return false;
    const next = fn(layout);
    if (next === layout) return false;
    layout = next;
    useTerms.setState((s) => ({
      machines: { ...s.machines, [m]: { ...s.machines[m], terminals: s.machines[m]?.terminals ?? {}, layout } },
    }));
    return true;
  });
  vi.spyOn(terms, 'whenWritten').mockResolvedValue(true);
  useTerms.setState({ machines: { [m]: { terminals: { t1: {} as never, t2: {} as never, t9: {} as never }, layout } } });
  return () => layout;
}

let calls: { url: string; method: string }[] = [];
let root: Root | undefined;
beforeEach(() => {
  // What the panel keeps between showings (its tab, filters) starts afresh.
  localStorage.clear();
  setLocale('en');
  calls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method ?? 'GET' });
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }),
  );
  useStore.setState({ viewOnly: false, machines: { gpu: { id: 'gpu', label: 'GPU', status: 'ready' } as never } });
  useCollab.setState({ openings: {}, activity: [], sessions: [], takeovers: {} });
  openTarget.mockClear();
  openPage.mockClear();
});
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  useDialog.setState({ current: undefined });
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const opening = (o: Record<string, unknown>) => ({ nodeId: 'gpu', workspaceId: 'ws2', focus: false, at: 1, ...o });

describe('what agents make opens in a tab', () => {
  it('a terminal opens behind the shown tab, in its workspace; the hub hears once the layout holds it', async () => {
    const layout = seedLayout('gpu');
    collabMessage('', { kind: 'opening', opening: opening({ id: 'open_1', action: 'open_terminal', terminalId: 't9' }) });
    await flush();
    const ws2 = layout().workspaces[1]!;
    expect(ws2.tabs.map((t) => (t.root as { terminal: string }).terminal)).toEqual(['t2', 't9']);
    // Behind: neither the shown workspace nor ws2's shown tab changed.
    expect(layout().selected).toBe(0);
    expect(ws2.selected).toBe(0);
    expect(calls).toContainEqual({ url: '/api/p/collab/openings/open_1/done', method: 'POST' });
    expect(useCollab.getState().openings).toEqual({});
  });

  it('an agent opens through the chat plugin in its workspace, selected when focused; a gone workspace gives way', async () => {
    seedLayout('gpu');
    collabMessage('', {
      kind: 'opening',
      opening: opening({ id: 'open_2', action: 'open_agent', sessionId: 'chat_1', agentKind: 'codex' }),
    });
    await flush();
    expect(openTarget).toHaveBeenLastCalledWith(
      { kind: 'chat', machine: 'gpu', chat: 'chat_1', agent: 'codex' },
      { workspace: 'ws2', select: false },
    );
    collabMessage('', {
      kind: 'opening',
      opening: opening({ id: 'open_3', action: 'open_agent', sessionId: 'chat_2', workspaceId: 'closed', focus: true }),
    });
    await flush();
    expect(openTarget).toHaveBeenLastCalledWith({ kind: 'chat', machine: 'gpu', chat: 'chat_2' }, { workspace: undefined, select: true });
  });

  it('a file opens in an editor of its workspace at its line, a preview in a tab of its own, both behind', async () => {
    const layout = seedLayout('gpu');
    const ws2Panes = () => layout().workspaces[1]!.tabs.map((t) => t.root as Record<string, Record<string, unknown>>);
    collabMessage('', { kind: 'opening', opening: opening({ id: 'open_f', action: 'open_file', path: '/b/a.ts', line: 12 }) });
    await flush();
    const editor = ws2Panes()[1]!.view!;
    expect(editor).toMatchObject({ plugin: 'files', kind: 'editor', path: '/b/a.ts', line: 12, preview: false });
    // Again at another line: the same editor, at that line.
    collabMessage('', { kind: 'opening', opening: opening({ id: 'open_g', action: 'open_file', path: '/b/a.ts', line: 40 }) });
    await flush();
    expect(ws2Panes()).toHaveLength(2);
    expect(ws2Panes()[1]!.view).toMatchObject({ id: editor.id, line: 40 });
    collabMessage('', { kind: 'opening', opening: opening({ id: 'open_p', action: 'open_preview', path: '/b/plot.png' }) });
    await flush();
    expect(ws2Panes()[2]!.preview).toMatchObject({ path: '/b/plot.png' });
    // Without the File Explorer a file opens in a preview too.
    definePlugins([chatStub, browserStub]);
    collabMessage('', { kind: 'opening', opening: opening({ id: 'open_q', action: 'open_file', path: '/b/notes.md' }) });
    await flush();
    expect(ws2Panes()[3]!.preview).toMatchObject({ path: '/b/notes.md' });
    expect(layout().selected).toBe(0);
    expect(layout().workspaces[1]!.selected).toBe(0);
    for (const id of ['open_f', 'open_g', 'open_p', 'open_q'])
      expect(calls).toContainEqual({ url: `/api/p/collab/openings/${id}/done`, method: 'POST' });
  });

  it('a page opens through the browser plugin as the pane the hub named', async () => {
    seedLayout('gpu');
    collabMessage('', {
      kind: 'opening',
      opening: opening({ id: 'open_b', action: 'open_browser', url: 'https://example.com/', paneId: 'bview_1' }),
    });
    await flush();
    expect(openPage).toHaveBeenCalledWith('gpu', 'https://example.com/', { id: 'bview_1', workspace: 'ws2', select: false });
  });

  it('a view-only page and another page that placed it first leave it', async () => {
    seedLayout('gpu');
    useStore.setState({ viewOnly: true });
    collabMessage('', { kind: 'opening', opening: opening({ id: 'open_4', action: 'open_terminal', terminalId: 't9' }) });
    await flush();
    expect(calls).toEqual([]);
    useStore.setState({ viewOnly: false });
    collabMessage('', { kind: 'opening_done', id: 'open_4' });
    expect(useCollab.getState().openings).toEqual({});
  });
});

describe('the Agents and Activity tabs', () => {
  const session = (o: Partial<CollabSession>): CollabSession => ({
    sessionId: 's',
    hubId: 'h',
    nodeId: 'gpu',
    workspaceId: 'ws1',
    workspaceKey: 'h/gpu/ws1',
    agentKind: 'codex',
    cwd: '/repo',
    status: 'idle',
    wakeEnabled: false,
    permissions: { tier: 'standard', crossWorkspace: 'always_ask' },
    effectivePermissions: { tier: 'standard', crossWorkspace: 'always_ask' },
    createdAt: 1,
    updatedAt: 1,
    ...o,
  });

  async function render(tab: string) {
    const host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => root!.render(inPanel(CollabPanel)));
    await act(async () => (host.querySelector(`[role="tab"][data-value="${tab}"]`) as HTMLButtonElement).click());
    return host;
  }
  const seed = () =>
    useCollab.setState({
      sessions: [
        session({ sessionId: 'lead', agentKind: 'claude', state: 'idle', running: true, createdAt: 1 }),
        session({
          sessionId: 'chat_1',
          nickname: 'Reviewer',
          state: 'working',
          running: true,
          startedBy: 'lead',
          chat: true,
          createdAt: 2,
        }),
        session({ sessionId: 'chat_2', state: 'gone', running: false, chat: true, createdAt: 3 }),
      ],
    });

  it('each agent under the one that started it, with its nickname and live state', async () => {
    seed();
    // The fetches of the panel's own load answer nothing it keeps.
    const host = await render('agents');
    await act(async () => {
      seed();
    });
    const row = (id: string) => host.querySelector(`[data-session="${id}"]`) as HTMLElement;
    expect(row('chat_1').dataset.depth).toBe('1');
    expect(row('chat_1').querySelector('.collab-row-title')?.textContent).toBe('Reviewer');
    expect(row('chat_1').querySelector('[data-state]')?.textContent).toBe('Working');
    expect(row('chat_1').textContent).toContain('started by Claude Code');
    // A live update of its state.
    await act(async () =>
      collabMessage('', { kind: 'agent_state', sessionId: 'chat_1', state: 'waiting', running: true, nickname: 'Reviewer' }),
    );
    expect(row('chat_1').querySelector('[data-state]')?.textContent).toBe('Waiting for you');
    // A session whose chat is gone offers only to be removed.
    expect([...row('chat_2').querySelectorAll('[data-action]')].map((b) => (b as HTMLElement).dataset.action)).toEqual(['end', 'settings']);
    // The card at the panel's narrowest width: its name and its badges
    // flow (the badges together onto the next line when the name leaves
    // them no room); its buttons are a bar in a row of their own, whose
    // width is the bar's flex basis (in the card's column of lines that
    // basis would be its height); Permissions keeps its text, never an
    // icon alone.
    const head = row('chat_1').querySelector('.collab-flow-head')!;
    expect(head.classList.contains('ui-flow')).toBe(true);
    expect(head.querySelector('.collab-item-name .collab-row-title')?.textContent).toBe('Reviewer');
    expect(head.querySelector('.collab-badges [data-state]')).not.toBeNull();
    const bar = row('chat_1').querySelector<HTMLElement>('.ui-action-bar')!;
    expect(bar.parentElement!.classList.contains('collab-item-actions')).toBe(true);
    expect(bar.parentElement!.parentElement).toBe(row('chat_1'));
    expect(row('chat_1').querySelector('[data-action="settings"] svg')).toBeNull();
    // Its settings, each a line that puts the control under its name when
    // the line has no room for both.
    await act(async () => row('chat_1').querySelector<HTMLButtonElement>('[data-action="settings"]')!.click());
    const settings = [...row('chat_1').querySelectorAll('.collab-setting')];
    expect(settings).toHaveLength(3);
    expect(settings.every((s) => s.classList.contains('ui-flow'))).toBe(true);
  });

  it('shows, stops, deletes (after asking) and removes agents', async () => {
    seed();
    const host = await render('agents');
    await act(async () => {
      seed();
    });
    const press = async (id: string, action: string) =>
      act(async () => (host.querySelector(`[data-session="${id}"] [data-action="${action}"]`) as HTMLButtonElement).click());
    await press('chat_1', 'show');
    expect(openTarget).toHaveBeenCalledWith({ kind: 'chat', machine: 'gpu', chat: 'chat_1', agent: 'codex' });
    await press('chat_1', 'stop');
    await answerConfirm(true);
    expect(calls).toContainEqual({ url: '/api/m/gpu/p/chat/close?chat=chat_1', method: 'POST' });
    await press('chat_1', 'delete');
    await answerConfirm(true);
    expect(calls).toContainEqual({ url: '/api/m/gpu/p/chat/chat?chat=chat_1', method: 'DELETE' });
    await press('chat_2', 'end');
    expect(calls).toContainEqual({ url: '/api/p/collab/sessions/chat_2', method: 'DELETE' });
  });

  it('selects agents with Ctrl and Shift; the bar and Delete act on all of them after one question', async () => {
    seed();
    const host = await render('agents');
    await act(async () => {
      seed();
    });
    const row = (id: string) => host.querySelector(`[data-session="${id}"]`) as HTMLElement;
    const click = (el: Element, o: MouseEventInit = {}) =>
      act(async () => void el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...o })));
    // A plain click selects nothing; jsdom is no Mac, so Ctrl toggles.
    await click(row('lead'));
    expect(host.querySelectorAll('[role="row"][aria-selected="true"]')).toHaveLength(0);
    await click(row('lead'), { ctrlKey: true });
    await click(row('chat_2'), { shiftKey: true });
    expect(
      [...host.querySelectorAll<HTMLElement>('[role="row"][aria-selected="true"] [data-session]')].map((r) => r.dataset.session),
    ).toEqual(['lead', 'chat_1', 'chat_2']);
    expect(host.querySelector('.ui-selection-bar')?.textContent).toContain('3 selected');
    // A row's own button is not a selection click.
    await click(row('chat_1').querySelector('[data-action="settings"]')!, { ctrlKey: true });
    expect(host.querySelectorAll('[role="row"][aria-selected="true"]')).toHaveLength(3);
    // Delete: the ones with a chat to delete (one here), asked once.
    const before = calls.length;
    await act(async () => void row('lead').dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true })));
    await answerConfirm(true);
    expect(calls.slice(before)).toEqual([{ url: '/api/m/gpu/p/chat/chat?chat=chat_1', method: 'DELETE' }]);
    // Escape clears the selection.
    await act(async () => void row('lead').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    expect(host.querySelectorAll('[role="row"][aria-selected="true"]')).toHaveLength(0);
  });

  it('lists what agents did, the latest first, filtered by agent', async () => {
    seed();
    const host = await render('activity');
    await act(async () => {
      seed();
      collabMessage('', {
        kind: 'activity',
        entry: { id: 'a1', at: 1, sessionId: 'lead', nodeId: 'gpu', workspaceId: 'ws1', tool: 'start_agent', agent: 'chat_1', ok: true },
      });
      collabMessage('', {
        kind: 'activity',
        entry: {
          id: 'a2',
          at: 2,
          sessionId: 'chat_1',
          nodeId: 'gpu',
          workspaceId: 'ws1',
          tool: 'stop_agent',
          agent: 'lead',
          ok: false,
          error: 'approval_denied',
        },
      });
    });
    const rows = [...host.querySelectorAll('[data-activity]')] as HTMLElement[];
    expect(rows.map((r) => r.dataset.activity)).toEqual(['a2', 'a1']);
    expect(rows[1]!.textContent).toContain('Start an agent · Reviewer');
    expect(rows[0]!.textContent).toContain('Not done');
    // A message's delivery, and a delivery that ended.
    await act(async () => {
      collabMessage('', {
        kind: 'activity',
        entry: {
          id: 'a3',
          at: 3,
          sessionId: 'lead',
          nodeId: 'gpu',
          workspaceId: 'ws1',
          tool: 'message_agent',
          agent: 'chat_1',
          ok: true,
          delivery: 'wake_off',
        },
      });
      collabMessage('', {
        kind: 'activity',
        entry: {
          id: 'a4',
          at: 4,
          sessionId: 'chat_1',
          nodeId: 'gpu',
          workspaceId: 'ws1',
          tool: 'wake',
          agent: 'lead',
          via: 'steer',
          ok: false,
          error: 'failed',
        },
      });
    });
    const row = (id: string) => host.querySelector(`[data-activity="${id}"]`)!.textContent;
    expect(row('a3')).toContain('Reviewer · waits: its auto-wake is off');
    expect(row('a4')).toContain('Messages delivered · Claude Code lead · into its running turn · Its turn failed.');
  });
});

describe('what agents did, as links', () => {
  it('an entry’s subject shows its pane; Clear hides the entries from this view until Undo', async () => {
    seedLayout('gpu');
    const focus = vi.spyOn(actions, 'focusPane').mockImplementation(() => {});
    useCollab.setState({ sessions: [] });
    const host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => root!.render(inPanel(CollabPanel)));
    await act(async () => (host.querySelector('[role="tab"][data-value="activity"]') as HTMLButtonElement).click());
    await act(async () =>
      collabMessage('', {
        kind: 'activity',
        entry: { id: 'a5', at: 5, sessionId: 'lead', nodeId: 'gpu', workspaceId: 'ws1', tool: 'send_text', terminal: 't1', ok: true },
      }),
    );
    const row = () => host.querySelector('[data-activity="a5"]');
    await act(async () => row()!.querySelector<HTMLButtonElement>('[data-link="subject"]')!.click());
    expect(focus).toHaveBeenCalledWith('gpu', 't1');

    await act(async () => host.querySelector<HTMLButtonElement>('[data-action="clear-activity"]')!.click());
    expect(row()).toBeNull();
    expect(host.querySelector('[data-activity-hidden]')?.textContent).toContain(t('collab.activity.hidden', { n: 1 }));
    const toast = useStore.getState().toasts.find((x) => x.msg === t('collab.activity.cleared'))!;
    await act(async () => toast.action!.run());
    await act(async () => {});
    expect(row()).not.toBeNull();
  });
});

describe('a page the user took over from agents', () => {
  it('is told with its address until the user gives it back or keeps it, or it closes', async () => {
    seedLayout('gpu');
    terms.mutate('gpu', (l) =>
      L.openPane(l, { view: { id: 'bview_1', plugin: 'browser', kind: 'page', url: 'https://example.com/a' } }, 'ws1', false),
    );
    const host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => root!.render(<CollabOverlays />));
    const card = (id: string) => document.querySelector(`[data-takeover="${id}"]`) as HTMLElement | null;
    await act(async () => {
      collabMessage('', { kind: 'browser_takeover', viewId: 'gpu|bview_1', takenOver: true, reason: 'user_input', at: 1 });
      collabMessage('', { kind: 'browser_takeover', viewId: 'popup-1', takenOver: true, reason: 'user_input', at: 2 });
      collabMessage('', { kind: 'browser_takeover', viewId: 'gpu|bview_2', takenOver: true, reason: 'user_input', at: 3 });
    });
    expect(card('gpu|bview_1')?.textContent).toContain('https://example.com/a');
    expect(card('popup-1')?.textContent).toContain('popup-1');
    // Given back: the hub unlocks it for the agents.
    await act(async () => (card('gpu|bview_1')!.querySelector('[data-action="give-back"]') as HTMLButtonElement).click());
    await flush();
    expect(calls).toContainEqual({ url: `/api/p/collab/browser/${encodeURIComponent('gpu|bview_1')}/reauthorize`, method: 'POST' });
    expect(card('gpu|bview_1')).toBeNull();
    // Kept: the card goes, the view stays the user's.
    await act(async () => (card('popup-1')!.querySelector('[data-action="keep"]') as HTMLButtonElement).click());
    expect(card('popup-1')).toBeNull();
    // Closed, or given back from another page.
    await act(async () => collabMessage('', { kind: 'browser_view_closed', viewId: 'gpu|bview_2', at: 4 }));
    expect(card('gpu|bview_2')).toBeNull();
    expect(calls.filter((c) => c.url.includes('/browser/'))).toHaveLength(1);
  });
});
