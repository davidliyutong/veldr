import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { PairingErrorCode, keyFingerprint } from '../../../backend/shared/proto/hublink/pairing.ts';
import { PairingOfferErrorCode } from '../../../backend/shared/proto/pairing/offer.ts';
import { base64UrlDecode, base64UrlEncode } from '../../../backend/shared/push/hpke.ts';
import { App } from '../App.tsx';
import { DirectPairingErrorCode, MobileCloudClient, type CloudUser } from '../auth/index.ts';
import { en } from '../i18n/en.ts';
import { setLocale, t } from '../i18n/index.ts';
import { zhCN } from '../i18n/zh-CN.ts';
import { MobileActionUncertainError, type MobileOpsClient } from '../ops/index.ts';
import { useMobileStore } from '../state/mobileStore.ts';
import { APPEARANCE_KEY } from '../app/appearance.ts';
import { LAST_CHOSEN_HUB_KEY } from '../app/helpers.ts';
import { DEVICE_NAME_KEY } from '../ui/menu/PairPage.tsx';
import { LOCAL_ACCOUNT_ID, MemoryIndexedDbDriver, MobileNamespaceStore } from '../storage/index.ts';
import { pairingErrorText } from '../ui/pairingText.ts';
import { navigate } from '../app/navigation.ts';
import type { NavStack } from '../app/nav.ts';
import { pickCurtainForm } from '../../../web/src/components/terminalPreview/form.ts';
import { storage } from '../../../web/src/brand.ts';
import {
  CurtainMode,
  previewKey,
  TERMINAL_PREVIEW_STORAGE_KEY,
  useTerminalPreviewState,
} from '../../../web/src/components/terminalPreview/state.ts';
import { terminalComposerId } from '../../../web/src/components/terminalPreview/terminalComposer.ts';
import { draftOf, keepDraft } from '../../../web/src/conversation/composer/drafts.ts';
import { inputHistory, recordInput } from '../../../web/src/conversation/inputHistory.ts';
import type { ChatSource } from '../../../web/src/conversation/source.ts';
import { clientScope, scopedKey } from '../../../web/src/lib/clientScope.ts';
import { createFakeLink } from './fakeLink.ts';
import { hubRig, type Cleanups } from './hubRig.ts';
import { at, button, openRow, row, startAt } from './screens.ts';
import { teardown } from './teardown.ts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let mountedRoot: Root | null = null;
let container: HTMLDivElement | null = null;

const cleanups: Cleanups = [];

const DEV_USER: CloudUser = {
  id: 'acc_1',
  username: 'dev',
  email: 'dev@example.com',
  display_name: 'Dev',
  role: 'admin',
  status: 'active',
  totp_enabled: false,
  has_password: true,
  oidc_linked: false,
};

afterEach(() =>
  teardown(
    () => {
      const r = mountedRoot;
      mountedRoot = null;
      if (r) act(() => r.unmount());
    },
    () => {
      container?.remove();
      container = null;
    },
    () => setLocale('en'),
    () => useMobileStore.getState().resetNamespaceData(),
    () => localStorage.removeItem(DEVICE_NAME_KEY),
    () => localStorage.removeItem(LAST_CHOSEN_HUB_KEY),
    // Each cleanup runs, also after one that failed.
    () => teardown(...cleanups.splice(0).reverse()),
  ),
);

/** A cloud with no signed-in session. */
const signedOutCloud = () =>
  new MobileCloudClient({
    baseUrl: 'https://cloud.example.test',
    fetchImpl: async (input) => {
      if (String(input).endsWith('/api/info')) {
        return new Response(
          JSON.stringify({
            name: 'Cloud',
            version: '1.0.0',
            setup_required: false,
            oidc_enabled: false,
            oidc_button_label: 'Sign in with SSO',
            public_url: 'https://cloud.example.test',
            vapid_public_key: null,
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
    },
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

/** Sets a controlled input's value cleanly in React 19 + jsdom. */
async function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void> {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

/** Renders the app signed out on the menu's Hubs and pairing page. */
async function renderSignedOut(props: Partial<Parameters<typeof App>[0]> = {}, stack: NavStack = at({ page: 'menu', menu: 'hubs' })) {
  startAt(stack);
  useMobileStore.setState({
    locale: 'en',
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
    await Promise.resolve();
  });
  return { store, root: container };
}

/** Pastes text into the pairing field (the pairing page's) and submits it. */
async function pastePairing(root: HTMLElement, text: string): Promise<void> {
  if (!root.querySelector('#mobile-qr-payload')) act(() => navigate({ page: 'menu', menu: 'pair' }));
  const textarea = root.querySelector('#mobile-qr-payload') as HTMLTextAreaElement;
  await setInputValue(textarea, text);
  await act(async () => {
    textarea.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
}

const buttonByText = button;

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

  it('hydrates persisted uncertainActions after reload so Put aside & Send again work, and switches EN/zh-CN cleanly', async () => {
    const cloud = signedOutCloud();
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

    startAt(at({ page: 'uncertain' }));
    useMobileStore.setState({
      locale: 'en',
      account: DEV_USER,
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
    expect(opsClient!.getUncertainActions().length).toBe(2);

    // Attach a live link: "Send again" on the first asks first, then sends it, once.
    const live = createFakeLink();
    opsClient!.attachLink(live.link);
    const first = row(container, 'uncertain:u_reload_1')!;
    await act(async () => {
      button(first, t('uncertain.retryExplicit'))!.click();
    });
    expect(live.sent.length).toBe(0);
    const dialog = document.querySelector('.modal.dialog') as HTMLElement;
    expect(dialog.textContent).toContain('Approve terraform apply');
    await act(async () => {
      (dialog.querySelector('button.primary') as HTMLButtonElement).click();
      await Promise.resolve();
    });
    expect(live.sent.length).toBe(1);
    expect(live.sent[0]!.op).toBe('chat.approve');
    // It leaves the list, its row busy until the Hub answers, then says what came of it.
    expect(row(container, 'uncertain:u_reload_1')).toBeNull();
    const resent = () => row(container!, 'resent:u_reload_1')!;
    expect(resent().getAttribute('data-state')).toBe('sending');
    expect(resent().textContent).toContain(t('uncertain.sending'));
    await act(async () => live.sent[0]!.refuse('forbidden'));
    await until(() => resent().getAttribute('data-state') !== 'sending');
    expect(resent().textContent).toContain(t('uncertain.refused', { reason: t('error.forbidden') }));

    // "Put aside" on the second removes it, and so does the session's record; Undo puts it back.
    await act(async () => {
      button(row(container!, 'uncertain:u_reload_2')!, t('uncertain.dismiss'))!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(row(container, 'uncertain:u_reload_2')).toBeNull();
    expect(container.querySelector('[data-notice="put-aside"]')!.textContent).toContain(
      t('uncertain.putAside', { what: 'Ship release notes' }),
    );
    await until(() => true);
    expect((await store.getSession('acc_1', 'hub_1'))?.uncertainActions).toEqual([]);
    await act(async () => button(container!.querySelector('[data-notice="put-aside"]')!, t('uncertain.undo'))!.click());
    expect(row(container, 'uncertain:u_reload_2')).not.toBeNull();
    expect(opsClient!.getUncertainActions().map((a) => a.id)).toEqual(['u_reload_2']);
    await act(async () => {
      button(row(container!, 'uncertain:u_reload_2')!, t('uncertain.dismiss'))!.click();
      await Promise.resolve();
    });
    expect(row(container, 'uncertain:u_reload_2')).toBeNull();
    expect((await store.getSession('acc_1', 'hub_1'))?.uncertainActions).toEqual([]);

    // The menu's Appearance switches the language, and keeps it on this phone.
    act(() => navigate({ page: 'menu', menu: 'appearance' }));
    expect(container.textContent).toContain(t('appearance.language'));
    await act(async () => {
      (container!.querySelector('[role="radiogroup"][aria-label="Language"] [data-value="zh-CN"]') as HTMLButtonElement).click();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(container.textContent).toContain(zhCN['appearance.language']);
    expect(JSON.parse(localStorage.getItem(APPEARANCE_KEY)!)).toMatchObject({ language: 'zh-CN' });
    localStorage.removeItem(APPEARANCE_KEY);
  });

  it('the actions of unknown outcome open their place, and are put aside all at once only when held, with an Undo', async () => {
    const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    const records = [
      {
        id: 'u_t1',
        kind: 'terminal' as const,
        targetId: 't1',
        summary: 'ls^M',
        payload: { machineId: 'm1', terminal: 't1', data: 'ls\r' },
        sentAt: Date.now() - 120_000,
        disconnectedAt: Date.now() - 119_000,
      },
      {
        id: 'u_c1',
        kind: 'chat' as const,
        targetId: 'c1',
        summary: 'Ship release notes',
        payload: { machineId: 'm1', chatId: 'c1', text: 'Ship release notes' },
        sentAt: Date.now() - 60_000,
        disconnectedAt: Date.now() - 59_000,
      },
    ];
    await store.saveSession({
      accountId: 'acc_1',
      hubId: 'hub_1',
      leaseId: null,
      leaseToken: null,
      leaseExpiresAt: null,
      lastTransportKind: 'rtc',
      lastConnectedAt: 1000,
      uncertainActions: records,
    });
    startAt(at({ page: 'uncertain' }));
    useMobileStore.setState({
      locale: 'en',
      account: DEV_USER,
      activeHubId: 'hub_1',
      connectionStatus: 'connected',
      uncertainActions: [],
      terminalRecords: { m1: { t1: { address: 't1', state: 'live', title: 'build shell', cwd: '/w' } } },
    });
    let opsClient: MobileOpsClient | null = null;
    container = document.createElement('div');
    document.body.appendChild(container);
    mountedRoot = createRoot(container);
    await act(async () => {
      mountedRoot!.render(<App cloud={signedOutCloud()} store={store} onOpsClientReady={(c) => (opsClient = c)} />);
      await Promise.resolve();
      await Promise.resolve();
    });
    // Its row says where it went and when, never an id.
    const term = row(container, 'uncertain:u_t1')!;
    expect(term.textContent).toContain('build shell');
    expect(term.textContent).not.toContain('t1 ');
    expect(term.querySelector('.m-time')).not.toBeNull();

    // Put all aside: a tap says to hold, and puts nothing aside.
    const all = () => container!.querySelector('[data-action="dismiss-all"]') as HTMLButtonElement;
    await act(async () => {
      all().dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
      all().dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
      all().click();
    });
    expect(all().textContent).toContain(t('uncertain.holdDismissAll', { count: 2 }));
    expect(opsClient!.getUncertainActions()).toHaveLength(2);
    // Held: both go, with an Undo that puts both back.
    await act(async () => all().dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 })));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 760));
    });
    expect(opsClient!.getUncertainActions()).toHaveLength(0);
    expect(container.textContent).toContain(t('uncertain.none'));
    const notice = container.querySelector('[data-notice="put-aside"]')!;
    expect(notice.textContent).toContain(t('uncertain.putAsideAll', { count: 2 }));
    await act(async () => button(notice, t('uncertain.undo'))!.click());
    expect(opsClient!.getUncertainActions().map((a) => a.id)).toEqual(['u_t1', 'u_c1']);

    // A row opens its terminal, over the list: back leads to it again.
    await openRow(container, 'uncertain:u_t1');
    expect(useMobileStore.getState().nav).toEqual([
      { page: 'home' },
      { page: 'uncertain' },
      { page: 'terminal', machineId: 'm1', terminal: 't1' },
    ]);
  });

  it('prevents uncertainActions from leaking across Hub/Account switches in App + IndexedDB', async () => {
    const cloud = signedOutCloud();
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

    startAt(at({ page: 'hubSwitcher' }));
    useMobileStore.setState({
      locale: 'en',
      account: DEV_USER,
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

    // Switch to Hub Two in the Hub switcher.
    await openRow(container, 'hub:hub_2');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(useMobileStore.getState().activeHubId).toBe('hub_2');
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

    // The Hub's page names it, never by its or its account's ids.
    act(() => navigate({ page: 'menu', menu: 'hub', hubId: 'hub_2' }));
    expect(container.textContent).toContain('Hub Two');
    expect(container.textContent).not.toContain('hub_2');
    expect(container.textContent).not.toContain('acc_1');
  });

  it('keeps what the web UI’s modules hold by a terminal’s or a chat’s ids apart per Hub, and forgets a removed Hub’s', async () => {
    const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    const pairing = (hubId: string, hubName: string, fill: number) =>
      store.savePairing({
        accountId: 'acc_1',
        hubId,
        hubName,
        hubPubkey: base64UrlEncode(new Uint8Array(32).fill(fill)),
        deviceId: 'dev_1',
        deviceName: 'Phone',
        directEndpoints: [],
        pushRoutingId: null,
        pushPubkey: null,
        pairedAt: fill,
        revoked: false,
      });
    const p1 = await pairing('hub_1', 'Hub One', 1);
    const p2 = await pairing('hub_2', 'Hub Two', 2);
    startAt(at({ page: 'menu', menu: 'hub', hubId: 'hub_1' }));
    useMobileStore.setState({
      locale: 'en',
      account: DEV_USER,
      pairings: [p1, p2],
      activeHubId: 'hub_1',
      connectionStatus: 'disconnected',
      uncertainActions: [],
    });
    useTerminalPreviewState.getState().resetAll();
    container = document.createElement('div');
    document.body.appendChild(container);
    mountedRoot = createRoot(container);
    await act(async () => {
      mountedRoot!.render(<App cloud={signedOutCloud()} store={store} autoConnect={false} />);
      await Promise.resolve();
    });

    // Hub One's terminal t1 on machine local: its preview's form, its Send to
    // Terminal bar's input, a chat's draft.
    expect(clientScope()).toBe('acc_1/hub_1');
    const chat = (): ChatSource => ({ id: scopedKey('c1') }) as ChatSource;
    pickCurtainForm('local', 't1', CurtainMode.Cli);
    recordInput(terminalComposerId('local', 't1'), 'hub one secret');
    keepDraft(chat(), { text: 'hub one draft', attachments: [], attachedFiles: [], mentions: [] }, false);
    const hub1Form = previewKey('local', 't1');

    // Hub Two has a machine and a terminal of the same ids: none of it.
    act(() => useMobileStore.getState().setActiveHub('hub_2'));
    expect(clientScope()).toBe('acc_1/hub_2');
    expect(useTerminalPreviewState.getState().panes[previewKey('local', 't1')]).toBeUndefined();
    expect(inputHistory(terminalComposerId('local', 't1'))).toEqual([]);
    expect(draftOf(chat()).text).toBe('');
    pickCurtainForm('local', 't1', CurtainMode.Fullscreen);
    recordInput(terminalComposerId('local', 't1'), 'hub two input');

    // Back on Hub One, its own again.
    act(() => useMobileStore.getState().setActiveHub('hub_1'));
    expect(useTerminalPreviewState.getState().panes[previewKey('local', 't1')]?.mode).toBe(CurtainMode.Cli);
    expect(inputHistory(terminalComposerId('local', 't1'))).toEqual(['hub one secret']);
    expect(draftOf(chat()).text).toBe('hub one draft');

    // Removing Hub One forgets its; Hub Two's stays.
    await act(async () => {
      useMobileStore.getState().setActiveHub('hub_2');
      await Promise.resolve();
    });
    act(() => navigate({ page: 'menu', menu: 'hub', hubId: 'hub_1' }));
    await openRow(container!, 'remove');
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('button.primary.danger')!.click();
      await Promise.resolve();
    });
    await until(() => useMobileStore.getState().pairings.length === 1);
    expect(useTerminalPreviewState.getState().panes[hub1Form]).toBeUndefined();
    const stored = Object.keys(JSON.parse(storage.get(TERMINAL_PREVIEW_STORAGE_KEY) ?? '{}') as object);
    expect(stored).toEqual([previewKey('local', 't1')]);
    expect(useTerminalPreviewState.getState().panes[previewKey('local', 't1')]?.mode).toBe(CurtainMode.Fullscreen);
    expect(inputHistory(terminalComposerId('local', 't1'))).toEqual(['hub two input']);
    act(() => useMobileStore.setState({ activeHubId: 'hub_1', pairings: [p1, p2] }));
    expect(inputHistory(terminalComposerId('local', 't1'))).toEqual([]);
    expect(draftOf(chat()).text).toBe('');
  });

  it('polls QR pairing confirmation in UI until confirmed and pins the Hub public key', async () => {
    const hubPubkey = base64UrlEncode(new Uint8Array(32).fill(0x55));
    const expiresAt = Date.now() + 5 * 60_000;
    let pollCalls = 0;

    const cloud = new MobileCloudClient({
      baseUrl: 'https://cloud.example.test',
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
    startAt(at({ page: 'menu', menu: 'pair' }));
    useMobileStore.setState({
      locale: 'en',
      account: DEV_USER,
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
    await setInputValue(textarea, qrJson);

    const form = textarea.closest('form')!;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    // The device's keys are made (WebCrypto) before the claim and the polls:
    // waited out, however long a loaded machine takes, not for a fixed time.
    await until(() => container!.textContent?.includes(t('pair.confirmed')) === true);

    expect(pollCalls).toBe(2);
    const pinned = await store.getPairing('acc_1', 'hub_new');
    expect(pinned?.hubPubkey).toBe(hubPubkey);
    expect(pinned?.deviceId).toBe('dev_ui_99');
  });
});

describe('Cloud Auth (Password + TOTP 2FA + OIDC SSO), Published Hubs & No-Cloud Mode', () => {
  it('supports password login -> TOTP 2FA -> published hubs + account link, OIDC redirect, and sign out', async () => {
    const publishedHubPub = base64UrlEncode(new Uint8Array(32).fill(0x77));
    const user: CloudUser = {
      id: 'usr_1',
      username: 'alice',
      email: 'alice@example.com',
      display_name: 'Alice Chen',
      role: 'admin',
      status: 'active',
      totp_enabled: true,
      has_password: true,
      oidc_linked: true,
    };

    let state: 'out' | 'mfa' | 'in' = 'out';
    let directoryCalls = 0;
    let logoutCalls = 0;

    const cloud = new MobileCloudClient({
      baseUrl: 'https://cloud.selfhost.test',
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';

        if (method === 'GET' && url.endsWith('/api/info')) {
          return new Response(
            JSON.stringify({
              name: 'My Cloud',
              version: '1.0.0',
              setup_required: false,
              oidc_enabled: true,
              oidc_button_label: 'Continue with Corp SSO',
              public_url: 'https://cloud.selfhost.test',
              vapid_public_key: 'BTestVapidKeyFromApiInfo',
            }),
            { status: 200 },
          );
        }
        if (method === 'GET' && url.endsWith('/api/auth/me')) {
          if (state === 'out') return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
          return new Response(JSON.stringify({ user, mfa_pending: state === 'mfa' }), { status: 200 });
        }
        if (method === 'POST' && url.endsWith('/api/auth/login')) {
          const body = JSON.parse(String(init?.body)) as { username: string; password: string };
          expect(body).toEqual({ username: 'alice', password: 's3cret-password' });
          state = 'mfa';
          return new Response(JSON.stringify({ user, mfa_required: true }), { status: 200 });
        }
        if (method === 'POST' && url.endsWith('/api/auth/mfa')) {
          const body = JSON.parse(String(init?.body)) as { code: string };
          expect(body).toEqual({ code: '123456' });
          state = 'in';
          return new Response(JSON.stringify({ user }), { status: 200 });
        }
        if (method === 'POST' && url.endsWith('/api/auth/logout')) {
          logoutCalls++;
          state = 'out';
          return new Response(null, { status: 204 });
        }
        if (method === 'GET' && url.endsWith('/v1/directory/hubs')) {
          directoryCalls++;
          return new Response(
            JSON.stringify({
              hubs: [
                {
                  hubId: 'hub_gpu_01',
                  name: 'GPU Workstation',
                  hubPubkey: publishedHubPub,
                  published: true,
                  endpoints: [],
                  version: '1.2.0',
                  online: true,
                  lastSeenAt: Date.now(),
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 });
      },
    });

    const navigated: string[] = [];
    const { root } = await renderSignedOut({
      cloud,
      navigate: (url) => navigated.push(url),
    });

    // Wait for /api/info to render the OIDC SSO button with custom label
    await until(() => root.textContent!.includes('Continue with Corp SSO'));
    expect(root.querySelector('#mobile-auth-username')).not.toBeNull();
    expect(root.querySelector('#mobile-auth-password')).not.toBeNull();

    // Clicking OIDC SSO triggers top-level browser redirect to /api/auth/oidc/start?redirect=...
    await act(async () => {
      buttonByText(root, 'Continue with Corp SSO')!.click();
    });
    expect(navigated).toEqual([
      `https://cloud.selfhost.test/api/auth/oidc/start?redirect=${encodeURIComponent(`${window.location.origin}/`)}`,
    ]);

    // Step 1: Username + password login returns mfa_required: true -> TOTP step renders
    await setInputValue(root.querySelector('#mobile-auth-username') as HTMLInputElement, 'alice');
    await setInputValue(root.querySelector('#mobile-auth-password') as HTMLInputElement, 's3cret-password');
    await act(async () => {
      root
        .querySelector('#mobile-auth-username')!
        .closest('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });

    await until(() => root.querySelector('#mobile-auth-mfa-code') !== null);
    expect(root.textContent).toContain(t('auth.mfaTitle'));
    expect(directoryCalls).toBe(0);

    // Step 2: Submit TOTP code -> signed in, settings link & published hubs shown!
    await setInputValue(root.querySelector('#mobile-auth-mfa-code') as HTMLInputElement, '123456');
    await act(async () => {
      root
        .querySelector('#mobile-auth-mfa-code')!
        .closest('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });

    await until(() => root.textContent!.includes('GPU Workstation'));
    expect(root.textContent).toContain('Alice Chen');
    expect(root.textContent).toContain('alice@example.com');
    const settingsLink = root.querySelector('a[href="https://cloud.selfhost.test/settings"]') as HTMLAnchorElement | null;
    expect(settingsLink).not.toBeNull();
    expect(settingsLink!.textContent).toContain(t('auth.manageAccount'));

    const publishedCard = root.querySelector('[data-testid="published-hubs-card"]');
    expect(publishedCard).not.toBeNull();
    expect(publishedCard!.textContent).toContain('GPU Workstation');
    expect(publishedCard!.textContent).toContain(t('hubs.online'));

    // Sign out asks first, naming what it does, the keyboard on Cancel;
    // then it clears account and published hubs cleanly.
    await act(async () => {
      buttonByText(root, t('auth.signOut'))!.click();
      await Promise.resolve();
    });
    const confirm = document.querySelector('[data-dialog="sign-out"]') as HTMLElement;
    expect(confirm.textContent).toContain(t('auth.signOutBody'));
    expect(document.activeElement?.textContent).toBe(t('dialog.cancel'));
    expect(logoutCalls).toBe(0);
    await act(async () => {
      buttonByText(confirm, t('auth.signOut'))!.click();
      await Promise.resolve();
    });
    await until(() => root.querySelector('#mobile-auth-username') !== null);
    expect(logoutCalls).toBe(1);
    expect(root.querySelector('[data-testid="published-hubs-card"]')).toBeNull();
  });

  it('resumes TOTP 2FA verification step automatically when GET /api/auth/me reports mfa_pending and cancels cleanly', async () => {
    let logoutCalled = 0;
    const cloud = new MobileCloudClient({
      baseUrl: 'https://cloud.selfhost.test',
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url.endsWith('/api/info')) {
          return new Response(
            JSON.stringify({
              name: 'My Cloud',
              version: '1.0.0',
              setup_required: false,
              oidc_enabled: false,
              oidc_button_label: 'SSO',
              public_url: 'https://cloud.selfhost.test',
              vapid_public_key: null,
            }),
            { status: 200 },
          );
        }
        if (url.endsWith('/api/auth/me')) {
          return new Response(JSON.stringify({ user: { ...DEV_USER, totp_enabled: true }, mfa_pending: true }), { status: 200 });
        }
        if (method === 'POST' && url.endsWith('/api/auth/logout')) {
          logoutCalled++;
          return new Response(null, { status: 204 });
        }
        return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 });
      },
    });

    const { root } = await renderSignedOut({ cloud });
    await until(() => root.querySelector('#mobile-auth-mfa-code') !== null);
    expect(root.textContent).toContain(t('auth.mfaTitle'));

    // Cancelling MFA clears the pending session and returns to username/password login
    await act(async () => {
      buttonByText(root, t('auth.mfaCancel'))!.click();
      await Promise.resolve();
    });
    await until(() => root.querySelector('#mobile-auth-username') !== null);
    expect(logoutCalled).toBe(1);
  });

  it('signs in directly with password when mfa_required is false', async () => {
    const cloud = new MobileCloudClient({
      baseUrl: 'https://cloud.selfhost.test',
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (method === 'GET' && url.endsWith('/api/info')) {
          return new Response(
            JSON.stringify({
              name: 'My Cloud',
              version: '1.0.0',
              setup_required: false,
              oidc_enabled: false,
              oidc_button_label: 'SSO',
              public_url: 'https://cloud.selfhost.test',
              vapid_public_key: null,
            }),
            { status: 200 },
          );
        }
        if (method === 'POST' && url.endsWith('/api/auth/login')) {
          return new Response(JSON.stringify({ user: DEV_USER, mfa_required: false }), { status: 200 });
        }
        if (method === 'GET' && url.endsWith('/v1/directory/hubs')) {
          return new Response(JSON.stringify({ hubs: [] }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
      },
    });

    const { root } = await renderSignedOut({ cloud });
    await setInputValue(root.querySelector('#mobile-auth-username') as HTMLInputElement, 'dev@example.com');
    await setInputValue(root.querySelector('#mobile-auth-password') as HTMLInputElement, 'pw-123456');
    await act(async () => {
      root
        .querySelector('#mobile-auth-username')!
        .closest('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });

    await until(() => root.textContent!.includes(t('auth.signedInAs', { user: 'Dev' })));
    expect(root.querySelector('#mobile-auth-mfa-code')).toBeNull();
    expect(root.querySelector('a[href="https://cloud.selfhost.test/settings"]')).not.toBeNull();
  });

  it('hides the Cloud Sign-In card cleanly when Cloud is disabled (cloud=null or runtime config returns null) and supports direct WSS pairing', async () => {
    const rig = hubRig(cleanups);
    const hub = rig.issueCode();

    const { root, store } = await renderSignedOut({
      cloud: undefined,
      loadConfig: async () => ({ cloudUrl: null }),
      connectWss: rig.connectTransport,
    });

    // Cloud Sign-In card must not render in direct WSS-only mode
    expect(root.querySelector('[data-testid="cloud-auth-card"]')).toBeNull();
    expect(root.textContent).not.toContain(t('auth.cloudTitle'));
    expect(row(root, 'pair')!.textContent).toContain(t('hubs.pairNew'));

    // Pasting a v1 cloud QR payload explains Cloud is not configured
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
    await until(() => root.textContent!.includes(t('pair.error.cloud_unavailable')));

    // Direct v2 WSS pairing offer works seamlessly with no Cloud configured
    await pastePairing(root, rig.offerLink());
    await until(() => root.querySelector('.pair-fingerprint') !== null);
    await act(async () => {
      await hub.approve();
    });
    await until(() => root.textContent!.includes(t('pair.paired', { hub: 'Lab Hub' })));
    await until(() => useMobileStore.getState().connectionStatus === 'connected');
    expect(await store.listPairingsForAccount(LOCAL_ACCOUNT_ID)).toHaveLength(1);
  });

  it('wires vapid_public_key dynamically from GET /api/info into PushManager.subscribe and Cloud registration', async () => {
    const vapidKp = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
    const vapidRaw = new Uint8Array(await crypto.subtle.exportKey('raw', vapidKp.publicKey));
    const vapidB64Url = base64UrlEncode(vapidRaw);
    const hubPub = base64UrlEncode(new Uint8Array(32).fill(0x99));
    let pushRegisterCalls = 0;

    const cloud = new MobileCloudClient({
      baseUrl: 'https://cloud.selfhost.test',
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url.endsWith('/api/info')) {
          return new Response(
            JSON.stringify({
              name: 'My Cloud',
              version: '1.0.0',
              setup_required: false,
              oidc_enabled: false,
              oidc_button_label: 'SSO',
              public_url: 'https://cloud.selfhost.test',
              vapid_public_key: vapidB64Url,
            }),
            { status: 200 },
          );
        }
        if (url.endsWith('/api/auth/me')) {
          return new Response(JSON.stringify({ user: DEV_USER, mfa_pending: false }), { status: 200 });
        }
        if (url.endsWith('/v1/directory/hubs')) {
          return new Response(JSON.stringify({ hubs: [] }), { status: 200 });
        }
        if (method === 'POST' && url.endsWith('/v1/push/subscriptions')) {
          pushRegisterCalls++;
          expect(init?.credentials).toBe('include');
          return new Response(
            JSON.stringify({
              subscription: {
                routingId: 'rt_from_info_1',
                accountId: DEV_USER.id,
                deviceId: 'dev_1',
                hubId: 'hub_push_1',
                endpoint: 'https://push.example.test/sub1',
                disabledAt: null,
              },
            }),
            { status: 201 },
          );
        }
        return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 });
      },
    });

    const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    await store.savePairing({
      accountId: DEV_USER.id,
      hubId: 'hub_push_1',
      hubName: 'Push Hub',
      hubPubkey: hubPub,
      deviceId: 'dev_1',
      deviceName: 'Phone',
      directEndpoints: [],
      pushRoutingId: null,
      pushPubkey: null,
      pairedAt: 100,
      revoked: false,
    });

    // Stub browser Push APIs cleanly for this test only
    let subscribedKey: Uint8Array | null = null;
    const p256dh = new Uint8Array(65);
    p256dh[0] = 0x04;
    const authBytes = new Uint8Array(16).fill(9);
    const origNotification = globalThis.Notification;
    const origPushManager = (window as unknown as { PushManager?: unknown }).PushManager;
    const origSw = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker');
    Object.defineProperty(globalThis, 'Notification', {
      configurable: true,
      value: { permission: 'granted', requestPermission: async () => 'granted' },
    });
    Object.defineProperty(window, 'PushManager', { configurable: true, value: function PushManager() {} });
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        register: async () => ({
          pushManager: {
            getSubscription: async () => null,
            subscribe: async (opts: { applicationServerKey: Uint8Array }) => {
              subscribedKey = opts.applicationServerKey;
              return {
                endpoint: 'https://push.example.test/sub1',
                getKey: (name: 'p256dh' | 'auth') => (name === 'p256dh' ? p256dh.buffer : authBytes.buffer),
                unsubscribe: async () => true,
              };
            },
          },
        }),
      },
    });
    cleanups.push(() => {
      Object.defineProperty(globalThis, 'Notification', { configurable: true, value: origNotification });
      if (origPushManager === undefined) delete (window as unknown as { PushManager?: unknown }).PushManager;
      else Object.defineProperty(window, 'PushManager', { configurable: true, value: origPushManager });
      if (origSw) Object.defineProperty(navigator, 'serviceWorker', origSw);
      else delete (navigator as unknown as { serviceWorker?: unknown }).serviceWorker;
    });

    startAt(at({ page: 'menu', menu: 'notifications' }));
    useMobileStore.setState({
      locale: 'en',
      account: null,
      pairings: [],
      activeHubId: null,
      connectionStatus: 'disconnected',
      uncertainActions: [],
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    mountedRoot = createRoot(container);
    await act(async () => {
      mountedRoot!.render(<App cloud={cloud} store={store} />);
      await Promise.resolve();
    });

    // Wait for /api/info + /api/auth/me -> the Hub's lock-screen switch becomes usable without passing vapidPublicKey prop!
    const pushSwitch = () =>
      container!.querySelector(
        `[role="switch"][aria-label="${t('push.lockScreenNamed', { hub: 'Push Hub' })}"]`,
      ) as HTMLButtonElement | null;
    await until(() => pushSwitch() !== null && !pushSwitch()!.disabled);
    expect(pushSwitch()!.getAttribute('aria-checked')).toBe('false');

    await act(async () => {
      pushSwitch()!.click();
      await Promise.resolve();
    });

    await until(() => pushRegisterCalls === 1);
    expect(subscribedKey).not.toBeNull();
    expect(base64UrlEncode(subscribedKey!)).toBe(vapidB64Url);
    expect((await store.getPairing(DEV_USER.id, 'hub_push_1'))?.pushRoutingId).toBe('rt_from_info_1');
    await until(() => pushSwitch()!.getAttribute('aria-checked') === 'true');
  });
});

describe('pairing by code, without a cloud account', () => {
  it('pastes a pairing text, shows the fingerprint to compare with a countdown, and connects once the Hub approves', async () => {
    const rig = hubRig(cleanups);
    const hub = rig.issueCode();
    const { store, root } = await renderSignedOut({ connectWss: rig.connectTransport });
    // Signed out, the pairing page still takes a pairing text.
    expect(root.querySelector('#mobile-auth-username')).not.toBeNull();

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
    // The Hub's page: named, paired directly, its key pinned, and connected; never its id.
    act(() => navigate({ page: 'menu', menu: 'hub', hubId: rig.identity.hubId }));
    expect(row(root, 'name')!.textContent).toContain('Lab Hub');
    expect(root.textContent).toContain(t('hubs.direct'));
    expect(root.textContent).not.toContain(rig.identity.hubId);
    expect(row(root, 'key')!.textContent).toContain(keyFingerprint(base64UrlDecode(rig.offer().key)));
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

  it('aborts an in-flight pairing on PairPage unmount so a later approval never switches the active Hub', async () => {
    const rig = hubRig(cleanups);
    const hub = rig.issueCode();
    const { store, root } = await renderSignedOut({ connectWss: rig.connectTransport });
    await pastePairing(root, rig.offerLink());
    await until(() => root.querySelector('.pair-fingerprint') !== null);

    // Leave PairPage while waiting for approval: unmounting aborts the pairing.
    act(() => navigate({ page: 'menu', menu: 'hubs' }));
    await until(() => rig.server.activeSessionCount === 0);

    // Approving afterwards must not create a pairing or switch the active Hub.
    await act(async () => {
      await hub.approve();
    });
    expect(await store.listPairingsForAccount(LOCAL_ACCOUNT_ID)).toEqual([]);
    expect(useMobileStore.getState().activeHubId).toBeNull();
  });

  it('remembers the pairing device name in localStorage across PairPage remounts', async () => {
    const rig = hubRig(cleanups);
    const { root } = await renderSignedOut({ connectWss: rig.connectTransport });
    act(() => navigate({ page: 'menu', menu: 'pair' }));
    const input = root.querySelector('#mobile-qr-device') as HTMLInputElement;
    const payload = root.querySelector('#mobile-qr-payload') as HTMLTextAreaElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'My Pocket iPhone');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(payload, 'not-a-valid-offer');
      payload.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      (root.querySelector('form button[type="submit"]') as HTMLButtonElement).click();
    });
    expect(localStorage.getItem(DEVICE_NAME_KEY)).toBe('My Pocket iPhone');

    // Navigate away and back to PairPage: saved device name is restored.
    act(() => navigate({ page: 'menu', menu: 'hubs' }));
    act(() => navigate({ page: 'menu', menu: 'pair' }));
    expect((root.querySelector('#mobile-qr-device') as HTMLInputElement).value).toBe('My Pocket iPhone');
  });

  it('preserves published Cloud hubs on refresh failure with an error note, opens PairPage on unpaired hub tap, and copies pinned key on HubPage', async () => {
    const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    const pubkey = base64UrlEncode(new Uint8Array(32).fill(9));
    await store.savePairing({
      accountId: DEV_USER.id,
      hubId: 'hub_paired',
      hubName: 'Work Hub',
      hubPubkey: pubkey,
      deviceId: 'dev_1',
      deviceName: 'Phone',
      directEndpoints: [],
      pushRoutingId: null,
      pushPubkey: null,
      pairedAt: 1,
      revoked: false,
    });
    let failDirectory = false;
    const cloud = new MobileCloudClient({
      baseUrl: 'https://cloud.example.test',
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith('/api/info')) return Response.json({ name: 'Cloud', version: '1', setup_required: false });
        if (url.endsWith('/api/auth/me')) return Response.json({ user: DEV_USER });
        if (url.endsWith('/v1/directory/hubs')) {
          if (failDirectory) return Response.json({ error: 'timeout' }, { status: 504 });
          return Response.json({
            hubs: [
              {
                hubId: 'hub_paired',
                name: 'Work Hub',
                hubPubkey: pubkey,
                published: true,
                endpoints: [],
                version: '1',
                online: true,
                lastSeenAt: 1,
              },
              {
                hubId: 'hub_unpaired',
                name: 'Lab Hub',
                hubPubkey: pubkey,
                published: true,
                endpoints: [],
                version: '1',
                online: true,
                lastSeenAt: 1,
              },
            ],
          });
        }
        return Response.json({ error: 'not_found' }, { status: 404 });
      },
    });

    startAt(at({ page: 'menu', menu: 'hubs' }));
    useMobileStore.setState({
      locale: 'en',
      account: null,
      pairings: [],
      activeHubId: null,
      connectionStatus: 'disconnected',
      uncertainActions: [],
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    mountedRoot = createRoot(container);
    await act(async () => {
      mountedRoot!.render(<App cloud={cloud} store={store} autoConnect={false} />);
      await Promise.resolve();
    });
    await until(() => row(container!, 'published:hub_unpaired') !== null);

    // Refresh failure keeps existing list and shows error note.
    failDirectory = true;
    await act(async () => {
      button(container!, t('hubs.refresh'))!.click();
      await Promise.resolve();
    });
    await until(() => container!.textContent!.includes(t('error.timeout')));
    expect(row(container!, 'published:hub_unpaired')).not.toBeNull();

    // Tapping unpaired published hub opens PairPage.
    await act(async () => {
      (row(container!, 'published:hub_unpaired')!.querySelector('.ui-row-main') as HTMLButtonElement).click();
    });
    expect(useMobileStore.getState().nav.at(-1)).toEqual({ page: 'menu', menu: 'pair' });

    // On HubPage, tapping the pinned key fingerprint row copies it and shows feedback.
    let copied = '';
    const origClip = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text: string) => void (copied = text) },
    });
    cleanups.push(() => {
      if (origClip) Object.defineProperty(navigator, 'clipboard', origClip);
      else delete (navigator as unknown as { clipboard?: unknown }).clipboard;
    });
    act(() => navigate({ page: 'menu', menu: 'hub', hubId: 'hub_paired' }));
    await until(() => row(container!, 'key') !== null);
    await act(async () => {
      (row(container!, 'key')!.querySelector('.ui-row-main') as HTMLButtonElement).click();
      await Promise.resolve();
    });
    expect(copied).toBe(keyFingerprint(base64UrlDecode(pubkey)));
    expect(row(container!, 'key')!.textContent).toContain(t('session.copied'));
  });

  it('dismisses session queueError and resets it when switching to another session', async () => {
    const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    let ops: MobileOpsClient | null = null;
    startAt(at({ page: 'chat', machineId: 'm1', chatId: 'c1' }));
    useMobileStore.setState({
      locale: 'en',
      account: null,
      pairings: [],
      activeHubId: 'hub_err',
      connectionStatus: 'disconnected',
      uncertainActions: [],
      machines: [{ id: 'm1', label: 'Studio', kind: 'local', status: 'ready' }],
      chatStates: {
        m1: {
          c1: {
            id: 'c1',
            kind: 'claude',
            title: 'One',
            cwd: '/w/app',
            state: 'working',
            status: 'working',
            unread: false,
            updated: new Date().toISOString(),
            seq: 1,
          },
          c2: {
            id: 'c2',
            kind: 'claude',
            title: 'Two',
            cwd: '/w/app',
            state: 'idle',
            status: 'idle',
            unread: false,
            updated: new Date().toISOString(),
            seq: 1,
          },
        },
      },
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    mountedRoot = createRoot(container);
    await act(async () => {
      mountedRoot!.render(<App cloud={null} store={store} autoConnect={false} onOpsClientReady={(c) => (ops = c)} />);
    });
    const fake = createFakeLink();
    act(() => {
      ops!.attachLink(fake.link);
      useMobileStore.getState().setConnection({ status: 'connected' });
    });

    // Trigger a queueError via ChatSessionMenu -> Stop the turn failing.
    act(() => navigate({ page: 'sessionMenu' }));
    await until(() => container!.querySelector('[data-action="stop"]') !== null);
    await act(async () => {
      (container!.querySelector('[data-action="stop"] .ui-row-main') as HTMLButtonElement).click();
    });
    const cancelOp = fake.sent.find((s) => s.op === 'chat.cancel')!;
    await act(async () => {
      cancelOp.lose('disconnected');
      await Promise.resolve();
    });
    await until(() => container!.querySelector('.m-session-error') !== null);
    expect(container!.querySelector('.m-session-error')!.textContent).toContain(t('error.outcome_unknown'));

    // Dismiss button clears it.
    await act(async () => {
      (container!.querySelector('.m-session-error button') as HTMLButtonElement).click();
    });
    expect(container!.querySelector('.m-session-error')).toBeNull();

    // Trigger again, then switch to chat c2: queueError resets automatically.
    await until(() => useMobileStore.getState().nav.at(-1)?.page === 'chat');
    act(() => navigate({ page: 'sessionMenu' }));
    await until(() => container!.querySelector('[data-action="stop"]') !== null);
    await act(async () => {
      (container!.querySelector('[data-action="stop"] .ui-row-main') as HTMLButtonElement).click();
    });
    const cancelOp2 = fake.sent.filter((s) => s.op === 'chat.cancel').at(-1)!;
    await act(async () => {
      cancelOp2.lose('disconnected');
      await Promise.resolve();
    });
    await until(() => container!.querySelector('.m-session-error') !== null);
    act(() => navigate({ page: 'chat', machineId: 'm1', chatId: 'c2' }));
    await until(() => container!.querySelector('.m-session-error') === null);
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
      'handshake_closed',
      'handshake_timeout',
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
