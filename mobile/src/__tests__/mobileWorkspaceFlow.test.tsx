import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

// The terminal's emulator in jsdom (vtStage.ts).
vi.mock('../../../web/src/vt/module.ts', async (a) => (await import('./vtStage.ts')).moduleMock(a));
vi.mock('../../../web/src/vt/atlas.ts', async (a) => (await import('./vtStage.ts')).atlasMock(a));
vi.mock('../../../web/src/vt/renderer.ts', async (a) => (await import('./vtStage.ts')).rendererMock(a));

import { paneHandle } from '../../../web/src/state/panes.ts';
import { App } from '../App.tsx';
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
import { MobileActionUncertainError, type MobileOpsClient } from '../ops/index.ts';
import { useMobileStore } from '../state/mobileStore.ts';
import { LOCAL_ACCOUNT_ID, MemoryIndexedDbDriver, MobileNamespaceStore, generateMobileDeviceKeyBundle } from '../storage/index.ts';
import { attachHistoryLines } from '../terminal/fit.ts';
import { extended } from './extended.ts';
import { createFakeLink } from './fakeLink.ts';
import { hubRig, type Cleanups } from './hubRig.ts';
import { button, openRow, row, shownPage, startAt } from './screens.ts';
import { stage } from './vtStage.ts';
import { teardown } from './teardown.ts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let mountedRoot: Root | null = null;
let container: HTMLDivElement | null = null;
const cleanups: Cleanups = [];

afterEach(() =>
  teardown(
    () => {
      const r = mountedRoot;
      mountedRoot = null;
      if (r) act(() => r.unmount());
    },
    () => {
      container?.remove();
      container = null;
    },
    // Each cleanup runs, also after one that failed.
    () => teardown(...cleanups.splice(0).reverse()),
  ),
);

async function until(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
}

async function setTextAreaValue(el: HTMLTextAreaElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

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
  it('auto-connects to the most recently connected Hub on startup without manual tapping', async () => {
    const rigA = hubRig(cleanups);
    const rigB = hubRig(cleanups);
    const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    const keys = await generateMobileDeviceKeyBundle(LOCAL_ACCOUNT_ID);
    await store.saveDeviceKeys(keys);

    const devA = rigA.devices.register({ pubkey: keys.noisePublicKeyRaw, name: 'Phone', user: 'owner', deviceClass: 'mobile' });
    const devB = rigB.devices.register({ pubkey: keys.noisePublicKeyRaw, name: 'Phone', user: 'owner', deviceClass: 'mobile' });

    const offerA = rigA.offer();
    const offerB = rigB.offer();
    await store.savePairing({
      accountId: LOCAL_ACCOUNT_ID,
      hubId: rigA.identity.hubId,
      hubName: 'Older Hub',
      hubPubkey: offerA.key,
      deviceId: devA.id,
      deviceName: 'Phone',
      directEndpoints: [{ kind: 'wss', url: 'wss://hub-a.test/hublink', priority: 0 }],
      pushRoutingId: null,
      pushPubkey: null,
      pairedAt: 100,
      revoked: false,
    });
    await store.savePairing({
      accountId: LOCAL_ACCOUNT_ID,
      hubId: rigB.identity.hubId,
      hubName: 'Last Hub',
      hubPubkey: offerB.key,
      deviceId: devB.id,
      deviceName: 'Phone',
      directEndpoints: [{ kind: 'wss', url: 'wss://hub-b.test/hublink', priority: 0 }],
      pushRoutingId: null,
      pushPubkey: null,
      pairedAt: 50,
      revoked: false,
    });
    // Hub B was connected more recently than Hub A -> must auto-connect Hub B!
    await store.saveSession({
      accountId: LOCAL_ACCOUNT_ID,
      hubId: rigB.identity.hubId,
      leaseId: null,
      leaseToken: null,
      leaseExpiresAt: null,
      lastTransportKind: 'wss',
      lastConnectedAt: 5000,
      uncertainActions: [],
    });

    startAt();
    useMobileStore.setState({
      locale: 'en',
      account: null,
      pairings: [],
      activeHubId: null,
      connectionStatus: 'disconnected',
      transportKind: null,
      noiseVerified: false,
      uncertainActions: [],
      statusMessage: null,
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    mountedRoot = createRoot(container);

    await act(async () => {
      mountedRoot!.render(
        <App
          cloud={null}
          store={store}
          connectWss={(url) => (url.includes('hub-b') ? rigB.connectTransport(url) : rigA.connectTransport(url))}
        />,
      );
    });

    await until(() => useMobileStore.getState().connectionStatus === 'connected');
    expect(useMobileStore.getState().activeHubId).toBe(rigB.identity.hubId);
    expect(rigB.urls).toEqual(['wss://hub-b.test/hublink']);
    expect(rigA.urls).toEqual([]);
  });

  it('lists workspaces -> drills into chat & terminal agents -> interacts & raises live notifications on done/blocked', async () => {
    cleanups.push(stage());
    const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    startAt();
    useMobileStore.setState({
      locale: 'en',
      account: null,
      pairings: [],
      activeHubId: 'hub_live',
      connectionStatus: 'connected',
      transportKind: 'rtc',
      noiseVerified: true,
      uncertainActions: [],
      statusMessage: null,
    });

    let opsClient: MobileOpsClient | null = null;
    container = document.createElement('div');
    document.body.appendChild(container);
    mountedRoot = createRoot(container);

    await act(async () => {
      mountedRoot!.render(<App cloud={null} store={store} autoConnect={false} onOpsClientReady={(c) => (opsClient = c)} />);
      await Promise.resolve();
    });

    const fake = createFakeLink();
    opsClient!.attachLink(fake.link);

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
    // Nothing of the machine is followed or read for the list.
    expect(fake.sent.some((s) => s.op === 'terminal.watch' || s.op === 'chat.list')).toBe(false);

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
    await until(() => container!.textContent!.includes('Run the tests'));
    // What the permission asks reached the inbox's quick approval too, with its options.
    expect(useMobileStore.getState().pendingApprovals['local:c0123456789abcdef']?.options?.map((o) => o.optionId)).toEqual([
      'opt_allow',
      'opt_deny',
    ]);

    // Approve the permission on its card.
    const allowBtn = () => Array.from(container!.querySelectorAll('button')).find((b) => b.textContent?.includes('Allow once'));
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
    await setTextAreaValue(field, 'Looks great, deploy it');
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
      button(container!, t('nav.back'))!.click();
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
    const ans = opsClient!.answerQuestion({ machineId: 'local', chatId: 'c0123456789abcdef', questionId: 'q_1', answers: { a: ['Yes'] } });
    await act(async () => {
      fake.disconnect('wifi_drop');
      await expect(ans.promise).rejects.toThrow(MobileActionUncertainError);
    });
    expect(opsClient!.getUncertainActions().some((u) => u.targetId === 'q_1')).toBe(true);
  });

  // Waits over a second of real time for the initial sync to settle before
  // the live alerts arm: extended.
  extended('raises a live notification banner and Inbox badge when a chat or terminal agent transitions to blocked or done', async () => {
    const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    useMobileStore.getState().resetNamespaceData();
    startAt();
    useMobileStore.setState({
      locale: 'en',
      account: null,
      pairings: [],
      activeHubId: 'hub_notify',
      connectionStatus: 'connected',
      transportKind: 'rtc',
      noiseVerified: true,
      uncertainActions: [],
      statusMessage: null,
    });

    let opsClient: MobileOpsClient | null = null;
    container = document.createElement('div');
    document.body.appendChild(container);
    mountedRoot = createRoot(container);

    await act(async () => {
      mountedRoot!.render(<App cloud={null} store={store} autoConnect={false} onOpsClientReady={(c) => (opsClient = c)} />);
      await Promise.resolve();
    });

    const fake = createFakeLink();
    opsClient!.attachLink(fake.link);

    // Seed machine & let initial sync settle via the menu's refresh so live alerts arm cleanly
    await act(async () => {
      button(container!, t('menu.title'))!.click();
    });
    await openRow(container, 'refresh');
    await act(async () => {
      for (const req of fake.sent) {
        if (req.op === 'inbox.subscribe') req.resolve({ subscribed: true });
        else if (req.op === 'machines.list') req.resolve([{ id: 'local', label: 'MacBook', kind: 'local', status: 'ready' }]);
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
      await new Promise((r) => setTimeout(r, 1100));
    });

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
      (container!.querySelector('.m-banner .m-notice-open') as HTMLButtonElement).click();
      await Promise.resolve();
    });
    expect(shownPage()).toBe('terminal');
    expect(useMobileStore.getState().selectedTerminalId).toBe('t9');
  });
});
