// Cross-window hub removal via client-scope BroadcastChannel: a peer mobile
// window drops the removed pairing, switches to a remaining hub, and keeps
// scoped keys isolated; local forgetClientScope does not double-trigger leave.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { APP_SLUG } from '@workspace/client-core/brand';
import type { Transport } from '../transport/index.ts';
import { teardown } from './teardown.ts';

function stubBroadcastChannel() {
  const channels = new Set<{ name: string; onmessage: ((ev: MessageEvent) => void) | null }>();
  class FakeBroadcastChannel {
    onmessage: ((ev: MessageEvent) => void) | null = null;
    constructor(readonly name: string) {
      channels.add(this);
    }
    postMessage(data: unknown) {
      for (const ch of channels) {
        if (ch !== this && ch.name === this.name) ch.onmessage?.({ data } as MessageEvent);
      }
    }
    close() {
      channels.delete(this);
    }
  }
  vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);
  return { FakeBroadcastChannel };
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(() =>
  teardown(
    () => teardown(...cleanups.splice(0).reverse()),
    () => {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      vi.resetModules();
    },
  ),
);

describe('cross-window hub removal in MobileHubController', () => {
  it('leaves a pairing removed in another window and ignores local forgetClientScope', async () => {
    const { FakeBroadcastChannel } = stubBroadcastChannel();
    vi.resetModules();

    const scopeMod = await import('@workspace/client-core/clientScope');
    const { MobileHubController } = await import('../app/hubController.ts');
    const { useMobileStore } = await import('../state/mobileStore.ts');
    const { hubScope } = await import('../state/pairing.ts');
    const { generateMobileDeviceKeyBundle, LOCAL_ACCOUNT_ID, MemoryIndexedDbDriver, MobileNamespaceStore } =
      await import('../storage/index.ts');

    const storage = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    const keys = await generateMobileDeviceKeyBundle(LOCAL_ACCOUNT_ID);
    await storage.saveDeviceKeys(keys);
    const pairingA = await storage.savePairing({
      accountId: LOCAL_ACCOUNT_ID,
      hubId: 'hub_a',
      hubName: 'Hub A',
      hubPubkey: 'hub_pubkey_a',
      deviceId: 'dev_a',
      deviceName: 'Phone',
      directEndpoints: [{ kind: 'wss', url: 'wss://a.example.test/hublink', priority: 0 }],
      pushRoutingId: null,
      pushPubkey: null,
      pairedAt: 1_000,
      revoked: false,
    });
    const pairingB = await storage.savePairing({
      accountId: LOCAL_ACCOUNT_ID,
      hubId: 'hub_b',
      hubName: 'Hub B',
      hubPubkey: 'hub_pubkey_b',
      deviceId: 'dev_b',
      deviceName: 'Phone',
      directEndpoints: [{ kind: 'wss', url: 'wss://b.example.test/hublink', priority: 0 }],
      pushRoutingId: null,
      pushPubkey: null,
      pairedAt: 2_000,
      revoked: false,
    });

    useMobileStore.setState({
      ...useMobileStore.getInitialState(),
      pairings: [pairingA, pairingB],
      activeHubId: pairingA.hubId,
      activePairingKey: pairingA.nsKey,
      connectionStatus: 'connected',
    });

    const controller = new MobileHubController({
      injectedCloud: null,
      injectedStore: storage,
      injectedConnectWss: async () => ({ close() {} }) as unknown as Transport,
      autoConnect: false,
    });
    controller.start();
    cleanups.push(
      () => controller.dispose(),
      () => {
        useMobileStore.setState(useMobileStore.getInitialState());
        scopeMod.setClientScope('');
      },
    );

    const scopeA = hubScope(pairingA);
    const scopeB = hubScope(pairingB);
    expect(scopeMod.clientScope()).toBe(scopeA);

    // Another window removes pairing A and broadcasts on client-scope channel.
    const peerChannel = new FakeBroadcastChannel(`${APP_SLUG}:client-scope`);
    cleanups.push(() => peerChannel.close());
    peerChannel.postMessage({ scope: scopeA });

    const afterRemote = useMobileStore.getState();
    expect(afterRemote.pairings.map((p) => p.hubId)).toEqual([pairingB.hubId]);
    expect(afterRemote.activeHubId).toBe(pairingB.hubId);
    expect(['disconnected', 'connecting']).toContain(afterRemote.connectionStatus);
    expect(scopeMod.clientScope()).toBe(scopeB);
    expect(scopeMod.scopedKey('chat2').startsWith(`${scopeB}\u001f`)).toBe(true);

    // Local forgetClientScope must NOT trigger dropRemovedPairing (pairings list unchanged).
    scopeMod.forgetClientScope(scopeB);
    expect(useMobileStore.getState().pairings.map((p) => p.hubId)).toEqual([pairingB.hubId]);
  });
});
