// The home list (ui/HomePage.tsx): what needs the user first, answered from
// there without the chat being attached, an answer of unknown outcome never
// sent again by itself; then the chats, agents and terminals open in panes
// only, the others under the menu's Chats not open; the connection told only
// while it is in trouble; what a row says (when it last changed, never
// after the phone's now; a permission's tool call named once; a terminal
// agent waiting in its terminal); agents' dots as the desktop app draws them;
// sessions muted in their layout (a tab's or a workspace's mute, read as the
// Hub reads it) marked, never among what needs the user, never alerted.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { layoutPlacements, placementOf } from '../../../backend/shared/push/layout.ts';
import { App } from '../App.tsx';
import { navigate } from '../app/navigation.ts';
import { dispatchAgentTransitionNotification } from '../app/opsEvents.ts';
import { t as webT } from '../../../web/src/i18n/index.ts';
import { ago } from '../../../web/src/ui/time.ts';
import { t } from '../i18n/index.ts';
import { buildWorkspaces, parseHubLayout, sessionMuted, type ParsedLayoutWorkspace } from '../model/workspaces.ts';
import type { MobileOpsClient } from '../ops/index.ts';
import { useMobileStore } from '../state/mobileStore.ts';
import { LOCAL_ACCOUNT_ID, MemoryIndexedDbDriver, MobileNamespaceStore, type HubPairingRecord } from '../storage/index.ts';
import { createFakeLink, type FakeLink } from './fakeLink.ts';
import { button, openRow, row, startAt, until } from './screens.ts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const IN_PANE = 'c00000000000000a1';
const WAITING = 'c00000000000000b2';
const CLOSED = 'c00000000000000c3';

const layout = parseHubLayout({
  version: 2,
  workspaces: [
    {
      id: 'ws1',
      name: 'app',
      cwd: '/w/app',
      tabs: [
        { root: { view: { id: 'v1', plugin: 'chat', kind: 'chat', chat: IN_PANE, agent: 'claude' } } },
        {
          root: {
            split: 'horizontal',
            children: [{ view: { id: 'v2', plugin: 'chat', kind: 'chat', chat: WAITING, agent: 'codex' } }, { terminal: 't1' }],
          },
        },
      ],
    },
  ],
});

const state = (id: string, title: string, st: string, status: string, extra = {}) => ({
  id,
  kind: 'claude',
  title,
  cwd: '/w/app',
  state: st,
  status,
  updated: new Date(Date.now() - 60_000).toISOString(),
  seq: 9,
  ...extra,
});

const PAIRING: Omit<HubPairingRecord, 'nsKey'> = {
  accountId: LOCAL_ACCOUNT_ID,
  hubId: 'hub_home',
  hubName: 'Home Hub',
  hubPubkey: 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8',
  deviceId: 'd1',
  deviceName: 'Phone',
  directEndpoints: [{ kind: 'wss', url: 'wss://home.test/hublink', priority: 0 }],
  pushRoutingId: null,
  pushPubkey: null,
  pairedAt: 1,
  revoked: false,
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;
afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
  container?.remove();
  container = null;
});

async function mountHome(
  layouts: Record<string, readonly ParsedLayoutWorkspace[]> = { m1: layout },
): Promise<{ fake: FakeLink; ops: MobileOpsClient }> {
  const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
  const pairing = await store.savePairing(PAIRING);
  useMobileStore.getState().resetNamespaceData();
  startAt();
  useMobileStore.setState({
    locale: 'en',
    account: null,
    pairings: [pairing],
    activeHubId: 'hub_home',
    connectionStatus: 'disconnected',
    uncertainActions: [],
    statusMessage: null,
    machines: [
      { id: 'm1', label: 'Studio', kind: 'local', status: 'ready' },
      { id: 'm2', label: 'Laptop', kind: 'ssh', status: 'offline' },
    ],
    layouts,
    terminalRecords: {
      m1: {
        t1: { address: 't1', state: 'live', title: 'zsh', cwd: '/w/app' },
        t2: { address: 't2', state: 'live', title: 'codex', cwd: '/w/app', agent: 'codex', agent_status: 'working' },
      },
    },
    chatStates: {
      m1: {
        [IN_PANE]: state(IN_PANE, 'Ship the release', 'idle', 'done', { unread: true }),
        [WAITING]: state(WAITING, 'Clean the build', 'waiting', 'blocked'),
        [CLOSED]: state(CLOSED, 'An old thread', 'closed', 'idle'),
      },
    },
    pendingApprovals: {
      [`m1:${WAITING}`]: {
        approvalId: 'p7',
        title: 'Bash',
        detail: 'rm -rf build',
        options: [
          { optionId: 'o_allow', kind: 'allow_once' },
          { optionId: 'o_reject', kind: 'reject_once' },
        ],
      },
    },
  });
  let ops: MobileOpsClient | null = null;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<App cloud={null} store={store} autoConnect={false} onOpsClientReady={(c) => (ops = c)} />);
  });
  const fake = createFakeLink();
  act(() => {
    ops!.attachLink(fake.link);
    useMobileStore.getState().setConnection({ status: 'connected' });
  });
  return { fake, ops: ops! };
}

describe('the workspaces of the home list', () => {
  it('tell what is in a pane from what is not', () => {
    const [ws, other] = buildWorkspaces({
      machines: [{ id: 'm1', label: 'Studio', kind: 'local', status: 'ready' }],
      layouts: { m1: layout },
      terminals: {
        m1: {
          t1: { address: 't1', state: 'live', title: 'zsh', cwd: '/w/app' },
          t9: { address: 't9', state: 'live', title: 'htop', cwd: '/tmp' },
        },
      },
      chats: { m1: { [IN_PANE]: state(IN_PANE, 'A', 'idle', 'idle'), [CLOSED]: state(CLOSED, 'B', 'closed', 'idle') } },
    });
    expect(Object.fromEntries(ws!.agents.map((a) => [a.chatId, a.inPane]))).toEqual({ [IN_PANE]: true, [WAITING]: true, [CLOSED]: false });
    expect(ws!.terminals.map((x) => [x.terminal, x.inPane])).toEqual([['t1', true]]);
    expect(other!.terminals.map((x) => [x.terminal, x.inPane])).toEqual([['t9', false]]);
  });
});

describe('the home list', () => {
  it('lists only what is open in a pane, the rest under the menu’s chats not open', async () => {
    const { fake } = await mountHome();
    expect(row(container!, `chat:m1:${IN_PANE}`)!.textContent).toContain('Ship the release');
    expect(row(container!, `chat:m1:${WAITING}`)).not.toBeNull();
    expect(row(container!, 'term:m1:t1')!.textContent).toContain('zsh');
    expect(row(container!, `chat:m1:${CLOSED}`)).toBeNull();
    expect(container!.textContent).not.toContain('An old thread');
    // An offline machine is one row, its workspaces not shown.
    expect(row(container!, 'machine:m2')!.textContent).toContain(t('home.offlineHint'));
    // Connected: no notice under the bar.
    expect(container!.querySelector('[data-connection]')).toBeNull();

    // The menu's chats not open read the machine's chats, and list those of no pane.
    act(() => navigate({ page: 'menu', menu: 'notOpen' }));
    const list = fake.sent.find((s) => s.op === 'chat.list')!;
    expect(list.params).toEqual({ machineId: 'm1' });
    await act(async () => {
      list.resolve({
        chats: [state(CLOSED, 'An old thread', 'closed', 'idle'), state('c00000000000000d4', 'Asleep one', 'sleeping', 'idle')],
      });
    });
    const layer = container!.querySelector('.m-layer')!;
    expect(row(layer, `chat:m1:${CLOSED}`)!.textContent).toContain(t('chatState.closed'));
    expect(row(layer, 'chat:m1:c00000000000000d4')!.textContent).toContain(t('chatState.sleeping'));
    expect(row(layer, `chat:m1:${IN_PANE}`)).toBeNull();
    // Opening one shows its page.
    await openRow(layer, `chat:m1:${CLOSED}`);
    expect(useMobileStore.getState().nav.at(-1)).toEqual({ page: 'chat', machineId: 'm1', chatId: CLOSED });
  });

  it('answers a permission from the first group, attaching nothing of the chat', async () => {
    const { fake } = await mountHome();
    const item = row(container!, `attention:chat:m1:${WAITING}`)!;
    expect(item.textContent).toContain('Bash · rm -rf build');
    await act(async () => button(item, t('chat.deny'))!.click());
    const deny = fake.sent.find((s) => s.op === 'chat.deny')!;
    expect(deny.params).toEqual({ machineId: 'm1', chatId: WAITING, approvalId: 'p7', optionId: 'o_reject' });
    await act(async () => deny.resolve({}));
    expect(useMobileStore.getState().pendingApprovals[`m1:${WAITING}`]).toBeUndefined();
    expect(fake.sent.some((s) => s.op === 'chat.subscribe')).toBe(false);
  });

  it('keeps an answer of unknown outcome among what needs the user, and never sends it again by itself', async () => {
    const { fake, ops } = await mountHome();
    await act(async () => button(row(container!, `attention:chat:m1:${WAITING}`)!, t('chat.approve'))!.click());
    expect(fake.sent.filter((s) => s.op === 'chat.approve').map((s) => s.params.optionId)).toEqual(['o_allow']);
    // The session ends before the Hub answered.
    await act(async () => {
      fake.disconnect('wifi_drop');
      useMobileStore.getState().setConnection({ status: 'reconnecting' });
      await Promise.resolve();
    });
    await until(() => row(container!, 'uncertain') !== null);
    expect(row(container!, 'uncertain')!.textContent).toContain(t('uncertain.row', { count: 1 }));
    // The connection's trouble is told under the bar, with a retry.
    expect(container!.querySelector('[data-connection="reconnecting"]')).not.toBeNull();
    expect(button(container!, t('connection.retryNow'))).toBeDefined();

    // Connected again: nothing is sent again.
    const again = createFakeLink();
    act(() => {
      ops.attachLink(again.link);
      useMobileStore.getState().setConnection({ status: 'connected' });
    });
    await until(() => container!.querySelector('[data-connection]') === null);
    expect(again.sent.some((s) => s.op === 'chat.approve')).toBe(false);
    // The row opens the actions of unknown outcome, each sent again only by hand.
    await openRow(container!, 'uncertain');
    expect(container!.querySelector('.m-layer')!.textContent).toContain(`${t('chat.approve')} · Bash`);
  });
});

describe('what the rows say', () => {
  it('is when a session last changed, never after the phone’s now', async () => {
    await mountHome();
    const now = Date.now();
    act(() =>
      useMobileStore.setState({
        chatStates: {
          m1: {
            [IN_PANE]: state(IN_PANE, 'Ship the release', 'idle', 'done', { updated: new Date(now - 3 * 60_000).toISOString() }),
            // Stamped by a machine whose clock is ten days ahead of the phone's.
            [WAITING]: state(WAITING, 'Clean the build', 'waiting', 'blocked', { updated: new Date(now + 10 * 86_400_000).toISOString() }),
          },
        },
      }),
    );
    const time = (id: string) => row(container!, id)!.querySelector('.m-time')!.textContent;
    expect(time(`chat:m1:${IN_PANE}`)).toBe(ago(now - 3 * 60_000, now));
    expect(time(`chat:m1:${WAITING}`)).toBe(webT('ui.justNow'));
    expect(time(`attention:chat:m1:${WAITING}`)).toBe(webT('ui.justNow'));
  });

  it('is, for an agent in a terminal, when the Hub saw its status begin, else its terminal’s start', async () => {
    const { fake } = await mountHome({
      m1: parseHubLayout({ version: 2, workspaces: [{ id: 'ws1', name: 'app', cwd: '/w/app', tabs: [{ root: { terminal: 't2' } }] }] }),
    });
    const now = Date.now();
    const started = now - 3 * 86_400_000;
    const rec = { address: 't2', state: 'live', title: 'codex', cwd: '/w/app', agent: 'codex', created_ms: started };
    const time = (id: string) => row(container!, id)!.querySelector('.m-time')!.textContent;
    // Started three days ago, waiting for two minutes: the row and what
    // needs the user say two minutes.
    act(() =>
      useMobileStore.setState({ terminalRecords: { m1: { t2: { ...rec, agent_status: 'blocked', agent_status_ms: now - 2 * 60_000 } } } }),
    );
    expect(time('term:m1:t2')).toBe(ago(now - 2 * 60_000, now));
    expect(time('attention:term:m1:t2')).toBe(ago(now - 2 * 60_000, now));
    // /ws tells each change with its time.
    act(() =>
      fake.emit({
        v: 1,
        event: 'agent.update',
        data: { machineId: 'm1', terminal: 't2', agent: 'codex', agent_status: 'done', agent_status_ms: now - 5 * 60_000, title: 'codex' },
      }),
    );
    expect(useMobileStore.getState().terminalRecords.m1!.t2!.agent_status_ms).toBe(now - 5 * 60_000);
    expect(time('term:m1:t2')).toBe(ago(now - 5 * 60_000, now));
    // A Hub of an earlier release tells no time: the terminal's start, as before.
    act(() =>
      fake.emit({
        v: 1,
        event: 'agent.update',
        data: { machineId: 'm1', terminal: 't2', agent: 'codex', agent_status: 'blocked', title: 'codex' },
      }),
    );
    expect('agent_status_ms' in useMobileStore.getState().terminalRecords.m1!.t2!).toBe(false);
    expect(time('term:m1:t2')).toBe(ago(started, now));
    act(() => useMobileStore.setState({ terminalRecords: { m1: { t2: { ...rec, agent_status: 'blocked' } } } }));
    expect(time('attention:term:m1:t2')).toBe(ago(started, now));
  });

  it('names a permission’s tool call once, and a terminal agent waiting in its terminal', async () => {
    await mountHome({
      m1: parseHubLayout({
        version: 2,
        workspaces: [
          {
            id: 'ws1',
            name: 'app',
            cwd: '/w/app',
            tabs: [{ root: { view: { id: 'v2', plugin: 'chat', kind: 'chat', chat: WAITING } } }, { root: { terminal: 't2' } }],
          },
        ],
      }),
    });
    act(() =>
      useMobileStore.setState({
        terminalRecords: {
          m1: { t2: { address: 't2', state: 'live', title: 'codex', cwd: '/w/app', agent: 'codex', agent_status: 'blocked' } },
        },
        pendingApprovals: {
          [`m1:${WAITING}`]: {
            approvalId: 'p8',
            title: 'Write train.py',
            detail: 'train.py',
            options: [{ optionId: 'o_allow', kind: 'allow_once' }],
          },
        },
      }),
    );
    const meta = (id: string) => row(container!, id)!.querySelector('.ui-row-meta')!.textContent;
    // The title says the file already.
    expect(meta(`attention:chat:m1:${WAITING}`)).toBe('Write train.py');
    // Two machines: where it is follows.
    expect(meta('attention:term:m1:t2')).toBe(`Codex · ${t('home.waitsInTerminal')} · Studio · app`);
    // Its row among its workspace's says where it is; its dot, that it waits.
    expect(meta('term:m1:t2')).toBe(`Codex · ${t('row.inTerminal')}`);
    expect(row(container!, 'term:m1:t2')!.querySelector('.dot')!.className).toBe('dot dot-blocked');
  });
});

describe('the agents’ dots', () => {
  it('are the desktop app’s: the accent for one waiting, working’s and done’s colors', async () => {
    await mountHome({
      m1: parseHubLayout({
        version: 2,
        workspaces: [
          {
            id: 'ws1',
            name: 'app',
            cwd: '/w/app',
            tabs: [
              { root: { view: { id: 'v1', plugin: 'chat', kind: 'chat', chat: IN_PANE } } },
              { root: { view: { id: 'v2', plugin: 'chat', kind: 'chat', chat: WAITING } } },
              { root: { terminal: 't2' } },
            ],
          },
        ],
      }),
    });
    const dot = (id: string) => row(container!, id)!.querySelector('.dot')!;
    // web/src/components/StatusDot.tsx's classes (styles/status-dots.css):
    // dot-blocked is the accent, dot-working and dot-done the states' colors.
    expect(dot(`chat:m1:${WAITING}`).className).toBe('dot dot-blocked');
    expect(dot(`attention:chat:m1:${WAITING}`).className).toBe('dot dot-blocked');
    expect(dot('term:m1:t2').className).toBe('dot dot-working');
    expect(dot(`chat:m1:${IN_PANE}`).className).toBe('dot dot-done');
    // Named for a screen reader, in the phone's words.
    expect(dot(`chat:m1:${IN_PANE}`).getAttribute('role')).toBe('img');
    expect(dot(`chat:m1:${IN_PANE}`).getAttribute('aria-label')).toBe(t('agentStatus.done'));
    // No kit tone stands for an agent's state any more.
    expect(row(container!, `chat:m1:${WAITING}`)!.querySelector('.ui-dot')).toBeNull();
  });
});

describe('muted sessions', () => {
  // A chat and an agent in a muted tab, a chat in a muted workspace, and a
  // terminal in a muted tab that also has a pane in an unmuted one.
  const doc = {
    version: 2,
    workspaces: [
      {
        id: 'ws1',
        name: 'app',
        cwd: '/w/app',
        tabs: [
          {
            muted: true,
            root: {
              split: 'vertical',
              children: [{ view: { id: 'v2', plugin: 'chat', kind: 'chat', chat: WAITING } }, { terminal: 't2' }],
            },
          },
          { muted: true, root: { terminal: 't1' } },
          {
            root: {
              split: 'horizontal',
              children: [{ terminal: 't1' }, { view: { id: 'v1', plugin: 'chat', kind: 'chat', chat: IN_PANE } }],
            },
          },
        ],
      },
      {
        id: 'ws2',
        name: 'quiet',
        cwd: '/w/quiet',
        muted: true,
        tabs: [{ root: { view: { id: 'v3', plugin: 'chat', kind: 'chat', chat: CLOSED } } }],
      },
    ],
  };
  const muted = parseHubLayout(doc);

  it('are read as the Hub reads them for notifications', () => {
    const hub = layoutPlacements(doc)!;
    for (const terminal of ['t1', 't2']) {
      expect(sessionMuted(muted, { terminal }), terminal).toBe(placementOf(hub, { terminal }) === 'muted');
    }
    for (const chatId of [WAITING, IN_PANE, CLOSED]) {
      expect(sessionMuted(muted, { chatId }), chatId).toBe(placementOf(hub, { chatId }) === 'muted');
    }
    expect(sessionMuted(muted, { chatId: WAITING })).toBe(true);
    expect(sessionMuted(muted, { terminal: 't2' })).toBe(true);
    expect(sessionMuted(muted, { chatId: CLOSED })).toBe(true);
    // One of its panes is in an unmuted tab: it is not muted.
    expect(sessionMuted(muted, { terminal: 't1' })).toBe(false);
    expect(sessionMuted(muted, { chatId: IN_PANE })).toBe(false);
    // A version 1 layout's tabs are muted alike.
    expect(sessionMuted(parseHubLayout({ tabs: [{ muted: true, root: { terminal: 't9' } }] }), { terminal: 't9' })).toBe(true);
  });

  it('are marked, ask for nothing among what needs the user, and come after the others', async () => {
    await mountHome({ m1: muted });
    const waiting = row(container!, `chat:m1:${WAITING}`)!;
    expect(waiting.dataset.muted).toBe('true');
    expect(waiting.querySelector('.m-muted')!.getAttribute('aria-label')).toBe(t('row.muted'));
    // Its state is still its dot, as a muted pane's header shows it.
    expect(waiting.querySelector('.dot')!.className).toBe('dot dot-blocked');
    expect(row(container!, 'term:m1:t2')!.dataset.muted).toBe('true');
    expect(row(container!, 'term:m1:t1')!.dataset.muted).toBeUndefined();
    expect(row(container!, `chat:m1:${IN_PANE}`)!.dataset.muted).toBeUndefined();
    // Nothing muted needs the user: the permission it waits on is not listed.
    expect(row(container!, `attention:chat:m1:${WAITING}`)).toBeNull();
    // A waiting muted chat does not lead its workspace: the unmuted finished one does.
    const rows = Array.from(container!.querySelectorAll('[data-row^="chat:m1:"], [data-row^="term:m1:"]')).map((r) =>
      r.getAttribute('data-row'),
    );
    expect(rows.indexOf(`chat:m1:${IN_PANE}`)).toBeLessThan(rows.indexOf(`chat:m1:${WAITING}`));
    // A muted workspace's heading has the bell.
    const quiet = Array.from(container!.querySelectorAll('.m-group')).find((g) => g.textContent?.includes('quiet'))!;
    expect(quiet.querySelector('.ui-section-head .m-muted')).not.toBeNull();
  });

  it('are not alerted while the app is open', () => {
    useMobileStore.getState().resetNamespaceData();
    startAt();
    useMobileStore.setState({ layouts: { m1: muted }, liveBanner: null, activeHubId: null });
    const timer = { current: null as ReturnType<typeof setTimeout> | null };
    const tell = (input: { chatId?: string; terminal?: string }) =>
      dispatchAgentTransitionNotification(
        { kind: 'blocked', source: input.chatId ? 'chat' : 'terminal', machineId: 'm1', agent: 'codex', title: 'x', ...input },
        timer,
      );
    tell({ chatId: WAITING });
    tell({ terminal: 't2' });
    expect(useMobileStore.getState().liveBanner).toBeNull();
    tell({ terminal: 't1' });
    expect(useMobileStore.getState().liveBanner?.terminal).toBe('t1');
    if (timer.current) clearTimeout(timer.current);
  });
});
