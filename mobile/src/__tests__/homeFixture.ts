import { act } from 'react';
import { parseHubLayout, type HubMachineState, type ParsedLayoutWorkspace } from '../model/workspaces.ts';
import { useMobileStore } from '../state/mobileStore.ts';
import { LOCAL_ACCOUNT_ID, MemoryIndexedDbDriver, MobileNamespaceStore } from '../storage/index.ts';
import { createFakeLink } from './fakeLink.ts';
import { startAt } from './screens.ts';
import type { appFixture } from './appFixture.tsx';

export const IN_PANE = 'c00000000000000a1';
export const WAITING = 'c00000000000000b2';
export const CLOSED = 'c00000000000000c3';

export const layout = parseHubLayout({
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

export const state = (id: string, title: string, st: string, status: string, extra = {}) => ({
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

export const PAIRING = {
  accountId: LOCAL_ACCOUNT_ID,
  hubName: 'Home Hub',
  hubPubkey: 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8',
  deviceId: 'd1',
  deviceName: 'Phone',
  directEndpoints: [{ kind: 'wss' as const, url: 'wss://home.test/hublink', priority: 0 }],
  pushRoutingId: null,
  pushPubkey: null,
  pairedAt: 1,
  revoked: false,
};

export async function mountHomeList(
  app: ReturnType<typeof appFixture>,
  hubId: string,
  setup: {
    layouts?: Record<string, readonly ParsedLayoutWorkspace[]>;
    extraMachines?: HubMachineState[];
    extraChats?: Record<string, ReturnType<typeof state>>;
  } = {},
) {
  const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
  const pairing = await store.savePairing({ ...PAIRING, hubId });
  useMobileStore.getState().resetNamespaceData();
  startAt();
  useMobileStore.setState({
    locale: 'en',
    account: null,
    pairings: [pairing],
    activeHubId: hubId,
    connectionStatus: 'disconnected',
    uncertainActions: [],
    statusMessage: null,
    undoNotice: null,
    machines: [{ id: 'm1', label: 'Studio', kind: 'local', status: 'ready' }, ...(setup.extraMachines ?? [])],
    layouts: setup.layouts ?? { m1: layout },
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
        ...setup.extraChats,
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
  const { opsClient: ops } = await app.mount({ cloud: null, store, autoConnect: false });
  const fake = createFakeLink();
  act(() => {
    ops.attachLink(fake.link);
    useMobileStore.getState().setConnection({ status: 'connected' });
  });
  return { fake, ops };
}

export function sessionSheet(app: ReturnType<typeof appFixture>) {
  const sheet = () => app.container.querySelector<HTMLElement>('.m-sheet')!;
  const item = (id: string) => sheet().querySelector<HTMLButtonElement>(`[data-action="${id}"] [role="menuitem"]`)!;
  const sheetAction = (id: string) => act(async () => item(id).click());
  const actions = () => Array.from(sheet().querySelectorAll<HTMLElement>('[data-action]'), (a) => a.dataset.action);
  return { sheet, item, sheetAction, actions };
}
