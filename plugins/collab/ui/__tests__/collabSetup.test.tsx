// @vitest-environment jsdom
//
// A collaboration setup as the user handles it (docs/features/47): a
// workspace's collaboration is stopped and deleted (after saying what
// ends), renamed in place and has a menu; a chat pane says whether its
// agent has its collaboration MCP server and what it reaches through it;
// the managed config is files opened in the editor, whose saves make
// versions and whose problems are said beside them.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { create } from 'zustand';

const openTarget = vi.fn(async (_target: unknown, _o?: unknown) => 'view:chat-pane');
const renameTarget = vi.fn(async (_target: unknown, _title: string) => {});
vi.mock('../../../../renderer/src/lib/conn', () => ({
  conn: { api: () => Promise.resolve({}), setTheme: () => {}, send: () => {}, connected: true },
}));

import { actions } from '../../../../renderer/src/actions';
import { isItem, useMenu } from '@workspace/ui/contextMenu';
import { useDialog } from '@workspace/ui/dialogState';
import { answerConfirm, jsonResponse, session, stubCollab, workspace, type Call } from './collabFixture';
import { t } from '@host/i18n';
import { FileOpenerService, FileWatchService, serviceRegistry, type FileOpenerApi } from '../../../../renderer/src/plugin-host/platform';
import { definePlugins } from '../../../../renderer/src/plugin-host/registry';
import { useStore } from '../../../../renderer/src/state/store';
import { useTerms } from '../../../../renderer/src/state/terms';
import { renameWorkspace, type Layout } from '@host/layout';
import { FakeHub, settle } from '@test/hub';
import { stubPlugin, withPlugins, withService } from '@test/plugins';
import { useSettings } from '@host/settings';
import { inPanel } from '@test/panel';
import { tooltipText } from '@workspace/ui/testing';
import {
  activateManagedConfig,
  collabMessage,
  createConfigFile,
  endSession,
  keepView,
  removeWorkspace,
  resumeAgent,
  saveManagedConfig,
  setSessionWake,
  useCollab,
  type CollabMcpLink,
  type CollabMessage,
  type CollabSession,
  type CollabWorkspace,
} from '../api';
import { PANEL_VIEWS_KEY, TAB_AREA } from '@workspace/ui';
import { storage } from '@workspace/client-core/brand';
import { CollabOverlays } from '../Approvals';
import { CollabPanel } from '../CollabPanel';
import { collabWork, followConfigPublication } from '../work';
import { ChatMcpIndicator } from '../McpIndicator';
import { MCP_STATUS, reachableAgents, shownLink, workspaceOfPane, workspaceTerminals } from '../reach';

const collabStub = stubPlugin('collab', { title: 'plugins.collab.title' });
const filesStub = stubPlugin('files', { title: 'files.title' });
const chatStub = stubPlugin('chat', { viewStatus: { openTarget, renameTarget } as never });

function createFakeOpener(): FileOpenerApi {
  const useRevealable = create<Record<string, boolean>>(() => ({}));
  return {
    openEditor: vi.fn(async () => 'view:e1'),
    openFiles: vi.fn(async () => {}),
    openFolder: vi.fn(async () => false),
    revealInExplorer: vi.fn(),
    openFolderInExplorer: vi.fn(),
    revealInSystem: vi.fn(async () => {}),
    loadRevealable: vi.fn(),
    useRevealable,
  };
}

withPlugins([collabStub, filesStub, chatStub]);
withService(FileOpenerService, createFakeOpener);

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

/** Workspace ws1 with a chat pane and two terminals, ws2 with one. */
const LAYOUT: Layout = {
  version: 2,
  selected: 0,
  workspaces: [
    {
      id: 'ws1',
      name: 'Build',
      cwd: '/repo',
      selected: 0,
      tabs: [
        {
          id: 'chat',
          root: {
            split: 'horizontal',
            ratio: 0.5,
            children: [{ view: { id: 'c1', plugin: 'chat', kind: 'chat', chat: 'chat_a' } }, { terminal: 't1' }],
          },
          focused: 'view:c1',
        },
        { id: 't2', root: { terminal: 't2' }, focused: 't2' },
      ],
    },
    { id: 'ws2', name: 'Other', cwd: '/b', selected: 0, tabs: [{ id: 't9', root: { terminal: 't9' }, focused: 't9' }] },
  ],
};

let host: HTMLDivElement;
let root: Root;

async function renderPanel() {
  await act(async () => root.render(inPanel(CollabPanel)));
  await act(flush);
}

beforeEach(() => {
  useSettings.setState({ values: { 'plugins.collab.enabled': { value: true, source: 'global' } } });
  // What the panel keeps between showings (its tab, filters) starts afresh.
  localStorage.clear();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  useStore.setState({
    connected: true,
    toasts: [],
    machines: {
      local: { id: 'local', label: 'Studio', kind: 'local', status: 'ready', info: { os: 'darwin', home: '/Users/me' } } as never,
    },
    order: ['local'],
  });
  useTerms.setState({ machines: { local: { terminals: {}, layout: LAYOUT } as never } });
  useCollab.setState({ ...useCollab.getInitialState(), hubId: 'hub_1' });
  useDialog.setState({ current: undefined });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  collabWork.retire();
  document.querySelectorAll('[data-collab-reach]').forEach((el) => el.remove());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  useTerms.setState({ machines: {} });
  useMenu.setState({ menu: undefined });
  useDialog.setState({ current: undefined });
});

describe('whether a chat’s agent has its collaboration MCP server', () => {
  it('is the hub’s link of the chat’s session, or “not collaborating” in a workspace whose switch is on', () => {
    const link: CollabMcpLink = { status: 'failed', reason: 'not_attached' };
    const sessions = [session('chat_a', { mcp: link })];
    expect(shownLink(sessions, [], 'local', 'chat_a', 'ws1')).toBe(link);
    // No session: only a workspace with the switch on has something to say.
    expect(shownLink([], [workspace()], 'local', 'chat_x', 'ws1')).toEqual({ status: 'none', reason: 'not_registered' });
    expect(shownLink([], [workspace({ mcpEnabled: false })], 'local', 'chat_x', 'ws1')).toBeUndefined();
    expect(shownLink([], [workspace()], 'local', 'chat_x', 'ws2')).toBeUndefined();
    expect(shownLink([], [workspace()], 'gpu', 'chat_x', 'ws1')).toBeUndefined();
    // Each state through ui/status.ts: only a server the agent runs without is an error.
    expect(MCP_STATUS).toEqual({ injected: 'ready', pending: 'busy', failed: 'error', off: 'off', none: 'unavailable' });
  });

  it('reaches the other agents and the terminals of its workspace', () => {
    const sessions = [session('chat_a'), session('chat_b', { createdAt: 2 }), session('chat_c', { workspaceId: 'ws2' })];
    expect(reachableAgents(sessions, 'local', 'ws1', 'chat_a').map((s) => s.sessionId)).toEqual(['chat_b']);
    expect(workspaceTerminals(LAYOUT, 'ws1')).toEqual(['t1', 't2']);
    expect(workspaceTerminals(LAYOUT, 'nope')).toEqual([]);
    expect(workspaceOfPane(LAYOUT, 'view:c1')).toBe('ws1');
    expect(workspaceOfPane(LAYOUT, 't9')).toBe('ws2');
  });

  const indicator = () => host.querySelector<HTMLButtonElement>('[data-collab-mcp]');
  const render = () => act(async () => root.render(createElement(ChatMcpIndicator, { m: 'local', chat: 'chat_a', pane: 'view:c1' })));

  it('shows in the chat pane, live, with why and what to do next', async () => {
    await render();
    // Nothing for a chat collaboration has nothing to say of.
    expect(indicator()).toBeNull();

    // A chat made before the switch was on.
    act(() => useCollab.setState({ workspaces: [workspace()] }));
    expect(indicator()?.getAttribute('data-collab-mcp')).toBe('none');
    expect(tooltipText(indicator()!)).toContain(t('collab.mcp.reason.not_registered'));

    act(() => useCollab.setState({ sessions: [session('chat_a', { mcp: { status: 'pending', reason: 'agent_starting' } })] }));
    expect(indicator()?.getAttribute('data-collab-mcp')).toBe('pending');
    expect(indicator()?.querySelector('[data-status]')?.getAttribute('data-status')).toBe('busy');

    // The hub's events move it.
    act(() =>
      collabMessage('', { kind: 'agent_state', sessionId: 'chat_a', state: 'idle', running: true, mcp: { status: 'injected', at: 5 } }),
    );
    expect(indicator()?.getAttribute('data-collab-mcp')).toBe('injected');
    expect(indicator()?.textContent).toContain(t('collab.mcp.status.injected'));
    act(() =>
      collabMessage('', {
        kind: 'agent_state',
        sessionId: 'chat_a',
        state: 'idle',
        running: true,
        mcp: { status: 'failed', reason: 'not_attached' },
      }),
    );
    expect(indicator()?.getAttribute('data-collab-mcp')).toBe('failed');
    expect(indicator()?.querySelector('[data-status]')?.getAttribute('data-status')).toBe('error');
    await act(async () => indicator()!.click());
    const pop = document.querySelector('[data-collab-reach]')!;
    expect(pop.textContent).toContain(t('collab.mcp.reason.not_attached'));
    // An agent without its server reaches nothing: no list overclaims.
    expect(pop.querySelector('[data-reach-terminal]')).toBeNull();

    // Off with the plugin.
    act(() => definePlugins([]));
    expect(indicator()).toBeNull();
  });

  it('lists what the agent reaches and shows each in its pane', async () => {
    const focusPane = vi.spyOn(actions, 'focusPane').mockImplementation(() => {});
    useCollab.setState({
      workspaces: [workspace()],
      sessions: [
        session('chat_a', { mcp: { status: 'injected', at: 1 } }),
        session('chat_b', { nickname: 'Reviewer', state: 'working', createdAt: 2 }),
        session('chat_z', { workspaceId: 'ws2' }),
      ],
    });
    await render();
    await act(async () => indicator()!.click());
    const pop = () => document.querySelector('[data-collab-reach]')!;
    expect([...pop().querySelectorAll('[data-reach-agent]')].map((b) => b.getAttribute('data-reach-agent'))).toEqual(['chat_b']);
    expect(pop().textContent).toContain('Reviewer');
    expect([...pop().querySelectorAll('[data-reach-terminal]')].map((b) => b.getAttribute('data-reach-terminal'))).toEqual(['t1', 't2']);

    // Live: an agent that starts there appears.
    act(() => collabMessage('', { kind: 'session_updated', session: session('chat_d', { createdAt: 3 }) }));
    expect(pop().querySelectorAll('[data-reach-agent]')).toHaveLength(2);

    await act(async () => pop().querySelector<HTMLButtonElement>('[data-reach-terminal="t2"]')!.click());
    expect(focusPane).toHaveBeenCalledWith('local', 't2');
    expect(document.querySelector('[data-collab-reach]')).toBeNull();

    await act(async () => indicator()!.click());
    await act(async () => pop().querySelector<HTMLButtonElement>('[data-reach-agent="chat_b"]')!.click());
    await act(flush);
    expect(openTarget).toHaveBeenCalledWith({ kind: 'chat', machine: 'local', chat: 'chat_b', agent: 'claude' });

    // Escape closes it.
    await act(async () => indicator()!.click());
    expect(document.querySelector('[data-collab-reach]')).not.toBeNull();
    await act(async () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(document.querySelector('[data-collab-reach]')).toBeNull();
  });

  it('shows the Collaboration panel where it is placed, the right sidebar or the dock, and leaves it shown', async () => {
    useCollab.setState({ workspaces: [workspace()], sessions: [session('chat_a', { mcp: { status: 'injected', at: 1 } })] });
    const s = () => useStore.getState();
    act(() => {
      s().setPanel(undefined);
      s().setDock(undefined);
    });
    await render();
    const openPanel = async () => {
      await act(async () => indicator()!.click());
      await act(async () => document.querySelector<HTMLButtonElement>('[data-collab-reach] [data-action="panel"]')!.click());
    };
    try {
      await openPanel();
      expect(s().panel).toBe('collab');
      // Shown already: it stays.
      await openPanel();
      expect(s().panel).toBe('collab');
      // Placed at the bottom: the dock shows it, and the press leaves it there.
      act(() => s().setPanelPlace('collab', 'bottom'));
      expect(s().dock).toBe('collab');
      await openPanel();
      expect(s().dock).toBe('collab');
      act(() => s().setDock(undefined));
      await openPanel();
      expect(s().dock).toBe('collab');
      expect(s().panel).toBeUndefined();
    } finally {
      act(() => {
        s().setPanelPlace('collab', 'right');
        s().setPanel(undefined);
        s().setDock(undefined);
      });
    }
  });
});

describe('a workspace’s collaboration setup', () => {
  let calls: Call[];
  const ENDED = { stoppedAgents: ['chat_b'], closedTerminals: ['t7', 't8'] };
  const snapshot = (
    workspaces: CollabWorkspace[],
    sessions: CollabSession[],
    o: { ended?: { stoppedAgents: string[]; closedTerminals: string[] }; approvals?: unknown[]; messages?: CollabMessage[] } = {},
  ) => {
    const ended = o.ended ?? ENDED;
    calls = stubCollab({ workspaces, sessions, approvals: o.approvals ?? [] }, ({ url, method, body }) => {
      const withdrawn = /^\/api\/p\/collab\/messages\/([^/]+)\/withdraw$/.exec(url);
      if (withdrawn) return jsonResponse({ message: { ...o.messages!.find((m) => m.id === withdrawn[1])!, status: 'withdrawn' } });
      if (url.startsWith('/api/p/collab/messages/')) return jsonResponse({ received: o.messages ?? [], sent: [] });
      const ws = /^\/api\/p\/collab\/workspaces\/local\/(ws\d)(\/stop)?$/.exec(url);
      const id = ws?.[1] ?? 'ws1';
      const key = { workspaceId: id, workspaceKey: `hub_1/local/${id}` };
      if (ws?.[2]) return jsonResponse({ workspace: workspace({ ...key, mcpEnabled: false }), ...ended, failed: [] });
      if (ws && method === 'DELETE')
        return jsonResponse({ removed: true, stoppedAgents: [], closedTerminals: [], endedSessions: ['chat_a'] });
      if (ws) return jsonResponse({ workspace: workspace({ ...key, ...body }), cancelledApprovals: [], cancelledQuestions: [] });
    });
  };
  const row = () => host.querySelector<HTMLElement>('[data-workspace="hub_1/local/ws1"]');
  const toasts = () => useStore.getState().toasts.map((x) => x.msg);

  it('stops after saying what ends, and says what was ended', async () => {
    snapshot(
      [workspace()],
      [session('chat_a', { mcp: { status: 'injected' } }), session('chat_b', { startedBy: 'chat_a', mcp: { status: 'failed' } })],
    );
    await renderPanel();
    // How many of its agents have their server, as the worst of them.
    const coverage = row()!.querySelector('[data-coverage]')!;
    expect(coverage.getAttribute('data-coverage')).toBe('1/2');
    expect(coverage.getAttribute('data-status')).toBe('error');

    await act(async () => row()!.querySelector<HTMLButtonElement>('[data-action="stop"]')!.click());
    const ask = await answerConfirm(true);
    expect(ask.title).toBe(t('collab.workspaces.stopTitle', { name: 'Build' }));
    expect(ask.message).toBe(t('collab.workspaces.stopMessage', { agents: 2, started: 1 }));
    expect(calls.some((c) => c.url === '/api/p/collab/workspaces/local/ws1/stop' && c.method === 'POST')).toBe(true);
    expect(toasts()).toContain(t('collab.workspaces.stopped', { name: 'Build', agents: 1, terminals: 2 }));
    expect(row()!.querySelector('[data-toggle="mcp"] [role="switch"]')?.getAttribute('aria-checked')).toBe('false');
  });

  it('stops a workspace without agents at once, undone from its toast', async () => {
    snapshot([workspace()], [], { ended: { stoppedAgents: [], closedTerminals: [] } });
    await renderPanel();
    await act(async () => row()!.querySelector<HTMLButtonElement>('[data-action="stop"]')!.click());
    await act(flush);
    expect(useDialog.getState().current).toBeUndefined();
    const toast = useStore.getState().toasts.find((x) => x.action)!;
    expect(toast.action!.label).toBe(t('ui.undo'));
    await act(async () => toast.action!.run());
    await act(flush);
    expect(calls.some((c) => c.url === '/api/p/collab/workspaces/local/ws1' && c.method === 'PUT')).toBe(true);
    expect(row()!.querySelector('[data-toggle="mcp"] [role="switch"]')?.getAttribute('aria-checked')).toBe('true');
  });

  it('reports a partial stop without Undo and keeps a newer workspace edit', async () => {
    let reply!: (response: Response) => void;
    calls = stubCollab({ workspaces: [workspace()] }, ({ url }) => {
      if (url.endsWith('/stop'))
        return new Promise<Response>((resolve) => {
          reply = resolve;
        });
    });
    await renderPanel();
    await act(async () => row()!.querySelector<HTMLButtonElement>('[data-action="stop"]')!.click());
    act(() => collabMessage('local', { kind: 'workspace', workspace: workspace({ updatedAt: 3, managedConfigEnabled: true }) }));
    await act(async () =>
      reply(
        jsonResponse({
          workspace: workspace({ updatedAt: 2, mcpEnabled: false }),
          stoppedAgents: ['a'],
          closedTerminals: [],
          failed: [{ kind: 'terminal', id: 't1', error: 'terminals_unavailable' }],
        }),
      ),
    );
    expect(host.textContent).toContain(
      t('collab.workspaces.stopPartial', { name: 'Build', stopped: 1, closed: 0, agents: 0, terminals: 1 }),
    );
    expect(useCollab.getState().workspaces[0]).toMatchObject({ mcpEnabled: true, managedConfigEnabled: true });
    expect(toasts()).toEqual([]);
    expect(calls.filter((c) => c.url.endsWith('/stop'))).toHaveLength(1);
  });

  it('deletes after a confirmation that offers stopping instead; every page drops it', async () => {
    snapshot([workspace()], [session('chat_a')]);
    await renderPanel();

    // Cancel: nothing happens.
    await act(async () => row()!.querySelector<HTMLButtonElement>('[data-action="delete"]')!.click());
    const cancelDlg = await answerConfirm(false);
    expect(cancelDlg).toMatchObject({
      title: t('collab.workspaces.deleteTitle', { name: 'Build' }),
      alt: t('collab.workspaces.stopInstead'),
      danger: true,
    });
    expect(calls.some((c) => c.method === 'DELETE' || c.url.endsWith('/stop'))).toBe(false);

    // Stop instead.
    await act(async () => row()!.querySelector<HTMLButtonElement>('[data-action="delete"]')!.click());
    await answerConfirm('alt');
    expect(calls.some((c) => c.url.endsWith('/stop'))).toBe(true);
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);

    // Delete.
    await act(async () => row()!.querySelector<HTMLButtonElement>('[data-action="delete"]')!.click());
    await answerConfirm(true);
    expect(calls.some((c) => c.url === '/api/p/collab/workspaces/local/ws1' && c.method === 'DELETE')).toBe(true);
    expect(row()).toBeNull();
    expect(useCollab.getState().sessions).toEqual([]);
    // With none left, the tab says how to get one.
    expect(host.textContent).toContain(t('collab.workspaces.empty'));

    // The Hub can tell this page about removal and the replacement before
    // the original DELETE returns, even for a reused session id.
    act(() => useCollab.setState({ workspaces: [workspace()], sessions: [session('chat_a')] }));
    expect(row()).not.toBeNull();
    const replacement = workspace({ updatedAt: 3 });
    const registered = session('chat_a', { createdAt: 3 });
    await act(async () => {
      const removal = removeWorkspace('local', 'ws1');
      collabMessage('', { kind: 'workspace_removed', nodeId: 'local', workspaceId: 'ws1', workspaceKey: 'hub_1/local/ws1' });
      expect(useCollab.getState().workspaces).toEqual([]);
      collabMessage('local', { kind: 'workspace', workspace: replacement });
      collabMessage('local', { kind: 'session_updated', session: registered });
      await removal;
    });
    expect(useCollab.getState()).toMatchObject({ workspaces: [replacement], sessions: [registered] });
  });

  it('has a menu, and is renamed in place by a double click', async () => {
    const hub = new FakeHub();
    hub.machine(
      'local',
      ['t1', 't2', 't9'].map((id) => FakeHub.term(id)),
      LAYOUT,
    );
    const model = hub.install();
    model.subscribe('local');
    await settle();
    const name = () => model.layout('local')!.workspaces[0].name;
    const { machineId, machines } = useStore.getState();
    useStore.setState({ machineId: 'gpu', machines: { ...machines, gpu: { ...machines.local, id: 'gpu', label: 'GPU' } } });
    snapshot([workspace()], []);
    await renderPanel();

    await act(async () => row()!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })));
    const labels = useMenu
      .getState()
      .menu!.entries.filter(isItem)
      .map((e) => e.label);
    // Then the commands of workspaces (those the registry has), and the
    // list's Select (the selection mode's way in on touch screens).
    expect(labels.slice(0, 6)).toEqual([
      t('collab.workspaces.show'),
      t('collab.copyId'),
      t('collab.workspaces.mcpOffOne'),
      t('collab.workspaces.stop'),
      t('collab.workspaces.delete'),
      t('collab.rename'),
    ]);
    expect(labels.at(-1)).toBe(t('ui.selection.select'));

    const type = async (value: string, key: string, concurrent?: string) => {
      await act(async () =>
        row()!
          .querySelector('[data-rename]')!
          .dispatchEvent(new MouseEvent('dblclick', { bubbles: true })),
      );
      const input = row()!.querySelector<HTMLInputElement>('input.inline-edit')!;
      expect(input.value).toBe(name());
      input.value = value;
      if (concurrent) {
        act(() => void model.mutate('local', (layout) => renameWorkspace(layout, 'ws1', concurrent)));
        expect(input.value).toBe(value);
      }
      await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })));
      expect(row()!.querySelector('input.inline-edit')).toBeNull();
    };
    // Escape and an empty name change nothing.
    await type('Nope', 'Escape');
    await type('  ', 'Enter');
    expect(name()).toBe('Build');
    await type('Stale', 'Enter', 'Remote');
    expect(name()).toBe('Remote');
    await type('Release', 'Enter');
    expect(name()).toBe('Release');
    expect(useStore.getState().machineId).toBe('gpu');
    act(() => useStore.setState({ machineId, machines }));
  });

  it('an agent says whether it has its server, has a menu and is renamed in place', async () => {
    snapshot([workspace()], [session('chat_a', { nickname: 'Planner', mcp: { status: 'failed', reason: 'not_attached' } })]);
    await renderPanel();
    await act(async () => host.querySelector<HTMLButtonElement>('[role="tab"][data-value="agents"]')!.click());
    const agent = () => host.querySelector<HTMLElement>('[data-session="chat_a"]')!;
    expect(agent().querySelector('[data-mcp]')?.getAttribute('data-mcp')).toBe('failed');
    expect(agent().querySelector('[data-mcp-failed]')?.textContent).toBe(t('collab.mcp.reason.not_attached'));

    await act(async () =>
      agent().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })),
    );
    const labels = useMenu
      .getState()
      .menu!.entries.filter(isItem)
      .map((e) => e.label);
    // What shows it and where it works, its id, what ends it, its name.
    expect(labels).toEqual([
      t('collab.agents.show'),
      t('collab.agents.showWorkspace'),
      t('menu.copyPath'),
      t('collab.revealInExplorer'),
      t('menu.terminalHere'),
      t('collab.copyId'),
      t('collab.agents.stop'),
      t('collab.agents.delete'),
      t('collab.rename'),
      t('ui.selection.select'),
    ]);

    await act(async () =>
      agent()
        .querySelector('[data-rename]')!
        .dispatchEvent(new MouseEvent('dblclick', { bubbles: true })),
    );
    const input = agent().querySelector<HTMLInputElement>('input.inline-edit')!;
    expect(input.value).toBe('Planner');
    input.value = 'Architect';
    await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    await act(flush);
    expect(renameTarget).toHaveBeenCalledWith({ kind: 'chat', machine: 'local', chat: 'chat_a', agent: 'claude' }, 'Architect');
  });

  const tab = (id: string) => act(async () => host.querySelector<HTMLButtonElement>(`[role="tab"][data-value="${id}"]`)!.click());
  const menuItems = () => useMenu.getState().menu!.entries.filter(isItem);
  const openMenuOf = (el: Element) =>
    act(async () => void el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })));
  const ctrlClick = (el: Element) =>
    act(async () => void el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true })));

  it('turning Collaboration MCP off asks first while prompts wait or agents run there, else at once', async () => {
    const approval = { id: 'ap1', workspaceKey: 'hub_1/local/ws1', nodeId: 'local', workspaceId: 'ws1', status: 'pending', createdAt: 1 };
    snapshot([workspace()], [session('chat_a')], { approvals: [approval] });
    await renderPanel();
    const toggle = () => row()!.querySelector<HTMLButtonElement>('[data-toggle="mcp"] [role="switch"]')!;
    await act(async () => toggle().click());
    const offDlg = await answerConfirm(false);
    expect(offDlg).toMatchObject({
      title: t('collab.workspaces.mcpOffTitle', { name: 'Build' }),
      message: t('collab.workspaces.mcpOffMessage', { approvals: 1, questions: 0, agents: 1 }),
    });
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
    await act(async () => toggle().click());
    await answerConfirm(true);
    expect(calls.find((c) => c.method === 'PUT')?.body).toEqual({ mcpEnabled: false });
    expect(toggle().getAttribute('aria-checked')).toBe('false');

    // Nothing waits and nothing runs there: at once.
    act(() => useCollab.setState({ approvals: {}, sessions: [] }));
    await act(async () => toggle().click());
    await act(flush);
    expect(useDialog.getState().current).toBeUndefined();
    await act(async () => toggle().click());
    await act(flush);
    expect(useDialog.getState().current).toBeUndefined();
    expect(calls.filter((c) => c.method === 'PUT').map((c) => c.body)).toEqual([
      { mcpEnabled: false },
      { mcpEnabled: true },
      { mcpEnabled: false },
    ]);
  });

  it('workspaces selected together are stopped with Undo where only the switch changed, and deleted after one question', async () => {
    const ws2 = workspace({ workspaceId: 'ws2', workspaceKey: 'hub_1/local/ws2' });
    snapshot([workspace(), ws2], [], { ended: { stoppedAgents: [], closedTerminals: [] } });
    await renderPanel();
    const row2 = () => host.querySelector<HTMLElement>('[data-workspace="hub_1/local/ws2"]')!;
    const both = async () => {
      await ctrlClick(row()!);
      await ctrlClick(row2());
      expect(host.querySelectorAll('[role="row"][aria-selected="true"]')).toHaveLength(2);
    };
    await both();
    await act(async () => host.querySelector<HTMLButtonElement>('[data-bulk="menu"]')!.click());
    const stopN = menuItems().find((e) => e.label === t('collab.workspaces.stopN', { n: 2 }))!;
    // No agent there: nothing to hold or ask.
    expect(stopN.hold).toBeUndefined();
    await act(async () => stopN.run!());
    await act(flush);
    expect(useDialog.getState().current).toBeUndefined();
    expect(calls.filter((c) => c.url.endsWith('/stop')).map((c) => c.url)).toEqual([
      '/api/p/collab/workspaces/local/ws1/stop',
      '/api/p/collab/workspaces/local/ws2/stop',
    ]);
    const toast = useStore.getState().toasts.find((x) => x.msg === t('collab.workspaces.stoppedN', { n: 2, agents: 0, terminals: 0 }))!;
    expect(toast.action?.label).toBe(t('ui.undo'));
    await act(async () => toast.action!.run());
    await act(flush);
    expect(calls.filter((c) => c.method === 'PUT').map((c) => c.url)).toEqual([
      '/api/p/collab/workspaces/local/ws1',
      '/api/p/collab/workspaces/local/ws2',
    ]);
    expect(useCollab.getState().workspaces.every((w) => w.mcpEnabled)).toBe(true);

    // Delete: one question for both, naming them; Delete of the keyboard too.
    await both();
    await act(async () => void row()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true })));
    const delDlg = await answerConfirm(true);
    expect(delDlg).toMatchObject({
      title: t('collab.workspaces.deleteNTitle', { n: 2 }),
      message: t('collab.workspaces.deleteNMessage', { names: '“Build”, “Other”', agents: 0, started: 0 }),
      alt: t('collab.workspaces.stopInstead'),
    });
    expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.url)).toEqual([
      '/api/p/collab/workspaces/local/ws1',
      '/api/p/collab/workspaces/local/ws2',
    ]);
    expect(host.querySelector('[data-workspace]')).toBeNull();
  });

  it('applying the configuration card says what came of it; the tab chosen comes back', async () => {
    snapshot([], []);
    await renderPanel();
    // None configured: the empty state's next step opens the form, under it.
    const next = host.querySelector<HTMLButtonElement>('.empty-note button[data-action="configure"]')!;
    expect(next.textContent).toBe(t('collab.workspaces.configure'));
    await act(async () => next.click());
    await act(async () => document.querySelector<HTMLButtonElement>('[data-configure-workspace] button[type="submit"]')!.click());
    await act(flush);
    expect(calls.find((c) => c.method === 'PUT')).toMatchObject({ url: '/api/p/collab/workspaces/local/ws1' });
    expect(toasts()).toContain(t('collab.workspaces.applied', { name: 'Build', machine: 'Studio' }));

    await tab('messages');
    act(() => root.unmount());
    root = createRoot(host);
    await act(async () => root.render(inPanel(CollabPanel)));
    expect(host.querySelector('[role="tab"][data-value="messages"]')?.getAttribute('aria-selected')).toBe('true');
  });

  it('stopping an agent at work is held, a click asks; the agents it started stop with it', async () => {
    snapshot(
      [workspace()],
      [session('chat_a', { nickname: 'Lead', state: 'working' }), session('chat_b', { startedBy: 'chat_a', createdAt: 2 })],
    );
    await renderPanel();
    await tab('agents');
    const agent = (id: string) => host.querySelector<HTMLElement>(`[data-session="${id}"]`)!;
    // A click that no press came before (assistive technology) asks.
    await act(async () => agent('chat_a').querySelector<HTMLButtonElement>('[data-action="stop"]')!.click());
    const stopDlg = await answerConfirm(true);
    expect(stopDlg).toMatchObject({
      title: t('collab.agents.stopTitle', { name: 'Lead' }),
      message: t('collab.agents.stopWorking', { name: 'Lead' }),
    });
    expect(calls.filter((c) => c.url.includes('/p/chat/close')).map((c) => c.url)).toEqual(['/api/m/local/p/chat/close?chat=chat_a']);

    // An idle agent stops at once.
    await act(async () => agent('chat_b').querySelector<HTMLButtonElement>('[data-action="stop"]')!.click());
    await act(flush);
    expect(useDialog.getState().current).toBeUndefined();

    // The menu: the stop is held, and so is the stop of the agent with
    // those it started, which says how many.
    await openMenuOf(agent('chat_a'));
    const stop = menuItems().find((e) => e.label === t('collab.agents.stop'))!;
    expect(stop.hold).toBe(t('collab.agents.stopHold', { name: 'Lead' }));
    const tree = menuItems().find((e) => e.label === t('collab.agents.stopTree', { n: 2 }))!;
    expect(tree.hold).toBe(t('collab.agents.stopHoldN', { n: 2 }));
    calls.length = 0;
    await act(async () => tree.run!());
    await act(flush);
    expect(calls.map((c) => c.url).sort()).toEqual(['/api/m/local/p/chat/close?chat=chat_a', '/api/m/local/p/chat/close?chat=chat_b']);
    expect(toasts()).toContain(t('collab.agents.stoppedN', { n: 2 }));
    // Resume takes back the stop of the one that was idle only: its turn
    // was not lost.
    const stopped = useStore.getState().toasts.find((x) => x.msg === t('collab.agents.stoppedN', { n: 2 }))!;
    expect(stopped.action?.label).toBe(t('collab.agents.resume'));
    calls.length = 0;
    await act(async () => stopped.action!.run());
    await act(flush);
    expect(calls.map((c) => [c.method, c.url])).toEqual([['POST', '/api/p/collab/sessions/chat_b/resume']]);
  });

  it('removing a session another client still has asks first', async () => {
    snapshot([workspace()], [session('ext', { chat: undefined, state: 'active', status: 'active', running: false, nickname: 'Remote' })]);
    await renderPanel();
    await tab('agents');
    const end = () => host.querySelector<HTMLButtonElement>('[data-session="ext"] [data-action="end"]')!;
    await act(async () => end().click());
    const endDlg = await answerConfirm(false);
    expect(endDlg).toMatchObject({
      title: t('collab.agents.endOneTitle', { name: 'Remote' }),
      message: t('collab.agents.endLive', { names: '“Remote”' }),
      danger: true,
    });
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    await act(async () => end().click());
    await answerConfirm(true);
    expect(calls).toContainEqual({ url: '/api/p/collab/sessions/ext', method: 'DELETE', body: undefined });
  });

  it('keeps delayed session replies with the original agent and applies wake without rolling back its live state', async () => {
    const original = ['ended', 'moved', 'handed', 'live'].map((id) => session(id));
    useCollab.setState({ sessions: original });
    stubCollab({}, ({ method, url }) => {
      if (method === 'DELETE') return jsonResponse({ ok: true });
      const id = url.split('/').at(-2)!;
      return jsonResponse({ session: session(id, { wakeEnabled: false, updatedAt: 2 }) });
    });
    const writes = Promise.all([resumeAgent('ended'), endSession('moved'), setSessionWake('handed', false), setSessionWake('live', false)]);
    const moved = session('moved', { nodeId: 'gpu', workspaceKey: 'hub_1/gpu/ws1' });
    collabMessage('local', { kind: 'session_ended', sessionId: 'ended' });
    collabMessage('gpu', { kind: 'session_updated', session: moved });
    collabMessage('local', { kind: 'session_superseded', fromSessionId: 'handed', toSessionId: 'live' });
    collabMessage('local', { kind: 'agent_state', sessionId: 'live', state: 'working', running: true, nickname: 'Current' });
    await writes;
    expect(useCollab.getState().sessions).toMatchObject([
      moved,
      { sessionId: 'live', wakeEnabled: false, state: 'working', nickname: 'Current' },
    ]);
  });

  it('keeps read errors with the original agent and machine, even when a session ID is reused', async () => {
    const replies: ((response: Response) => void)[] = [];
    calls = stubCollab({ sessions: [session('first'), session('second')] }, ({ url }) => {
      if (url.startsWith('/api/p/collab/messages/')) return new Promise<Response>((resolve) => replies.push(resolve));
    });
    await renderPanel();
    await tab('messages');
    act(() => collabMessage('local', { kind: 'session_ended', sessionId: 'first' }));
    act(() =>
      collabMessage('gpu', { kind: 'session_updated', session: session('second', { nodeId: 'gpu', workspaceKey: 'hub_1/gpu/ws1' }) }),
    );
    expect(calls.filter((c) => c.url.includes('/messages/')).map((c) => c.url.split('/').at(-1))).toEqual(['first', 'second', 'second']);
    await act(async () => {
      replies[0]!(jsonResponse({ error: 'session_not_found' }, 404));
      replies[1]!(jsonResponse({ error: 'session_not_found' }, 404));
    });
    expect(host.textContent).not.toContain(t('collab.error.session_not_found'));
    await act(async () => replies[2]!(jsonResponse({ error: 'workspace_disabled' }, 409)));
    expect(host.textContent).toContain(t('collab.error.workspace_disabled'));
  });

  it('a message still queued is withdrawn by the user after a question; its peers are links', async () => {
    const queued: CollabMessage = {
      id: 'msg_1',
      chainId: 'chain_1',
      fromSessionId: 'chat_b',
      toSessionId: 'chat_a',
      subject: 'Task',
      body: 'Run the tests',
      bodyBytes: 13,
      priority: 'normal',
      awaitsReply: false,
      status: 'queued',
      createdAt: 1,
    };
    snapshot([workspace()], [session('chat_a', { nickname: 'Lead' }), session('chat_b', { nickname: 'Worker', createdAt: 2 })], {
      messages: [queued],
    });
    await renderPanel();
    await tab('messages');
    await act(flush);
    const message = () => host.querySelector<HTMLElement>('[data-message="msg_1"]')!;
    // Its sender shows its chat.
    await act(async () => message().querySelector<HTMLButtonElement>('[data-link="peer"]')!.click());
    await act(flush);
    expect(openTarget).toHaveBeenCalledWith({ kind: 'chat', machine: 'local', chat: 'chat_b', agent: 'claude' });
    await act(async () => message().querySelector<HTMLButtonElement>('[data-action="withdraw"]')!.click());
    const withdrawDlg = await answerConfirm(true);
    expect(withdrawDlg).toMatchObject({ title: t('collab.messages.withdrawTitle', { subject: 'Task' }), danger: true });
    expect(calls).toContainEqual({ url: '/api/p/collab/messages/msg_1/withdraw', method: 'POST', body: undefined });
    expect(message().getAttribute('data-status')).toBe('withdrawn');
    expect(message().querySelector('[data-action="withdraw"]')).toBeNull();
  });

  it('a page the user kept stays in the Agents tab, to give back', async () => {
    snapshot([workspace()], [session('chat_a')]);
    await renderPanel();
    act(() => {
      collabMessage('', { kind: 'browser_takeover', viewId: 'local|bv1', takenOver: true, at: 1 });
      keepView('local|bv1');
    });
    await tab('agents');
    const page = () => host.querySelector<HTMLElement>('[data-taken-over="local|bv1"]');
    expect(page()).not.toBeNull();
    await act(async () => page()!.querySelector<HTMLButtonElement>('[data-action="give-back"]')!.click());
    await act(flush);
    expect(calls.some((c) => c.url === `/api/p/collab/browser/${encodeURIComponent('local|bv1')}/reauthorize`)).toBe(true);
    expect(page()).toBeNull();
  });

  it('with no agents, says how to get one', async () => {
    snapshot([], []);
    await renderPanel();
    await act(async () => host.querySelector<HTMLButtonElement>('[role="tab"][data-value="agents"]')!.click());
    expect(host.textContent).toContain(t('collab.agents.empty'));
    await act(async () => host.querySelector<HTMLButtonElement>('[data-action="workspaces"]')!.click());
    expect(host.querySelector('[role="tab"][data-value="workspaces"]')?.getAttribute('aria-selected')).toBe('true');
    expect(document.querySelector('[data-configure-workspace]')).not.toBeNull();
  });

  // Workspaces in a section of its own (the kit's PanelViews) beside Agents:
  // the next step opens its form under that section's New.
  it('with no agents and Workspaces in a section of its own, opens its form there', async () => {
    snapshot([], []);
    storage.set(PANEL_VIEWS_KEY, JSON.stringify({ collab: [TAB_AREA, 'workspaces'] }));
    await renderPanel();
    const section = host.querySelector<HTMLElement>('section[data-view-block="workspaces"]')!;
    const sectionNew = section.querySelector<HTMLButtonElement>('[data-view-head] [data-action="panel.new"]')!;
    expect(sectionNew.getAttribute('aria-label')).toBe(t('collab.workspaces.addTitle'));
    // The tab area shows Agents; its New is none.
    expect(host.querySelector('[role="tab"][aria-selected="true"]')?.getAttribute('data-value')).toBe('agents');
    expect(host.querySelector('[data-panel-header] [data-action="panel.new"]')).toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>('[data-action="workspaces"]')!.click());
    await act(flush);
    expect(document.querySelector('[data-configure-workspace]')).not.toBeNull();
    // The section's New closes it, as New does under the header.
    await act(async () => sectionNew.click());
    await act(flush);
    expect(document.querySelector('[data-configure-workspace]')).toBeNull();
  });

  it('names every tab in the header, one shown, the last to fit Managed Config', async () => {
    snapshot([workspace()], []);
    await renderPanel();
    const tabs = [...host.querySelectorAll<HTMLElement>('[data-panel-header] [role="tab"]')];
    // Each with its name, not an icon alone, on one row.
    expect(tabs.map((x) => x.textContent)).toEqual([
      t('collab.tab.workspaces'),
      t('collab.tab.agents'),
      t('collab.tab.activity'),
      t('collab.tab.messages'),
      t('collab.tab.config'),
    ]);
    expect(tabs.filter((x) => x.getAttribute('aria-selected') === 'true').map((x) => x.dataset.value)).toEqual(['workspaces']);
    expect(tabs.every((x) => x.closest('[role="tablist"]') === tabs[0]!.closest('[role="tablist"]'))).toBe(true);
    // The tab's panel is the tab's.
    expect(host.querySelector('[role="tabpanel"]')?.getAttribute('aria-labelledby')).toBe(tabs[0]!.id);
  });

  it('configures a workspace in a popover under New, which Escape closes', async () => {
    snapshot([workspace()], []);
    await renderPanel();
    const plus = host.querySelector<HTMLButtonElement>('[data-panel-header] [data-action="panel.new"]')!;
    expect(plus.getAttribute('aria-label')).toBe(t('collab.workspaces.addTitle'));
    expect(document.querySelector('[data-configure-workspace]')).toBeNull();
    await act(async () => plus.click());
    const pop = document.querySelector<HTMLElement>('[data-configure-workspace]')!;
    expect(pop.classList.contains('ui-popover')).toBe(true);
    expect(pop.getAttribute('aria-label')).toBe(t('collab.workspaces.addTitle'));
    // Not in the panel: over it, in the popovers' layer.
    expect(host.contains(pop)).toBe(false);
    await act(async () => void pop.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    await act(flush);
    expect(document.querySelector('[data-configure-workspace]')).toBeNull();
    // New again opens it again; a second press closes it.
    await act(async () => plus.click());
    expect(document.querySelector('[data-configure-workspace]')).not.toBeNull();
    await act(async () => plus.click());
    await act(flush);
    expect(document.querySelector('[data-configure-workspace]')).toBeNull();
    // Other tabs have no New of their own here.
    await tab('activity');
    expect(host.querySelector('[data-panel-header] [data-action="panel.new"]')).toBeNull();
  });

  it('selects workspaces in the selection mode without side effects, the bar acting on them', async () => {
    const ws2 = workspace({ workspaceId: 'ws2', workspaceKey: 'hub_1/local/ws2' });
    snapshot([workspace(), ws2], [], { ended: { stoppedAgents: [], closedTerminals: [] } });
    await renderPanel();
    const toggle = host.querySelector<HTMLButtonElement>('[data-panel-header] [data-select-toggle]')!;
    await act(async () => toggle.click());
    // A check box before each row; the tabs give their row to the bar.
    expect(host.querySelectorAll('[data-check]')).toHaveLength(2);
    expect(host.querySelector('[data-panel-header] [role="tablist"]')).toBeNull();
    await act(async () => row()!.click());
    await act(async () => host.querySelector<HTMLElement>('[data-workspace="hub_1/local/ws2"]')!.click());
    expect(host.querySelector('.ui-selection-bar')?.textContent).toContain(t('ui.selection.count', { n: 2 }));
    expect(calls.filter((c) => c.method && c.method !== 'GET')).toEqual([]);
    await act(async () => host.querySelector<HTMLButtonElement>('[data-bulk="menu"]')!.click());
    expect(menuItems().map((e) => e.label)).toContain(t('collab.workspaces.stopN', { n: 2 }));
    await act(async () => host.querySelector<HTMLButtonElement>('[data-selection-done]')!.click());
    expect(host.querySelector('[data-check]')).toBeNull();
    expect(host.querySelector('[data-panel-header] [role="tablist"]')).not.toBeNull();
  });

  it('has Refresh and the tab’s view options in the empty space’s menu and the header’s "⋯"', async () => {
    snapshot([workspace()], []);
    await renderPanel();
    const loads = () => calls.filter((c) => c.url === '/api/p/collab').length;
    await openMenuOf(host.querySelector('.collab-body')!);
    expect(menuItems().map((e) => e.label)).toEqual([t('collab.refresh')]);
    const before = loads();
    await act(async () => menuItems()[0]!.run!());
    await act(flush);
    expect(loads()).toBe(before + 1);
    // The Activity tab's: Clear, then Refresh; the same in the header's "⋯".
    await tab('activity');
    await openMenuOf(host.querySelector('.collab-body')!);
    expect(menuItems().map((e) => e.label)).toEqual([t('collab.activity.clear'), t('collab.refresh')]);
    expect(menuItems()[0]!.disabled).toBe(true);
    await act(async () => host.querySelector<HTMLButtonElement>('[data-panel-header] [data-action-more]')!.click());
    expect(menuItems().map((e) => e.label)).toEqual([t('collab.activity.clear'), t('collab.refresh')]);
  });
});

describe('the prompts over the page and a chat that collaborates later', () => {
  let calls: Call[];
  const stubHub = (snapshot: Record<string, unknown>) => {
    calls = stubCollab(snapshot, ({ url }) => {
      if (url === '/api/m/local/p/chat/collab') return jsonResponse({ chat: { id: 'chat_a' }, restarted: true });
    });
  };

  it('a prompt names its agent and workspace, each shown when pressed; several notifications go at once, put back by Undo', async () => {
    const select = vi.spyOn(actions, 'selectWorkspace').mockImplementation(() => {});
    const sessions = [session('chat_a', { nickname: 'Lead' })];
    const approval = {
      id: 'ap1',
      hubId: 'hub_1',
      nodeId: 'local',
      workspaceId: 'ws1',
      workspaceKey: 'hub_1/local/ws1',
      agentSessionId: 'chat_a',
      objectId: 't1',
      objectKind: 'terminal',
      action: 'close_terminal',
      reason: 'close_user_terminal',
      detail: {},
      status: 'pending',
      createdAt: 1,
      expiresAt: Date.now() + 60_000,
    };
    stubHub({ sessions, approvals: [approval] });
    const note = (id: string) => ({
      id,
      sessionId: 'chat_a',
      nodeId: 'local',
      workspaceId: 'ws1',
      title: '',
      body: id,
      level: 'info',
      createdAt: 1,
    });
    useCollab.setState({ sessions, notifications: [note('n1'), note('n2')] as never });
    await act(async () => root.render(createElement(CollabOverlays)));
    await act(flush);
    const card = document.querySelector<HTMLElement>('[data-approval="ap1"]')!;
    // The agent by its name, not its session id; the workspace by the sidebar's name.
    expect(card.querySelector('[data-prompt-agent]')?.textContent).toBe('Lead');
    expect(card.textContent).toContain('Studio/Build');
    await act(async () => card.querySelector<HTMLButtonElement>('[data-action="show-agent"]')!.click());
    await act(flush);
    expect(openTarget).toHaveBeenCalledWith({ kind: 'chat', machine: 'local', chat: 'chat_a', agent: 'claude' });
    await act(async () => card.querySelector<HTMLButtonElement>('[data-link="workspace"]')!.click());
    expect(select).toHaveBeenCalledWith('local', 'ws1');
    // A notification without a title is its agent's.
    expect(document.querySelector('[data-notification="n1"] [data-title]')?.textContent).toBe('Lead');

    await act(async () => document.querySelector<HTMLButtonElement>('[data-action="dismiss-all"]')!.click());
    expect(document.querySelector('[data-notification]')).toBeNull();
    const toast = useStore.getState().toasts.find((x) => x.msg === t('collab.notify.dismissedAll', { n: 2 }))!;
    await act(async () => toast.action!.run());
    await act(flush);
    expect(document.querySelectorAll('[data-notification]')).toHaveLength(2);
  });

  it('a chat made before the switch was on is enabled from its header, after a question naming what restarts', async () => {
    stubHub({ workspaces: [workspace()] });
    useCollab.setState({ workspaces: [workspace()] });
    await act(async () => root.render(createElement(ChatMcpIndicator, { m: 'local', chat: 'chat_a', pane: 'view:c1' })));
    await act(async () => host.querySelector<HTMLButtonElement>('[data-collab-mcp]')!.click());
    const enable = () => document.querySelector<HTMLButtonElement>('[data-collab-reach] [data-action="enable-collab"]');
    expect(enable()).not.toBeNull();
    await act(async () => enable()!.click());
    const enableDlg = await answerConfirm(false);
    expect(enableDlg).toMatchObject({
      message: t('collab.mcp.enableMessage', { agent: t('collab.mcp.enableAgent') }),
      confirm: t('collab.mcp.enableConfirm'),
      danger: true,
    });
    expect(calls.filter((c) => c.method === 'POST')).toEqual([]);
    await act(async () => enable()!.click());
    await answerConfirm(true);
    expect(calls.find((p) => p.method === 'POST' && p.url === '/api/m/local/p/chat/collab')?.body).toEqual({
      chat: 'chat_a',
      workspace: 'ws1',
    });
    expect(
      useStore
        .getState()
        .toasts.some((x) => x.msg.startsWith(t('collab.mcp.enabledRestarted', { name: '\u0000', agent: '' }).split('\u0000')[0]!)),
    ).toBe(true);
  });
});

describe('the managed config as files', () => {
  const REPO = '/Users/me/.app/collab-config';
  let calls: Call[];
  let working = { files: [] as Array<{ path: string; state: string }>, removed: [] as string[], problems: [] as unknown[], dirty: false };
  let saved: { status: string; release?: unknown } = { status: 'unchanged' };
  let autoVersion = false;
  let releases: unknown[] = [];
  let activations: unknown[] = [];

  const stub = (beforeSave?: () => Promise<void>) => {
    calls = stubCollab({}, ({ url, method, body }) => {
      if (url === '/api/p/collab/config')
        return jsonResponse({ releases, activations, working, repository: { node: 'local', path: REPO }, autoVersion });
      if (url === '/api/p/collab/config/activate' || url === '/api/p/collab/config/deactivate') {
        const { nodeIds, version } = body as { nodeIds: string[]; version?: string };
        return jsonResponse({
          activations: nodeIds.map((nodeId) => ({
            nodeId,
            activeVersion: version ?? null,
            activePath: version ? `/data/${version}` : null,
            retainedVersions: [version ?? 'v3-feedface'],
            updatedAt: version ? 1 : 2,
          })),
        });
      }
      if (url === '/api/p/collab/config/save') {
        const response = jsonResponse({ ...saved, working });
        return beforeSave ? beforeSave().then(() => response) : response;
      }
      if (url.startsWith('/api/p/collab/config/releases/') && method === 'DELETE') return jsonResponse({ removed: true });
      if (url === '/api/p/collab/config/file') {
        const path = String(body?.path);
        if (path === 'rules/safety.md') return jsonResponse({ error: 'config_file_exists' }, 409);
        working = { ...working, files: [...working.files, { path, state: 'added' }], dirty: true };
        return jsonResponse({ path, file: `${REPO}/${path}`, working });
      }
      return jsonResponse({ available: false });
    });
  };
  let stopPublication: (() => void) | undefined;
  const startPublication = () => {
    stopPublication?.();
    const ac = new AbortController();
    const stop = followConfigPublication(ac.signal);
    stopPublication = () => {
      ac.abort();
      stop();
    };
  };
  const openTab = async () => {
    startPublication();
    await renderPanel();
    await act(async () => host.querySelector<HTMLButtonElement>('[role="tab"][data-value="config"]')!.click());
    await act(flush);
  };
  const opener = () => serviceRegistry.peek(FileOpenerService)!;
  const saves = () => calls.filter((c) => c.url === '/api/p/collab/config/save').length;

  afterEach(() => {
    stopPublication?.();
    stopPublication = undefined;
  });

  beforeEach(() => {
    working = {
      files: [
        { path: 'mcp/tools.json', state: 'modified' },
        { path: 'rules/safety.md', state: 'same' },
      ],
      removed: ['skills/old.md'],
      problems: [{ path: 'mcp/tools.json', code: 'invalid_mcp_json' }],
      dirty: true,
    };
    saved = { status: 'invalid' };
    autoVersion = false;
    releases = [];
    activations = [];
  });

  const RELEASE = {
    version: 'v3-feedface',
    commitSha: 'feedface',
    bundleDigest: 'd',
    summary: 'mcp/tools.json',
    hasExecutableMcp: true,
    executableMcp: [{ path: 'mcp/tools.json', serverName: 'lint', command: 'npx', args: [] }],
    publisher: '',
    confirmed: true,
    fileCount: 2,
    createdAt: 3,
  };

  it('says why a file has a problem in the user’s words, the credential’s field by its name', async () => {
    working = {
      ...working,
      problems: [
        { path: 'mcp/tools.json', code: 'invalid_mcp_json', reason: 'not_object' },
        { path: 'rules/safety.md', code: 'credentials_forbidden', reason: 'credential_assignment', key: 'API_TOKEN' },
        { path: 'rules/safety.md', code: 'credentials_forbidden', reason: 'a_newer_reason' },
      ],
    };
    stub();
    await openTab();
    const problems = (path: string) =>
      [...host.querySelectorAll(`[data-config-file="${path}"] [data-config-problem]`)].map((p) => p.textContent);
    expect(problems('mcp/tools.json')).toEqual([`${t('collab.config.problem.invalid_mcp_json')} ${t('collab.config.reason.not_object')}`]);
    expect(problems('rules/safety.md')).toEqual([
      `${t('collab.config.problem.credentials_forbidden')} ${t('collab.config.reason.credential_assignment', { key: 'API_TOKEN' })}`,
      `${t('collab.config.problem.credentials_forbidden')} ${t('collab.config.reason.other', { reason: 'a_newer_reason' })}`,
    ]);
  });

  const followers: Array<{ path: string; fn: (s: unknown) => void; off: boolean }> = [];
  withService(FileWatchService, () => {
    followers.length = 0;
    return {
      followFile: (_m: string, path: string, fn: (s: unknown) => void) => {
        const f = { path, fn, off: false };
        followers.push(f);
        return () => (f.off = true);
      },
      useFileGone: () => false,
      useFileGoneLabel: () => undefined,
    };
  });

  it('coalesces Hub requests for review without watching files or sending confirmation', async () => {
    autoVersion = true;
    working = { files: [{ path: 'rules/safety.md', state: 'same' }], removed: [], problems: [], dirty: false };
    let finish!: () => void;
    const waiting = new Promise<void>((resolve) => {
      finish = resolve;
    });
    stub(() => waiting);
    await openTab();
    // Once as the tab opens (what an earlier hub could not version).
    expect(saves()).toBe(1);
    expect(followers).toEqual([]);
    // The hub's version of a save waits for an executable MCP server's
    // confirmation: this page's save asks.
    const change = () => collabMessage('', { kind: 'config_working', working: { ...working, dirty: true }, confirm: true });
    act(change);
    act(change);
    expect(saves()).toBe(1);
    await act(async () => finish());
    await act(flush);
    expect(saves()).toBe(2);
    expect(calls.some((c) => c.body?.confirmExecutableMcp)).toBe(false);
    // A version the hub made is said as it arrives.
    act(() => collabMessage('', { kind: 'config_published', release: RELEASE }));
    expect(useStore.getState().toasts.map((x) => x.msg)).toContain(t('collab.config.saved', { version: 'v3-feedface' }));
  });

  it('takes a version off the list after a question, never the newest nor one a machine runs or keeps', async () => {
    const at = (version: string, createdAt: number) => ({ ...RELEASE, version, commitSha: version, createdAt });
    releases = [at('v3-feedface', 3), at('v2-running', 2), at('v1-old', 1)];
    activations = [{ nodeId: 'gpu', activeVersion: 'v2-running', activePath: '/d', retainedVersions: ['v2-running'], updatedAt: 1 }];
    stub();
    await openTab();
    const menuOf = async (version: string) => {
      const row = host.querySelector(`[data-release="${version}"]`)!;
      await act(async () => row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })));
      const items = (useMenu.getState().menu?.entries ?? []).filter(isItem);
      useMenu.setState({ menu: undefined });
      return items;
    };
    expect((await menuOf('v3-feedface')).map((e) => e.label)).not.toContain(t('collab.config.remove'));
    expect((await menuOf('v2-running')).map((e) => e.label)).not.toContain(t('collab.config.remove'));
    const remove = (await menuOf('v1-old')).find((e) => e.label === t('collab.config.remove'))!;
    await act(async () => remove.run!());
    const removeDlg = await answerConfirm(true);
    expect(removeDlg).toMatchObject({ title: t('collab.config.removeTitle', { version: 'v1-old' }), danger: true });
    expect(calls.at(-1)).toMatchObject({ url: '/api/p/collab/config/releases/v1-old', method: 'DELETE' });
    expect(host.querySelector('[data-release="v1-old"]')).toBeNull();
    // Another page's removal reaches this one.
    act(() => collabMessage('', { kind: 'config_release_removed', version: 'v2-running' }));
    expect(host.querySelector('[data-release="v2-running"]')).toBeNull();
    activations = [];
  });

  it('activates a version on the connected machines after a question that names them and the version', async () => {
    useStore.setState({
      machines: {
        local: { id: 'local', label: 'Studio', kind: 'local', status: 'ready', info: { os: 'darwin', home: '/Users/me' } },
        gpu: { id: 'gpu', label: 'GPU Box', kind: 'ssh', status: 'offline' },
      } as never,
      order: ['local', 'gpu'],
    });
    releases = [RELEASE];
    stub();
    await openTab();
    const activate = () => host.querySelector<HTMLButtonElement>('[data-release="v3-feedface"] [data-action="activate"]')!;
    await act(async () => activate().click());
    const actDlg = await answerConfirm(false);
    expect(actDlg).toMatchObject({
      title: t('collab.config.activateTitle', { version: 'v3-feedface' }),
      message: [
        t('collab.config.activateMessage', { names: '“Studio”', n: 1 }),
        t('collab.config.activateAway', { names: '“GPU Box”' }),
        t('collab.config.activateExec', { n: 1 }),
      ].join(' '),
    });
    expect(calls.some((c) => c.url.endsWith('/activate'))).toBe(false);
    await act(async () => activate().click());
    await answerConfirm(true);
    expect(calls.filter((c) => c.url.endsWith('/activate')).map((c) => c.body)).toEqual([{ nodeIds: ['local'], version: 'v3-feedface' }]);
    expect(useStore.getState().toasts.map((x) => x.msg)).toContain(t('collab.config.activated', { version: 'v3-feedface', n: 1 }));
    expect(host.querySelector('[data-activation="local"]')).not.toBeNull();
  });

  it('keeps live updates, merges an unaffected node and retires a review after another publication', async () => {
    const active = { nodeId: 'local', activeVersion: 'v3', activePath: '/data/v3', retainedVersions: ['v3'], updatedAt: 1 };
    const gpu = { ...active, nodeId: 'gpu' };
    const newer = { ...active, activeVersion: null, activePath: null, updatedAt: 2 };
    const latest = { ...working, problems: [], dirty: false };
    const review = { confirmationToken: 'next', bundleDigest: 'new', executableMcp: [] };
    calls = stubCollab({}, ({ url }) => {
      if (url.endsWith('/activate')) return jsonResponse({ activations: [active, gpu] });
      if (url.endsWith('/file')) return jsonResponse({ file: 'rules/new.md', working });
      return jsonResponse({ error: 'executable_mcp_confirmation_required', ...review }, 409);
    });
    const pending = Promise.all([activateManagedConfig(['local', 'gpu'], 'v3'), saveManagedConfig(), createConfigFile('rules/new.md')]);
    collabMessage('local', { kind: 'config_activated', activation: newer });
    collabMessage('', { kind: 'config_working', working: latest, confirm: true });
    await pending;
    expect(useCollab.getState()).toMatchObject({
      nodeActivations: [gpu, newer],
      configWorking: latest,
      configPublication: { kind: 'queued' },
    });
    await saveManagedConfig({ kind: 'automatic' });
    const state = useCollab.getState().configPublication;
    expect(state).toEqual({ kind: 'review', review });
    if (state.kind !== 'review') throw new Error('expected review');
    collabMessage('', { kind: 'config_published', release: RELEASE });
    await saveManagedConfig({ kind: 'confirm', review: state.review });
    expect(saves()).toBe(2);
    expect(useCollab.getState().configPublication.kind).toBe('idle');
  });

  it('deactivates a node’s version at once, put back by Undo', async () => {
    activations = [
      { nodeId: 'local', activeVersion: 'v3-feedface', activePath: '/data/v3-feedface', retainedVersions: ['v3-feedface'], updatedAt: 1 },
    ];
    stub();
    await openTab();
    await act(async () => host.querySelector<HTMLButtonElement>('[data-activation="local"] [data-action="deactivate"]')!.click());
    await act(flush);
    expect(calls.find((c) => c.url.endsWith('/deactivate'))?.body).toEqual({ nodeIds: ['local'] });
    expect(host.querySelector('[data-activation="local"]')?.textContent).toContain(t('collab.config.noneActiveOn', { node: 'Studio' }));
    const toast = useStore
      .getState()
      .toasts.find((x) => x.msg === t('collab.config.deactivated', { version: 'v3-feedface', node: 'Studio' }))!;
    await act(async () => toast.action!.run());
    await act(flush);
    expect(calls.find((c) => c.url.endsWith('/activate'))?.body).toEqual({ nodeIds: ['local'], version: 'v3-feedface' });
    expect(host.querySelector('[data-activation="local"]')?.textContent).toContain('v3-feedface');
  });

  it('lists the files with what is wrong beside them, and opens them in the editor', async () => {
    const { openEditor, openFolderInExplorer: openFolder, revealInExplorer: reveal } = opener();
    stub();
    await openTab();
    // No form to submit a version with.
    expect(host.querySelector('textarea')).toBeNull();
    expect(host.querySelector('[data-publish-config]')).toBeNull();

    const file = host.querySelector('[data-config-file="mcp/tools.json"]')!;
    expect(file.getAttribute('data-state')).toBe('modified');
    expect(file.querySelector('[data-config-problem="invalid_mcp_json"]')?.textContent).toBe(t('collab.config.problem.invalid_mcp_json'));
    expect(file.querySelector('[data-status="error"]')).not.toBeNull();
    expect(host.querySelector('[data-config-file="skills/old.md"]')?.getAttribute('data-state')).toBe('removed');
    // A file with a problem makes no version, and the tab says so instead of offering one.
    expect(host.querySelector('[data-config-dirty]')?.textContent).toContain(t('collab.config.dirtyInvalid'));
    expect(host.querySelector('[data-save-config]')).toBeNull();

    // Edit configuration: opens repository.path directly as the explorer root, not its parent.
    const edit = () => host.querySelector<HTMLButtonElement>('[data-edit-config]')!.click();
    await act(async () => edit());
    await act(flush);
    expect(calls.some((c) => c.url === '/api/p/collab/config/folders' && c.method === 'POST')).toBe(true);
    expect(openFolder).toHaveBeenCalledWith('local', REPO);
    expect(reveal).not.toHaveBeenCalled();
    expect(openEditor).toHaveBeenCalledWith('local', `${REPO}/mcp/tools.json`);
    await act(async () => host.querySelector<HTMLButtonElement>('[data-config-file="rules/safety.md"] .collab-file-open')!.click());
    expect(openEditor).toHaveBeenLastCalledWith('local', `${REPO}/rules/safety.md`);

    // Re-registering the same implementation must retire the pending edit.
    vi.mocked(openEditor).mockClear();
    await act(async () => {
      edit();
      serviceRegistry.provide(FileOpenerService, opener());
    });
    await act(flush);
    expect(openFolder).toHaveBeenCalledTimes(1);
    expect(openEditor).not.toHaveBeenCalled();

    // The hub's events keep the list current: the file fixed and saved.
    act(() =>
      collabMessage('', {
        kind: 'config_working',
        working: { files: [{ path: 'mcp/tools.json', state: 'modified' }], removed: [], problems: [], dirty: true },
      }),
    );
    expect(host.querySelector('[data-config-problem]')).toBeNull();
    expect(host.querySelector('[data-save-config]')).not.toBeNull();
  });

  it('makes a new file where the list is and opens it; a failure is said', async () => {
    const { openEditor } = opener();
    stub();
    await openTab();
    const add = async (path: string, duringCreate?: () => void) => {
      // The tab's New, in the panel's header.
      const plus = host.querySelector<HTMLButtonElement>('[data-panel-header] [data-action="panel.new"]')!;
      expect(plus.getAttribute('aria-label')).toBe(t('collab.config.newFile'));
      await act(async () => plus.click());
      const input = host.querySelector<HTMLInputElement>('[data-config-new] input.inline-edit')!;
      expect(input.value).toBe('rules/');
      input.value = path;
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        duringCreate?.();
      });
      await act(flush);
    };
    await add('skills/review.md');
    expect(calls.find((c) => c.url === '/api/p/collab/config/file')?.body).toEqual({ path: 'skills/review.md' });
    expect(openEditor).toHaveBeenCalledWith('local', `${REPO}/skills/review.md`);
    expect(host.querySelector('[data-config-file="skills/review.md"]')?.getAttribute('data-state')).toBe('added');

    await add('rules/safety.md');
    expect(host.textContent).toContain(t('collab.error.config_file_exists'));
    const replacement = createFakeOpener();
    await add('rules/late.md', () => serviceRegistry.provide(FileOpenerService, replacement));
    expect(host.querySelector('[data-config-file="rules/late.md"]')).not.toBeNull();
    expect(openEditor).toHaveBeenCalledTimes(1);
    expect(replacement.openEditor).not.toHaveBeenCalled();
  });

  it('makes a version of what was saved when it opens, and when a followed file is saved', async () => {
    working = { files: [{ path: 'rules/safety.md', state: 'modified' }], removed: [], problems: [], dirty: true };
    saved = {
      status: 'published',
      release: { ...RELEASE, summary: 'rules/safety.md', hasExecutableMcp: false, executableMcp: [], confirmed: false, fileCount: 1 },
    };
    stub();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      startPublication();
      await act(async () => root.render(inPanel(CollabPanel)));
      await act(async () => vi.advanceTimersByTimeAsync(10));
      await act(async () => host.querySelector<HTMLButtonElement>('[role="tab"][data-value="config"]')!.click());
      await act(async () => vi.advanceTimersByTimeAsync(10));
      // What was saved while no page looked.
      expect(saves()).toBe(1);
      expect(host.querySelector(`[data-release="${RELEASE.version}"]`)).not.toBeNull();
      expect(useStore.getState().toasts.map((x) => x.msg)).toContain(t('collab.config.saved', { version: RELEASE.version }));
      expect(followers.filter((f) => !f.off).map((f) => f.path)).toEqual([REPO, `${REPO}/rules/safety.md`]);

      // What following says of a file as it starts is no save.
      followers.find((f) => !f.off)!.fn({ exists: true, size: 1, mtime: 1 });
      await act(async () => vi.advanceTimersByTimeAsync(1000));
      expect(saves()).toBe(1);

      // A save in the editor, written twice: one version.
      saved = { status: 'unchanged' };
      const live = followers.filter((f) => !f.off).at(-1)!;
      live.fn({ exists: true, size: 2, mtime: 2 });
      live.fn({ exists: true, size: 3, mtime: 3 });
      await act(async () => vi.advanceTimersByTimeAsync(1000));
      expect(saves()).toBe(2);

      // Not followed once the tab is left.
      await act(async () => host.querySelector<HTMLButtonElement>('[role="tab"][data-value="workspaces"]')!.click());
      expect(followers.every((f) => f.off)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps queued automatic config publication running after CollabPanel unmounts and toasts errors when hidden', async () => {
    autoVersion = true;
    working = { files: [{ path: 'rules/safety.md', state: 'same' }], removed: [], problems: [], dirty: false };
    let finishFirst!: () => void;
    const firstWait = new Promise<void>((resolve) => {
      finishFirst = resolve;
    });
    let failSecond = false;
    calls = stubCollab({}, ({ url }) => {
      if (url === '/api/p/collab/config')
        return jsonResponse({ releases, activations, working, repository: { node: 'local', path: REPO }, autoVersion });
      if (url === '/api/p/collab/config/save') {
        if (saves() === 1) return firstWait.then(() => jsonResponse({ status: 'unchanged', working }));
        if (failSecond) return jsonResponse({ error: 'git_failed', detail: 'disk full' }, 500);
        return jsonResponse({ status: 'unchanged', working });
      }
      return jsonResponse({ available: false });
    });

    await openTab();
    expect(saves()).toBe(1);

    // Queue a trailing resave, then unmount CollabPanel before the first save completes.
    act(() => collabMessage('', { kind: 'config_working', working: { ...working, dirty: true }, confirm: true }));
    act(() => root.unmount());
    root = createRoot(host);

    // Completing the first save while CollabPanel is unmounted must still launch the queued second save
    // and surface its failure via an error toast.
    failSecond = true;
    await act(async () => finishFirst());
    await act(flush);
    expect(saves()).toBe(2);
    expect(useStore.getState().toasts.some((x) => x.kind === 'error' && x.msg.includes('disk full'))).toBe(true);
  });

  it('opens created config files and folders even if CollabPanel unmounts mid-request', async () => {
    const { openEditor, openFolderInExplorer } = opener();
    let releaseCreate!: () => void;
    const createWait = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    let releaseFolders!: () => void;
    const foldersWait = new Promise<void>((resolve) => {
      releaseFolders = resolve;
    });
    calls = stubCollab({}, ({ url, body }) => {
      if (url === '/api/p/collab/config')
        return jsonResponse({ releases, activations, working, repository: { node: 'local', path: REPO }, autoVersion });
      if (url === '/api/p/collab/config/file') {
        const path = String(body?.path);
        return createWait.then(() => jsonResponse({ path, file: `${REPO}/${path}`, working }));
      }
      if (url === '/api/p/collab/config/folders') {
        return foldersWait.then(() => jsonResponse({ ok: true }));
      }
      return jsonResponse({ available: false });
    });

    await openTab();
    const plus = host.querySelector<HTMLButtonElement>('[data-panel-header] [data-action="panel.new"]')!;
    await act(async () => plus.click());
    const input = host.querySelector<HTMLInputElement>('[data-config-new] input.inline-edit')!;
    input.value = 'rules/unmounted.md';
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    // Unmount CollabPanel while POST /config/file is still in flight.
    act(() => root.unmount());
    root = createRoot(host);
    await act(async () => releaseCreate());
    await act(flush);
    expect(openEditor).toHaveBeenCalledWith('local', `${REPO}/rules/unmounted.md`);

    // Re-open and test Edit folders surviving unmount as well.
    await openTab();
    await act(async () => host.querySelector<HTMLButtonElement>('[data-edit-config]')!.click());
    act(() => root.unmount());
    root = createRoot(host);
    await act(async () => releaseFolders());
    await act(flush);
    expect(openFolderInExplorer).toHaveBeenCalledWith('local', REPO);
    expect(openEditor).toHaveBeenCalledWith('local', `${REPO}/mcp/tools.json`);
  });

  it('completes confirmed workspace, config release, and message actions after CollabPanel unmounts and toasts errors', async () => {
    const queuedMsg: CollabMessage = {
      id: 'msg_unmount',
      chainId: 'chain_1',
      fromSessionId: 'sess_a',
      toSessionId: 'sess_b',
      subject: 'Pending',
      body: 'Wait for me',
      bodyBytes: 11,
      priority: 'normal',
      awaitsReply: false,
      status: 'queued',
      createdAt: 1,
    };
    const oldRelease = { ...RELEASE, version: 'v1-old', commitSha: 'v1-old', createdAt: 1 };
    releases = [RELEASE, oldRelease];
    let failWithdraw = false;
    calls = stubCollab(
      {
        workspaces: [workspace({ mcpEnabled: true })],
        sessions: [session('sess_a', { nickname: 'Alice', state: 'working', running: true }), session('sess_b', { nickname: 'Bob' })],
      },
      ({ url, method }) => {
        if (url === '/api/p/collab/config')
          return jsonResponse({ releases, activations, working, repository: { node: 'local', path: REPO }, autoVersion });
        if (url === '/api/p/collab/workspaces/local/ws1/stop' && method === 'POST')
          return jsonResponse({ workspace: workspace({ mcpEnabled: false, updatedAt: 2 }), stoppedAgents: [], closedTerminals: [] });
        if (url === '/api/p/collab/config/releases/v1-old' && method === 'DELETE') return jsonResponse({ removed: true });
        if (url === '/api/p/collab/messages/sess_a') return jsonResponse({ sessionId: 'sess_a', received: [queuedMsg], sent: [] });
        if (url === '/api/p/collab/messages/msg_unmount/withdraw') {
          if (failWithdraw) return jsonResponse({ error: 'message_not_queued' }, 409);
          return jsonResponse({ message: { ...queuedMsg, status: 'withdrawn' } });
        }
        return jsonResponse({ available: false });
      },
    );

    // 1. Confirmed workspace stop succeeds even if CollabPanel unmounts while confirmDialog is open.
    await renderPanel();
    await act(async () => host.querySelector<HTMLButtonElement>('[data-workspace="hub_1/local/ws1"] [data-action="stop"]')!.click());
    expect(useDialog.getState().current?.kind).toBe('confirm');
    act(() => root.unmount());
    root = createRoot(host);
    await answerConfirm(true);
    await act(flush);
    expect(calls.some((c) => c.url === '/api/p/collab/workspaces/local/ws1/stop' && c.method === 'POST')).toBe(true);

    // 2. Confirmed release removal succeeds after CollabPanel unmounts.
    await openTab();
    const row = host.querySelector('[data-release="v1-old"]')!;
    await act(async () => row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })));
    const remove = (useMenu.getState().menu?.entries ?? []).filter(isItem).find((e) => e.label === t('collab.config.remove'))!;
    useMenu.setState({ menu: undefined });
    await act(async () => remove.run!());
    expect(useDialog.getState().current?.kind).toBe('confirm');
    act(() => root.unmount());
    root = createRoot(host);
    await answerConfirm(true);
    await act(flush);
    expect(calls.some((c) => c.url === '/api/p/collab/config/releases/v1-old' && c.method === 'DELETE')).toBe(true);

    // 3. Confirmed message withdraw failure after unmount surfaces an error toast via toastUnhandledErrors.
    failWithdraw = true;
    await renderPanel();
    await act(async () => host.querySelector<HTMLButtonElement>('[role="tab"][data-value="messages"]')!.click());
    await act(flush);
    await act(async () => host.querySelector<HTMLButtonElement>('[data-message="msg_unmount"] [data-action="withdraw"]')!.click());
    expect(useDialog.getState().current?.kind).toBe('confirm');
    act(() => root.unmount());
    root = createRoot(host);
    await answerConfirm(true);
    await act(flush);
    expect(calls.some((c) => c.url === '/api/p/collab/messages/msg_unmount/withdraw')).toBe(true);
    expect(useStore.getState().toasts.some((x) => x.kind === 'error')).toBe(true);
  });
});
