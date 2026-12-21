// Live pricing belongs to the activation that quoted it. A late snapshot
// cannot revive withdrawn pricing or affect token counts.
import { activePlugin } from '@workspace/client-core/plugins';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadMarkdownPackages } from '@workspace/session-views/markdown/packages';
import { t as sessionT } from '@workspace/session-i18n';
import type { MobileHublinkSession, Transport } from '../transport/index.ts';

vi.mock('../transport/index.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../transport/index.ts')>();
  return {
    ...actual,
    openMobileHublinkSession: vi.fn(),
  };
});

import { MobileHubController } from '../app/hubController.ts';
import { clearChatCache } from '../chat/source.ts';
import { useMobileStore } from '../state/mobileStore.ts';
import {
  generateMobileDeviceKeyBundle,
  LOCAL_ACCOUNT_ID,
  MemoryIndexedDbDriver,
  MobileNamespaceStore,
  type HubPairingRecord,
} from '../storage/index.ts';
import { openMobileHublinkSession } from '../transport/index.ts';
import { ChatPage, prepareChatPage } from '../ui/ChatPage.tsx';
import { createFakeLink, type FakeLink } from './fakeLink.ts';
import { flushAct, nextTurn } from './screens.ts';
import { teardown } from './teardown.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(() =>
  teardown(
    () => teardown(...cleanups.splice(0).reverse()),
    () => {
      vi.mocked(openMobileHublinkSession).mockReset();
      vi.restoreAllMocks();
      clearChatCache();
      useMobileStore.setState({ ...useMobileStore.getInitialState(), locale: 'en' });
    },
  ),
);

function fakeSession(): MobileHublinkSession {
  const closeFns = new Set<(reason: string) => void>();
  return {
    transportKind: 'wss',
    noise: { mode: 'normal' },
    mux: { closed: false },
    onClose(fn: (reason: string) => void) {
      closeFns.add(fn);
    },
    close(reason = 'closed') {
      for (const fn of [...closeFns]) fn(reason);
    },
  } as unknown as MobileHublinkSession;
}

async function createPairedController() {
  const storage = new MobileNamespaceStore(new MemoryIndexedDbDriver());
  const keys = await generateMobileDeviceKeyBundle(LOCAL_ACCOUNT_ID);
  await storage.saveDeviceKeys(keys);
  const pairing: HubPairingRecord = await storage.savePairing({
    accountId: LOCAL_ACCOUNT_ID,
    hubId: 'hub_pricing',
    hubName: 'Lab Hub',
    hubPubkey: 'hub_pubkey_stub',
    deviceId: 'dev_1',
    deviceName: 'Phone',
    directEndpoints: [{ kind: 'wss', url: 'wss://hub.example.test/hublink', priority: 0 }],
    pushRoutingId: null,
    pushPubkey: null,
    pairedAt: 1_000,
    revoked: false,
  });
  useMobileStore.setState({ pairings: [pairing], activeHubId: pairing.hubId, activePairingKey: pairing.nsKey });

  const controller = new MobileHubController({
    injectedCloud: null,
    injectedStore: storage,
    injectedConnectWss: async () => ({ close() {} }) as unknown as Transport,
    autoConnect: false,
  });
  controller.start();
  cleanups.push(() => controller.dispose());

  let activeFake: FakeLink = createFakeLink();
  const origAttach = controller.ops.attachLink.bind(controller.ops);
  vi.spyOn(controller.ops, 'attachLink').mockImplementation(() => origAttach(activeFake.link));

  const connectWithFake = async (): Promise<FakeLink> => {
    activeFake = createFakeLink();
    vi.mocked(openMobileHublinkSession).mockResolvedValueOnce(fakeSession());
    await controller.connectToHub(pairing);
    return activeFake;
  };

  return { controller, pairing, connectWithFake };
}

async function mountChatPage(controller: MobileHubController, machineId: string, chatId: string) {
  await Promise.all([prepareChatPage('en'), loadMarkdownPackages()]);
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root: Root = createRoot(container);
  cleanups.push(() => {
    try {
      act(() => root.unmount());
    } finally {
      container.remove();
    }
  });
  await act(async () => {
    root.render(<ChatPage ops={controller.ops} machineId={machineId} chatId={chatId} locale="en" kind="claude" onSeen={() => {}} />);
  });
  return container;
}

function pricing(active: boolean, revision: number) {
  return {
    hubId: 'hub_pricing',
    bootId: 'process',
    generation: 1,
    revision,
    catalogRevision: 1,
    capabilities: [],
    hubRestartRequired: false,
    plugins: [
      {
        id: 'pricing',
        reload: false,
        desired: true,
        applied: true,
        state: active
          ? { kind: 'active', activation: { generation: 1, seq: revision, plugin: 'pricing' } }
          : { kind: 'failed', code: 'activate_failed' },
      },
    ],
  };
}

describe('ChatPage pricing switch', () => {
  it('passes pricingEnabled from hub plugin switches to Conversation and updates live through opsEvents', async () => {
    const { controller, connectWithFake } = await createPairedController();
    const fake = await connectWithFake();
    fake.sent.find((s) => s.op === 'hub.plugins')!.resolve(pricing(true, 1));
    await nextTurn();

    const machineId = 'm1';
    const chatId = 'c0123456789abcdef';
    useMobileStore.setState({
      machines: [{ id: machineId, label: 'Box', kind: 'ssh', status: 'ready' }],
      chatStates: {
        [machineId]: {
          [chatId]: {
            id: chatId,
            kind: 'claude',
            title: 'Pricing check',
            cwd: '/repo',
            state: 'idle',
            status: 'idle',
            updated: '2026-12-01T00:00:00Z',
            seq: 2,
          },
        },
      },
    });

    const container = await mountChatPage(controller, machineId, chatId);
    await flushAct();

    // Resolve the initial chat.subscribe and push a usage event carrying a USD cost.
    const sub = fake.sent.find((s) => s.op === 'chat.subscribe');
    expect(sub).toBeDefined();
    const ref = sub!.params.ref as string;
    await act(async () => {
      fake.emit({
        v: 1,
        event: 'chat.attached',
        data: {
          machineId,
          chatId,
          ref,
          chat: {
            id: chatId,
            kind: 'claude',
            title: 'Pricing check',
            cwd: '/repo',
            state: 'idle',
            seq: 2,
            usage: { used: 100_000, size: 200_000, cost: { amount: 0.42, currency: 'USD' } },
          },
          first: 1,
          replayFrom: 1,
          replayTo: 2,
        },
      });
      fake.emit({
        v: 1,
        event: 'chat.event',
        data: { machineId, chatId, ref, ev: { t: 'user', seq: 1, content: [{ type: 'text', text: 'hi' }] } },
      });
      fake.emit({
        v: 1,
        event: 'chat.event',
        data: {
          machineId,
          chatId,
          ref,
          ev: {
            t: 'update',
            seq: 2,
            update: { sessionUpdate: 'usage_update', used: 100_000, size: 200_000, cost: { amount: 0.42, currency: 'USD' } },
          },
        },
      });
      sub!.resolve({ chat: { id: chatId }, first: 1, replayFrom: 1, replayTo: 2 });
    });
    await flushAct();

    const ctxBtn = container.querySelector<HTMLButtonElement>('.conv-ctx-ring-btn');
    expect(ctxBtn).not.toBeNull();
    await act(async () => {
      ctxBtn!.click();
    });

    // With pricing enabled (default), the popover shows both token count and USD cost.
    const pop = document.querySelector<HTMLElement>('[data-popover="context"]');
    expect(pop).not.toBeNull();
    expect(pop!.textContent).toContain('100k');
    expect(pop!.textContent).toContain('$0.42');
    expect(pop!.textContent).not.toContain(sessionT('conversation.usage.costUnknown'));

    // Live plugins.update through opsEvents.ts disables pricing: USD cost becomes Unknown while tokens stay visible.
    await act(async () => {
      fake.emit({
        v: 1,
        event: 'plugins.update',
        data: { document: pricing(false, 2) },
      });
    });
    expect(pop!.textContent).toContain('100k');
    expect(pop!.textContent).toContain(sessionT('conversation.usage.costUnknown'));
    expect(pop!.textContent).not.toContain('$0.42');
    expect(pop!.textContent).not.toContain('$0.00');

    // Live plugins.update re-enabling pricing restores the formatted cost.
    await act(async () => {
      fake.emit({
        v: 1,
        event: 'plugins.update',
        data: { document: pricing(true, 3) },
      });
    });
    expect(pop!.textContent).toContain('$0.42');
    expect(pop!.textContent).not.toContain(sessionT('conversation.usage.costUnknown'));
  });

  it('syncs pricingEnabled on HubController.connect, handles live plugins.update, and discards stale initial replies', async () => {
    const { connectWithFake } = await createPairedController();

    // 1. Initial hub.plugins reply on connect updates pricing to false.
    const fake1 = await connectWithFake();
    const initialSettings1 = fake1.sent.find((s) => s.op === 'hub.plugins');
    expect(initialSettings1).toBeDefined();
    expect(useMobileStore.getState().plugins).toBeUndefined();

    initialSettings1!.resolve(pricing(false, 1));
    await nextTurn();
    expect(activePlugin(useMobileStore.getState().plugins, 'pricing')).toBe(false);

    // 2. Live plugins.update push through production opsEvents.ts updates pricing to true.
    fake1.emit({
      v: 1,
      event: 'plugins.update',
      data: { document: pricing(true, 3) },
    });
    expect(activePlugin(useMobileStore.getState().plugins, 'pricing')).toBe(true);

    // 3. Reconnect: a live plugins.update push arrives BEFORE the in-flight initial hub.plugins reply.
    //    The revision check must discard the stale initial reply instead of overwriting the live toggle.
    const fake2 = await connectWithFake();
    const staleInitial = fake2.sent.find((s) => s.op === 'hub.plugins');
    expect(staleInitial).toBeDefined();

    fake2.emit({
      v: 1,
      event: 'plugins.update',
      data: { document: pricing(false, 2) },
    });
    expect(activePlugin(useMobileStore.getState().plugins, 'pricing')).toBe(false);

    // Now the earlier in-flight initial hub.plugins reply arrives with the stale `true` value.
    staleInitial!.resolve(pricing(true, 1));
    await nextTurn();
    expect(activePlugin(useMobileStore.getState().plugins, 'pricing')).toBe(false);
  });
});
