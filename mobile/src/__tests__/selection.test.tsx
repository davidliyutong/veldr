// Rows selected together on the phone (app/selectMode.ts, ui/Selecting.tsx,
// app/batch.ts): started from a row's sheet (Select) or, where a row has no
// sheet, by holding it; a tap checks a row and opens nothing; the bar counts
// them, selects all or none, and cancels; the actions at the foot count the
// rows each applies to and are guarded as the kit's guards say (at once,
// held, or asked first naming them); one call per row, the outcome said
// once, archiving with one Undo. A terminal ended from the phone: its row's
// sheet or its page's, asked first.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

// The terminal page's emulator in jsdom (vtStage.ts).
vi.mock('../../../web/src/vt/module.ts', async (a) => (await import('./vtStage.ts')).moduleMock(a));
vi.mock('../../../web/src/vt/atlas.ts', async (a) => (await import('./vtStage.ts')).atlasMock(a));
vi.mock('../../../web/src/vt/renderer.ts', async (a) => (await import('./vtStage.ts')).rendererMock(a));

import { App } from '../App.tsx';
import { batchTargets, endGuard, nameList, outcomeText, stopGuard } from '../app/batch.ts';
import { layerUnderSheet, readEntry } from '../app/nav.ts';
import { navigate } from '../app/navigation.ts';
import { useSelectMode } from '../app/selectMode.ts';
import { t } from '../i18n/index.ts';
import { parseHubLayout, type WorkspaceAgentItem, type WorkspaceTerminalItem } from '../model/workspaces.ts';
import type { MobileOpsClient } from '../ops/index.ts';
import { useMobileStore } from '../state/mobileStore.ts';
import { LOCAL_ACCOUNT_ID, MemoryIndexedDbDriver, MobileNamespaceStore, type HubPairingRecord } from '../storage/index.ts';
import { createFakeLink, type FakeLink } from './fakeLink.ts';
import { button, hold, row, startAt, until } from './screens.ts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DONE = 'c00000000000000a1';
const WAITING = 'c00000000000000b2';
const CLOSED = 'c00000000000000c3';
const ASLEEP = 'c00000000000000d4';

const layout = parseHubLayout({
  version: 2,
  workspaces: [
    {
      id: 'ws1',
      name: 'app',
      cwd: '/w/app',
      tabs: [
        { root: { view: { id: 'v1', plugin: 'chat', kind: 'chat', chat: DONE, agent: 'claude' } } },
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
  hubId: 'hub_sel',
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
  useSelectMode.setState({ list: null, selection: { selection: [] } });
});

async function mount(): Promise<{ fake: FakeLink; ops: MobileOpsClient }> {
  const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
  const pairing = await store.savePairing(PAIRING);
  useMobileStore.getState().resetNamespaceData();
  startAt();
  useMobileStore.setState({
    locale: 'en',
    account: null,
    pairings: [pairing],
    activeHubId: 'hub_sel',
    connectionStatus: 'disconnected',
    uncertainActions: [],
    statusMessage: null,
    undoNotice: null,
    machines: [{ id: 'm1', label: 'Studio', kind: 'local', status: 'ready' }],
    layouts: { m1: layout },
    terminalRecords: {
      m1: {
        t1: { address: 't1', state: 'live', title: 'zsh', cwd: '/w/app' },
        t2: { address: 't2', state: 'live', title: 'codex', cwd: '/w/app', agent: 'codex', agent_status: 'working' },
      },
    },
    chatStates: {
      m1: {
        [DONE]: state(DONE, 'Ship the release', 'idle', 'done', { unread: true }),
        [WAITING]: state(WAITING, 'Clean the build', 'waiting', 'blocked'),
        [CLOSED]: state(CLOSED, 'An old thread', 'closed', 'idle'),
        [ASLEEP]: state(ASLEEP, 'Draft the notes', 'idle', 'idle'),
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

/** Holds a row still until its sheet opens (or, without one, it is selected). */
async function holdRow(el: HTMLElement): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 5, clientY: 5 }));
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 520));
  });
  await act(async () => {
    el.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
    (el.querySelector('.ui-row-main') as HTMLElement | null)?.click();
  });
}

const sheet = () => container!.querySelector('.m-sheet') as HTMLElement;
const sheetAction = async (id: string) =>
  act(async () => (sheet().querySelector(`[data-action="${id}"] .ui-row-main`) as HTMLButtonElement).click());
const tap = async (el: HTMLElement) => act(async () => (el.querySelector('.ui-row-main') as HTMLButtonElement).click());
const foot = () => container!.querySelector('.m-select-foot') as HTMLElement | null;
const footAction = (id: string) => foot()!.querySelector(`[data-action="${id}"]`) as HTMLButtonElement | null;
const barTitle = () => container!.querySelector('.m-page .m-bar-heading')!.textContent;

describe('rows selected together', () => {
  it('start from a row’s sheet, a tap checking a row and opening nothing; the bar counts, selects all and cancels', async () => {
    await mount();
    await holdRow(row(container!, `chat:m1:${DONE}`)!);
    expect(Array.from(sheet().querySelectorAll('[data-action]')).map((a) => a.getAttribute('data-action'))).toContain('select');
    await sheetAction('select');
    await until(() => container!.querySelector('.m-sheet') === null);
    // The home list selecting: its row checked, the others not; a listbox of options.
    const done = row(container!, `chat:m1:${DONE}`)!;
    expect(done.getAttribute('role')).toBe('option');
    expect(done.getAttribute('aria-selected')).toBe('true');
    expect(row(container!, 'term:m1:t1')!.getAttribute('aria-selected')).toBe('false');
    expect(barTitle()).toBe(t('select.count', { count: 1 }));
    // A tap checks a row and opens nothing.
    await tap(row(container!, 'term:m1:t1')!);
    expect(row(container!, 'term:m1:t1')!.getAttribute('aria-selected')).toBe('true');
    expect(useMobileStore.getState().nav).toEqual([{ page: 'home' }]);
    expect(barTitle()).toBe(t('select.count', { count: 2 }));
    // What needs the user is not among them, and answers nothing meanwhile.
    const waiting = row(container!, `attention:chat:m1:${WAITING}`)!;
    expect(waiting.textContent).toContain('rm -rf build');
    expect(waiting.querySelector('[data-action="approve"]')).toBeNull();
    expect(waiting.querySelector('.ui-row-main')).toBeNull();
    // Select all: every row of the workspaces; again: none.
    await act(async () => (container!.querySelector('[data-select="all"]') as HTMLButtonElement).click());
    expect(barTitle()).toBe(t('select.count', { count: 3 }));
    expect(foot()!.textContent).toContain(t('select.markSeen', { count: 1 }));
    expect(foot()!.textContent).toContain(t('select.stopAgents', { count: 2 }));
    expect(foot()!.textContent).toContain(t('select.endTerminals', { count: 1 }));
    // Nothing to archive on the home list: its chats are in panes.
    expect(footAction('archive')).toBeNull();
    await act(async () => (container!.querySelector('[data-select="all"]') as HTMLButtonElement).click());
    expect(barTitle()).toBe(t('select.title'));
    expect(foot()!.textContent).toBe(t('select.hint'));
    // Cancel: the list as it was.
    await act(async () => (container!.querySelector('[data-select="cancel"]') as HTMLButtonElement).click());
    expect(foot()).toBeNull();
    expect(row(container!, `chat:m1:${DONE}`)!.getAttribute('role')).toBe('listitem');
    expect(row(container!, `attention:chat:m1:${WAITING}`)!.querySelector('[data-action="approve"]')).not.toBeNull();
  });

  it('drop a row that leaves the list, and end when the list is left', async () => {
    await mount();
    act(() => useSelectMode.setState({ list: 'home', selection: { selection: [`chat:m1:${DONE}`, 'term:m1:t1'] } }));
    await until(() => barTitle() === t('select.count', { count: 2 }));
    // The terminal ends elsewhere: it leaves the list and the selection.
    act(() =>
      useMobileStore.setState((s) => ({ terminalRecords: { m1: { ...s.terminalRecords.m1, t1: { address: 't1', state: 'finished' } } } })),
    );
    await until(() => barTitle() === t('select.count', { count: 1 }));
    expect(useSelectMode.getState().selection.selection).toEqual([`chat:m1:${DONE}`]);
    // A page opened over the home list ends it.
    act(() => navigate({ page: 'chat', machineId: 'm1', chatId: DONE }));
    await until(() => useSelectMode.getState().list === null);
  });

  it('exits selection mode on browser Back without leaving the Home or Uncertain page', async () => {
    await mount();
    await holdRow(row(container!, `chat:m1:${DONE}`)!);
    await sheetAction('select');
    await until(() => container!.querySelector('.m-sheet') === null && useSelectMode.getState().list === 'home');
    expect(foot()).not.toBeNull();

    // Browser Back exits selection and stays on HomePage.
    act(() => window.history.back());
    await until(() => useSelectMode.getState().list === null);
    expect(useMobileStore.getState().nav).toEqual([{ page: 'home' }]);
    expect(foot()).toBeNull();
    expect(container!.querySelector('.m-home')).not.toBeNull();

    // Same on UncertainPage: Back exits selection and keeps UncertainPage open.
    act(() => {
      useMobileStore.setState({
        uncertainActions: [
          {
            id: 'u1',
            kind: 'chat',
            targetId: DONE,
            summary: 'hello',
            payload: { machineId: 'm1', chatId: DONE, text: 'hello' },
            sentAt: Date.now() - 1000,
            disconnectedAt: Date.now(),
          },
        ],
      });
      navigate({ page: 'uncertain' });
    });
    await until(() => row(container!, 'uncertain:u1') !== null);
    await holdRow(row(container!, 'uncertain:u1')!);
    await until(() => useSelectMode.getState().list === 'uncertain');
    act(() => window.history.back());
    await until(() => useSelectMode.getState().list === null);
    expect(useMobileStore.getState().nav.at(-1)).toEqual({ page: 'uncertain' });
  });

  it('mark seen at once, stop agents asked first while one works naming them, and end terminals only when held', async () => {
    const { fake } = await mount();
    act(() => useSelectMode.setState({ list: 'home', selection: { selection: [`chat:m1:${DONE}`, `chat:m1:${WAITING}`, 'term:m1:t1'] } }));
    await until(() => foot() !== null && footAction('stop') !== null);

    // Stop agents: one works, so a dialog names them, the keyboard on Cancel.
    await act(async () => footAction('stop')!.click());
    const ask = document.querySelector('[data-dialog="stop"]') as HTMLElement;
    expect(ask.textContent).toContain(t('select.stopAgentsTitle', { count: 2 }));
    // In the rows' order: the one waiting first.
    expect(ask.textContent).toContain('“Clean the build”, “Ship the release”');
    expect(document.activeElement?.textContent).toBe(t('dialog.cancel'));
    expect(fake.sent.some((s) => s.op === 'chat.close')).toBe(false);
    await act(async () => (ask.querySelector('button.danger') as HTMLButtonElement).click());
    const closes = fake.sent.filter((s) => s.op === 'chat.close');
    expect(closes.map((s) => s.params.chatId)).toEqual([WAITING, DONE]);
    // The selection ended with it; what came of it is said once.
    expect(useSelectMode.getState().list).toBeNull();
    await act(async () => {
      closes[0]!.resolve({});
      closes[1]!.refuse('forbidden');
    });
    await until(() => container!.querySelector('[data-notice="done"]') !== null);
    expect(container!.querySelector('[data-notice="done"]')!.textContent).toBe(
      `${t('row.stopped', { title: 'Clean the build' })} · ${t('select.failed', { count: 1, reason: t('error.forbidden') })}`,
    );

    // Mark seen: at once.
    act(() => useSelectMode.setState({ list: 'home', selection: { selection: [`chat:m1:${DONE}`] } }));
    await until(() => footAction('seen') !== null);
    await act(async () => footAction('seen')!.click());
    expect(fake.sent.filter((s) => s.op === 'inbox.markSeen').map((s) => s.params)).toEqual([{ machineId: 'm1', chatId: DONE, seq: 9 }]);
    expect(useSelectMode.getState().list).toBeNull();

    // End terminals: a tap says to hold and ends nothing; held, it ends them.
    act(() => useSelectMode.setState({ list: 'home', selection: { selection: ['term:m1:t1'] } }));
    await until(() => footAction('end') !== null);
    await act(async () => {
      footAction('end')!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
      footAction('end')!.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
      footAction('end')!.click();
    });
    expect(fake.sent.some((s) => s.op === 'terminal.kill')).toBe(false);
    expect(footAction('end')!.textContent).toContain(t('select.holdEndTerminals', { count: 1 }));
    await hold(footAction('end')!);
    const kill = fake.sent.find((s) => s.op === 'terminal.kill')!;
    expect(kill.params).toEqual({ machineId: 'm1', terminal: 't1' });
    await act(async () => kill.resolve({}));
    await until(() => container!.querySelector('[data-notice="done"]')?.textContent === t('row.ended', { title: 'zsh' }));
  });

  it('in Chats not open: archived together with one Undo, the page kept under the sheet', async () => {
    const { fake } = await mount();
    act(() => navigate({ page: 'menu', menu: 'notOpen' }));
    await act(async () =>
      fake.sent
        .find((s) => s.op === 'chat.list')!
        .resolve({ chats: [state(CLOSED, 'An old thread', 'closed', 'idle'), state(ASLEEP, 'Draft the notes', 'idle', 'idle')] }),
    );
    const layer = () => container!.querySelector('.m-layer') as HTMLElement;
    await holdRow(row(layer(), `chat:m1:${CLOSED}`)!);
    // The page stays under the sheet: not read again when the sheet goes.
    expect(container!.querySelectorAll('.m-layer').length).toBe(1);
    await sheetAction('select');
    await until(() => container!.querySelector('.m-sheet') === null);
    expect(fake.sent.filter((s) => s.op === 'chat.list')).toHaveLength(1);
    await tap(row(layer(), `chat:m1:${ASLEEP}`)!);
    expect(footAction('archive')!.textContent).toBe(t('select.archive', { count: 2 }));
    // Closed already: only the other's agent to stop.
    expect(footAction('stop')!.textContent).toBe(t('select.stopAgents', { count: 1 }));
    await act(async () => footAction('archive')!.click());
    const archives = fake.sent.filter((s) => s.op === 'chat.archive');
    expect(archives.map((s) => s.params)).toEqual([
      { machineId: 'm1', chatId: CLOSED },
      { machineId: 'm1', chatId: ASLEEP },
    ]);
    await act(async () => archives.forEach((a) => a.resolve({})));
    await until(() => layer().querySelector('[data-notice="undo"]') !== null);
    const notice = layer().querySelector('[data-notice="undo"]')!;
    expect(notice.textContent).toContain(t('select.archived', { count: 2 }));
    await act(async () => button(notice, t('uncertain.undo'))!.click());
    await until(() => fake.sent.filter((s) => s.op === 'chat.unarchive').length === 2);
    expect(fake.sent.filter((s) => s.op === 'chat.unarchive').map((s) => s.params.chatId)).toEqual([CLOSED, ASLEEP]);
  });

  it('of the actions of unknown outcome: a row held is selected (it has no sheet), and those checked are put aside with an Undo', async () => {
    const { fake, ops } = await mount();
    for (const text of ['ls\r', 'pwd\r', 'make\r']) ops.sendTerminalInput('m1', 't1', text).promise.catch(() => {});
    await until(() => fake.sent.filter((s) => s.op === 'terminal.input').length === 3);
    await act(async () => {
      fake.disconnect('wifi_drop');
      useMobileStore.getState().setConnection({ status: 'reconnecting' });
      await Promise.resolve();
    });
    await until(() => useMobileStore.getState().uncertainActions.length === 3);
    const ids = useMobileStore.getState().uncertainActions.map((a) => a.id);
    act(() => navigate({ page: 'uncertain' }));
    const layer = () => container!.querySelector('.m-layer') as HTMLElement;
    await holdRow(row(layer(), `uncertain:${ids[0]}`)!);
    expect(useSelectMode.getState()).toMatchObject({ list: 'uncertain', selection: { selection: [ids[0]] } });
    // Held, it opened nothing.
    expect(useMobileStore.getState().nav.at(-1)).toEqual({ page: 'uncertain' });
    expect(layer().querySelector('[data-action="dismiss-all"]')).toBeNull();
    await tap(row(layer(), `uncertain:${ids[2]}`)!);
    expect(footAction('putAside')!.textContent).toBe(t('select.putAside', { count: 2 }));
    await act(async () => footAction('putAside')!.click());
    expect(ops.getUncertainActions().map((a) => a.id)).toEqual([ids[1]]);
    expect(useSelectMode.getState().list).toBeNull();
    const notice = layer().querySelector('[data-notice="put-aside"]')!;
    expect(notice.textContent).toContain(t('uncertain.putAsideAll', { count: 2 }));
    await act(async () => button(notice, t('uncertain.undo'))!.click());
    expect(
      ops
        .getUncertainActions()
        .map((a) => a.id)
        .sort(),
    ).toEqual([...ids].sort());
  });
});

describe('a terminal ended from the phone', () => {
  it('from its row’s sheet: asked first, the keyboard on Cancel, then terminal.kill', async () => {
    const { fake } = await mount();
    await holdRow(row(container!, 'term:m1:t1')!);
    await sheetAction('end');
    const ask = document.querySelector('[data-dialog="end-terminal"]') as HTMLElement;
    expect(ask.textContent).toContain(t('row.endTerminalTitle', { title: 'zsh' }));
    expect(ask.textContent).not.toContain(t('row.endTerminalAgent'));
    expect(document.activeElement?.textContent).toBe(t('dialog.cancel'));
    // Cancelled: nothing ends, the sheet stays.
    await act(async () => (document.activeElement as HTMLButtonElement).click());
    expect(fake.sent.some((s) => s.op === 'terminal.kill')).toBe(false);
    expect(sheet()).not.toBeNull();
    await sheetAction('end');
    await act(async () => (document.querySelector('[data-dialog="end-terminal"] button.danger') as HTMLButtonElement).click());
    const kill = fake.sent.find((s) => s.op === 'terminal.kill')!;
    expect(kill.params).toEqual({ machineId: 'm1', terminal: 't1' });
    await until(() => container!.querySelector('.m-sheet') === null);
    // Refused (a viewer's grant): said in the list.
    await act(async () => kill.refuse('forbidden'));
    await until(() => useMobileStore.getState().nav.length === 1);
  });

  it('from its page’s "⋯": an agent at work in it is named among what is lost', async () => {
    const { fake } = await mount();
    act(() => navigate({ page: 'terminal', machineId: 'm1', terminal: 't2' }));
    act(() => navigate({ page: 'sessionMenu' }));
    await until(() => container!.querySelector('.m-sheet [data-action="end"]') !== null);
    await sheetAction('end');
    const ask = document.querySelector('[data-dialog="end-terminal"]') as HTMLElement;
    expect(ask.textContent).toContain(t('row.endTerminalAgent'));
    await act(async () => (ask.querySelector('button.danger') as HTMLButtonElement).click());
    expect(fake.sent.filter((s) => s.op === 'terminal.kill').map((s) => s.params)).toEqual([{ machineId: 'm1', terminal: 't2' }]);
    // The sheet leaves; the terminal's page stays, to say how it ended.
    await until(() => useMobileStore.getState().nav.at(-1)?.page === 'terminal');
  });
});

describe('a row’s sheet in the navigation', () => {
  it('keeps the list it selects in, read back from a history entry, and the layer it was opened from', () => {
    expect(readEntry({ page: 'sessionMenu', target: { machineId: 'm1', chatId: 'c1', list: 'notOpen' } })).toEqual({
      page: 'sessionMenu',
      target: { machineId: 'm1', chatId: 'c1', list: 'notOpen' },
    });
    expect(readEntry({ page: 'sessionMenu', target: { machineId: 'm1', terminal: 't1', list: 'elsewhere' } })).toEqual({
      page: 'sessionMenu',
      target: { machineId: 'm1', terminal: 't1' },
    });
    const sheet = { page: 'sessionMenu', target: { machineId: 'm1', chatId: 'c1' } } as const;
    expect(layerUnderSheet([{ page: 'home' }, { page: 'menu', menu: 'notOpen' }, sheet])).toEqual({ page: 'menu', menu: 'notOpen' });
    // Over a page, or a page's own menu: nothing under it but the page.
    expect(layerUnderSheet([{ page: 'home' }, sheet])).toBeNull();
    expect(layerUnderSheet([{ page: 'home' }, { page: 'terminal', machineId: 'm1', terminal: 't1' }, { page: 'sessionMenu' }])).toBeNull();
  });
});

describe('what an action on several rows applies to', () => {
  const agent = (over: Partial<WorkspaceAgentItem>): WorkspaceAgentItem => ({
    key: 'k',
    source: 'chat',
    machineId: 'm1',
    machineLabel: 'Studio',
    workspaceKey: 'w',
    workspaceTitle: 'app',
    agent: 'claude',
    displayAgent: 'Claude Code',
    status: 'idle',
    title: 'A',
    cwd: '/w',
    updatedAt: 1,
    inPane: true,
    muted: false,
    ...over,
  });
  const term = (over: Partial<WorkspaceTerminalItem>): WorkspaceTerminalItem => ({
    key: 'term:m1:t9',
    machineId: 'm1',
    machineLabel: 'Studio',
    workspaceKey: 'w',
    workspaceTitle: 'app',
    terminal: 't9',
    title: 'zsh',
    cwd: '/w',
    displayCwd: '/w',
    inPane: false,
    muted: false,
    ...over,
  });

  it('counts only the rows each applies to, and guards by what ends', () => {
    const chats = {
      m1: {
        a: state('a', 'A', 'idle', 'done'),
        b: state('b', 'B', 'working', 'working'),
        c: state('c', 'C', 'closed', 'idle'),
      },
    };
    const rows = [
      agent({ chatId: 'a', status: 'done', seq: 4, inPane: false, title: 'A' }),
      agent({ chatId: 'b', status: 'working', title: 'B' }),
      agent({ chatId: 'c', inPane: false, title: 'C' }),
      agent({ source: 'terminal', terminal: 't2', chatId: undefined, status: 'blocked', title: 'codex' }),
      term({}),
    ];
    const all = batchTargets(rows, chats, { archive: true });
    expect(all.seen).toEqual([{ machineId: 'm1', chatId: 'a', seq: 4 }]);
    expect(all.archive.map((c) => c.chatId)).toEqual(['a', 'c']);
    expect(all.stop.map((c) => [c.chatId, c.running])).toEqual([
      ['a', false],
      ['b', true],
    ]);
    expect(all.end.map((x) => [x.terminal, x.atWork])).toEqual([
      ['t2', true],
      ['t9', false],
    ]);
    expect(batchTargets(rows, chats, { archive: false }).archive).toEqual([]);
    // Agents at work are asked about; several idle ones held; one idle at once.
    expect(stopGuard(all.stop)).toBe('confirm');
    expect(stopGuard(all.stop.slice(0, 1))).toBe('none');
    expect(stopGuard([all.stop[0]!, { ...all.stop[0]!, chatId: 'x' }])).toBe('hold');
    // Ending a program is held; with an agent at work, asked.
    expect(endGuard(all.end)).toBe('confirm');
    expect(endGuard(all.end.slice(1))).toBe('hold');
  });

  it('names a few and counts the rest, and says what failed once', () => {
    expect(nameList(['a', 'b'])).toBe('“a”, “b”');
    expect(nameList(['a', 'b', 'c', 'd', 'e'])).toBe(t('select.more', { names: '“a”, “b”, “c”', count: 2 }));
    const text = outcomeText(
      { done: [1, 2], failed: [{ item: 3, error: new Error('x') }], skipped: [4] },
      (d) => `${d.length} done`,
      () => 'why',
    );
    expect(text).toBe(`2 done · ${t('select.failed', { count: 2, reason: 'why' })}`);
  });
});
