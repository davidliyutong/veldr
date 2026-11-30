import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { base64UrlEncode, utf8Decode } from '../../../backend/shared/push/hpke.ts';
import { App } from '../App.tsx';
import { MobileCloudClient } from '../auth/cloudClient.ts';
import { en } from '../i18n/en.ts';
import { setLocale, t } from '../i18n/index.ts';
import { zhCN } from '../i18n/zh-CN.ts';
import { MobileActionUncertainError, type MobileOpsClient } from '../ops/index.ts';
import { useMobileStore } from '../state/mobileStore.ts';
import { MemoryIndexedDbDriver, MobileNamespaceStore } from '../storage/index.ts';
import type { Lane, Transport } from '../transport/transport.ts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let mountedRoot: Root | null = null;
let container: HTMLDivElement | null = null;

function createStubTransport(): {
  readonly transport: Transport;
  readonly sentControl: Array<Record<string, unknown>>;
  disconnect: () => void;
} {
  let closed = false;
  const sentControl: Array<Record<string, unknown>> = [];
  const closeFns = new Set<(r: string) => void>();
  const makeLane = (kind: 'control' | 'events' | 'bulk'): Lane => ({
    send(msg: Uint8Array) {
      if (closed) return false;
      if (kind === 'control') sentControl.push(JSON.parse(utf8Decode(msg)) as Record<string, unknown>);
      return true;
    },
    onDrain() {},
    onMessage() {},
  });
  const transport: Transport = {
    kind: 'rtc',
    maxMessage: 65536,
    lanes: { control: makeLane('control'), events: makeLane('events'), bulk: makeLane('bulk') },
    close(reason = 'closed') {
      if (closed) return;
      closed = true;
      for (const fn of [...closeFns]) fn(reason);
    },
    onClose(fn) {
      closeFns.add(fn);
    },
  };
  return {
    transport,
    sentControl,
    disconnect: () => transport.close('network_drop'),
  };
}

afterEach(() => {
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
  setLocale('en');
});

describe('Mobile PWA i18n & Responsive UI Shell', () => {
  it('keeps EN and zh-CN translation tables strictly in sync with zero empty entries', () => {
    const enKeys = Object.keys(en).sort();
    const zhKeys = Object.keys(zhCN).sort();
    expect(zhKeys).toEqual(enKeys);
    for (const key of enKeys as Array<keyof typeof en>) {
      expect(en[key].trim().length).toBeGreaterThan(0);
      expect(zhCN[key].trim().length).toBeGreaterThan(0);
    }
  });

  it('hydrates persisted uncertainActions after reload so Dismiss & Resend work, and switches EN/zh-CN cleanly', async () => {
    const cloud = new MobileCloudClient({
      baseUrl: 'https://api.example.test',
      fetchImpl: async () => new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 }),
    });
    const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    await store.saveSession({
      accountId: 'acc_1',
      hubId: 'hub_1',
      leaseId: null,
      leaseToken: null,
      leaseExpiresAt: null,
      lastTransportKind: 'rtc',
      lastConnectedAt: 1000,
      uncertainActions: [
        {
          id: 'u_reload_1',
          kind: 'approval',
          targetId: 'ap_1',
          summary: 'Approve terraform apply',
          payload: { machineId: 'm1', chatId: 'c1', approvalId: 'ap_1', decision: 'approve' },
          sentAt: 1000,
          disconnectedAt: 1050,
        },
        {
          id: 'u_reload_2',
          kind: 'chat',
          targetId: 'c1',
          summary: 'Ship release notes',
          payload: { machineId: 'm1', chatId: 'c1', text: 'Ship release notes' },
          sentAt: 1020,
          disconnectedAt: 1050,
        },
      ],
    });

    useMobileStore.setState({
      locale: 'en',
      tab: 'inbox',
      account: { id: 'acc_1', email: 'dev@example.com', emailVerified: true, displayName: 'Dev' },
      activeHubId: 'hub_1',
      connectionStatus: 'connected',
      transportKind: 'rtc',
      noiseVerified: true,
      uncertainActions: [],
    });

    let opsClient: MobileOpsClient | null = null;
    container = document.createElement('div');
    document.body.appendChild(container);
    mountedRoot = createRoot(container);

    await act(async () => {
      mountedRoot!.render(<App cloud={cloud} store={store} onOpsClientReady={(c) => (opsClient = c)} />);
      await Promise.resolve();
      await Promise.resolve();
    });

    // Both persisted uncertain actions hydrated from IndexedDB into UI AND opsClient!
    expect(container.textContent).toContain('Approve terraform apply');
    expect(container.textContent).toContain('Ship release notes');
    expect(container.textContent).toContain(t('status.noiseVerified'));
    expect(opsClient!.getUncertainActions().length).toBe(2);

    // Attach live transport and click "Resend now" on first hydrated uncertain action -> sends cleanly!
    const live = createStubTransport();
    opsClient!.attachTransport(live.transport);
    const retryButtons = Array.from(container.querySelectorAll('.uncertain-item .btn.primary')) as HTMLButtonElement[];
    await act(async () => {
      retryButtons[0]!.click();
      await Promise.resolve();
    });
    expect(live.sentControl.length).toBe(1);
    expect(live.sentControl[0]!.op).toBe('chat.approve');
    expect(container.textContent).not.toContain('Approve terraform apply');

    // Click "Dismiss" on second hydrated uncertain action -> removes & persists cleanly!
    const dismissBtn = container.querySelector('.uncertain-item .btn:not(.primary)') as HTMLButtonElement;
    await act(async () => {
      dismissBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).not.toContain('Ship release notes');
    expect((await store.getSession('acc_1', 'hub_1'))?.uncertainActions).toEqual([]);

    // Navigate to Hubs tab and verify isolated namespace & zh-CN toggle
    const navButtons = Array.from(container.querySelectorAll('.nav-item'));
    expect(navButtons.length).toBe(4);
    await act(async () => {
      (navButtons[3] as HTMLButtonElement).click();
    });
    expect(container.textContent).toContain(t('pair.title'));
    expect(container.textContent).toContain('acc_1 / hub_1');

    const langBtn = container.querySelector('.top-actions .icon-btn') as HTMLButtonElement;
    await act(async () => {
      langBtn.click();
    });
    expect(container.textContent).toContain('扫码配对');
  });

  it('prevents uncertainActions from leaking across Hub/Account switches in App + IndexedDB', async () => {
    const cloud = new MobileCloudClient({
      baseUrl: 'https://api.example.test',
      fetchImpl: async () => new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 }),
    });
    const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    const hub1Pub = base64UrlEncode(new Uint8Array(32).fill(0x11));
    const hub2Pub = base64UrlEncode(new Uint8Array(32).fill(0x22));
    const p1 = await store.savePairing({
      accountId: 'acc_1',
      hubId: 'hub_1',
      hubName: 'Hub One',
      hubPubkey: hub1Pub,
      deviceId: 'dev_1',
      deviceName: 'Phone',
      directEndpoints: [],
      pushRoutingId: null,
      pushPubkey: null,
      pairedAt: 100,
      revoked: false,
    });
    const p2 = await store.savePairing({
      accountId: 'acc_1',
      hubId: 'hub_2',
      hubName: 'Hub Two',
      hubPubkey: hub2Pub,
      deviceId: 'dev_1',
      deviceName: 'Phone',
      directEndpoints: [],
      pushRoutingId: null,
      pushPubkey: null,
      pairedAt: 200,
      revoked: false,
    });

    useMobileStore.setState({
      locale: 'en',
      tab: 'hubs',
      account: { id: 'acc_1', email: 'dev@example.com', emailVerified: true, displayName: 'Dev' },
      pairings: [p1, p2],
      activeHubId: 'hub_1',
      connectionStatus: 'connected',
      uncertainActions: [],
    });

    let opsClient: MobileOpsClient | null = null;
    container = document.createElement('div');
    document.body.appendChild(container);
    mountedRoot = createRoot(container);

    await act(async () => {
      mountedRoot!.render(<App cloud={cloud} store={store} onOpsClientReady={(c) => (opsClient = c)} />);
      await Promise.resolve();
      await Promise.resolve();
    });

    // Disconnect on hub_1 with an in-flight approval -> persisted to (acc_1, hub_1)
    const t1 = createStubTransport();
    opsClient!.attachTransport(t1.transport);
    const act1 = opsClient!.submitApproval({
      machineId: 'm1',
      chatId: 'c1',
      approvalId: 'ap_hub1',
      decision: 'approve',
      summary: 'Hub 1 Secret Approval',
    });
    await act(async () => {
      t1.disconnect();
      await expect(act1.promise).rejects.toThrow(MobileActionUncertainError);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect((await store.getSession('acc_1', 'hub_1'))?.uncertainActions.map((u) => u.summary)).toEqual(['Hub 1 Secret Approval']);

    // Switch to Hub Two in UI!
    const hubChips = Array.from(container.querySelectorAll('.uncertain-item .hub-chip')) as HTMLButtonElement[];
    const hubTwoBtn = hubChips.find((b) => b.textContent?.includes('Hub Two'))!;
    await act(async () => {
      hubTwoBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(opsClient!.getUncertainActions()).toEqual([]);
    expect(container.textContent).not.toContain('Hub 1 Secret Approval');

    // Disconnect on hub_2 with a chat submit -> MUST NOT contain hub_1's approval!
    const t2 = createStubTransport();
    opsClient!.attachTransport(t2.transport);
    const act2 = opsClient!.sendChatMessage('c2', 'Hub 2 Message', 'm2');
    await act(async () => {
      t2.disconnect();
      await expect(act2.promise).rejects.toThrow(MobileActionUncertainError);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect((await store.getSession('acc_1', 'hub_2'))?.uncertainActions.map((u) => u.summary)).toEqual(['Hub 2 Message']);
    expect((await store.getSession('acc_1', 'hub_1'))?.uncertainActions.map((u) => u.summary)).toEqual(['Hub 1 Secret Approval']);
  });

  it('polls QR pairing confirmation in UI until confirmed and pins the Hub public key', async () => {
    const hubPubkey = base64UrlEncode(new Uint8Array(32).fill(0x55));
    const expiresAt = Date.now() + 5 * 60_000;
    let pollCalls = 0;

    const cloud = new MobileCloudClient({
      baseUrl: 'https://api.example.test',
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith('/v1/pairing/sessions/pair_ui_1/claim')) {
          return new Response(
            JSON.stringify({
              session: {
                id: 'pair_ui_1',
                hubId: 'hub_new',
                accountId: 'acc_1',
                hubPubkey,
                challenge: 'chal_ui',
                status: 'claimed',
                claimedDeviceId: null,
                claimedDevicePubkey: 'dp',
                claimedPushPubkey: 'pp',
                claimedPopVerified: true,
                confirmedDeviceId: null,
                confirmedBy: null,
                confirmedAt: null,
                expiresAt,
              },
            }),
            { status: 200 },
          );
        }
        if (url.endsWith('/v1/pairing/sessions/pair_ui_1')) {
          pollCalls++;
          const status = pollCalls >= 2 ? 'confirmed' : 'claimed';
          return new Response(
            JSON.stringify({
              session: {
                id: 'pair_ui_1',
                hubId: 'hub_new',
                accountId: 'acc_1',
                hubPubkey,
                challenge: 'chal_ui',
                status,
                claimedDeviceId: null,
                claimedDevicePubkey: 'dp',
                claimedPushPubkey: 'pp',
                claimedPopVerified: true,
                confirmedDeviceId: status === 'confirmed' ? 'dev_ui_99' : null,
                confirmedBy: status === 'confirmed' ? 'dev@example.com' : null,
                confirmedAt: status === 'confirmed' ? Date.now() : null,
                expiresAt,
              },
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
      },
    });

    const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    useMobileStore.setState({
      locale: 'en',
      tab: 'hubs',
      account: { id: 'acc_1', email: 'dev@example.com', emailVerified: true, displayName: 'Dev' },
      pairings: [],
      activeHubId: null,
      connectionStatus: 'disconnected',
      uncertainActions: [],
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    mountedRoot = createRoot(container);

    await act(async () => {
      mountedRoot!.render(<App cloud={cloud} store={store} pairingPollIntervalMs={10} />);
      await Promise.resolve();
    });

    const qrJson = JSON.stringify({
      v: 1,
      sessionId: 'pair_ui_1',
      hubId: 'hub_new',
      hubPubkey,
      credential: 'cred_ui_1',
      challenge: 'chal_ui',
      expiresAt,
    });

    const textarea = container.querySelector('#mobile-qr-payload') as HTMLTextAreaElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(textarea, qrJson);
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const form = textarea.closest('form')!;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 60));
    });

    expect(pollCalls).toBe(2);
    expect(container.textContent).toContain(t('pair.confirmed'));
    const pinned = await store.getPairing('acc_1', 'hub_new');
    expect(pinned?.hubPubkey).toBe(hubPubkey);
    expect(pinned?.deviceId).toBe('dev_ui_99');
  });
});
