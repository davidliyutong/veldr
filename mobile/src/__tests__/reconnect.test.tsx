// The phone keeping its connection to the active Hub: reconnecting with
// backoff after a drop or a failed first connection, never back to a Hub it
// left, across the page going to the background and back, and attaching
// again to what the Hub ended while the session went on. Time is the fake
// clock of vitest (timers and Date frozen; real setImmediate flushes React,
// IndexedDB, WebCrypto, and in-process Hub microtasks without wall-clock drift).
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateX25519KeyPair } from '../../../backend/shared/proto/hublink/crypto.ts';
import { HUBLINK_API_VERSION, HUBLINK_PROTO_VERSION } from '../../../backend/shared/proto/hublink/hello.ts';
import { openClientSession } from '../../../backend/shared/proto/hublink/session.ts';
import { requestStreams } from '../../../backend/shared/proto/hublink/bridge/transfer.ts';
import type { Transport as BackendTransport } from '../../../backend/shared/proto/hublink/transport.ts';
import type { MobileAppProps } from '../App.tsx';
import type { ConnectRtc } from '../app/useMobileHub.ts';
import { MobileCloudClient, type CloudUser } from '../auth/index.ts';
import { t } from '../i18n/index.ts';
import { ChatChannel, TermChannel, type HubChannelHost } from '../ops/hubChannels.ts';
import { useMobileStore } from '../state/mobileStore.ts';
import {
  LOCAL_ACCOUNT_ID,
  MemoryIndexedDbDriver,
  MobileNamespaceStore,
  generateMobileDeviceKeyBundle,
  generateScopedPushKey,
} from '../storage/index.ts';
import type { BrowserWebRtcConnectOptions, BrowserWebRtcTransport, HublinkChannel } from '../transport/index.ts';
import { HOME_STACK } from '../app/nav.ts';
import { LAST_CHOSEN_HUB_KEY, writeLastChosenHubId } from '../app/helpers.ts';
import { navigate } from '../app/navigation.ts';
import { appFixture, attachFakeLink } from './appFixture.tsx';
import { hubRig, pairedPhone, type Cleanups, type HubRig } from './hubRig.ts';
import { button, elapse, flushAct, row, startAt, until, useFakeClock } from './screens.ts';
import { teardown } from './teardown.ts';
import { currentRun, stillRunning } from './testRun.ts';

const app = appFixture();
const cleanups: Cleanups = [];

/** The run of the test now (testRun.ts): its helpers act only in it. */
let run = 0;

let visibility: DocumentVisibilityState = 'visible';

beforeEach(() => {
  run = currentRun();
  useFakeClock();
  visibility = 'visible';
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
});

afterEach(() =>
  teardown(
    app.unmount,
    async () => {
      // Each cleanup runs, also after one that failed.
      await teardown(...cleanups.splice(0).reverse());
    },
    () => vi.useRealTimers(),
    () => vi.restoreAllMocks(),
    () => localStorage.removeItem(LAST_CHOSEN_HUB_KEY),
    () => void delete (document as { visibilityState?: unknown }).visibilityState,
  ),
);

/** The page is shown or hidden, as switching apps or locking the phone does. */
async function show(v: DocumentVisibilityState): Promise<void> {
  stillRunning(run);
  visibility = v;
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

async function fire(target: EventTarget, type: string): Promise<void> {
  stillRunning(run);
  await act(async () => {
    target.dispatchEvent(new Event(type));
  });
}

type ConnectWss = (url: string) => ReturnType<HubRig['connectTransport']>;

function mount(store: MobileNamespaceStore, connectWss: ConnectWss, extra: MobileAppProps = {}) {
  useMobileStore.setState({ ...useMobileStore.getInitialState(), locale: 'en' });
  startAt();
  return app.mount({ cloud: null, ...extra, store, connectWss });
}

/** A desktop app's session on rig, taking one of its slots. */
async function desktopSession(rig: HubRig) {
  const keyPair = generateX25519KeyPair();
  rig.devices.register({ pubkey: keyPair.publicKey, name: 'Desk', user: 'owner', deviceClass: 'desktop' });
  const session = await openClientSession((await rig.connectTransport('wss://desk/hublink')) as unknown as BackendTransport, {
    hello: {
      proto: { min: HUBLINK_PROTO_VERSION, max: HUBLINK_PROTO_VERSION },
      api: { min: HUBLINK_API_VERSION, max: HUBLINK_API_VERSION },
      caps: [],
      build: 'desk',
    },
    staticKeyPair: keyPair,
    serverStaticPubKey: rig.identity.staticKeyPair.publicKey,
  });
  cleanups.push(() => session.close('test done'));
  return session;
}

const state = () => useMobileStore.getState();

describe('which Hub the phone reconnects to', () => {
  it('switching to another Hub never connects back to the one left', async () => {
    const lab = hubRig(cleanups);
    const home = hubRig(cleanups);
    const phone = await pairedPhone([
      ['lab', lab, 5000],
      ['home', home, 4999],
    ]);
    await mount(phone.store, phone.connectWss);
    await until(() => state().connectionStatus === 'connected');
    expect(state().activeHubId).toBe(lab.identity.hubId);

    // Menu › Hubs › home › Connect.
    act(() => navigate({ page: 'menu', menu: 'hub', hubId: home.identity.hubId }));
    await act(async () => button(app.container, t('hubs.connect'))!.click());
    await until(() => state().connectionStatus === 'connected' && state().activeHubId === home.identity.hubId);

    await elapse(60_000);
    expect(lab.urls).toEqual(['wss://lab.test/hublink']);
    expect(home.urls).toEqual(['wss://home.test/hublink']);
    expect(state().activeHubId).toBe(home.identity.hubId);
    expect(state().connectionStatus).toBe('connected');
    expect(lab.server.activeSessionCount).toBe(0);
  });

  it('disconnecting stops reconnecting, and the Hub drops the session', async () => {
    const lab = hubRig(cleanups);
    const phone = await pairedPhone([['lab', lab]]);
    await mount(phone.store, phone.connectWss);
    await until(() => state().connectionStatus === 'connected');

    act(() => navigate({ page: 'menu', menu: 'hub', hubId: lab.identity.hubId }));
    await act(async () => button(app.container, t('hubs.disconnect'))!.click());
    await until(() => lab.server.activeSessionCount === 0);
    await show('hidden');
    await show('visible');
    await fire(window, 'online');
    await elapse(120_000);
    expect(lab.urls).toHaveLength(1);
    expect(state().connectionStatus).toBe('disconnected');
  });

  it('prefers the Hub the user last explicitly chose at boot over lastConnectedAt', async () => {
    const lab = hubRig(cleanups);
    const home = hubRig(cleanups);
    const phone = await pairedPhone([
      ['lab', lab, 5000],
      ['home', home, 4999],
    ]);
    // lab has newer lastConnectedAt (5000 vs 4999), but user explicitly chose home.
    writeLastChosenHubId(home.identity.hubId);
    await mount(phone.store, phone.connectWss);
    await until(() => state().connectionStatus === 'connected');
    expect(state().activeHubId).toBe(home.identity.hubId);
    expect(home.urls).toEqual(['wss://home.test/hublink']);
    expect(lab.urls).toEqual([]);
  });
});

describe('removing a direct pairing', () => {
  /** Menu › Hubs › hubId › Remove pairing, confirmed. */
  async function remove(hubId: string) {
    act(() => navigate({ page: 'menu', menu: 'hub', hubId }));
    await act(async () => (row(app.container, 'remove')!.querySelector('.ui-row-main') as HTMLButtonElement).click());
    const dialog = document.querySelector('.modal.dialog') as HTMLElement;
    expect(dialog.textContent).toContain(t('hubs.removeBody'));
    await act(async () => (dialog.querySelector('button.danger') as HTMLButtonElement).click());
  }

  it('revokes the phone on the Hub, over a link of its own for a Hub in the background', async () => {
    const lab = hubRig(cleanups);
    const home = hubRig(cleanups);
    const phone = await pairedPhone([
      ['lab', lab, 5000],
      ['home', home, 4999],
    ]);
    const [inFront, behind] = phone.pairings;
    await mount(phone.store, phone.connectWss);
    await until(() => state().connectionStatus === 'connected' && state().activeHubId === lab.identity.hubId);

    await remove(home.identity.hubId);
    await until(() => state().pairings.length === 1);
    expect(home.devices.get(behind!.deviceId)).toBeUndefined();
    await until(() => home.server.activeSessionCount === 0);
    expect(state()).toMatchObject({ activeHubId: lab.identity.hubId, connectionStatus: 'connected' });

    await remove(lab.identity.hubId);
    await until(() => state().pairings.length === 0);
    expect(lab.devices.get(inFront!.deviceId)).toBeUndefined();
    expect(await phone.store.listAllPairings()).toEqual([]);
  });

  it('a Hub that already revoked the phone confirms the removal', async () => {
    const lab = hubRig(cleanups);
    const phone = await pairedPhone([['lab', lab]]);
    lab.devices.revoke(phone.pairings[0]!.deviceId);
    await mount(phone.store, phone.connectWss);
    await until(() => state().connectionStatus === 'revoked');

    await remove(lab.identity.hubId);
    await until(() => state().pairings.length === 0);
    expect(button(document.body, t('hubs.forgetLocal'))).toBeUndefined();
  });
});

describe('connecting again with backoff', () => {
  it('retries a first connection the Hub closes in the handshake, 1 s doubling, until it gets in', async () => {
    const lab = hubRig(cleanups, { server: { maxSessions: 1 } });
    const desk = await desktopSession(lab);
    const phone = await pairedPhone([['lab', lab]]);
    const attempts = () => lab.urls.filter((u) => u.includes('lab.test')).length;
    let dropped = 0;
    await mount(phone.store, async (url) => {
      const transport = await phone.connectWss(url);
      transport.onClose(() => dropped++);
      return transport;
    });

    // Full: the Hub drops the handshake with max_sessions, which WSS carries.
    await until(() => attempts() === 1 && dropped === 1 && state().statusMessage === t('status.closed.maxSessions'));
    expect(state().connectionStatus).toBe('reconnecting');
    await elapse(1_000);
    await until(() => attempts() === 2 && dropped === 2 && state().connectionStatus === 'reconnecting');
    await elapse(1_500);
    expect(attempts()).toBe(2);
    await elapse(500);
    await until(() => attempts() === 3 && dropped === 3 && state().connectionStatus === 'reconnecting');

    // A slot frees: the next attempt gets in.
    desk.close('desk gone');
    await elapse(4_000);
    await until(() => state().connectionStatus === 'connected');
    expect(attempts()).toBe(4);
    expect(state().statusMessage).toBeNull();
  });

  it('keeps retrying an unreachable Hub without end, at most 30 s apart', async () => {
    const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    const keys = await generateMobileDeviceKeyBundle(LOCAL_ACCOUNT_ID);
    await store.saveDeviceKeys(keys);
    await store.savePairing({
      accountId: LOCAL_ACCOUNT_ID,
      hubId: 'hub_unreachable',
      hubName: 'lab',
      hubPubkey: 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8',
      deviceId: 'dev_unreachable',
      deviceName: 'Phone',
      directEndpoints: [{ kind: 'wss', url: 'wss://lab.test/hublink', priority: 0 }],
      pushRoutingId: null,
      pushPubkey: null,
      pairedAt: 100,
      revoked: false,
    });
    let attempts = 0;
    await mount(store, () => {
      attempts++;
      return Promise.reject(new Error('tls_or_network_error'));
    });
    await until(() => attempts === 1 && state().connectionStatus === 'reconnecting');
    expect(state().statusMessage).toBe(t('status.hubUnreachable'));
    // 1, 2, 4, 8, 16, then 30 s apart.
    for (const [i, wait] of [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000].entries()) {
      await elapse(wait);
      await until(() => attempts === i + 2 && state().connectionStatus === 'reconnecting');
    }
    expect(attempts).toBe(9);
    await elapse(29_000);
    await flushAct();
    expect(attempts).toBe(9);
    expect(state().connectionStatus).toBe('reconnecting');
  });

  it('says the Hub’s key may have changed when it keeps closing handshakes for no reason', async () => {
    const lab = hubRig(cleanups);
    const phone = await pairedPhone([['lab', lab]]);
    // The Hub reads the first message under another key: it closes without a word.
    const other = hubRig(cleanups);
    let dropped = 0;
    await mount(phone.store, async (url) => {
      const transport = await other.connectTransport(url);
      transport.onClose(() => dropped++);
      return transport;
    });
    await until(() => dropped === 1 && state().statusMessage === t('status.closedByHub'));
    await elapse(1_000);
    await until(() => dropped === 2 && state().connectionStatus === 'reconnecting');
    await elapse(2_000);
    await until(() => dropped === 3 && state().statusMessage === t('status.keyMaybeChanged'));
    expect(state().connectionStatus).toBe('reconnecting');
    // Retrying may not fix it: the notice leads to the Hub's page too.
    const notice = app.container.querySelector('[data-connection="reconnecting"]')!;
    expect(button(notice, t('connection.retryNow'))).toBeDefined();
    await act(async () => button(notice, t('connection.manage'))!.click());
    const pairing = await phone.store.getPairing(LOCAL_ACCOUNT_ID, lab.identity.hubId);
    expect(state().nav.at(-1)).toEqual({ page: 'menu', menu: 'hub', hubId: lab.identity.hubId, pairingKey: pairing!.nsKey });
  });

  it('a notification of a Hub not paired here leads to the Hubs page, saying why, instead of waiting for it', async () => {
    const lab = hubRig(cleanups);
    const phone = await pairedPhone([['lab', lab]]);
    await mount(phone.store, phone.connectWss);
    await until(() => state().connectionStatus === 'connected');
    await act(async () => {
      window.dispatchEvent(new CustomEvent('mobile:open-target', { detail: { hubId: 'hub_removed', machineId: 'm1', chatId: 'c1' } }));
    });
    expect(state().nav.at(-1)).toEqual({ page: 'menu', menu: 'hubs' });
    expect(app.container.querySelector('[data-note="signIn"]')!.textContent).toBe(t('hubs.noteSignIn'));
    // Still on the Hub it was on.
    expect(state().activeHubId).toBe(lab.identity.hubId);
    expect(lab.urls).toHaveLength(1);
  });
});

describe('a cloud pairing over WebRTC', () => {
  const USER: CloudUser = {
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

  async function cloudPhone(rig: HubRig, opts: { readonly push?: boolean } = {}) {
    const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    const keys = await generateMobileDeviceKeyBundle('acc_1');
    await store.saveDeviceKeys(keys);
    const dev = rig.devices.register({ pubkey: keys.noisePublicKeyRaw, name: 'Phone', user: 'owner', deviceClass: 'mobile' });
    // Lock-screen notifications on: the Hub kept the push key the pairing carried.
    const pushKey = opts.push ? await generateScopedPushKey('push_1', 'acc_1', rig.identity.hubId) : null;
    if (pushKey) {
      await store.savePushKey(pushKey);
      rig.devices.setPushKey(dev.id, pushKey.publicKeyB64Url);
    }
    await store.savePairing({
      accountId: 'acc_1',
      hubId: rig.identity.hubId,
      hubName: 'lab',
      hubPubkey: rig.offer().key,
      deviceId: dev.id,
      cloudPairingId: 'pair_1',
      deviceName: 'Phone',
      // Its WSS endpoint is out of reach: WebRTC it is.
      directEndpoints: [{ kind: 'wss', url: 'wss://unreachable.test/hublink', priority: 0 }],
      pushRoutingId: pushKey ? 'rt_phone' : null,
      pushPubkey: pushKey?.publicKeyB64Url ?? null,
      pairedAt: 100,
      revoked: false,
    });
    const requests: string[] = [];
    const cloud = new MobileCloudClient({
      baseUrl: 'https://cloud.example.test',
      fetchImpl: async (input, init) => {
        const url = String(input);
        requests.push(`${init?.method ?? 'GET'} ${new URL(url).pathname}`);
        if (init?.method === 'DELETE' && url.includes('/v1/push/subscriptions/')) return Response.json({ ok: true });
        if (url.endsWith('/api/info')) return Response.json({ name: 'Cloud', version: '1', setup_required: false });
        if (url.endsWith('/api/auth/me')) return Response.json({ user: USER });
        if (url.endsWith('/v1/directory/hubs')) return Response.json({ hubs: [] });
        return Response.json({ error: 'not_found' }, { status: 404 });
      },
    });
    // The WebRTC transport, as connectBrowserWebRtcTransport makes it, over the rig.
    const calls: BrowserWebRtcConnectOptions[] = [];
    const transports: BrowserWebRtcTransport[] = [];
    const connectRtc: ConnectRtc = async (opts) => {
      calls.push(opts);
      const l0 = await rig.connectTransport('rtc://lab');
      const rtc: BrowserWebRtcTransport = {
        kind: 'rtc',
        sessionId: `rtc_${calls.length}`,
        leaseId: `lease_${calls.length}`,
        leaseExpiresAt: Date.now() + 300_000,
        leaseRenewedCount: 0,
        maxMessage: l0.maxMessage,
        lanes: l0.lanes,
        iceRestart: async () => {},
        renewLeaseNow: async () => null,
        close: (reason) => l0.close(reason),
        onClose: (fn) => l0.onClose(fn),
      };
      transports.push(rtc);
      return rtc;
    };
    const wssCalls: string[] = [];
    const connectWss: ConnectWss = (url) => {
      wssCalls.push(url);
      return Promise.reject(new Error('tls_or_network_error'));
    };
    return { store, cloud, calls, transports, connectRtc, connectWss, wssCalls, requests, device: dev };
  }

  it.each(['direct', 'cloud', 'recent'])('restores the %s route without guessing the Cloud account during boot', async (choice) => {
    const lab = hubRig(cleanups);
    const phone = await cloudPhone(lab);
    const { store, pairings, connectWss } = await pairedPhone([['lab', lab]], phone.store);
    const direct = pairings[0]!;
    const cloud = (await store.getPairing(USER.id, direct.hubId))!;
    const other = await store.savePairing({ ...cloud, accountId: 'different', hubName: 'Private' });
    await store.updateSession(other, { transport: 'rtc', connectedAt: 6000, leaseExpiresAt: null });
    await store.updateSession(cloud, { transport: 'rtc', connectedAt: 5000, leaseExpiresAt: null });
    const target = choice === 'direct' ? direct : cloud;
    if (choice !== 'recent') writeLastChosenHubId(target.hubId, target.nsKey);

    let finish!: () => void;
    vi.spyOn(phone.cloud, 'getMe').mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ user: USER, mfa_pending: false });
        }),
    );
    const { opsClient } = await mount(store, (url) => (url.includes('unreachable') ? phone.connectWss(url) : connectWss(url)), {
      cloud: phone.cloud,
      connectRtc: phone.connectRtc,
    });
    await until(() => !!finish);
    expect(state().account).toBeNull();
    expect(state().pairings.map((p) => p.nsKey)).toEqual([direct.nsKey]);
    expect(phone.calls).toHaveLength(0);
    if (choice === 'direct') await until(() => opsClient.connected);
    else expect(lab.urls).toEqual([]);
    const early = opsClient.connectionId;

    await act(async () => finish());
    await until(() => state().pairings.length === 2 && state().connectionStatus === 'connected');
    expect(state().activePairingKey).toBe(target.nsKey);
    expect(state().pairings).not.toContainEqual(other);
    expect(lab.urls).toHaveLength(1);
    if (choice === 'direct') expect(opsClient.connectionId).toBe(early);
    else expect(phone.calls).toHaveLength(1);
  });

  it('says on its notification switch when the Hub refuses the phone’s target', async () => {
    const lab = hubRig(cleanups);
    const phone = await cloudPhone(lab, { push: true });
    // The Hub kept another push key than the one the phone reports.
    lab.devices.setPushKey(phone.device.id, (await generateScopedPushKey('other', 'acc_1', lab.identity.hubId)).publicKeyB64Url);
    await mount(phone.store, phone.connectWss, { cloud: phone.cloud, connectRtc: phone.connectRtc });
    await until(() => state().connectionStatus === 'connected');
    const paired = state().pairings.find((p) => p.hubId === lab.identity.hubId && p.accountId === USER.id)!;
    await until(() => state().pushRefusals[paired.nsKey] === 'push_key_mismatch');
    act(() => navigate({ page: 'menu', menu: 'hub', hubId: lab.identity.hubId }));
    expect(app.container.textContent).toContain(t('push.hubRefused', { reason: '' }).split('(')[0]!.trim());
  });

  it('removing it ends its lock-screen notifications: the Hub forgets the target, the Cloud the registration, the browser the subscription', async () => {
    const lab = hubRig(cleanups);
    const phone = await cloudPhone(lab, { push: true });
    let unsubscribed = 0;
    const origSw = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker');
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        getRegistration: async () => ({
          pushManager: { getSubscription: async () => ({ unsubscribe: async () => (unsubscribed++, true) }) },
        }),
      },
    });
    cleanups.push(() => {
      if (origSw) Object.defineProperty(navigator, 'serviceWorker', origSw);
      else delete (navigator as unknown as { serviceWorker?: unknown }).serviceWorker;
    });
    await mount(phone.store, phone.connectWss, { cloud: phone.cloud, connectRtc: phone.connectRtc });
    await until(() => state().connectionStatus === 'connected');
    // Each session reports the target while notifications are on.
    await until(() => lab.devices.pushOf(phone.device.id)?.routingId === 'rt_phone');

    act(() => navigate({ page: 'menu', menu: 'hub', hubId: lab.identity.hubId }));
    await act(async () => (row(app.container, 'remove')!.querySelector('.ui-row-main') as HTMLButtonElement).click());
    const dialog = document.querySelector('.modal.dialog') as HTMLElement;
    expect(dialog.textContent).toContain(t('hubs.removeBody'));
    expect(document.activeElement?.textContent).toBe(t('dialog.cancel'));
    await act(async () => (dialog.querySelector('button.danger') as HTMLButtonElement).click());

    // This rig has no Cloud publisher. An unconfirmed removal preserves the pairing.
    await until(() => !!button(document.body, t('hubs.forgetLocal')));
    expect(document.body.textContent).toContain(t('hubs.revokeFailed'));
    expect(state().pairings).toHaveLength(1);
    expect(unsubscribed).toBe(0);
    await act(async () => button(document.body, t('ui.retry'))!.click());
    await until(() => !!button(document.body, t('hubs.forgetLocal')));
    await act(async () => button(document.body, t('hubs.forgetLocal'))!.click());
    await until(() => unsubscribed === 1 && state().pairings.length === 0);
    await flushAct();
    expect(lab.devices.pushOf(phone.device.id)).toMatchObject({ routingId: null, enabled: false });
    expect(phone.requests).toContain('DELETE /v1/push/subscriptions/rt_phone');
    expect(await phone.store.listAllPairings()).toEqual([]);
    expect(await phone.store.getPendingPushUnregistrations()).toEqual([]);
    // Forgotten on this phone only: the Hub still lists it until revoked there.
    expect(lab.devices.get(phone.device.id)).toBeTruthy();
  });

  it('falls back to WebRTC, and a lease that lapsed while the phone slept reconnects rather than reading as revoked', async () => {
    const lab = hubRig(cleanups);
    const phone = await cloudPhone(lab);
    await mount(phone.store, phone.connectWss, { cloud: phone.cloud, connectRtc: phone.connectRtc });
    await until(() => state().connectionStatus === 'connected');
    expect(phone.wssCalls).toEqual(['wss://unreachable.test/hublink']);
    expect(phone.calls).toHaveLength(1);
    expect(state().transportKind).toBe('rtc');

    // The transport's lease could not be renewed (410 lease_expired): it ends as a drop.
    act(() => phone.transports[0]!.close('lease_expired'));
    await until(() => state().connectionStatus === 'reconnecting');
    await elapse(1_000);
    await until(() => state().connectionStatus === 'connected');
    expect(phone.calls).toHaveLength(2);
    // A delayed revocation belongs to the expired lease, even on the same Hub.
    act(() => phone.calls[0]!.onRevoked?.('device_revoked'));
    expect(state().connectionStatus).toBe('connected');
  });

  it('stops for good when Cloud revokes the phone', async () => {
    const lab = hubRig(cleanups);
    const phone = await cloudPhone(lab);
    await mount(phone.store, phone.connectWss, { cloud: phone.cloud, connectRtc: phone.connectRtc });
    await until(() => state().connectionStatus === 'connected');

    act(() => {
      phone.calls[0]!.onRevoked?.('device_revoked');
      phone.transports[0]!.close('device_revoked');
    });
    expect(state().connectionStatus).toBe('revoked');
    await show('hidden');
    await show('visible');
    await elapse(120_000);
    expect(phone.calls).toHaveLength(1);
    expect(state().connectionStatus).toBe('revoked');
  });

  it('shows a sign-in prompt on 401 when Cloud-paired Hubs exist instead of first-run pairing', async () => {
    const lab = hubRig(cleanups);
    const phone = await cloudPhone(lab);
    const signedOutCloud = new MobileCloudClient({
      baseUrl: 'https://cloud.example.test',
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith('/api/info')) return Response.json({ name: 'Cloud', version: '1', setup_required: false });
        if (url.endsWith('/api/auth/me')) return Response.json({ error: 'unauthorized' }, { status: 401 });
        return Response.json({ error: 'not_found' }, { status: 404 });
      },
    });
    await mount(phone.store, phone.connectWss, { cloud: signedOutCloud, connectRtc: phone.connectRtc });
    await until(() => app.container.textContent!.includes(t('home.signInTitle')));
    expect(app.container.textContent).not.toContain(t('home.pairTitle'));
    await act(async () => button(app.container, t('auth.signIn'))!.click());
    expect(state().nav.at(-1)).toEqual({ page: 'menu', menu: 'hubs' });
  });

  it('shows Cloud unreachable when boot auth fails on network error and retries on online', async () => {
    const lab = hubRig(cleanups);
    const phone = await cloudPhone(lab);
    let online = false;
    let meCalls = 0;
    const flakyCloud = new MobileCloudClient({
      baseUrl: 'https://cloud.example.test',
      fetchImpl: async (input) => {
        const url = String(input);
        if (!online) throw new TypeError('network down');
        if (url.endsWith('/api/info')) return Response.json({ name: 'Cloud', version: '1', setup_required: false });
        if (url.endsWith('/api/auth/me')) {
          meCalls++;
          return Response.json({ user: USER });
        }
        if (url.endsWith('/v1/directory/hubs')) return Response.json({ hubs: [] });
        return Response.json({ error: 'not_found' }, { status: 404 });
      },
    });
    await mount(phone.store, phone.connectWss, { cloud: flakyCloud, connectRtc: phone.connectRtc });
    await until(() => app.container.textContent!.includes(t('home.cloudUnreachable')));
    expect(app.container.textContent).not.toContain(t('home.pairTitle'));

    // Network comes back: online event retries Cloud auth and connects to the stored Cloud Hub.
    online = true;
    await fire(window, 'online');
    await until(() => meCalls >= 1 && state().connectionStatus === 'connected');
    expect(state().activeHubId).toBe(lab.identity.hubId);
  });
});

describe('the page going away and coming back', () => {
  it('keeps the session across a short trip away, which a PING confirms', async () => {
    const lab = hubRig(cleanups);
    const phone = await pairedPhone([['lab', lab]]);
    await mount(phone.store, phone.connectWss);
    await until(() => state().connectionStatus === 'connected');

    await show('hidden');
    await elapse(3_000);
    await show('visible');
    await elapse(10_000);
    expect(lab.urls).toHaveLength(1);
    expect(state().connectionStatus).toBe('connected');
    expect(lab.server.activeSessionCount).toBe(1);
  });

  it('coming back to a session that died while away connects anew, in place of the dead one', async () => {
    const lab = hubRig(cleanups);
    const phone = await pairedPhone([['lab', lab]]);
    await mount(phone.store, phone.connectWss);
    await until(() => state().connectionStatus === 'connected');

    // Locked: the connection goes silent, and neither side notices.
    await show('hidden');
    lab.silence();
    await elapse(60_000);
    expect(lab.urls).toHaveLength(1);

    await show('visible');
    await elapse(5_000);
    await until(() => lab.urls.length === 2 && state().connectionStatus === 'connected');
    // The Hub let the phone's new session take the dead one's place.
    expect(lab.server.activeSessionCount).toBe(1);
  });

  it('pagehide ends the session so the Hub frees its slot at once; pageshow connects again', async () => {
    const lab = hubRig(cleanups);
    const phone = await pairedPhone([['lab', lab]]);
    await mount(phone.store, phone.connectWss);
    await until(() => state().connectionStatus === 'connected');

    await fire(window, 'pagehide');
    await until(() => lab.server.activeSessionCount === 0);
    expect(state().connectionStatus).toBe('disconnected');
    await elapse(60_000);
    expect(lab.urls).toHaveLength(1);

    await fire(window, 'pageshow');
    await until(() => state().connectionStatus === 'connected');
    expect(lab.urls).toHaveLength(2);
  });

  it('a drop while hidden waits for the page to come back instead of retrying meanwhile', async () => {
    const lab = hubRig(cleanups);
    const phone = await pairedPhone([['lab', lab]]);
    await mount(phone.store, phone.connectWss);
    await until(() => state().connectionStatus === 'connected');

    await show('hidden');
    act(() => lab.drop());
    await until(() => state().connectionStatus === 'reconnecting');
    await elapse(120_000);
    expect(lab.urls).toHaveLength(1);

    await show('visible');
    await until(() => state().connectionStatus === 'connected');
    expect(lab.urls).toHaveLength(2);
  });
});

describe('a terminal agent the Hub says is gone', () => {
  /** The phone connected to lab, which knows machine m1 ready with Claude
   * Code waiting in its terminal t9, as reading its layout told it. */
  async function phoneWithAgent() {
    const lab = hubRig(cleanups);
    const phone = await pairedPhone([['lab', lab]]);
    const { opsClient: ops } = await mount(phone.store, phone.connectWss);
    await until(() => state().connectionStatus === 'connected');
    await until(() => !state().syncing && state().machines.some((m) => m.id === 'm1'));
    await elapse(1_100);
    // Preserve the Hub's SSH target. Changing it retires the terminal records
    // when the next machine update arrives.
    const ready = { ...state().machines.find((m) => m.id === 'm1')!, status: 'ready' as const };
    act(() =>
      useMobileStore.setState({
        machines: [ready],
        terminalRecords: { m1: { t9: { address: 't9', state: 'live', title: 'refactor', agent: 'claude', agent_status: 'blocked' } } },
      }),
    );
    const invokes = vi.spyOn(ops, 'invoke');
    const reads = () =>
      invokes.mock.calls.filter(([op]) => op === 'terminal.layout').map(([, params]) => (params as { machineId?: string })?.machineId);
    const clearReads = () => invokes.mockClear();
    const agent = () => state().terminalRecords.m1?.t9?.agent;
    return { lab, ops, ready, reads, clearReads, agent };
  }

  it('without agent_left (a Hub of an earlier release, which said so also when it stopped observing) stays, and its machine is read again on coming back', async () => {
    const { lab, ops, ready, reads, clearReads, agent } = await phoneWithAgent();
    /** Hides the page and shows it again a second later, m1 ready (this
     * Hub never connects it, and tells so once a read follows it). */
    const away = async () => {
      await show('hidden');
      await elapse(1_000);
      act(() => useMobileStore.setState({ machines: [ready] }));
      await show('visible');
      await elapse(500);
    };
    // Back to the front: the machine, never read yet, is read.
    await away();
    await until(() => reads().includes('m1'));
    clearReads();
    // Again moments later: read lately, it is not.
    await away();
    expect(reads()).toEqual([]);
    let delivered = false;
    cleanups.push(
      ops.onEvents((ev) => {
        if (ev.event === 'agent.update' && ev.data.terminal === 't9') delivered = true;
      }),
    );
    await act(async () => {
      lab.hub.machines.publishAgent({
        m: 'm1',
        data: { agent: null, agent_status: null, display_agent: null, terminal: 't9', title: '' },
      });
    });
    await until(() => delivered);
    expect(agent()).toBe('claude');
    expect(reads()).toEqual([]);
    // Back to the front moments after the last read: this machine is read again.
    await away();
    await until(() => reads().includes('m1'));
  });

  it('with agent_left is gone', async () => {
    const { lab, agent } = await phoneWithAgent();
    await act(async () => {
      lab.hub.machines.publishAgent({
        m: 'm1',
        data: { agent: null, agent_status: null, display_agent: null, terminal: 't9', title: '', agent_left: true },
      });
    });
    await until(() => agent() === undefined);
    await flushAct();
    expect(state().terminalRecords.m1?.t9).toMatchObject({ address: 't9', state: 'live' });
  });
});

describe('attaching again to what the Hub ended', () => {
  it('retries a channel refused during a workspace restart on the same authenticated connection', async () => {
    const lab = hubRig(cleanups);
    const phone = await pairedPhone([['lab', lab]]);
    const fetch = lab.hub.fetch.bind(lab.hub);
    let subscriptions = 0;
    let restart!: () => void;
    vi.spyOn(lab.hub, 'fetch').mockImplementation((request, peer) => {
      if (new URL(request.url).pathname === '/ws') {
        const stream = requestStreams.get(request)!;
        restart = () => stream.cancel(undefined, 'workspace_restarting');
        if (++subscriptions === 2) {
          restart();
          return Promise.resolve(new Response(null, { status: 503 }));
        }
      }
      return fetch(request, peer);
    });
    await mount(phone.store, phone.connectWss);
    await until(() => subscriptions === 1 && state().machines.length > 0 && !state().syncing);
    act(() => restart());
    await elapse(1_000);
    await until(() => subscriptions === 2 && !state().syncing);
    await elapse(1_999);
    expect(subscriptions).toBe(2);
    await elapse(1);
    await until(() => subscriptions === 3 && !state().syncing && !state().syncError);
    expect(state().connectionStatus).toBe('connected');
    expect(lab.urls).toHaveLength(1);
  });

  it('a chat the Hub detached is attached again with backoff while it is shown', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const lab = hubRig(cleanups);
    const phone = await pairedPhone([['lab', lab]]);
    let subscribes = 0;
    let settled = 0;
    await mount(phone.store, phone.connectWss, {
      onOpsClientReady: (c) => {
        const invoke = c.invoke.bind(c);
        c.invoke = ((op: string, params?: Record<string, unknown>, opts?: { readonly summary?: string }) => {
          const res = invoke(op as never, params as never, opts);
          if (op === 'chat.subscribe') {
            subscribes++;
            void res.promise.finally(() => {
              settled++;
            });
          }
          return res;
        }) as typeof c.invoke;
      },
    });
    await until(() => state().connectionStatus === 'connected');

    // A chat of the Hub's machine m1, which is not connected: the Hub detaches it (`offline`).
    await act(async () => {
      window.dispatchEvent(new CustomEvent('mobile:open-target', { detail: { machineId: 'm1', chatId: 'c0123456789abcdef' } }));
    });
    await until(() => subscribes === 1 && settled === 1);
    await elapse(1_000);
    await until(() => subscribes === 2 && settled === 2);
    await elapse(2_000);
    await until(() => subscribes === 3 && settled === 3);

    // Away from the chat: nothing more.
    act(() => state().setNav(HOME_STACK));
    await elapse(60_000);
    expect(subscribes).toBe(3);
  });

  it('tells what a channel the Hub closed carried, so the app attaches it again', () => {
    const notices: Array<Record<string, unknown>> = [];
    const closers: Array<(reason: string) => void> = [];
    const host: HubChannelHost = {
      openChannel: (_path, _onMessage, onClose) => {
        closers.push(onClose);
        const ch: HublinkChannel = { state: 'open', send: () => true, close: () => {} };
        return Promise.resolve(ch);
      },
      emit: (event, data) => {
        if (event === 'session.notice') notices.push(data);
      },
    };
    const chat = new ChatChannel(host, 1_000);
    void chat.subscribe('m1', 'c1', { tail: 300 }, 'v1').catch(() => {});
    closers[0]!('hub restarted the channel');
    expect(notices).toEqual([{ kind: 'chat.detached', machineId: 'm1', chatId: 'c1', ref: 'v1', code: 'channel_closed' }]);
    expect(chat.dead).toBe(true);

    const term = new TermChannel(host, 1_000, 1_000);
    closers[1]!('hub restarted the channel');
    expect(notices.at(-1)).toEqual({ kind: 'terminal.channelClosed', reason: 'hub restarted the channel' });
    expect(term.dead).toBe(true);
  });
});

describe('what the phone missed while away', () => {
  it('reading the Hub again tells a change to blocked that no live event told', async () => {
    const { opsClient: ops } = await mount(
      new MobileNamespaceStore(new MemoryIndexedDbDriver()),
      () => Promise.reject(new Error('unused')),
      { autoConnect: false },
    );
    act(() => useMobileStore.setState({ activeHubId: 'hub_away', connectionStatus: 'connected' }));
    const fake = attachFakeLink(ops);

    /** Reads the Hub (the menu's refresh, as a reconnect's resume does), its
     * one machine's terminal t9 running Claude Code at status: read with the
     * machine's layout, never with a list of each machine's terminals. */
    const readHub = async (status: string) => {
      const before = fake.sent.length;
      await act(async () => {
        if (!row(app.container, 'refresh')) navigate({ page: 'menu', menu: 'root' });
      });
      await act(async () => {
        (row(app.container, 'refresh')!.querySelector('.ui-row-main') as HTMLButtonElement).click();
      });
      await act(async () => {
        fake.sent.findLast((s) => s.op === 'inbox.subscribe')!.resolve({ subscribed: true });
      });
      await act(async () => {
        for (const req of fake.sent.slice(before)) {
          if (req.op === 'machines.list') req.resolve([{ id: 'local', label: 'MacBook', kind: 'local', status: 'ready' }]);
          else if (req.op === 'inbox.list') req.resolve({ machines: {} });
        }
      });
      await act(async () => {
        // Reading the machine's layout, its terminals come first (the
        // terminal channel's snapshot).
        fake.emit({
          v: 1,
          event: 'terminal.update',
          data: {
            machineId: 'local',
            msg: {
              t: 'snapshot',
              m: 'local',
              terminals: [{ address: 't9', state: 'live', title: 'claude', agent: 'claude', agent_status: status }],
            },
          },
        });
        for (const req of fake.sent.slice(before)) {
          if (req.op === 'terminal.layout') req.resolve({ version: 0, value: null });
        }
      });
    };

    await readHub('working');
    await elapse(1_100);
    expect(app.container.querySelector('.m-banner')).toBeNull();

    // Meanwhile the agent stopped for a decision; the event never came.
    await readHub('blocked');
    await until(() => app.container.querySelector('.m-banner.blocked') !== null);
    expect(app.container.querySelector('.m-banner.blocked')?.textContent).toContain('Claude Code');

    // Read again with nothing new: no second alert.
    act(() => useMobileStore.getState().setLiveBanner(null));
    await readHub('blocked');
    expect(app.container.querySelector('.m-banner')).toBeNull();
  });
});
