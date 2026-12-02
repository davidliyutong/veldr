import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { PairingErrorCode, keyFingerprint } from '../../../backend/shared/proto/hublink/pairing.ts';
import { PairingOfferErrorCode } from '../../../backend/shared/proto/pairing/offer.ts';
import { base64UrlDecode, base64UrlEncode } from '../../../backend/shared/push/hpke.ts';
import { App } from '../App.tsx';
import { DirectPairingErrorCode } from '../auth/index.ts';
import { MobileCloudClient } from '../auth/cloudClient.ts';
import { en } from '../i18n/en.ts';
import { setLocale, t } from '../i18n/index.ts';
import { zhCN } from '../i18n/zh-CN.ts';
import { MobileActionUncertainError, type MobileOpsClient } from '../ops/index.ts';
import { useMobileStore } from '../state/mobileStore.ts';
import { LOCAL_ACCOUNT_ID, MemoryIndexedDbDriver, MobileNamespaceStore } from '../storage/index.ts';
import { pairingErrorText } from '../ui/pairingText.ts';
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
  setLocale('en');
  while (cleanups.length > 0) await cleanups.pop()!();
});

/** A cloud with no signed-in session. */
const signedOutCloud = () =>
  new MobileCloudClient({
    baseUrl: 'https://api.example.test',
    fetchImpl: async () => new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 }),
  });

/** Lets React and the in-process Hub run until check holds. */
async function until(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the UI');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
}

/** Renders the app signed out on the Hubs tab. */
async function renderSignedOut(props: Partial<Parameters<typeof App>[0]> = {}) {
  useMobileStore.setState({
    locale: 'en',
    tab: 'hubs',
    account: null,
    pairings: [],
    activeHubId: null,
    connectionStatus: 'disconnected',
    transportKind: null,
    noiseVerified: false,
    uncertainActions: [],
    statusMessage: null,
  });
  const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
  container = document.createElement('div');
  document.body.appendChild(container);
  mountedRoot = createRoot(container);
  await act(async () => {
    mountedRoot!.render(<App cloud={signedOutCloud()} store={store} {...props} />);
    await Promise.resolve();
  });
  return { store, root: container };
}

/** Pastes text into the pairing field and submits it. */
async function pastePairing(root: HTMLElement, text: string): Promise<void> {
  const textarea = root.querySelector('#mobile-qr-payload') as HTMLTextAreaElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
  await act(async () => {
    setter.call(textarea, text);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => {
    textarea.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
}

const buttonByText = (root: HTMLElement, text: string) =>
  Array.from(root.querySelectorAll('button')).find((b) => b.textContent?.trim() === text) as HTMLButtonElement | undefined;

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

    // Attach a live link and click "Resend now" on first hydrated uncertain action -> sends cleanly!
    const live = createFakeLink();
    opsClient!.attachLink(live.link);
    const retryButtons = Array.from(container.querySelectorAll('.uncertain-item .btn.primary')) as HTMLButtonElement[];
    await act(async () => {
      retryButtons[0]!.click();
      await Promise.resolve();
    });
    expect(live.sent.length).toBe(1);
    expect(live.sent[0]!.op).toBe('chat.approve');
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
    const t1 = createFakeLink();
    opsClient!.attachLink(t1.link);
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
    const t2 = createFakeLink();
    opsClient!.attachLink(t2.link);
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

describe('pairing by code in the Hubs view, without a cloud account', () => {
  it('pastes a pairing text, shows the fingerprint to compare with a countdown, and connects once the Hub approves', async () => {
    const rig = hubRig(cleanups);
    const hub = rig.issueCode();
    const { store, root } = await renderSignedOut({ connectWss: rig.connectTransport });
    // Signed out, the pairing card still takes a pairing text.
    expect(root.textContent).toContain(t('auth.signInTitle'));

    await pastePairing(root, rig.offerLink());
    await until(() => root.querySelector('.pair-fingerprint') !== null);
    const keys = (await store.getDeviceKeys(LOCAL_ACCOUNT_ID))!;
    expect(root.querySelector('.pair-fingerprint')!.textContent).toBe(keyFingerprint(keys.noisePublicKeyRaw));
    expect(hub.claimFingerprint).toBe(keyFingerprint(keys.noisePublicKeyRaw));
    expect(root.textContent).toContain(t('pair.waitingApproval', { hub: 'Lab Hub' }));
    expect(root.querySelector('.pair-countdown')!.textContent).toMatch(/\d+:\d\d/);
    expect(buttonByText(root, t('pair.cancel'))).toBeDefined();

    await act(async () => {
      await hub.approve();
    });
    await until(() => root.textContent!.includes(t('pair.paired', { hub: 'Lab Hub' })));
    expect(root.querySelector('.pair-fingerprint')).toBeNull();
    // The Hub is listed as paired directly, active in the local namespace, and connected.
    expect(root.textContent).toContain(t('hubs.direct'));
    expect(root.textContent).toContain(`${LOCAL_ACCOUNT_ID} / ${rig.identity.hubId}`);
    expect(root.textContent).toContain(`Pinned Hub key: ${keyFingerprint(base64UrlDecode(rig.offer().key))}`);
    await until(() => useMobileStore.getState().connectionStatus === 'connected');
    expect(useMobileStore.getState().activeHubId).toBe(rig.identity.hubId);
    expect(await store.listPairingsForAccount(LOCAL_ACCOUNT_ID)).toHaveLength(1);
  });

  it('cancels a pairing waiting for approval', async () => {
    const rig = hubRig(cleanups);
    const hub = rig.issueCode();
    const { store, root } = await renderSignedOut({ connectWss: rig.connectTransport });
    await pastePairing(root, rig.offerLink());
    await until(() => root.querySelector('.pair-fingerprint') !== null);

    await act(async () => {
      buttonByText(root, t('pair.cancel'))!.click();
    });
    await until(() => root.textContent!.includes(t('pair.cancelled')));
    expect(root.querySelector('.pair-fingerprint')).toBeNull();
    expect(root.querySelector('.error-text')).toBeNull();
    // The phone ends its pairing session; the claim stays for the administrator.
    await until(() => rig.server.activeSessionCount === 0);
    expect(hub.view().state).toBe('claimed');
    expect(await store.listPairingsForAccount(LOCAL_ACCOUNT_ID)).toEqual([]);
  });

  it('says why a pairing cannot start: a self-signed-only Hub, a cloud payload while signed out', async () => {
    const rig = hubRig(cleanups);
    const { root } = await renderSignedOut({ connectWss: rig.connectTransport });
    const pinnedOnly = rig.offerLink(rig.offer({ wss: [{ url: 'wss://192.0.2.7:8443/hublink', pin: `sha256/${'A'.repeat(43)}=` }] }));
    await pastePairing(root, pinnedOnly);
    await until(() => root.textContent!.includes(t('pair.error.untrusted_certificate')));
    expect(rig.urls).toEqual([]);

    const v1 = JSON.stringify({
      v: 1,
      sessionId: 'pair_1',
      hubId: 'hub_1',
      hubPubkey: base64UrlEncode(new Uint8Array(32).fill(7)),
      credential: 'cred',
      challenge: 'chal',
      expiresAt: Date.now() + 60_000,
    });
    await pastePairing(root, v1);
    await until(() => root.textContent!.includes(t('pair.error.sign_in_required')));
  });

  it('has its own text in both locales for every code a pairing fails with', () => {
    const codes = [
      ...Object.values(PairingErrorCode),
      ...Object.values(PairingOfferErrorCode),
      ...Object.values(DirectPairingErrorCode).filter((c) => c !== DirectPairingErrorCode.Aborted && c !== DirectPairingErrorCode.Failed),
      'device_revoked',
      'device_unknown',
      'hub_pubkey_mismatch',
      'proto_mismatch',
    ];
    expect(Object.values(PairingErrorCode)).toHaveLength(12);
    for (const locale of ['en', 'zh-CN'] as const) {
      setLocale(locale);
      const generic = t('pair.error.generic', { message: 'x' });
      for (const code of codes) {
        const text = pairingErrorText(Object.assign(new Error('x'), { code }));
        expect([code, text === generic]).toEqual([code, false]);
      }
    }
  });
});
