import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { App } from '../App.tsx';
import { t } from '../i18n/index.ts';
import { EMPTY_CHAT_TIMELINE, appendOptimisticUserPrompt, applyChatEvent } from '../model/chatTimeline.ts';
import {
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
import { VtScreen } from '../terminal/vtScreen.ts';
import { createFakeLink } from './fakeLink.ts';
import { hubRig, type Cleanups } from './hubRig.ts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let mountedRoot: Root | null = null;
let container: HTMLDivElement | null = null;
const cleanups: Cleanups = [];

afterEach(async () => {
  if (mountedRoot) {
    act(() => {
      mountedRoot!.unmount();
    });
    mountedRoot = null;
  }
  if (container) {
    container.remove();
    container = null;
  }
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function until(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
}

async function setInputValue(el: HTMLInputElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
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
    // 1 plain terminal (`t2`); `t1` is shown in Agents, not duplicated in Terminals
    expect(main.terminals.map((term) => term.terminal)).toEqual(['t2']);

    const fallback = workspaces[1]!;
    expect(fallback.isFallback).toBe(true);
    expect(fallback.terminals.map((term) => term.terminal)).toEqual(['t3']);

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
});

describe('Chat Timeline Reducer', () => {
  it('coalesces streaming chunks, replaces with stored item, deduplicates optimistic prompts, and tracks permissions & questions', () => {
    let state = appendOptimisticUserPrompt(EMPTY_CHAT_TIMELINE, { text: 'Run tests', clientId: 'mc_1', timestamp: 1000 });
    expect(state.items).toHaveLength(1);

    // Hub echoes the stored user prompt with matching clientId -> replaces in place (no duplicate)
    state = applyChatEvent(state, {
      t: 'user',
      seq: 1,
      clientId: 'mc_1',
      content: [{ type: 'text', text: 'Run tests' }],
    });
    expect(state.items).toHaveLength(1);
    expect(state.items[0]).toMatchObject({ kind: 'user', text: 'Run tests', seq: 1 });

    // Live streaming deltas coalesce under the same item id
    state = applyChatEvent(state, {
      t: 'update',
      live: true,
      item: 'm_1',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello ' } },
    });
    state = applyChatEvent(state, {
      t: 'update',
      live: true,
      item: 'm_1',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'world!' } },
    });
    expect(state.items[1]).toMatchObject({ kind: 'agent', text: 'Hello world!', live: true });

    // Stored final event for item m_1 replaces the streamed accumulation (no duplicate bubble)
    state = applyChatEvent(state, {
      t: 'update',
      seq: 2,
      item: 'm_1',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello world!' } },
    });
    expect(state.items.filter((i) => i.kind === 'agent')).toHaveLength(1);
    expect(state.items[1]).toMatchObject({ kind: 'agent', text: 'Hello world!', live: false, seq: 2 });

    // Tool call update merges in place
    state = applyChatEvent(state, {
      t: 'update',
      seq: 3,
      update: { sessionUpdate: 'tool_call', toolCallId: 'tc_1', title: 'Bash', status: 'in_progress', rawInput: { command: 'make test' } },
    });
    state = applyChatEvent(state, {
      t: 'update',
      seq: 4,
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc_1', status: 'completed' },
    });
    expect(state.items.filter((i) => i.kind === 'tool')).toEqual([
      expect.objectContaining({ toolCallId: 'tc_1', title: 'Bash', detail: 'make test', status: 'completed' }),
    ]);

    // Permission + permission_done
    state = applyChatEvent(state, {
      t: 'permission',
      seq: 5,
      id: 'perm_1',
      kind: 'command',
      toolCall: { title: 'Bash', rawInput: { command: 'rm -rf dist' } },
      options: [
        { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'deny', name: 'Reject', kind: 'reject_once' },
      ],
    });
    expect(state.items.at(-1)).toMatchObject({ kind: 'approval', approvalId: 'perm_1', status: 'pending' });
    state = applyChatEvent(state, {
      t: 'permission_done',
      seq: 6,
      id: 'perm_1',
      outcome: { outcome: 'selected', optionId: 'allow' },
    });
    expect(state.items.at(-1)).toMatchObject({ kind: 'approval', approvalId: 'perm_1', status: 'approved', outcomeLabel: 'Allow once' });

    // Question + question_done
    state = applyChatEvent(state, {
      t: 'question',
      seq: 7,
      id: 'qreq_1',
      questions: [{ id: 'deploy', question: 'Deploy now?', options: [{ label: 'Yes' }, { label: 'No' }] }],
    });
    expect(state.items.at(-1)).toMatchObject({ kind: 'question', questionId: 'qreq_1', status: 'pending' });
    state = applyChatEvent(state, {
      t: 'question_done',
      seq: 8,
      id: 'qreq_1',
      answers: { deploy: ['Yes'] },
    });
    expect(state.items.at(-1)).toMatchObject({ kind: 'question', questionId: 'qreq_1', status: 'answered', answers: { deploy: ['Yes'] } });
    expect(state.maxSeq).toBe(8);
  });
});

describe('CSP-Strict VT100 Terminal Screen Emulator', () => {
  it('interprets cursor moves, SGR colors as CSS classes, OSC titles, alternate screen, and CJK wide chars cleanly', () => {
    const screen = new VtScreen(40, 6);
    screen.write('\x1b]2;Claude Code\x07');
    expect(screen.terminalTitle).toBe('Claude Code');

    screen.write('\x1b[1;32mOK\x1b[0m 你好世界\r\nline 2');
    const lines = screen.renderLines();
    expect(screen.toPlainText()).toBe('OK 你好世界\nline 2 ');
    expect(lines[0]!.runs[0]).toEqual({ text: 'OK', className: 'vt-fg-2 vt-b' });

    // Alternate screen buffer isolates TUI content and restores main screen on exit
    screen.write('\x1b[?1049h\x1b[2J\x1b[H\x1b[38;2;255;0;0mTUI Menu\x1b[0m');
    expect(screen.isAlternateScreen).toBe(true);
    expect(screen.toPlainText()).toContain('TUI Menu');
    expect(screen.renderLines()[0]!.runs[0]!.className).toMatch(/vt-fg-(1|9)/);

    screen.write('\x1b[?1049l');
    expect(screen.isAlternateScreen).toBe(false);
    expect(screen.toPlainText()).toContain('OK 你好世界');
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

    useMobileStore.setState({
      locale: 'en',
      tab: 'workspaces',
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
    const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    useMobileStore.setState({
      locale: 'en',
      tab: 'workspaces',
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

    // Resolve syncMachine ops (`terminal.layout`, `terminal.list`, `chat.list`).
    await act(async () => {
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
        } else if (req.op === 'terminal.list') {
          req.resolve({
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
          });
        } else if (req.op === 'chat.list') {
          req.resolve({
            chats: [
              {
                id: 'c0123456789abcdef',
                kind: 'claude',
                title: 'Ship mobile',
                cwd: '/Users/dev/veldr',
                state: 'idle',
                status: 'idle',
                updated: '2026-12-02T08:00:00Z',
                seq: 3,
              },
            ],
          });
        }
      }
      await Promise.resolve();
    });

    // Level 1: Workspace card appears with agent & terminal counts
    expect(container.textContent).toContain('veldr');
    expect(container.textContent).toContain(t('workspaces.countAgents', { count: 2 }));
    expect(container.textContent).toContain(t('workspaces.countTerminals', { count: 1 }));

    // Tap workspace to drill into Level 2
    await act(async () => {
      (container!.querySelector('.card-interactive') as HTMLButtonElement).click();
    });
    expect(container.textContent).toContain('Claude Code');
    expect(container.textContent).toContain('Codex');
    expect(container.textContent).toContain('zsh');

    // Open Claude Chat agent and verify live chat reply + sending a prompt + answering a permission
    const chatCard = Array.from(container.querySelectorAll('.card-interactive')).find((b) =>
      b.textContent?.includes('Claude Code'),
    ) as HTMLButtonElement;
    await act(async () => {
      chatCard.click();
      await Promise.resolve();
    });
    const subChat = fake.sent.find((s) => s.op === 'chat.subscribe');
    expect(subChat?.params).toMatchObject({ machineId: 'local', chatId: 'c0123456789abcdef', tail: 200 });
    await act(async () => {
      subChat!.resolve({ chat: { id: 'c0123456789abcdef', title: 'Ship mobile', kind: 'claude', seq: 3 } });
      fake.emit({
        v: 1,
        event: 'chat.event',
        data: {
          machineId: 'local',
          chatId: 'c0123456789abcdef',
          ev: {
            t: 'permission',
            seq: 4,
            id: 'ap_run_tests',
            kind: 'command',
            toolCall: { title: 'Bash', rawInput: { command: 'make test' } },
            options: [
              { optionId: 'opt_allow', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'opt_deny', name: 'Reject', kind: 'reject_once' },
            ],
          },
        },
      });
      await Promise.resolve();
    });
    expect(container.textContent).toContain('make test');

    // Approve permission
    const allowBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Allow once'),
    ) as HTMLButtonElement;
    await act(async () => {
      allowBtn.click();
      await Promise.resolve();
    });
    const approveCall = fake.sent.find((s) => s.op === 'chat.approve');
    expect(approveCall?.params).toMatchObject({
      machineId: 'local',
      chatId: 'c0123456789abcdef',
      approvalId: 'ap_run_tests',
      optionId: 'opt_allow',
    });
    await act(async () => {
      approveCall!.resolve({});
      await Promise.resolve();
    });

    // Send a chat prompt
    const chatInput = container.querySelector('.composer-bar input') as HTMLInputElement;
    await setInputValue(chatInput, 'Looks great, deploy it');
    await act(async () => {
      chatInput.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    const sendCall = fake.sent.find((s) => s.op === 'chat.send');
    expect(sendCall?.params).toMatchObject({ machineId: 'local', chatId: 'c0123456789abcdef', text: 'Looks great, deploy it' });
    await act(async () => {
      sendCall!.resolve({});
    });

    // Back to workspace -> open Codex terminal agent -> receive ANSI output & send Enter
    const backBtn = container.querySelector('.subview-bar .btn') as HTMLButtonElement;
    await act(async () => {
      backBtn.click();
    });
    const codexCard = Array.from(container.querySelectorAll('.card-interactive')).find((b) =>
      b.textContent?.includes('Codex'),
    ) as HTMLButtonElement;
    await act(async () => {
      codexCard.click();
      await Promise.resolve();
    });
    const subTerm = fake.sent.find((s) => s.op === 'terminal.subscribe');
    expect(subTerm?.params).toMatchObject({ machineId: 'local', terminal: 't1', cols: 100, rows: 30, history: 500 });
    await act(async () => {
      subTerm!.resolve({ stream: 1, cols: 100, rows: 30 });
      fake.emit({
        v: 1,
        event: 'terminal.output',
        data: { machineId: 'local', terminal: 't1', chunk: '\x1b[32mApprove edit? [y/n]\x1b[0m ' },
      });
      await Promise.resolve();
    });
    expect(container.querySelector('.terminal-screen')?.textContent).toContain('Approve edit? [y/n]');

    // Tap quick `y↵` button -> sends `y\r`
    const yBtn = Array.from(container.querySelectorAll('.key-strip button')).find((b) => b.textContent === 'y↵') as HTMLButtonElement;
    await act(async () => {
      yBtn.click();
      await Promise.resolve();
    });
    const termInputCall = fake.sent.find((s) => s.op === 'terminal.input');
    expect(termInputCall?.params).toEqual({ machineId: 'local', terminal: 't1', data: 'y\r' });

    // Disconnect quarantines in-flight chat.answer safely too
    const ans = opsClient!.answerQuestion({ machineId: 'local', chatId: 'c0123456789abcdef', questionId: 'q_1', answers: { a: ['Yes'] } });
    await act(async () => {
      fake.disconnect('wifi_drop');
      await expect(ans.promise).rejects.toThrow(MobileActionUncertainError);
    });
    expect(opsClient!.getUncertainActions().some((u) => u.targetId === 'q_1')).toBe(true);
  });

  it('raises a live notification banner and Inbox badge when a chat or terminal agent transitions to blocked or done', async () => {
    const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    useMobileStore.getState().resetNamespaceData();
    useMobileStore.setState({
      locale: 'en',
      tab: 'workspaces',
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

    // Seed machine & let initial sync settle via manual refresh button so live alerts arm cleanly
    await act(async () => {
      const refreshBtn = Array.from(container!.querySelectorAll('button')).find((b) =>
        b.textContent?.includes(t('hubs.refresh')),
      ) as HTMLButtonElement;
      refreshBtn.click();
      await Promise.resolve();
    });
    await act(async () => {
      for (const req of fake.sent) {
        if (req.op === 'inbox.subscribe') req.resolve({ subscribed: true });
        else if (req.op === 'machines.list') req.resolve([{ id: 'local', label: 'MacBook', kind: 'local', status: 'ready' }]);
        else if (req.op === 'inbox.list') req.resolve({ machines: {} });
      }
      await Promise.resolve();
    });
    await act(async () => {
      for (const req of fake.sent) {
        if (req.op === 'terminal.layout') req.resolve({ version: 0, value: null });
        else if (req.op === 'terminal.list') {
          req.resolve({ terminals: [{ address: 't9', state: 'live', title: 'claude', agent: 'claude', agent_status: 'working' }] });
        } else if (req.op === 'chat.list') req.resolve({ chats: [] });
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

    expect(container.querySelector('.live-banner.blocked')?.textContent).toContain('Claude Code');
    expect(container.querySelector('.nav-badge')?.textContent).toBe('1');

    // Tapping Open on the live banner jumps straight into the terminal session
    await act(async () => {
      (container!.querySelector('.live-banner .btn.primary') as HTMLButtonElement).click();
      await Promise.resolve();
    });
    expect(useMobileStore.getState().tab).toBe('terminal');
    expect(useMobileStore.getState().selectedTerminalId).toBe('t9');
  });
});
