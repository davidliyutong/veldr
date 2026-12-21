import { dispatchInput } from '@workspace/ui/testing/input';
import { act } from 'react';
import { appFixture, attachFakeLink, setInputValue } from './appFixture.tsx';
import { afterEach, describe, expect, it, vi } from 'vitest';

// The terminal page's emulator in jsdom (vtStage.ts).
vi.mock('@workspace/terminal/vt/module', async (a) => (await import('./vtStage.ts')).moduleMock(a));
vi.mock('@workspace/terminal/vt/atlas', async (a) => (await import('./vtStage.ts')).atlasMock(a));
vi.mock('@workspace/terminal/vt/renderer', async (a) => (await import('./vtStage.ts')).rendererMock(a));
import { PairingErrorCode, keyFingerprint } from '../../../backend/shared/proto/pairing/request.ts';
import { PairingOfferErrorCode } from '../../../backend/shared/proto/pairing/offer.ts';
import { base64UrlDecode, base64UrlEncode } from '../../../backend/shared/push/hpke.ts';
import type { MobileAppProps } from '../App.tsx';
import { DirectPairingErrorCode, MobileCloudClient, type CloudServerInfo, type CloudUser } from '../auth/index.ts';
import { en } from '../i18n/en.ts';
import { kitZhCN } from '@workspace/ui/kit.zh-CN';
import { setLocale, t } from '../i18n/index.ts';
import { zhCN } from '../i18n/zh-CN.ts';
import { MobileActionUncertainError } from '../ops/index.ts';
import { useMobileStore } from '../state/mobileStore.ts';
import { APPEARANCE_KEY } from '../app/appearance.ts';
import { LAST_CHOSEN_HUB_KEY, preferredPairing, writeLastChosenHubId } from '../app/helpers.ts';
import { hubLabel } from '../model/hubName.ts';
import { DEVICE_NAME_KEY } from '../ui/menu/PairPage.tsx';
import { LOCAL_ACCOUNT_ID, MemoryIndexedDbDriver, MobileNamespaceStore, type HubPairingRecord } from '../storage/index.ts';
import { pairingErrorText } from '../ui/pairingText.ts';
import { navigate } from '../app/navigation.ts';
import type { NavStack } from '../app/nav.ts';
import { pickCurtainForm } from '@workspace/session-views/terminalPreview/form';
import { storage } from '@workspace/client-core/brand';
import {
  CurtainMode,
  previewKey,
  TERMINAL_PREVIEW_STORAGE_KEY,
  useTerminalPreviewState,
} from '@workspace/session-views/terminalPreview/state';
import { terminalComposerId } from '@workspace/session-views/terminalPreview/terminalComposer';
import { draftOf, keepDraft } from '@workspace/conversation/drafts';
import { inputHistory, recordInput } from '@workspace/conversation/inputHistory';
import type { ChatSource } from '@workspace/conversation/source';
import { activeNamespace, hubScope } from '../state/pairing.ts';
import { clientScope, scopedKey } from '@workspace/client-core/clientScope';
import { createFakeLink } from './fakeLink.ts';
import { hubRig, type Cleanups } from './hubRig.ts';
import { at, button, elapse, flushAct, hold, openRow, row, startAt, until, useFakeClock } from './screens.ts';
import { teardown } from './teardown.ts';

const app = appFixture();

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
    app.unmount,
    () => setLocale('en'),
    () => useMobileStore.getState().setAccount(null),
    () => localStorage.removeItem(DEVICE_NAME_KEY),
    () => localStorage.removeItem(LAST_CHOSEN_HUB_KEY),
    // Each cleanup runs, also after one that failed.
    () => teardown(...cleanups.splice(0).reverse()),
  ),
);

const memoryStore = () => new MobileNamespaceStore(new MemoryIndexedDbDriver());
const publicKey = (fill: number) => base64UrlEncode(new Uint8Array(32).fill(fill));
const unauthorized = () => Response.json({ error: 'unauthorized' }, { status: 401 });
const notFound = () => Response.json({ error: 'not_found' }, { status: 404 });

function cloudClient(route: (url: string, method: string, init: RequestInit) => Response, info: Partial<CloudServerInfo> = {}) {
  const baseUrl = info.public_url ?? 'https://cloud.selfhost.test';
  return new MobileCloudClient({
    baseUrl,
    fetchImpl: async (input, init = {}) => {
      const url = String(input);
      const method = init.method ?? 'GET';
      if (method === 'GET' && url.endsWith('/api/info'))
        return Response.json({
          name: 'My Cloud',
          version: '1.0.0',
          setup_required: false,
          oidc_enabled: false,
          oidc_button_label: 'SSO',
          public_url: baseUrl,
          vapid_public_key: null,
          ...info,
        } satisfies CloudServerInfo);
      return route(url, method, init);
    },
  });
}

const signedOutCloud = () =>
  cloudClient(unauthorized, {
    name: 'Cloud',
    public_url: 'https://cloud.example.test',
    oidc_button_label: 'Sign in with SSO',
  });

/** Renders the app signed out on the menu's Hubs and pairing page. */
async function renderSignedOut(props: MobileAppProps = {}, stack: NavStack = at({ page: 'menu', menu: 'hubs' })) {
  startAt(stack);
  useMobileStore.setState({
    locale: 'en',
    account: null,
    pairings: [],
    activeHubId: null,
    activePairingKey: null,
    connectionStatus: 'disconnected',
    transportKind: null,
    noiseVerified: false,
    uncertainActions: [],
    statusMessage: null,
  });
  const store = props.store ?? memoryStore();
  const { container } = await app.mount({ cloud: signedOutCloud(), ...props, store });
  return { store, root: container };
}

/** Pastes text into the pairing field (the pairing page's) and submits it. */
async function pastePairing(root: HTMLElement, text: string): Promise<void> {
  if (!root.querySelector('#mobile-qr-payload')) act(() => navigate({ page: 'menu', menu: 'pair' }));
  const textarea = root.querySelector('#mobile-qr-payload') as HTMLTextAreaElement;
  await setInputValue(textarea, text);
  await submit(textarea);
}

async function submit(field: Element) {
  await act(async () => {
    field.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
}

async function passwordLogin(root: HTMLElement, username: string, password: string) {
  const field = root.querySelector<HTMLInputElement>('#mobile-auth-username')!;
  await setInputValue(field, username);
  await setInputValue(root.querySelector<HTMLInputElement>('#mobile-auth-password')!, password);
  await submit(field);
}

const pendingSession = {
  accountId: 'acc_1',
  hubId: 'hub_1',
  leaseId: null,
  leaseToken: null,
  leaseExpiresAt: null,
  lastTransportKind: 'rtc',
  lastConnectedAt: 1000,
} as const;

function seedPairing(
  store: MobileNamespaceStore,
  pairing: Pick<HubPairingRecord, 'hubId' | 'hubName' | 'hubPubkey'> & Partial<Pick<HubPairingRecord, 'pairedAt' | 'deviceId'>>,
) {
  return store.savePairing({
    accountId: DEV_USER.id,
    deviceId: 'dev_1',
    deviceName: 'Phone',
    directEndpoints: [],
    pushPubkey: null,
    pushRoutingId: null,
    pairedAt: 1,
    revoked: false,
    ...pairing,
  });
}

const seedPendingPairing = (store: MobileNamespaceStore) =>
  seedPairing(store, { hubId: 'hub_1', hubName: 'Hub', hubPubkey: 'key', deviceId: 'device' });

const cloudOffer = () =>
  JSON.stringify({
    v: 1,
    sessionId: 'pair_1',
    hubId: 'hub_1',
    hubPubkey: publicKey(7),
    credential: 'cred',
    challenge: 'chal',
    expiresAt: Date.now() + 60_000,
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

  it('hydrates persisted uncertainActions after reload so Put aside & Send again work, and switches EN/zh-CN cleanly', async () => {
    const cloud = signedOutCloud();
    const store = memoryStore();
    const pairing = await seedPendingPairing(store);
    // The page has not received its authorized pairing list yet. A fresh
    // pairing would deliberately retire this session's replay data.
    const withheld = vi.spyOn(store, 'listAllPairings').mockResolvedValue([]);
    await store.initializeSession({
      ...pendingSession,
      uncertainActions: [
        {
          id: 'u_reload_1',
          kind: 'approval',
          targetId: 'ap_1',
          summary: 'Approve terraform apply',
          payload: { machineId: 'm1', chatId: 'c1', approvalId: 'ap_1', decision: 'approve' },
          sentAt: 1000,
          disconnectedAt: Date.now(),
        },
        {
          id: 'u_reload_2',
          kind: 'chat',
          targetId: 'c1',
          summary: 'Ship release notes',
          payload: { machineId: 'm1', chatId: 'c1', text: 'Ship release notes' },
          sentAt: 1020,
          disconnectedAt: Date.now(),
        },
      ],
    });

    startAt(at({ page: 'uncertain' }));
    useMobileStore.setState({
      locale: 'en',
      account: DEV_USER,
      pairings: [],
      activeHubId: 'hub_1',
      connectionStatus: 'connected',
      transportKind: 'rtc',
      noiseVerified: true,
      uncertainActions: [],
    });

    const { container, opsClient } = await app.mount({ cloud, store });

    // An account and hub id alone do not authorize restoring a review.
    expect(container.textContent).not.toContain('Approve terraform apply');
    expect(opsClient.getUncertainActions()).toHaveLength(0);
    withheld.mockRestore();
    await act(async () => {
      useMobileStore.getState().setPairings([pairing]);
    });
    // Both persisted uncertain actions hydrated from IndexedDB into UI AND opsClient!
    expect(container.textContent).toContain('Approve terraform apply');
    expect(container.textContent).toContain('Ship release notes');
    expect(opsClient.getUncertainActions().length).toBe(2);

    // Attach a live link: "Send again" on the first asks first, then sends it, once.
    const live = attachFakeLink(opsClient);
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
    const resent = () => row(container, 'resent:u_reload_1')!;
    expect(resent().getAttribute('data-state')).toBe('sending');
    expect(resent().textContent).toContain(t('uncertain.sending'));
    await act(async () => live.sent[0]!.refuse('forbidden'));
    await until(() => resent().getAttribute('data-state') !== 'sending');
    expect(resent().textContent).toContain(t('uncertain.refused', { reason: t('error.forbidden') }));

    // "Put aside" on the second removes it, and so does the session's record; Undo puts it back.
    await act(async () => {
      button(row(container, 'uncertain:u_reload_2')!, t('uncertain.dismiss'))!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(row(container, 'uncertain:u_reload_2')).toBeNull();
    expect(container.querySelector('[data-notice="put-aside"]')!.textContent).toContain(
      t('uncertain.putAside', { what: 'Ship release notes' }),
    );
    await until(() => true);
    expect((await store.getSession('acc_1', 'hub_1'))?.uncertainActions).toEqual([]);
    await act(async () => button(container.querySelector('[data-notice="put-aside"]')!, t('ui.undo'))!.click());
    expect(row(container, 'uncertain:u_reload_2')).not.toBeNull();
    expect(opsClient.getUncertainActions().map((a) => a.id)).toEqual(['u_reload_2']);
    await act(async () => {
      button(row(container, 'uncertain:u_reload_2')!, t('uncertain.dismiss'))!.click();
      await Promise.resolve();
    });
    expect(row(container, 'uncertain:u_reload_2')).toBeNull();
    expect((await store.getSession('acc_1', 'hub_1'))?.uncertainActions).toEqual([]);

    const old = {
      kind: 'approval' as const,
      targetId: 'x',
      summary: '',
      payload: { machineId: 'm', chatId: 'c', approvalId: 'x' },
      sentAt: 100,
      disconnectedAt: Date.now(),
    };
    await act(async () => {
      await opsClient.refreshReviews(async () => [
        { ...old, id: 'ambiguous' },
        { ...old, id: 'aged', payload: {}, reviewOnly: 'expired' as const },
      ]);
    });
    for (const [id, message] of [
      ['ambiguous', t('uncertain.incomplete')],
      ['aged', t('uncertain.expired')],
    ] as const) {
      const marker = row(container, 'uncertain:' + id)!;
      expect(marker.textContent).toContain(message);
      expect(marker.textContent).not.toContain(t('uncertain.retryExplicit'));
    }

    // The menu's Appearance switches the language, and keeps it on this phone.
    act(() => navigate({ page: 'menu', menu: 'appearance' }));
    expect(container.textContent).toContain(t('ui.language'));
    await act(async () => {
      (container.querySelector('[role="radiogroup"][aria-label="Language"] [data-value="zh-CN"]') as HTMLButtonElement).click();
    });
    await until(() => container.textContent!.includes(kitZhCN['ui.language']));
    expect(JSON.parse(localStorage.getItem(APPEARANCE_KEY)!)).toMatchObject({ language: 'zh-CN' });
    localStorage.removeItem(APPEARANCE_KEY);
  });

  it('the actions of unknown outcome open their place, and are put aside all at once only when held, with an Undo', async () => {
    useFakeClock();
    const store = memoryStore();
    const pairing = await seedPendingPairing(store);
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
    await store.initializeSession({
      ...pendingSession,
      uncertainActions: records,
    });
    startAt(at({ page: 'uncertain' }));
    useMobileStore.setState({
      locale: 'en',
      account: DEV_USER,
      pairings: [pairing],
      activeHubId: 'hub_1',
      connectionStatus: 'connected',
      uncertainActions: [],
      terminalRecords: { m1: { t1: { address: 't1', state: 'live', title: 'build shell', cwd: '/w' } } },
    });
    const { container, opsClient } = await app.mount({ cloud: signedOutCloud(), store });
    // Its row says where it went and when, never an id.
    const term = row(container, 'uncertain:u_t1')!;
    expect(term.textContent).toContain('build shell');
    expect(term.textContent).toContain(t('uncertain.inputNotSaved'));
    expect(term.textContent).not.toContain('ls^M');
    expect(term.textContent).not.toContain(t('uncertain.retryExplicit'));
    expect(term.textContent).not.toContain('t1 ');
    expect(term.querySelector('.m-time')).not.toBeNull();

    // Put all aside: a tap says to hold, and puts nothing aside.
    const all = () => container.querySelector('[data-action="dismiss-all"]') as HTMLButtonElement;
    await act(async () => {
      all().dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
      all().dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
      all().click();
    });
    expect(all().textContent).toContain(t('uncertain.holdDismissAll', { count: 2 }));
    expect(opsClient.getUncertainActions()).toHaveLength(2);
    // Held: both go, with an Undo that puts both back.
    await hold(all());
    expect(opsClient.getUncertainActions()).toHaveLength(0);
    expect(container.textContent).toContain(t('uncertain.none'));
    const notice = container.querySelector('[data-notice="put-aside"]')!;
    expect(notice.textContent).toContain(t('uncertain.putAsideAll', { count: 2 }));
    await act(async () => button(notice, t('ui.undo'))!.click());
    expect(opsClient.getUncertainActions().map((a) => a.id)).toEqual(['u_t1', 'u_c1']);

    // A row opens its terminal, over the list: back leads to it again.
    await openRow(container, 'uncertain:u_t1');
    expect(useMobileStore.getState().nav).toEqual([
      { page: 'home' },
      { page: 'uncertain' },
      { page: 'terminal', machineId: 'm1', terminal: 't1' },
    ]);
    await until(() => container.querySelector('.ui-loading') === null);
  });

  it('prevents uncertainActions from leaking across Hub/Account switches in App + IndexedDB', async () => {
    const cloud = signedOutCloud();
    const store = memoryStore();
    const p1 = await seedPairing(store, { hubId: 'hub_1', hubName: 'Hub One', hubPubkey: publicKey(0x11), pairedAt: 100 });
    const p2 = await seedPairing(store, { hubId: 'hub_2', hubName: 'Hub Two', hubPubkey: publicKey(0x22), pairedAt: 200 });

    startAt(at({ page: 'hubSwitcher' }));
    useMobileStore.setState({
      locale: 'en',
      account: DEV_USER,
      pairings: [p1, p2],
      activeHubId: 'hub_1',
      connectionStatus: 'connected',
      uncertainActions: [],
    });

    const { container, opsClient } = await app.mount({ cloud, store });

    // Disconnect on hub_1 with an in-flight approval -> persisted to (acc_1, hub_1)
    const t1 = attachFakeLink(opsClient);
    const act1 = opsClient.call(
      'chat.approve',
      { machineId: 'm1', chatId: 'c1', approvalId: 'ap_hub1' },
      { summary: 'Hub 1 Secret Approval' },
    );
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
    expect(opsClient.getUncertainActions()).toEqual([]);
    expect(container.textContent).not.toContain('Hub 1 Secret Approval');

    // Disconnect on hub_2 with a chat submit -> MUST NOT contain hub_1's approval!
    const t2 = attachFakeLink(opsClient);
    const act2 = opsClient.call('chat.send', { machineId: 'm2', chatId: 'c2', text: 'Hub 2 Message' });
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

  it('distinguishes direct and cloud pairings of the same Hub after reordering and restoration', async () => {
    const store = memoryStore();
    const cloud = await seedPendingPairing(store);
    const direct = await store.savePairing({ ...cloud, accountId: LOCAL_ACCOUNT_ID });
    const ui = useMobileStore.getState();
    ui.setAccount(DEV_USER);
    ui.setPairings([direct, cloud]);
    ui.setActiveHub(cloud.hubId, cloud.nsKey);
    writeLastChosenHubId(cloud.hubId, cloud.nsKey);
    expect(preferredPairing([direct, cloud])).toBe(cloud);
    expect(clientScope()).toBe(hubScope(cloud));
    ui.setActiveHub(direct.hubId, direct.nsKey);
    ui.setPairings([cloud, direct]);
    expect(activeNamespace(useMobileStore.getState())).toBe(direct);
    expect(clientScope()).toBe(hubScope(direct));
    ui.setPairings([cloud]);
    expect(activeNamespace(useMobileStore.getState())).toBeNull();
  });

  it('isolates a replacement pairing from the old view while preserving names and legacy keys on refresh', async () => {
    const store = memoryStore();
    const first = await seedPendingPairing(store);
    const ui = useMobileStore.getState();
    ui.setAccount(DEV_USER);
    ui.setPairings([first]);
    ui.setActiveHub(first.hubId);
    const original = clientScope();
    const chat = () => ({ id: scopedKey('same') }) as ChatSource;
    keepDraft(chat(), { text: 'original', attachments: [], attachedFiles: [], mentions: [] }, false);
    ui.setConnection({ status: 'connected', noiseVerified: true });
    ui.setPushRefusal(first, 'push_key_mismatch');
    ui.setPairings([{ ...first, customName: 'renamed' }]);
    expect(useMobileStore.getState().pushRefusals[first.nsKey]).toBe('push_key_mismatch');
    expect(draftOf(chat()).text).toBe('original');
    expect(useMobileStore.getState().connectionStatus).toBe('connected');
    const replacement = await seedPendingPairing(store);
    ui.setPairings([replacement]);
    // A late refusal cannot follow an address into a replacement pairing.
    ui.setPushRefusal(first, 'push_key_mismatch');
    expect(useMobileStore.getState().pushRefusals).toEqual({});
    expect(clientScope()).not.toBe(original);
    expect(draftOf(chat()).text).toBe('');
    expect(useMobileStore.getState()).toMatchObject({ connectionStatus: 'disconnected', noiseVerified: false });
    expect(hubScope({ ...first, viewScopeVersion: undefined })).toBe('acc_1/hub_1');
  });

  it('keeps what the web UI’s modules hold by a terminal’s or a chat’s ids apart per Hub, and forgets a removed Hub’s', async () => {
    const store = memoryStore();
    const p1 = await seedPairing(store, { hubId: 'hub_1', hubName: 'Hub One', hubPubkey: publicKey(1) });
    const p2 = await seedPairing(store, { hubId: 'hub_2', hubName: 'Hub Two', hubPubkey: publicKey(2), pairedAt: 2 });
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
    const { container } = await app.mount({ cloud: signedOutCloud(), store, autoConnect: false });
    await flushAct();

    // Hub One's terminal t1 on machine local: its preview's form, its Send to
    // Terminal bar's input, a chat's draft.
    expect(clientScope()).toBe(hubScope(p1));
    const chat = (): ChatSource => ({ id: scopedKey('c1') }) as ChatSource;
    pickCurtainForm('local', 't1', CurtainMode.Cli);
    recordInput(terminalComposerId('local', 't1'), 'hub one secret');
    keepDraft(chat(), { text: 'hub one draft', attachments: [], attachedFiles: [], mentions: [] }, false);
    const hub1Form = previewKey('local', 't1');

    // Hub Two has a machine and a terminal of the same ids: none of it.
    act(() => useMobileStore.getState().setActiveHub('hub_2'));
    expect(clientScope()).toBe(hubScope(p2));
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
    await openRow(container, 'remove');
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('button.primary.danger')!.click();
      await Promise.resolve();
    });
    await until(() => !!button(document.body, t('hubs.forgetLocal')));
    await act(async () => button(document.body, t('hubs.forgetLocal'))!.click());
    await until(() => useMobileStore.getState().pairings.length === 1);
    expect(useTerminalPreviewState.getState().panes[hub1Form]).toBeUndefined();
    const stored = Object.keys(JSON.parse(storage.get(TERMINAL_PREVIEW_STORAGE_KEY) ?? '{}') as object);
    expect(stored).toEqual([previewKey('local', 't1')]);
    expect(useTerminalPreviewState.getState().panes[previewKey('local', 't1')]?.mode).toBe(CurtainMode.Fullscreen);
    expect(inputHistory(terminalComposerId('local', 't1'))).toEqual(['hub two input']);
    act(() => useMobileStore.setState({ activeHubId: 'hub_1', activePairingKey: p1.nsKey, pairings: [p1, p2] }));
    await flushAct();
    expect(inputHistory(terminalComposerId('local', 't1'))).toEqual([]);
    expect(draftOf(chat()).text).toBe('');
  });

  it('pairs from the Cloud directory only after local fingerprint confirmation, and withdraws cancelled claims', async () => {
    useFakeClock();
    const hubId = 'hub_new',
      hubPubkey = publicKey(0x55),
      expiresAt = Date.now() + 300000;
    const hub = { hubId, name: 'Remote Lab', hubPubkey, online: true, published: true, endpoints: [] };
    let claim: { devicePubkey: string; pushPubkey: string };
    let withdrawn = 0,
      polls = 0;
    const session = { id: 'pair_1', hubId, hubPubkey, accountId: DEV_USER.id, challenge: 'challenge', directoryWindow: 'win', expiresAt };
    const cloud = cloudClient((url, method, init) => {
      if (url.endsWith('/api/auth/me')) return Response.json({ user: DEV_USER });
      if (url.endsWith('/v1/directory/hubs')) return Response.json({ hubs: [hub] });
      if (url.endsWith('/v1/pairing/sessions')) {
        expect(JSON.parse(String(init.body))).toEqual({ hubId, directory: true });
        return Response.json({
          qrPayload: { v: 1, hubId, hubPubkey, credential: 'cred', challenge: 'challenge', sessionId: session.id, expiresAt },
          session: { ...session, status: 'open' },
        });
      }
      if (url.endsWith('/pair_1/claim')) {
        claim = JSON.parse(String(init.body));
        return Response.json({ session: { ...session, status: 'claimed' } });
      }
      if (url.endsWith('/pair_1')) {
        if (method === 'DELETE') {
          withdrawn++;
          return Response.json({ ok: true });
        }
        polls++;
        return Response.json({
          session: {
            ...session,
            status: 'confirmed',
            claimedPopVerified: true,
            claimedDeviceClass: 'mobile',
            claimedDevicePubkey: claim.devicePubkey,
            claimedPushPubkey: claim.pushPubkey,
            confirmedDeviceId: 'device_1',
          },
        });
      }
      return notFound();
    });
    const { store, root } = await renderSignedOut({ cloud, autoConnect: false }, at());
    await until(() => !!button(root, t('home.cloudPairAction')));
    expect(button(root, t('home.codePairAction'))).not.toBeNull();
    await act(async () => button(root, t('home.cloudPairAction'))!.click());
    await until(() => !!row(root, 'published:' + hubId));
    await openRow(root, 'published:' + hubId);
    expect(root.querySelector('#mobile-qr-payload')).toBeNull();
    const request = async () => {
      await act(async () => button(root, t('pair.request'))!.click());
      await until(() => !!button(root, t('pair.match')));
      expect(root.textContent).toContain(keyFingerprint(base64UrlDecode(hubPubkey)));
      expect(root.textContent).toContain(keyFingerprint(base64UrlDecode(claim.devicePubkey)));
      expect(polls).toBe(0);
      expect(await store.getPairing(DEV_USER.id, hubId)).toBeUndefined();
    };
    await request();
    await act(async () => button(root, t('dialog.cancel'))!.click());
    await until(() => withdrawn === 1);
    await request();
    await act(async () => button(root, t('pair.match'))!.click());
    await until(() => !!button(root, t('pair.done')));
    expect(await store.getPairing(DEV_USER.id, hubId)).toMatchObject({ hubPubkey, deviceId: 'device_1', cloudPairingId: 'pair_1' });
  });

  it('polls QR pairing confirmation in UI until confirmed and pins the Hub public key', async () => {
    useFakeClock();
    const hubPubkey = publicKey(0x55);
    const expiresAt = Date.now() + 5 * 60_000;
    let pollCalls = 0;
    let claim: { devicePubkey: string; pushPubkey: string };

    const cloud = new MobileCloudClient({
      baseUrl: 'https://cloud.example.test',
      fetchImpl: async (input, init) => {
        const url = String(input);
        const claiming = url.endsWith('/v1/pairing/sessions/pair_ui_1/claim');
        if (claiming || url.endsWith('/v1/pairing/sessions/pair_ui_1')) {
          if (claiming) claim = JSON.parse(String(init?.body));
          else pollCalls++;
          const status = pollCalls >= 2 ? 'confirmed' : 'claimed';
          return Response.json({
            session: {
              id: 'pair_ui_1',
              hubId: 'hub_new',
              accountId: 'acc_1',
              hubPubkey,
              challenge: 'chal_ui',
              status,
              claimedDeviceId: null,
              claimedDevicePubkey: claim.devicePubkey,
              claimedPushPubkey: claim.pushPubkey,
              claimedPopVerified: true,
              confirmedDeviceId: status === 'confirmed' ? 'dev_ui_99' : null,
              confirmedBy: status === 'confirmed' ? 'dev@example.com' : null,
              confirmedAt: status === 'confirmed' ? Date.now() : null,
              expiresAt,
            },
          });
        }
        return unauthorized();
      },
    });

    const store = memoryStore();
    startAt(at({ page: 'menu', menu: 'pair' }));
    useMobileStore.setState({
      locale: 'en',
      account: DEV_USER,
      pairings: [],
      activeHubId: null,
      activePairingKey: null,
      connectionStatus: 'disconnected',
      uncertainActions: [],
    });

    const { container } = await app.mount({ cloud, store, pairingPollIntervalMs: 10 });

    const qrJson = JSON.stringify({
      v: 1,
      sessionId: 'pair_ui_1',
      hubId: 'hub_new',
      hubPubkey,
      credential: 'cred_ui_1',
      challenge: 'chal_ui',
      expiresAt,
    });

    await pastePairing(container, qrJson);
    await until(() => pollCalls === 1);
    expect(container.textContent).toContain(t('pair.waitingConfirm'));
    await elapse(10);
    await until(() => !!button(container, t('pair.done')));
    expect(button(container, t('dialog.cancel'))).toBeUndefined();
    expect(pollCalls).toBe(2);
    const pinned = await store.getPairing('acc_1', 'hub_new');
    expect(container.textContent).toContain(t('pair.paired', { hub: hubLabel(pinned!) }));
    expect(useMobileStore.getState().activeHubId).toBe('hub_new');
    expect(pinned?.hubPubkey).toBe(hubPubkey);
    expect(pinned?.deviceId).toBe('dev_ui_99');
  });
});

describe('Cloud Auth (Password + TOTP 2FA + OIDC SSO), Published Hubs & No-Cloud Mode', () => {
  it('supports password login -> TOTP 2FA -> published hubs + account link, OIDC redirect, and sign out', async () => {
    const publishedHubPub = publicKey(0x77);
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

    const cloud = cloudClient(
      (url, method, init) => {
        if (method === 'GET' && url.endsWith('/api/auth/me')) {
          if (state === 'out') return unauthorized();
          return Response.json({ user, mfa_pending: state === 'mfa' });
        }
        if (method === 'POST' && url.endsWith('/api/auth/login')) {
          const body = JSON.parse(String(init?.body)) as { username: string; password: string };
          expect(body).toEqual({ username: 'alice', password: 's3cret-password' });
          state = 'mfa';
          return Response.json({ user, mfa_required: true });
        }
        if (method === 'POST' && url.endsWith('/api/auth/mfa')) {
          const body = JSON.parse(String(init?.body)) as { code: string };
          expect(body).toEqual({ code: '123456' });
          state = 'in';
          return Response.json({ user });
        }
        if (method === 'POST' && url.endsWith('/api/auth/logout')) {
          logoutCalls++;
          state = 'out';
          return new Response(null, { status: 204 });
        }
        if (method === 'GET' && url.endsWith('/v1/directory/hubs')) {
          directoryCalls++;
          return Response.json({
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
          });
        }
        return notFound();
      },
      { oidc_enabled: true, oidc_button_label: 'Continue with Corp SSO', vapid_public_key: 'BTestVapidKeyFromApiInfo' },
    );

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
      button(root, 'Continue with Corp SSO')!.click();
    });
    expect(navigated).toEqual([
      `https://cloud.selfhost.test/api/auth/oidc/start?redirect=${encodeURIComponent(`${window.location.origin}/`)}`,
    ]);

    // Step 1: Username + password login returns mfa_required: true -> TOTP step renders
    await passwordLogin(root, 'alice', 's3cret-password');

    await until(() => root.querySelector('#mobile-auth-mfa-code') !== null);
    expect(root.textContent).toContain(t('auth.mfaTitle'));
    expect(directoryCalls).toBe(0);

    // Step 2: Submit TOTP code -> signed in, settings link & published hubs shown!
    const code = root.querySelector<HTMLInputElement>('#mobile-auth-mfa-code')!;
    await setInputValue(code, '123456');
    await submit(code);

    await until(() => root.textContent!.includes('GPU Workstation'));
    expect(root.textContent).toContain('Alice Chen');
    expect(root.textContent).toContain('alice@example.com');
    const settingsLink = root.querySelector('a[href="https://cloud.selfhost.test/settings"]') as HTMLAnchorElement | null;
    expect(settingsLink).not.toBeNull();
    expect(settingsLink!.textContent).toContain(t('auth.manageAccount'));

    const publishedCard = root.querySelector('[data-testid="published-hubs-card"]');
    expect(publishedCard).not.toBeNull();
    expect(publishedCard!.textContent).toContain('GPU Workstation');
    expect(publishedCard!.textContent).toContain(t('ui.status.online'));

    // Sign out asks first, naming what it does, the keyboard on Cancel;
    // then it clears account and published hubs cleanly.
    await act(async () => {
      button(root, t('auth.signOut'))!.click();
      await Promise.resolve();
    });
    const confirm = document.querySelector('[data-dialog="sign-out"]') as HTMLElement;
    expect(confirm.textContent).toContain(t('auth.signOutBody'));
    expect(document.activeElement?.textContent).toBe(t('dialog.cancel'));
    expect(logoutCalls).toBe(0);
    await act(async () => {
      button(confirm, t('auth.signOut'))!.click();
      await Promise.resolve();
    });
    await until(() => root.querySelector('#mobile-auth-username') !== null);
    expect(logoutCalls).toBe(1);
    expect(root.querySelector('[data-testid="published-hubs-card"]')).toBeNull();
  });

  it('resumes TOTP 2FA verification step automatically when GET /api/auth/me reports mfa_pending and cancels cleanly', async () => {
    let logoutCalled = 0;
    const cloud = cloudClient((url, method) => {
      if (url.endsWith('/api/auth/me')) {
        return Response.json({ user: { ...DEV_USER, totp_enabled: true }, mfa_pending: true });
      }
      if (method === 'POST' && url.endsWith('/api/auth/logout')) {
        logoutCalled++;
        return new Response(null, { status: 204 });
      }
      return notFound();
    });

    const { root } = await renderSignedOut({ cloud });
    await until(() => root.querySelector('#mobile-auth-mfa-code') !== null);
    expect(root.textContent).toContain(t('auth.mfaTitle'));

    // Cancelling MFA clears the pending session and returns to username/password login
    await act(async () => {
      button(root, t('dialog.cancel'))!.click();
      await Promise.resolve();
    });
    await until(() => root.querySelector('#mobile-auth-username') !== null);
    expect(logoutCalled).toBe(1);
  });

  it('signs in directly with password when mfa_required is false', async () => {
    const cloud = cloudClient((url, method) => {
      if (method === 'POST' && url.endsWith('/api/auth/login')) {
        return Response.json({ user: DEV_USER, mfa_required: false });
      }
      if (method === 'GET' && url.endsWith('/v1/directory/hubs')) {
        return Response.json({ hubs: [] });
      }
      return unauthorized();
    });

    const { root } = await renderSignedOut({ cloud });
    await passwordLogin(root, 'dev@example.com', 'pw-123456');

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
    await pastePairing(root, cloudOffer());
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
    const hubPub = publicKey(0x99);
    let pushRegisterCalls = 0;

    const cloud = cloudClient(
      (url, method, init) => {
        if (url.endsWith('/api/auth/me')) {
          return Response.json({ user: DEV_USER, mfa_pending: false });
        }
        if (url.endsWith('/v1/directory/hubs')) {
          return Response.json({ hubs: [] });
        }
        if (method === 'POST' && url.endsWith('/v1/push/subscriptions')) {
          pushRegisterCalls++;
          expect(init?.credentials).toBe('include');
          return Response.json(
            {
              subscription: {
                routingId: 'rt_from_info_1',
                accountId: DEV_USER.id,
                deviceId: 'dev_1',
                hubId: 'hub_push_1',
                endpoint: 'https://push.example.test/sub1',
                disabledAt: null,
              },
            },
            { status: 201 },
          );
        }
        return notFound();
      },
      { vapid_public_key: vapidB64Url },
    );

    const store = memoryStore();
    await seedPairing(store, { hubId: 'hub_push_1', hubName: 'Push Hub', hubPubkey: hubPub, pairedAt: 100 });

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

    const { root: container } = await renderSignedOut({ cloud, store }, at({ page: 'menu', menu: 'notifications' }));

    // Wait for /api/info + /api/auth/me -> the Hub's lock-screen switch becomes usable without passing vapidPublicKey prop!
    const pushSwitch = () =>
      container.querySelector(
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
  async function waitForApproval() {
    const rig = hubRig(cleanups);
    const hub = rig.issueCode();
    const { store, root } = await renderSignedOut({ connectWss: rig.connectTransport });
    expect(root.querySelector('#mobile-auth-username')).not.toBeNull();
    await pastePairing(root, rig.offerLink());
    await until(() => root.querySelector('.pair-fingerprint') !== null);
    return { rig, hub, store, root };
  }

  it('pastes a pairing text, shows the fingerprint to compare with a countdown, and connects once the Hub approves', async () => {
    const { rig, hub, store, root } = await waitForApproval();
    const keys = (await store.getDeviceKeys(LOCAL_ACCOUNT_ID))!;
    expect(root.querySelector('.pair-fingerprint')!.textContent).toBe(keyFingerprint(keys.noisePublicKeyRaw));
    expect(hub.claimFingerprint).toBe(keyFingerprint(keys.noisePublicKeyRaw));
    expect(root.textContent).toContain(t('pair.waitingApproval', { hub: 'Lab Hub' }));
    expect(root.querySelector('.pair-countdown')!.textContent).toMatch(/\d+:\d\d/);
    expect(button(root, t('dialog.cancel'))).toBeDefined();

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
    const { rig, hub, store, root } = await waitForApproval();

    await act(async () => {
      button(root, t('dialog.cancel'))!.click();
    });
    await until(() => root.textContent!.includes(t('pair.cancelled')));
    expect(root.querySelector('.pair-fingerprint')).toBeNull();
    expect(root.querySelector('.error-text')).toBeNull();
    // Disconnecting the phone leaves the claim pending.
    await until(() => rig.server.activeSessionCount === 0);
    expect(hub.view().state).toBe('claimed');
    expect(await store.listPairingsForAccount(LOCAL_ACCOUNT_ID)).toEqual([]);
  });

  it('aborts an in-flight pairing on PairPage unmount so a later approval never switches the active Hub', async () => {
    const { rig, hub, store } = await waitForApproval();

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
      dispatchInput(input, 'My Pocket iPhone');
      dispatchInput(payload, 'not-a-valid-offer');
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
    const store = memoryStore();
    const pubkey = publicKey(9);
    await seedPairing(store, { hubId: 'hub_paired', hubName: 'Work Hub', hubPubkey: pubkey });
    let failDirectory = false;
    const cloud = new MobileCloudClient({
      baseUrl: 'https://cloud.example.test',
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith('/api/info')) return Response.json({ name: 'Cloud', version: '1', setup_required: false });
        if (url.endsWith('/api/auth/me')) return Response.json({ user: DEV_USER });
        if (url.endsWith('/v1/directory/hubs')) {
          if (failDirectory) return Response.json({ error: 'timeout' }, { status: 504 });
          const common = { hubPubkey: pubkey, published: true, endpoints: [], version: '1', online: true, lastSeenAt: 1 };
          return Response.json({
            hubs: [
              { ...common, hubId: 'hub_paired', name: 'Work Hub' },
              { ...common, hubId: 'hub_unpaired', name: 'Lab Hub' },
            ],
          });
        }
        return notFound();
      },
    });

    const { root: container } = await renderSignedOut({ cloud, store, autoConnect: false });
    await until(() => row(container, 'published:hub_unpaired') !== null);

    // Refresh failure keeps existing list and shows error note.
    failDirectory = true;
    await act(async () => {
      button(container, t('ui.refresh'))!.click();
      await Promise.resolve();
    });
    await until(() => container.textContent!.includes(t('error.timeout')));
    expect(row(container, 'published:hub_unpaired')).not.toBeNull();

    // Tapping unpaired published hub opens PairPage.
    await act(async () => {
      (row(container, 'published:hub_unpaired')!.querySelector('.ui-row-main') as HTMLButtonElement).click();
    });
    expect(useMobileStore.getState().nav.at(-1)).toEqual({ page: 'menu', menu: 'pair', hubId: 'hub_unpaired' });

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
    await until(() => row(container, 'key') !== null);
    await act(async () => {
      (row(container, 'key')!.querySelector('.ui-row-main') as HTMLButtonElement).click();
      await Promise.resolve();
    });
    expect(copied).toBe(keyFingerprint(base64UrlDecode(pubkey)));
    expect(row(container, 'key')!.textContent).toContain(t('ui.copied'));
  });

  it('dismisses session queueError and resets it when switching to another session', async () => {
    const store = memoryStore();
    const chat = (id: string, title: string, status: 'working' | 'idle') => ({
      id,
      kind: 'claude',
      title,
      cwd: '/w/app',
      state: status,
      status,
      unread: false,
      updated: new Date().toISOString(),
      seq: 1,
    });
    startAt(at({ page: 'chat', machineId: 'm1', chatId: 'c1' }));
    useMobileStore.setState({
      locale: 'en',
      account: null,
      pairings: [],
      activeHubId: 'hub_err',
      connectionStatus: 'disconnected',
      uncertainActions: [],
      machines: [{ id: 'm1', label: 'Studio', kind: 'local', status: 'ready' }],
      chatStates: { m1: { c1: chat('c1', 'One', 'working'), c2: chat('c2', 'Two', 'idle') } },
    });
    const { container, opsClient: ops } = await app.mount({ cloud: null, store, autoConnect: false });
    const fake = createFakeLink();
    act(() => {
      ops.attachLink(fake.link);
      useMobileStore.getState().setConnection({ status: 'connected' });
    });

    async function failStop() {
      act(() => navigate({ page: 'sessionMenu' }));
      await until(() => container.querySelector('[data-action="stop"]') !== null);
      await act(async () => container.querySelector<HTMLButtonElement>('[data-action="stop"] .ui-row-main')!.click());
      const cancel = fake.sent.findLast((s) => s.op === 'chat.cancel')!;
      await act(async () => cancel.lose('disconnected'));
      await until(() => container.querySelector('.m-session-error') !== null);
    }
    await failStop();
    expect(container.querySelector('.m-session-error')!.textContent).toContain(t('error.outcome_unknown'));

    // Dismiss button clears it.
    await act(async () => {
      (container.querySelector('.m-session-error button') as HTMLButtonElement).click();
    });
    expect(container.querySelector('.m-session-error')).toBeNull();

    // Trigger again, then switch to chat c2: queueError resets automatically.
    await until(() => useMobileStore.getState().nav.at(-1)?.page === 'chat');
    await failStop();
    act(() => navigate({ page: 'chat', machineId: 'm1', chatId: 'c2' }));
    await until(() => container.querySelector('.m-session-error') === null);
    await until(() => container.querySelector('.ui-loading') === null);
  });

  it('says why a pairing cannot start: a self-signed-only Hub, a cloud payload while signed out', async () => {
    const rig = hubRig(cleanups);
    const { root } = await renderSignedOut({ connectWss: rig.connectTransport });
    const pinnedOnly = rig.offerLink(rig.offer({ wss: [{ url: 'wss://192.0.2.7:8443/hublink', pin: `sha256/${'A'.repeat(43)}=` }] }));
    await pastePairing(root, pinnedOnly);
    await until(() => root.textContent!.includes(t('pair.error.untrusted_certificate')));
    expect(rig.urls).toEqual([]);

    await pastePairing(root, cloudOffer());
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
