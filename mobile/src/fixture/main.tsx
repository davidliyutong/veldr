// Development only: the app on made-up data, to look at its screens in a
// browser (`pnpm -C mobile dev`, then /fixture.html?scene=…&theme=…). It is
// served by Vite's dev server; the build's only page is index.html.
//
//   scene: home (default), menu, switcher, appearance, notOpen, hub, pair,
//          chat, terminal, terminalTui, terminalFit, sessionMenu, unpaired,
//          preview (an agent's terminal: its preview), previewTerminal (its
//          terminal: the curtain folded), previewBlocked (the agent waits),
//          previewPicker (its session to choose), previewSplit (a split)
//   theme: dark, light (default: the system's)
//   page:  the key bar's page shown (0 to 3), mods: modifiers held
//          (ctrl, alt, shift; ctrl2 locks Ctrl)
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from '../App.tsx';
import { setAppearance } from '../app/appearance.ts';
import { applyLanguage } from '../app/language.ts';
import type { NavEntry } from '../app/nav.ts';
import { navigate } from '../app/navigation.ts';
import { makeChatLayoutView } from '../../../backend/shared/push/layout.ts';
import { parseHubLayout, type HubTerminalRecord } from '../model/workspaces.ts';
import type { MobileOpEvent, MobileOpLink } from '../ops/hubTypes.ts';
import { useMobileStore } from '../state/mobileStore.ts';
import { LOCAL_ACCOUNT_ID, MemoryIndexedDbDriver, MobileNamespaceStore } from '../storage/index.ts';
import { sessionKey } from '../state/mobileStore.ts';
import { setFitted } from '../terminal/view.ts';
import { CurtainMode, useTerminalPreviewState } from '../../../web/src/components/terminalPreview/state.ts';
import { agentPromptBytes, shellBytes, tuiBytes } from './terminalBytes.ts';

const params = new URLSearchParams(location.search);
const scene = params.get('scene') ?? 'home';
const theme = params.get('theme');
const now = Date.now();
const iso = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();

const CHAT_REVIEW = 'c00000000000000a1';
const CHAT_DOCS = 'c00000000000000b2';
const CHAT_NANO = 'c00000000000000c3';
const CHAT_OLD = 'c00000000000000d4';
const CHAT_SLEEP = 'c00000000000000e5';
const SESSION = '0193a4f2-7c1e-7d40-9b2a-5e8f6a1c3d70';
const SESSION_B = '0193a4f2-9a07-7f15-8c3e-2d4b6f8a0e91';
const previewScene = scene.startsWith('preview');

const machines = [
  { id: 'local', label: 'workstation', kind: 'local', status: 'ready', info: { home: '/home/dev' } },
  { id: 'gpu', label: 'gpu-server', kind: 'ssh', status: 'ready', info: { home: '/home/dev' } },
  { id: 'lap', label: 'laptop', kind: 'ssh', status: 'offline' },
];

const layout = (workspaces: unknown[]) => parseHubLayout({ version: 2, selected: 0, workspaces });
const chatLeaf = (chat: string, agent: string, title: string) => ({
  view: makeChatLayoutView({ id: `v-${chat}`, chat, agent, title }),
});

const layouts = {
  local: layout([
    {
      id: 'ws1',
      name: 'webherdr',
      cwd: '/home/dev/webherdr',
      tabs: [
        {
          root: {
            split: 'horizontal',
            ratio: 0.5,
            children: [chatLeaf(CHAT_REVIEW, 'kimi', 'Review training stability'), { terminal: 't1' }],
          },
        },
        { name: 'shell', root: { terminal: 't2' } },
      ],
    },
    { id: 'ws2', name: 'docs', cwd: '/home/dev/docs', tabs: [{ root: chatLeaf(CHAT_DOCS, 'codex', 'Tighten the deployment guide') }] },
  ]),
  gpu: layout([
    {
      id: 'ws3',
      name: 'nanogpt',
      cwd: '/home/dev/nanogpt',
      tabs: [
        {
          root: { split: 'vertical', ratio: 0.5, children: [chatLeaf(CHAT_NANO, 'claude', 'Profile the data loader'), { terminal: 't3' }] },
        },
      ],
    },
  ]),
};

const terminals: Record<string, Record<string, HubTerminalRecord & { cols: number; rows: number }>> = {
  local: {
    t1: {
      address: 't1',
      state: 'live',
      title: 'claude',
      cwd: '/home/dev/webherdr',
      agent: 'claude',
      agent_status: scene === 'previewBlocked' ? 'blocked' : 'working',
      ...(scene === 'previewPicker'
        ? { agent_session_status: 'ambiguous' }
        : previewScene
          ? { agent_session: SESSION, agent_session_source: scene === 'previewSplit' ? 'start' : 'pid' }
          : {}),
      // Started days ago; its status began minutes ago (the row tells this).
      agent_status_ms: now - 4 * 60_000,
      created_ms: now - 3 * 86_400_000,
      cols: 100,
      rows: 30,
    },
    t2: { address: 't2', state: 'live', title: 'zsh', cwd: '/home/dev/webherdr/mobile', cols: 100, rows: 30 },
  },
  gpu: {
    t3: { address: 't3', state: 'live', title: 'bash', cwd: '/home/dev/nanogpt', cols: 120, rows: 36 },
  },
};

const chat = (id: string, kind: string, title: string, cwd: string, state: string, status: string, minutesAgo: number, extra = {}) => ({
  id,
  kind,
  title,
  cwd,
  state,
  status,
  updated: iso(minutesAgo),
  seq: 12,
  ...extra,
});

const chatStates = {
  local: {
    [CHAT_REVIEW]: chat(CHAT_REVIEW, 'kimi', 'Review training stability', '/home/dev/webherdr', 'waiting', 'blocked', 1),
    [CHAT_DOCS]: chat(CHAT_DOCS, 'codex', 'Tighten the deployment guide', '/home/dev/docs', 'idle', 'done', 12, { unread: true }),
    [CHAT_OLD]: chat(CHAT_OLD, 'claude', 'Migrate the settings store', '/home/dev/webherdr', 'closed', 'idle', 60 * 26),
  },
  gpu: {
    [CHAT_NANO]: chat(CHAT_NANO, 'claude', 'Profile the data loader', '/home/dev/nanogpt', 'working', 'working', 3),
    [CHAT_SLEEP]: chat(CHAT_SLEEP, 'codex', 'Sweep the warmup steps', '/home/dev/nanogpt', 'sleeping', 'idle', 60 * 5),
  },
};

/** The chat's events the page attaches: a turn with a tool call, an answer
 * in Markdown with code, and a permission waiting. */
function chatEvents(): Record<string, unknown>[] {
  const update = (seq: number, u: Record<string, unknown>, item?: string) => ({ t: 'update', seq, ...(item ? { item } : {}), update: u });
  return [
    { t: 'user', seq: 1, content: [{ type: 'text', text: 'Review the training run and fix the logging.' }] },
    update(2, {
      sessionUpdate: 'tool_call',
      toolCallId: 'read',
      title: 'Read train.py',
      kind: 'read',
      status: 'completed',
      rawInput: { path: 'train.py' },
    }),
    update(
      3,
      {
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'text',
          text: '## Training review\n\nThe run is stable: validation loss tracks the training curve.\n\n- Log the learning rate beside every loss value.\n- Keep the ten-step warmup before cosine decay.\n\n```python\nif log_interval(step):\n    print(f"step={step:03d} loss={loss:.4f} lr={metrics.learning_rate:.1e}")\n```\n\n**Next step:** approve the logging change, then rerun the smoke test.',
        },
      },
      'm1',
    ),
    update(4, {
      sessionUpdate: 'tool_call',
      toolCallId: 'edit',
      title: 'Edit train.py',
      kind: 'edit',
      status: 'pending',
      rawInput: { path: 'train.py' },
    }),
    {
      t: 'permission',
      seq: 5,
      id: 'p1',
      toolCall: { toolCallId: 'edit', title: 'Edit train.py', kind: 'edit' },
      options: [
        { optionId: 'once', name: 'Approve once', kind: 'allow_once' },
        { optionId: 'no', name: 'Reject', kind: 'reject_once' },
      ],
    },
    { t: 'state', seq: 6, state: 'waiting' },
  ];
}

/** The agent's transcript as the machine's parser reads it (agents/tail):
 * a prompt, thinking, a plan, tool calls with a diff, an answer in Markdown,
 * and the next prompt the user typed while it worked. */
function transcriptEvents(): Record<string, unknown>[] {
  const u = (update: Record<string, unknown>) => ({ t: 'update', update });
  const at = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
  const path = '/home/dev/webherdr/mobile/src/app/useMobileHub.ts';
  return [
    { t: 'turn', state: 'start' },
    { t: 'user', at: at(6), content: [{ type: 'text', text: 'Fix the flaky reconnect test and explain the cause.' }] },
    u({
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'The test fails one run in twenty; a timer that outlives the session would do that.' },
    }),
    u({
      sessionUpdate: 'plan',
      entries: [
        { content: 'Read the reconnect test', priority: 'medium', status: 'completed' },
        { content: 'Clear the backoff timer on close', priority: 'high', status: 'completed' },
        { content: 'Run the test twenty times', priority: 'medium', status: 'in_progress' },
      ],
    }),
    u({
      sessionUpdate: 'tool_call',
      toolCallId: 't-read',
      title: 'mobile/src/__tests__/reconnect.test.tsx',
      kind: 'read',
      status: 'completed',
      locations: [{ path: '/home/dev/webherdr/mobile/src/__tests__/reconnect.test.tsx' }],
    }),
    u({
      sessionUpdate: 'tool_call',
      toolCallId: 't-edit',
      title: path,
      kind: 'edit',
      status: 'completed',
      locations: [{ path }],
      content: [
        {
          type: 'diff',
          path,
          oldText: '    session.onClose(() => scheduleReconnect());\n    return session;',
          newText:
            '    session.onClose(() => {\n      clearTimeout(backoffTimer);\n      scheduleReconnect();\n    });\n    return session;',
        },
      ],
    }),
    u({
      sessionUpdate: 'tool_call',
      toolCallId: 't-run',
      title: 'Run the reconnect test',
      kind: 'execute',
      status: 'completed',
      rawInput: { command: 'pnpm -C mobile test reconnect' },
      content: [
        {
          type: 'content',
          content: { type: 'text', text: ' ✓ src/__tests__/reconnect.test.tsx (9 tests) 412ms\n Test Files  1 passed (1)' },
        },
      ],
    }),
    u({
      sessionUpdate: 'agent_message_chunk',
      content: {
        type: 'text',
        text: '## Cause\n\nThe backoff timer of a **closed** session kept running, so a reconnect could start while the test had already attached the next link.\n\n- `onClose` now clears `backoffTimer` before it schedules the next try.\n- The test passes 20 runs out of 20.\n\n```ts\nsession.onClose(() => {\n  clearTimeout(backoffTimer);\n  scheduleReconnect();\n});\n```',
      },
    }),
    { t: 'turn', state: 'end', stopReason: 'end_turn' },
  ].map((ev, i) => ({ seq: i, ...ev }));
}

/** A link that answers what the app asks with the made-up data. */
function fixtureLink(): MobileOpLink {
  let streams = 0;
  const eventFns = new Set<(ev: MobileOpEvent) => void>();
  const emit = (event: MobileOpEvent['event'], data: Record<string, unknown>) => {
    for (const fn of eventFns) fn({ v: 1, event, data });
  };
  return {
    execute(op, p, signal) {
      switch (op) {
        case 'agents.tail': {
          // The first page at once; the long poll waits until it is ended.
          if (typeof p.wait === 'number' && p.wait > 0) {
            return new Promise((_, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted'))));
          }
          const events = transcriptEvents();
          return Promise.resolve({
            tails: [{ kind: 'claude', session: SESSION, file: 'f1', first: 0, next: events.length, events }],
          });
        }
        case 'agents.candidates':
          return new Promise((r) =>
            setTimeout(
              () =>
                r({
                  kind: 'claude',
                  candidates: [
                    { id: SESSION, reason: 'open', cwd: '~/webherdr', modified: now - 40_000, title: 'Fix the flaky reconnect test' },
                    {
                      id: SESSION_B,
                      reason: 'start',
                      cwd: '~/webherdr',
                      modified: now - 6 * 60_000,
                      title: 'Tighten the deployment guide',
                    },
                    { id: '0193a4f1-1b2c-7a3d-8e4f-5a6b7c8d9e0f', reason: 'recent', cwd: '~/webherdr', modified: now - 3 * 3600_000 },
                  ],
                }),
              120,
            ),
          );
        case 'agents.choose':
          return Promise.resolve({ ok: true });
        case 'chat.subscribe': {
          const events = chatEvents();
          const attached = { first: 1, replayFrom: 1, replayTo: events.length };
          setTimeout(() => {
            emit('chat.attached', {
              machineId: p.machineId,
              chatId: p.chatId,
              ref: p.ref,
              chat: { id: p.chatId, title: 'Review training stability', kind: 'kimi', state: 'waiting', seq: events.length },
              ...attached,
            });
            for (const ev of events) emit('chat.event', { machineId: p.machineId, chatId: p.chatId, ref: p.ref, ev });
          }, 0);
          return new Promise((r) => setTimeout(() => r({ chat: { id: p.chatId }, ...attached }), 10));
        }
        case 'terminal.subscribe': {
          const s = ++streams;
          const rec = terminals[p.machineId as 'local']?.[p.terminal as 't1'] ?? { cols: 100, rows: 30 };
          const text =
            scene === 'terminalTui' || scene === 'previewBlocked'
              ? tuiBytes(rec.cols, rec.rows)
              : previewScene && p.terminal === 't1'
                ? agentPromptBytes(rec.cols, rec.rows)
                : shellBytes(rec.cols);
          emit('terminal.attached', { machineId: p.machineId, terminal: p.terminal, s, cols: rec.cols, rows: rec.rows });
          setTimeout(
            () => emit('terminal.output', { machineId: p.machineId, terminal: p.terminal, s, data: new TextEncoder().encode(text) }),
            30,
          );
          return Promise.resolve({ stream: s, cols: rec.cols, rows: rec.rows });
        }
        case 'terminal.input': {
          // Typed text comes back, as a shell echoes it.
          const data = typeof p.data === 'string' ? p.data : '';
          const echo = data === '\r' ? '\r\n' : data === '\x7f' ? '\b \b' : data;
          if (echo)
            setTimeout(
              () =>
                emit('terminal.output', { machineId: p.machineId, terminal: p.terminal, s: streams, data: new TextEncoder().encode(echo) }),
              10,
            );
          return Promise.resolve({ sent: data.length });
        }
        case 'terminal.resize': {
          const m = p.machineId as 'local';
          const t = p.terminal as 't1';
          const rec = terminals[m]?.[t];
          if (rec) {
            terminals[m][t] = { ...rec, cols: Number(p.cols), rows: Number(p.rows) };
            useMobileStore.setState((st) => ({
              terminalRecords: { ...st.terminalRecords, [m]: { ...st.terminalRecords[m], [t]: terminals[m][t] } },
            }));
          }
          return Promise.resolve({});
        }
        case 'terminal.ack':
        case 'terminal.answer':
        case 'terminal.focus':
        case 'terminal.watch':
        case 'terminal.unwatch':
        case 'terminal.unsubscribe':
          return Promise.resolve({});
        case 'chat.list':
          return Promise.resolve({ chats: Object.values(chatStates[p.machineId as 'local' | 'gpu'] ?? {}) });
        default:
          return new Promise(() => {});
      }
    },
    onEvent(fn) {
      eventFns.add(fn);
    },
    onClose() {},
    close() {},
  };
}

async function main(): Promise<void> {
  if (theme === 'dark' || theme === 'light') setAppearance({ theme }, null);
  await applyLanguage(params.get('lang') === 'zh' ? 'zh-CN' : 'en');
  const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
  const paired = scene !== 'unpaired';
  if (paired) {
    for (const [i, [hubId, hubName]] of [
      ['hub_lab', 'Lab Hub'],
      ['hub_home', 'Home Hub'],
    ].entries()) {
      await store.savePairing({
        accountId: LOCAL_ACCOUNT_ID,
        hubId: hubId!,
        hubName: hubName!,
        hubPubkey: 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8',
        deviceId: 'dev1',
        deviceName: 'Phone',
        directEndpoints: [{ kind: 'wss', url: `wss://${hubId}.example/hublink`, priority: 0 }],
        pushRoutingId: null,
        pushPubkey: null,
        pairedAt: 100 - i,
        revoked: false,
      });
    }
  }
  useMobileStore.setState({
    activeHubId: paired ? 'hub_lab' : null,
    connectionStatus: paired ? 'connected' : 'disconnected',
    transportKind: 'wss',
    machines,
    layouts,
    terminalRecords: terminals,
    chatStates,
    pendingApprovals: {
      [`local:${CHAT_REVIEW}`]: {
        approvalId: 'p1',
        title: 'Edit train.py',
        detail: 'train.py',
        options: [
          { optionId: 'once', kind: 'allow_once' },
          { optionId: 'no', kind: 'reject_once' },
        ],
      },
    },
  });
  const link = fixtureLink();
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App cloud={null} store={store} autoConnect={false} onOpsClientReady={(c) => c.attachLink(link)} />
    </StrictMode>,
  );
  const places: Record<string, NavEntry[]> = {
    menu: [{ page: 'menu', menu: 'root' }],
    switcher: [{ page: 'hubSwitcher' }],
    appearance: [
      { page: 'menu', menu: 'root' },
      { page: 'menu', menu: 'appearance' },
    ],
    notOpen: [
      { page: 'menu', menu: 'root' },
      { page: 'menu', menu: 'notOpen' },
    ],
    hub: [
      { page: 'menu', menu: 'hubs' },
      { page: 'menu', menu: 'hub', hubId: 'hub_lab' },
    ],
    pair: [{ page: 'menu', menu: 'pair' }],
    chat: [{ page: 'chat', machineId: 'local', chatId: CHAT_REVIEW }],
    terminal: [{ page: 'terminal', machineId: 'local', terminal: 't1' }],
    terminalTui: [{ page: 'terminal', machineId: 'local', terminal: 't1' }],
    terminalFit: [{ page: 'terminal', machineId: 'local', terminal: 't1' }],
    sessionMenu: [{ page: 'terminal', machineId: 'local', terminal: 't1' }, { page: 'sessionMenu' }],
    preview: [{ page: 'terminal', machineId: 'local', terminal: 't1' }],
    previewTerminal: [{ page: 'terminal', machineId: 'local', terminal: 't1' }],
    previewBlocked: [{ page: 'terminal', machineId: 'local', terminal: 't1' }],
    previewPicker: [{ page: 'terminal', machineId: 'local', terminal: 't1' }],
    previewSplit: [{ page: 'terminal', machineId: 'local', terminal: 't1' }],
  };
  // The forms the user picked for the agent's terminal (kept on the phone).
  const preview = useTerminalPreviewState.getState();
  preview.resetAll();
  if (scene === 'previewTerminal') preview.setMode('local', 't1', CurtainMode.Cli);
  if (scene === 'previewSplit') preview.setMode('local', 't1', CurtainMode.Split);
  setTimeout(() => {
    for (const e of places[scene] ?? []) navigate(e);
    if (scene === 'terminalFit') setTimeout(() => setFitted(sessionKey('local', 't1'), true), 1200);
    // The key bar as asked: a page swiped to, modifiers held.
    setTimeout(() => {
      const page = Number(params.get('page') ?? 0);
      const pages = document.querySelector('.m-keybar-pages');
      const target = pages?.children[page] as HTMLElement | undefined;
      if (pages && target) pages.scrollLeft = target.offsetLeft;
      for (const m of (params.get('mods') ?? '').split(',').filter(Boolean)) {
        const id = m.replace(/2$/, '');
        const key = document.querySelector<HTMLButtonElement>(`.m-key[data-key="${id}"]`);
        key?.click();
        if (m.endsWith('2')) key?.click();
      }
    }, 600);
  }, 50);
}

void main();
