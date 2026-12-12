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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { layoutPlacements, placementOf } from '../../../backend/shared/push/layout.ts';
import { App } from '../App.tsx';
import { openSideChat } from '../ui/SessionPages.tsx';
import { navigate } from '../app/navigation.ts';
import { dispatchAgentTransitionNotification } from '../app/opsEvents.ts';
import { t as webT } from '../../../web/src/i18n/index.ts';
import { ago } from '../../../web/src/ui/time.ts';
import { t } from '../i18n/index.ts';
import { buildWorkspaces, parseHubLayout, sessionMuted, type ParsedLayoutWorkspace } from '../model/workspaces.ts';
import type { MobileOpsClient } from '../ops/index.ts';
import { useMobileStore } from '../state/mobileStore.ts';
import { LOCAL_ACCOUNT_ID, MemoryIndexedDbDriver, MobileNamespaceStore, type HubPairingRecord } from '../storage/index.ts';
import { HOLD_MS } from '../../../web/src/ui/HoldButton.tsx';
import { createFakeLink, type FakeLink } from './fakeLink.ts';
import { button, hold, holdRow, openRow, row, startAt, until, useFakeClock } from './screens.ts';
import { HINTS_KEY, resetHints } from '../ui/GestureHint.tsx';
import { tooltipText } from '../../../web/src/__tests__/tooltipText.ts';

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
  beforeEach(() => useFakeClock());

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
    await until(() => container!.querySelector('.ui-loading') === null);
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

  it('approves only when held, and sends one answer while the Hub has not answered', async () => {
    const { fake } = await mountHome();
    const item = () => row(container!, `attention:chat:m1:${WAITING}`)!;
    const approve = () => button(item(), t('chat.approve')) ?? (item().querySelector('[data-action="approve"]') as HTMLButtonElement);
    // A tap says to hold, and sends nothing.
    await act(async () => {
      approve().dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
      approve().dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
      approve().click();
    });
    expect(item().textContent).toContain(t('home.holdApprove'));
    expect(fake.sent.some((s) => s.op === 'chat.approve')).toBe(false);
    // Let go too early: nothing either.
    await hold(approve(), HOLD_MS / 3);
    expect(fake.sent.some((s) => s.op === 'chat.approve')).toBe(false);
    // Held: sent once; busy until the Hub answers, Deny too.
    await hold(approve());
    expect(fake.sent.filter((s) => s.op === 'chat.approve')).toHaveLength(1);
    expect(approve().disabled).toBe(true);
    expect((item().querySelector('[data-action="deny"]') as HTMLButtonElement).disabled).toBe(true);
    await hold(approve());
    await act(async () => (item().querySelector('[data-action="deny"]') as HTMLButtonElement).click());
    expect(fake.sent.filter((s) => s.op === 'chat.approve' || s.op === 'chat.deny')).toHaveLength(1);
    await act(async () => fake.sent.find((s) => s.op === 'chat.approve')!.resolve({}));
    expect(useMobileStore.getState().pendingApprovals[`m1:${WAITING}`]).toBeUndefined();
  });

  it('a click that cannot be held (a screen reader’s) asks first', async () => {
    const { fake } = await mountHome();
    const item = row(container!, `attention:chat:m1:${WAITING}`)!;
    await act(async () => (item.querySelector('[data-action="approve"]') as HTMLButtonElement).click());
    const dialog = document.querySelector('.modal.dialog') as HTMLElement;
    expect(dialog.getAttribute('aria-label')).toBe(t('home.approveTitle', { what: 'Bash · rm -rf build' }));
    expect(document.activeElement?.textContent).toBe(t('dialog.cancel'));
    expect(fake.sent.some((s) => s.op === 'chat.approve')).toBe(false);
    await act(async () => (dialog.querySelector('button.primary') as HTMLButtonElement).click());
    expect(fake.sent.filter((s) => s.op === 'chat.approve').map((s) => s.params.optionId)).toEqual(['o_allow']);
  });

  it('a row held, or its "⋯", shows its actions: a permission’s every option, stopping a turn, copying', async () => {
    const { fake } = await mountHome();
    act(() =>
      useMobileStore.setState((s) => ({
        pendingApprovals: {
          [`m1:${WAITING}`]: {
            ...s.pendingApprovals[`m1:${WAITING}`]!,
            options: [
              { optionId: 'o_allow', kind: 'allow_once' },
              { optionId: 'o_session', kind: 'allow_session' },
              { optionId: 'o_always', kind: 'allow_always', name: 'Yes, and don’t ask again' },
              { optionId: 'o_reject', kind: 'reject_once' },
            ],
          },
        },
      })),
    );
    // Held: the permission's sheet, every option.
    await holdRow(row(container!, `attention:chat:m1:${WAITING}`)!);
    expect(useMobileStore.getState().nav.at(-1)).toMatchObject({ page: 'sessionMenu', target: { machineId: 'm1', chatId: WAITING } });
    const sheet = () => container!.querySelector('.m-sheet') as HTMLElement;
    const labels = Array.from(sheet().querySelectorAll('[data-action]')).map((a) => a.getAttribute('data-action'));
    expect(labels).toEqual([
      'open',
      'option:o_allow',
      'option:o_session',
      'option:o_always',
      'option:o_reject',
      'stop',
      'close',
      'copyTitle',
      'copyFolder',
    ]);
    expect(sheet().textContent).toContain(t('permission.allow_session'));
    expect(sheet().textContent).toContain('Yes, and don’t ask again');
    // The hold opened nothing else: no chat page under the sheet.
    expect(useMobileStore.getState().nav.some((e) => e.page === 'chat')).toBe(false);
    await act(async () => (sheet().querySelector('[data-action="option:o_session"] .ui-row-main') as HTMLButtonElement).click());
    expect(fake.sent.filter((s) => s.op === 'chat.approve').map((s) => s.params.optionId)).toEqual(['o_session']);
  });

  it('hints that a row is held for its actions until one is, also after a reload', async () => {
    localStorage.removeItem(HINTS_KEY);
    resetHints();
    await mountHome();
    const hint = () => container!.querySelector('[data-hint="rowHold"]');
    expect(hint()?.textContent).toBe(t('hint.rowHold'));
    await holdRow(row(container!, `attention:chat:m1:${WAITING}`)!);
    expect(hint()).toBeNull();
    resetHints();
    expect(JSON.parse(localStorage.getItem(HINTS_KEY)!)).toEqual({ rowHold: true });
  });

  it('a chat row’s "⋯" stops its turn', async () => {
    const { fake } = await mountHome();
    act(() =>
      useMobileStore.setState((s) => ({
        chatStates: { m1: { ...s.chatStates.m1, [IN_PANE]: state(IN_PANE, 'Ship the release', 'working', 'working') } },
      })),
    );
    await act(async () => button(row(container!, `chat:m1:${IN_PANE}`)!, t('row.actions', { title: 'Ship the release' }))!.click());
    const sheet = () => container!.querySelector('.m-sheet') as HTMLElement;
    await act(async () => (sheet().querySelector('[data-action="stop"] .ui-row-main') as HTMLButtonElement).click());
    expect(fake.sent.filter((s) => s.op === 'chat.cancel').map((s) => s.params)).toEqual([{ machineId: 'm1', chatId: IN_PANE }]);
    await until(() => container!.querySelector('.m-sheet') === null);
  });

  it('leaves a press on a row’s own controls to them: holding Approve or the "⋯" opens no sheet', async () => {
    const { fake } = await mountHome();
    const sheetOpen = () => useMobileStore.getState().nav.some((e) => e.page === 'sessionMenu');
    // Approve held past a row's long press: approved, and no sheet over it.
    await hold(button(row(container!, `attention:chat:m1:${WAITING}`)!, t('chat.approve'))!);
    expect(fake.sent.filter((s) => s.op === 'chat.approve')).toHaveLength(1);
    expect(sheetOpen()).toBe(false);
    // The "⋯" held is the button's (a finger's long press shows its name).
    await holdRow(button(row(container!, `chat:m1:${IN_PANE}`)!, t('row.actions', { title: 'Ship the release' }))!);
    expect(sheetOpen()).toBe(false);
    // The row itself held: its sheet.
    await holdRow(row(container!, `chat:m1:${IN_PANE}`)!);
    expect(useMobileStore.getState().nav.at(-1)).toMatchObject({ page: 'sessionMenu', target: { chatId: IN_PANE } });
  });

  it('says why what needs the Hub cannot act while the phone is not connected', async () => {
    const { fake } = await mountHome();
    act(() => useMobileStore.getState().setConnection({ status: 'disconnected' }));
    // The bar's Refresh stays named and focusable, says why, and reads nothing.
    const refresh = button(container!, t('hubs.refresh'))!;
    expect(refresh.getAttribute('aria-disabled')).toBe('true');
    expect(refresh.disabled).toBe(false);
    expect(tooltipText(refresh)).toBe(`${t('hubs.refresh')}${t('reason.notConnected')}`);
    const sent = fake.sent.length;
    await act(async () => refresh.click());
    expect(fake.sent).toHaveLength(sent);
    // A row's sheet: what needs the Hub says why under it, and does nothing.
    await holdRow(row(container!, `chat:m1:${WAITING}`)!);
    const item = (id: string) => container!.querySelector<HTMLButtonElement>(`.m-sheet [data-action="${id}"] [role="menuitem"]`)!;
    expect(item('close').getAttribute('aria-disabled')).toBe('true');
    expect(item('close').textContent).toBe(`${t('row.stopAgent')}${t('reason.notConnected')}`);
    expect(item('copyTitle').getAttribute('aria-disabled')).toBeNull();
    await act(async () => item('close').click());
    expect(document.querySelector('[data-dialog="stop-agent"]')).toBeNull();
    expect(container!.querySelector('.m-sheet')).not.toBeNull();
    // No button of the list or its sheet says its name in a native title.
    expect(container!.querySelectorAll('button[title]')).toHaveLength(0);
  });

  it('opens a side chat (/btw) as a chat page of its own, with a pill back to the chat it is of', async () => {
    const SIDE = 'c00000000000000d4';
    const { fake, ops } = await mountHome();
    act(() => navigate({ page: 'chat', machineId: 'm1', chatId: IN_PANE }));
    const sides = () => fake.sent.filter((s) => s.op === 'chat.side');
    let opening: Promise<void>;
    act(() => void (opening = openSideChat(ops, 'm1', IN_PANE, ' why is\n X? ')));
    await until(() => sides().length === 1);
    // The hub says where the fork ends; the question titles it.
    expect(sides()[0]!.params).toEqual({ machineId: 'm1', chatId: IN_PANE, title: 'why is X?' });
    expect(fake.sent.some((s) => s.op === 'chat.send')).toBe(false);
    await act(async () => sides()[0]!.resolve({ chat: state(SIDE, 'why is X?', 'idle', 'idle') }));
    await until(() => fake.sent.some((s) => s.op === 'chat.send'));
    const send = fake.sent.find((s) => s.op === 'chat.send')!;
    expect(send.params).toMatchObject({ machineId: 'm1', chatId: SIDE, text: 'why is\n X?' });
    await act(async () => send.resolve({}));
    await act(async () => opening);
    // Its own page over the chat's, so Back returns there; marked as its side chat.
    expect(useMobileStore.getState().nav.slice(-2)).toEqual([
      { page: 'chat', machineId: 'm1', chatId: IN_PANE },
      { page: 'chat', machineId: 'm1', chatId: SIDE },
    ]);
    expect(useMobileStore.getState().chatStates.m1![SIDE]!.sideOf).toBe(IN_PANE);
    const find = () => container!.querySelector<HTMLButtonElement>('button.m-side-pill');
    await until(() => find() !== null);
    const pill = find();
    expect(pill!.textContent).toBe(t('chat.side'));
    expect(pill!.getAttribute('aria-label')).toBe(t('chat.sideOf', { title: 'Ship the release' }));
    await act(async () => pill!.click());
    expect(useMobileStore.getState().nav.at(-1)).toEqual({ page: 'chat', machineId: 'm1', chatId: IN_PANE });
    expect(container!.querySelector('.m-side-pill')).toBeNull();

    // Refused (the agent forks no session): the hub's code, and no page.
    const depth = useMobileStore.getState().nav.length;
    const refused = openSideChat(ops, 'm1', IN_PANE, '').catch((e: unknown) => e);
    await until(() => sides().length === 2);
    expect(sides()[1]!.params).toEqual({ machineId: 'm1', chatId: IN_PANE });
    await act(async () => sides()[1]!.refuse('unsupported'));
    expect(await refused).toMatchObject({ code: 'unsupported' });
    expect(useMobileStore.getState().nav).toHaveLength(depth);
  });

  it('a row sheet’s Open leaves the sheet and shows the page over the home list', async () => {
    await mountHome();
    await act(async () => button(row(container!, `chat:m1:${IN_PANE}`)!, t('row.actions', { title: 'Ship the release' }))!.click());
    const sheet = () => container!.querySelector('.m-sheet') as HTMLElement;
    await act(async () => (sheet().querySelector('[data-action="open"] .ui-row-main') as HTMLButtonElement).click());
    await until(() => useMobileStore.getState().nav.at(-1)?.page === 'chat');
    expect(useMobileStore.getState().nav).toEqual([{ page: 'home' }, { page: 'chat', machineId: 'm1', chatId: IN_PANE }]);
    await until(() => container!.querySelector('.ui-loading') === null);
  });

  it('ends a chat’s agent from its sheet, asking first while it works, and archives a chat no pane shows with an Undo', async () => {
    const { fake } = await mountHome();
    // Working (it waits on a permission): asked first, the keyboard on Cancel.
    await act(async () => button(row(container!, `chat:m1:${WAITING}`)!, t('row.actions', { title: 'Clean the build' }))!.click());
    const sheet = () => container!.querySelector('.m-sheet') as HTMLElement;
    await act(async () => (sheet().querySelector('[data-action="close"] .ui-row-main') as HTMLButtonElement).click());
    const ask = document.querySelector('[data-dialog="stop-agent"]') as HTMLElement;
    expect(ask.textContent).toContain(t('row.stopAgentBody'));
    expect(document.activeElement?.textContent).toBe(t('dialog.cancel'));
    expect(fake.sent.some((s) => s.op === 'chat.close')).toBe(false);
    await act(async () => (ask.querySelector('button.danger') as HTMLButtonElement).click());
    const close = fake.sent.find((s) => s.op === 'chat.close')!;
    expect(close.params).toEqual({ machineId: 'm1', chatId: WAITING });
    await act(async () => close.resolve({}));
    await until(() => container!.querySelector('.m-sheet') === null);

    // A chat in no pane, under Chats not open: held, archived, and taken back with Undo.
    act(() => navigate({ page: 'menu', menu: 'notOpen' }));
    await act(async () =>
      fake.sent.find((s) => s.op === 'chat.list')!.resolve({ chats: [state(CLOSED, 'An old thread', 'closed', 'idle')] }),
    );
    await holdRow(row(container!.querySelector('.m-layer')!, `chat:m1:${CLOSED}`)!);
    const actions = Array.from(sheet().querySelectorAll('[data-action]')).map((a) => a.getAttribute('data-action'));
    expect(actions).toContain('archive');
    // Closed already: nothing to end.
    expect(actions).not.toContain('close');
    await act(async () => (sheet().querySelector('[data-action="archive"] .ui-row-main') as HTMLButtonElement).click());
    const archive = fake.sent.find((s) => s.op === 'chat.archive')!;
    expect(archive.params).toEqual({ machineId: 'm1', chatId: CLOSED });
    await act(async () => archive.resolve({}));
    await until(() => container!.querySelector('[data-notice="undo"]') !== null);
    const notice = container!.querySelector('[data-notice="undo"]')!;
    expect(notice.textContent).toContain(t('row.archived', { title: 'An old thread' }));
    await act(async () => button(notice, t('uncertain.undo'))!.click());
    expect(fake.sent.find((s) => s.op === 'chat.unarchive')!.params).toEqual({ machineId: 'm1', chatId: CLOSED });
    expect(container!.querySelector('[data-notice="undo"]')).toBeNull();
  });

  it('keeps an answer of unknown outcome among what needs the user, and never sends it again by itself', async () => {
    const { fake, ops } = await mountHome();
    await hold(button(row(container!, `attention:chat:m1:${WAITING}`)!, t('chat.approve'))!);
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

  it('wires header Refresh icon buttons on HomePage and NotOpenPage and clears shared clocks while hidden', async () => {
    const origVis = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    const origHidden = Object.getOwnPropertyDescriptor(document, 'hidden');
    let hidden = false;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    try {
      const { fake } = await mountHome();

      // HomePage header Refresh icon button triggers syncAllHubData(true).
      const homeRefresh = button(container!, t('hubs.refresh'))!;
      expect(homeRefresh).toBeDefined();
      await act(async () => {
        homeRefresh.click();
        await Promise.resolve();
      });
      expect(fake.sent.some((s) => s.op === 'machines.list')).toBe(true);
      await act(async () => {
        for (const s of fake.sent) {
          if (s.op === 'inbox.subscribe') s.resolve({ subscribed: true });
          else if (s.op === 'inbox.list') s.resolve({ machines: {} });
          else if (s.op === 'machines.list') s.resolve([{ id: 'm1', label: 'Studio', kind: 'local', status: 'ready' }]);
        }
      });
      await act(async () => {
        for (const s of fake.sent) if (s.op === 'terminal.layout') s.resolve({ version: 2, workspaces: [] });
      });

      // NotOpenPage header Refresh icon button triggers loadMachineChats reload.
      act(() => navigate({ page: 'menu', menu: 'notOpen' }));
      const chatLists = () => fake.sent.filter((s) => s.op === 'chat.list');
      expect(chatLists()).toHaveLength(1);
      await act(async () => chatLists()[0]!.resolve({ chats: [state(CLOSED, 'An old thread', 'closed', 'idle')] }));
      const notOpenRefresh = button(container!, t('hubs.refresh'))!;
      expect(notOpenRefresh).toBeDefined();
      await act(async () => {
        notOpenRefresh.click();
        await Promise.resolve();
      });
      expect(chatLists()).toHaveLength(2);
      await act(async () => chatLists()[1]!.resolve({ chats: [state(CLOSED, 'An old thread', 'closed', 'idle')] }));

      // Backgrounding the PWA clears the shared clock interval.
      const clearedBefore = clearIntervalSpy.mock.calls.length;
      hidden = true;
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(clearIntervalSpy.mock.calls.length).toBeGreaterThan(clearedBefore);
    } finally {
      if (origHidden) Object.defineProperty(document, 'hidden', origHidden);
      else delete (document as { hidden?: unknown }).hidden;
      if (origVis) Object.defineProperty(document, 'visibilityState', origVis);
      else delete (document as { visibilityState?: unknown }).visibilityState;
      clearIntervalSpy.mockRestore();
    }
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
