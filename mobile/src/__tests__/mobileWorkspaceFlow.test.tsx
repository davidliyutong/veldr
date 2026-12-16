import { act } from 'react';
import { appFixture, attachFakeLink, setInputValue } from './appFixture.tsx';
import { afterEach, describe, expect, it, vi } from 'vitest';

// The terminal's emulator in jsdom (vtStage.ts).
vi.mock('@workspace/terminal/vt/module', async (a) => (await import('./vtStage.ts')).moduleMock(a));
vi.mock('@workspace/terminal/vt/atlas', async (a) => (await import('./vtStage.ts')).atlasMock(a));
vi.mock('@workspace/terminal/vt/renderer', async (a) => (await import('./vtStage.ts')).rendererMock(a));

import { paneHandle } from '@workspace/terminal/panes';
import { t } from '../i18n/index.ts';
import {
  applyTerminalProtocolMessage,
  buildAttentionInbox,
  buildWorkspaces,
  parseHubLayout,
  type HubChatState,
  type HubMachineState,
  type HubTerminalRecord,
} from '../model/workspaces.ts';
import { MobileActionUncertainError } from '../ops/index.ts';
import { useMobileStore } from '../state/mobileStore.ts';
import { MemoryIndexedDbDriver, MobileNamespaceStore } from '../storage/index.ts';
import { attachHistoryLines } from '../terminal/fit.ts';
import { hubRig, pairedPhone, type Cleanups } from './hubRig.ts';
import { button, elapse, openRow, row, shownPage, startAt, until, useFakeClock } from './screens.ts';
import { stage } from './vtStage.ts';
import { teardown } from './teardown.ts';

const app = appFixture();
const cleanups: Cleanups = [];

afterEach(() =>
  teardown(
    app.unmount,
    // Each cleanup runs, also after one that failed.
    () => teardown(...cleanups.splice(0).reverse()),
  ),
);

describe('Workspace Aggregation & Unified Attention Inbox', () => {
  it('groups layout chat agents, terminal agents, shells, cwd-matched chats, and fallback items cleanly', () => {
    const machines: HubMachineState[] = [{ id: 'local', label: 'MacBook', kind: 'local', status: 'ready', info: { home: '/Users/dev' } }];
    const layoutDoc = {
      version: 3,
      value: {
        version: 2,
        selected: 0,
        workspaces: [
          {
            id: 'ws_app',
            name: 'webherdr',
            cwd: '/Users/dev/Projects/webherdr',
            selected: 0,
            tabs: [
              {
                name: 'Agent',
                focused: 'view:v1',
                root: {
                  split: 'horizontal',
                  ratio: 0.5,
                  children: [
                    { view: { id: 'v1', plugin: 'chat', kind: 'chat', chat: 'c0123456789abcdef', agent: 'claude', title: 'Fix TURN' } },
                    { terminal: 't1' },
                  ],
                },
              },
              {
                focused: 't2',
                root: { terminal: 't2' },
              },
            ],
          },
        ],
      },
    };
    const terminals: Record<string, HubTerminalRecord> = {
      t1: {
        address: 't1',
        state: 'live',
        title: 'codex — webherdr',
        cwd: '/Users/dev/Projects/webherdr',
        agent: 'codex',
        agent_status: 'blocked',
        cols: 120,
        rows: 36,
      },
      t2: {
        address: 't2',
        state: 'live',
        title: 'zsh',
        cwd: '/Users/dev/Projects/webherdr',
        cols: 100,
        rows: 30,
      },
      t3: {
        address: 't3',
        state: 'live',
        title: 'htop',
        cwd: '/tmp',
      },
    };
    const chats: Record<string, HubChatState> = {
      c0123456789abcdef: {
        id: 'c0123456789abcdef',
        kind: 'claude',
        title: 'Fix TURN',
        cwd: '/Users/dev/Projects/webherdr',
        state: 'waiting',
        status: 'blocked',
        updated: '2026-12-02T08:00:00Z',
        seq: 12,
      },
      c1111111111111111: {
        id: 'c1111111111111111',
        kind: 'gemini',
        title: 'Write tests',
        cwd: '/Users/dev/Projects/webherdr/mobile',
        state: 'idle',
        status: 'done',
        unread: true,
        updated: '2026-12-02T08:05:00Z',
        seq: 8,
      },
      c2222222222222222: {
        id: 'c2222222222222222',
        kind: 'claude',
        title: 'Archived old thread',
        cwd: '/Users/dev/Projects/webherdr',
        state: 'closed',
        status: 'idle',
        archived: true,
        updated: '2026-12-01T08:00:00Z',
        seq: 4,
      },
    };

    const parsedLayout = parseHubLayout(layoutDoc);
    expect(parsedLayout).toHaveLength(1);
    expect(parsedLayout[0]!.terminals).toEqual(['t1', 't2']);
    expect(parsedLayout[0]!.chats.map((c) => c.chatId)).toEqual(['c0123456789abcdef']);

    const workspaces = buildWorkspaces({
      machines,
      layouts: { local: parsedLayout },
      terminals: { local: terminals },
      chats: { local: chats },
      fallbackWorkspaceLabel: 'Other sessions',
    });

    // Main workspace + fallback for unplaced `/tmp` terminal `t3`
    expect(workspaces).toHaveLength(2);
    const main = workspaces[0]!;
    expect(main.title).toBe('webherdr');
    expect(main.displayCwd).toBe('~/Projects/webherdr');
    expect(main.blockedCount).toBe(2);
    expect(main.doneCount).toBe(1);
    // 3 non-archived agents: Claude chat (blocked), Codex terminal agent (blocked), Gemini subfolder chat (done)
    expect(main.agents.map((a) => [a.source, a.displayAgent, a.status])).toEqual([
      ['chat', 'Claude Code', 'blocked'],
      ['terminal', 'Codex', 'blocked'],
      ['chat', 'Gemini CLI', 'done'],
    ]);
    // The layout's panes hold the Claude chat and the Codex terminal; the Gemini chat only matches the folder.
    expect(main.agents.map((a) => a.inPane)).toEqual([true, true, false]);
    // 1 plain terminal (`t2`); `t1` is shown in Agents, not duplicated in Terminals
    expect(main.terminals.map((term) => [term.terminal, term.inPane])).toEqual([['t2', true]]);

    const fallback = workspaces[1]!;
    expect(fallback.isFallback).toBe(true);
    expect(fallback.terminals.map((term) => [term.terminal, term.inPane])).toEqual([['t3', false]]);

    // Unified inbox surfaces both chat and terminal agents needing decision or finished
    const inbox = buildAttentionInbox({
      hubId: 'hub_1',
      workspaces,
      pendingApprovals: {
        'local:c0123456789abcdef': { approvalId: 'ap_1', title: 'Bash', detail: 'pnpm test' },
      },
    });
    expect(inbox.map((i) => [i.kind, i.displayAgent, i.chatId ?? i.terminal])).toEqual([
      ['approval', 'Claude Code', 'c0123456789abcdef'],
      ['blocked', 'Codex', 't1'],
      ['done', 'Gemini CLI', 'c1111111111111111'],
    ]);
  });

  it('dates an agent in a terminal by when the Hub saw its status begin, else by its terminal’s start', () => {
    const at = (terminals: Record<string, HubTerminalRecord>) => {
      const ws = buildWorkspaces({
        machines: [{ id: 'm1', label: 'M', kind: 'local', status: 'ready' }],
        layouts: {},
        terminals: { m1: terminals },
        chats: {},
      });
      return [ws[0]!.agents[0]!.updatedAt, buildAttentionInbox({ hubId: 'h', workspaces: ws })[0]!.timestamp];
    };
    let recs: Record<string, HubTerminalRecord> = {
      t1: { address: 't1', state: 'live', agent: 'claude', agent_status: 'blocked', agent_status_ms: 5000, created_ms: 1000 },
    };
    expect(at(recs)).toEqual([5000, 5000]);
    // The terminal channel's agent event carries it, null once unknown.
    const event = (data: object) => applyTerminalProtocolMessage(recs, { t: 'event', m: 'm1', type: 'agent', terminal: 't1', data })!;
    recs = event({ agent: 'claude', agent_status: 'done', agent_status_ms: 7000 });
    expect(at(recs)).toEqual([7000, 7000]);
    // A Hub of an earlier release: the terminal's start.
    recs = event({ agent: 'claude', agent_status: 'blocked', agent_status_ms: null });
    expect(at(recs)).toEqual([1000, 1000]);
    expect(at({ t1: { address: 't1', state: 'live', agent: 'claude', agent_status: 'blocked' } })).toEqual([0, 0]);
  });
});

describe('Mobile PWA End-to-End Flows (Auto-Connect, Workspaces, Notifications, Chat & Terminal)', () => {
  it('opens the most recently used direct Hub while Cloud configuration is still pending', async () => {
    const recent = hubRig(cleanups);
    const newer = hubRig(cleanups);
    const { store, connectWss } = await pairedPhone([
      ['recent', recent, 5000],
      ['newer', newer],
    ]);
    useMobileStore.setState({ ...useMobileStore.getInitialState(), locale: 'en' });
    startAt();

    let resolve!: (config: { cloudUrl: null }) => void;
    const { opsClient } = await app.mount({
      store,
      connectWss,
      loadConfig: () =>
        new Promise((done) => {
          resolve = done;
        }),
    });
    await until(() => useMobileStore.getState().connectionStatus === 'connected');
    expect(useMobileStore.getState().activeHubId).toBe(recent.identity.hubId);
    const link = opsClient.connectionId;
    await act(async () => resolve({ cloudUrl: null }));
    expect(opsClient.connectionId).toBe(link);
    expect(recent.urls).toEqual(['wss://recent.test/hublink']);
    expect(newer.urls).toEqual([]);
  });

  async function liveWorkspace(activeHubId: string) {
    const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    startAt();
    useMobileStore.setState({
      locale: 'en',
      account: null,
      pairings: [],
      activeHubId,
      connectionStatus: 'connected',
      transportKind: 'rtc',
      noiseVerified: true,
      uncertainActions: [],
      statusMessage: null,
    });

    const { container, opsClient } = await app.mount({ cloud: null, store, autoConnect: false });
    const fake = attachFakeLink(opsClient);
    return { container, opsClient, fake };
  }

  it('lists workspaces -> drills into chat & terminal agents -> interacts & raises live notifications on done/blocked', async () => {
    useFakeClock();
    cleanups.push(stage());
    const { container, opsClient, fake } = await liveWorkspace('hub_live');

    // Push live machine, layout, terminal, and chat state into the connected app.
    await act(async () => {
      fake.emit({
        v: 1,
        event: 'machines.update',
        data: { full: true, list: [{ id: 'local', label: 'Studio Mac', kind: 'local', status: 'ready', info: { home: '/Users/dev' } }] },
      });
      await Promise.resolve();
    });

    // Reading the machine's layout follows its terminals until it answers: the
    // channel's snapshot of them comes first.
    await act(async () => {
      fake.emit({
        v: 1,
        event: 'terminal.update',
        data: {
          machineId: 'local',
          msg: {
            t: 'snapshot',
            m: 'local',
            terminals: [
              {
                address: 't1',
                state: 'live',
                title: 'codex',
                cwd: '/Users/dev/veldr',
                agent: 'codex',
                agent_status: 'working',
                cols: 100,
                rows: 30,
              },
              { address: 't2', state: 'live', title: 'zsh', cwd: '/Users/dev/veldr', cols: 100, rows: 30 },
            ],
          },
        },
      });
      for (const req of fake.sent) {
        if (req.op === 'terminal.layout') {
          req.resolve({
            version: 1,
            value: {
              version: 2,
              selected: 0,
              workspaces: [
                {
                  id: 'ws_1',
                  name: 'veldr',
                  cwd: '/Users/dev/veldr',
                  selected: 0,
                  tabs: [
                    {
                      root: {
                        split: 'horizontal',
                        ratio: 0.5,
                        children: [
                          {
                            view: {
                              id: 'v1',
                              plugin: 'chat',
                              kind: 'chat',
                              chat: 'c0123456789abcdef',
                              agent: 'claude',
                              title: 'Ship mobile',
                            },
                          },
                          { terminal: 't1' },
                        ],
                      },
                    },
                    { root: { terminal: 't2' } },
                  ],
                },
              ],
            },
          });
        }
      }
      await Promise.resolve();
    });
    // Read, the machine is followed no further; nothing else of it was asked.
    await until(() => fake.sent.some((s) => s.op === 'terminal.unwatch'));
    expect(fake.sent.map((s) => s.op).filter((op) => op.startsWith('terminal.') || op.startsWith('chat.'))).toEqual([
      'terminal.layout',
      'terminal.unwatch',
    ]);

    // The home list: the workspace's chat, terminal agent and terminal open in its panes.
    expect([...container.querySelectorAll('.m-group .ui-section-title')].map((h) => h.textContent)).toEqual(['veldr']);
    expect(row(container, 'chat:local:c0123456789abcdef')!.textContent).toContain('Ship mobile');
    expect(row(container, 'term:local:t1')!.textContent).toContain('Codex');
    expect(row(container, 'term:local:t2')!.textContent).toContain('zsh');

    // Open the Claude chat: its page attaches the chat's last events only.
    await openRow(container, 'chat:local:c0123456789abcdef');
    expect(shownPage()).toBe('chat');
    await until(() => fake.sent.some((s) => s.op === 'chat.subscribe'));
    const subChat = fake.sent.find((s) => s.op === 'chat.subscribe')!;
    expect(subChat.params).toEqual({ machineId: 'local', chatId: 'c0123456789abcdef', tail: 300, ref: 'v1' });
    const ref = subChat.params.ref as string;
    const chatEvent = (ev: Record<string, unknown>) =>
      fake.emit({ v: 1, event: 'chat.event', data: { machineId: 'local', chatId: 'c0123456789abcdef', ref, ev } });
    await act(async () => {
      fake.emit({
        v: 1,
        event: 'chat.attached',
        data: {
          machineId: 'local',
          chatId: 'c0123456789abcdef',
          ref,
          chat: { id: 'c0123456789abcdef', title: 'Ship mobile', kind: 'claude', state: 'waiting', seq: 4 },
          first: 1,
          replayFrom: 3,
          replayTo: 4,
        },
      });
      chatEvent({ t: 'user', seq: 3, content: [{ type: 'text', text: 'Run the tests' }] });
      chatEvent({
        t: 'permission',
        seq: 4,
        id: 'ap_run_tests',
        kind: 'execute',
        toolCall: { toolCallId: 'tc1', title: 'Bash', rawInput: { command: 'make test' } },
        options: [
          { optionId: 'opt_allow', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'opt_deny', name: 'Reject', kind: 'reject_once' },
        ],
      });
      subChat.resolve({ chat: { id: 'c0123456789abcdef' }, first: 1, replayFrom: 3, replayTo: 4 });
      await Promise.resolve();
    });
    await until(() => container.textContent!.includes('Run the tests'));
    // What the permission asks reached the inbox's quick approval too, with its options.
    expect(useMobileStore.getState().pendingApprovals['local:c0123456789abcdef']?.options?.map((o) => o.optionId)).toEqual([
      'opt_allow',
      'opt_deny',
    ]);

    // Approve the permission on its card.
    const allowBtn = () => Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('Allow once'));
    await until(() => allowBtn() !== undefined);
    await act(async () => {
      allowBtn()!.click();
      await Promise.resolve();
    });
    await until(() => fake.sent.some((s) => s.op === 'chat.approve'));
    const approveCall = fake.sent.find((s) => s.op === 'chat.approve');
    expect(approveCall?.params).toEqual({
      machineId: 'local',
      chatId: 'c0123456789abcdef',
      approvalId: 'ap_run_tests',
      optionId: 'opt_allow',
    });
    await act(async () => {
      approveCall!.resolve({});
      chatEvent({ t: 'permission_done', seq: 5, id: 'ap_run_tests', outcome: { optionId: 'opt_allow' } });
      chatEvent({ t: 'state', seq: 6, state: 'idle' });
      await Promise.resolve();
    });

    // Send a chat prompt from the composer.
    const field = container.querySelector('.chat-page textarea') as HTMLTextAreaElement;
    await setInputValue(field, 'Looks great, deploy it');
    await act(async () => {
      field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    await until(() => fake.sent.some((s) => s.op === 'chat.send'));
    const sendCall = fake.sent.find((s) => s.op === 'chat.send');
    expect(sendCall?.params).toMatchObject({ machineId: 'local', chatId: 'c0123456789abcdef', text: 'Looks great, deploy it' });
    await act(async () => {
      sendCall!.resolve({});
    });

    // Back to the home list -> open the Codex terminal agent -> receive ANSI output & answer from the key bar
    await act(async () => {
      button(container, t('nav.back'))!.click();
    });
    await until(() => shownPage() === 'home');
    // Leaving the chat ends its subscription.
    await until(() => fake.sent.some((s) => s.op === 'chat.unsubscribe'));
    expect(fake.sent.find((s) => s.op === 'chat.unsubscribe')?.params).toEqual({
      machineId: 'local',
      chatId: 'c0123456789abcdef',
      ref,
    });
    await openRow(container, 'term:local:t1');
    await until(() => fake.sent.some((s) => s.op === 'terminal.subscribe'));
    // The terminal's page follows its machine.
    expect(fake.sent.filter((s) => s.op === 'terminal.watch').map((s) => s.params)).toEqual([{ machineId: 'local' }]);
    const subTerm = fake.sent.find((s) => s.op === 'terminal.subscribe');
    // Without a size (the desktop's stays), with the history that fills the phone's screen, no more.
    expect(subTerm?.params).toEqual({ machineId: 'local', terminal: 't1', cols: 0, rows: 0, history: attachHistoryLines() });
    expect(attachHistoryLines()).toBeLessThanOrEqual(120);
    await act(async () => {
      fake.emit({ v: 1, event: 'terminal.attached', data: { machineId: 'local', terminal: 't1', s: 1, cols: 100, rows: 30 } });
      subTerm!.resolve({ stream: 1, cols: 100, rows: 30 });
      fake.emit({
        v: 1,
        event: 'terminal.output',
        data: { machineId: 'local', terminal: 't1', s: 1, data: new TextEncoder().encode('\x1b[32mApprove edit? [y/n]\x1b[0m ') },
      });
      await Promise.resolve();
    });
    // Drawn once the first paint settled, by the terminal's emulator.
    await elapse(700);
    await until(() => paneHandle('local', 't1')?.screenText().includes('Approve edit? [y/n]') === true);
    expect(fake.sent.some((s) => s.op === 'terminal.resize')).toBe(false);

    // The key bar's agent page: `y` through the encoder.
    const yBtn = container.querySelector<HTMLButtonElement>('.m-key[data-key="y"]')!;
    await act(async () => {
      yBtn.click();
      await Promise.resolve();
    });
    const termInputCall = fake.sent.find((s) => s.op === 'terminal.input');
    expect(termInputCall?.params).toEqual({ machineId: 'local', terminal: 't1', data: 'y' });

    // Disconnect quarantines in-flight chat.answer safely too
    const ans = opsClient.call('chat.answer', {
      machineId: 'local',
      chatId: 'c0123456789abcdef',
      questionId: 'q_1',
      answers: { a: ['Yes'] },
    });
    await act(async () => {
      fake.disconnect('wifi_drop');
      await expect(ans.promise).rejects.toThrow(MobileActionUncertainError);
    });
    expect(opsClient.getUncertainActions().some((u) => u.targetId === 'q_1')).toBe(true);
  });

  it('raises a live notification banner and Inbox badge when a chat or terminal agent transitions to blocked or done', async () => {
    useFakeClock();
    useMobileStore.getState().resetNamespaceData();
    const { container, fake } = await liveWorkspace('hub_notify');

    // Seed machine & let initial sync settle via the menu's refresh so live alerts arm cleanly
    await act(async () => {
      button(container, t('menu.title'))!.click();
    });
    await openRow(container, 'refresh');
    await act(async () => {
      fake.sent.findLast((s) => s.op === 'inbox.subscribe')!.resolve({ subscribed: true });
    });
    await act(async () => {
      for (const req of fake.sent) {
        if (req.op === 'machines.list') req.resolve([{ id: 'local', label: 'MacBook', kind: 'local', status: 'ready' }]);
        else if (req.op === 'inbox.list') req.resolve({ machines: {} });
      }
      await Promise.resolve();
    });
    await act(async () => {
      fake.emit({
        v: 1,
        event: 'terminal.update',
        data: {
          machineId: 'local',
          msg: {
            t: 'snapshot',
            m: 'local',
            terminals: [{ address: 't9', state: 'live', title: 'claude', agent: 'claude', agent_status: 'working' }],
          },
        },
      });
      for (const req of fake.sent) {
        if (req.op === 'terminal.layout') req.resolve({ version: 0, value: null });
      }
    });
    await elapse(1_100);

    // Terminal agent transitions from working -> blocked (needs decision)!
    await act(async () => {
      fake.emit({
        v: 1,
        event: 'agent.update',
        data: { machineId: 'local', terminal: 't9', agent: 'claude', agent_status: 'blocked', title: 'claude — refactor' },
      });
      await Promise.resolve();
    });

    await until(() => shownPage() === 'home' && useMobileStore.getState().nav.length === 1);
    expect(container.querySelector('.m-banner.blocked')?.textContent).toContain('Claude Code');
    // It waits for the user: the home list's first group.
    expect(row(container, 'attention:term:local:t9')!.textContent).toContain('claude — refactor');

    // Tapping the live banner jumps straight into the terminal session
    await act(async () => {
      (container.querySelector('.m-banner .m-notice-open') as HTMLButtonElement).click();
      await Promise.resolve();
    });
    expect(useMobileStore.getState().nav.at(-1)).toEqual({ page: 'terminal', machineId: 'local', terminal: 't9' });
    await until(() => container.querySelector('.ui-loading') === null);
  });
});
