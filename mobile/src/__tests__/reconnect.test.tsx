// The phone keeping its connection to the active Hub: reconnecting with
// backoff after a drop or a failed first connection, never back to a Hub it
// left, across the page going to the background and back, and attaching
// again to what the Hub ended while the session went on. Time is the fake
// clock of vitest (advancing with real time for the in-process Hub).
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateX25519KeyPair } from '../../../backend/shared/proto/hublink/crypto.ts';
import { HUBLINK_API_VERSION, HUBLINK_PROTO_VERSION } from '../../../backend/shared/proto/hublink/hello.ts';
import { openClientSession } from '../../../backend/shared/proto/hublink/session.ts';
import type { Transport as BackendTransport } from '../../../backend/shared/proto/hublink/transport.ts';
import { App } from '../App.tsx';
import type { ConnectRtc } from '../app/useMobileHub.ts';
import { MobileCloudClient, type CloudUser } from '../auth/index.ts';
import { t } from '../i18n/index.ts';
import type { MobileOpsClient } from '../ops/index.ts';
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
import { createFakeLink } from './fakeLink.ts';
import { hubRig, type Cleanups, type HubRig } from './hubRig.ts';
import { button, row, startAt } from './screens.ts';
import { teardown } from './teardown.ts';
import { currentRun, stillRunning } from './testRun.ts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;
const cleanups: Cleanups = [];

/** The run of the test now (testRun.ts): its helpers act only in it. */
let run = 0;

beforeEach(() => {
  run = currentRun();
  vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
});

let visibility: DocumentVisibilityState = 'visible';

beforeEach(() => {
  visibility = 'visible';
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
});

afterEach(() =>
  teardown(
    () => {
      const r = root;
      root = null;
      if (r) act(() => r.unmount());
    },
    () => {
      container?.remove();
      container = null;
    },
    async () => {
      // Each cleanup runs, also after one that failed.
      await teardown(...cleanups.splice(0).reverse());
    },
    () => vi.useRealTimers(),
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

async function until(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  const mine = run;
  while (!check()) {
    stillRunning(mine);
    if (performance.now() > deadline) throw new Error('timed out waiting for condition');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
}

/** Moves the fake clock on by ms, letting what it starts run. */
async function elapse(ms: number): Promise<void> {
  stillRunning(run);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function resetStore(): void {
  useMobileStore.getState().resetNamespaceData();
  startAt();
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
}

/** A phone paired directly with each rig (its WSS URL `wss://<name>.test/hublink`); the
 * first rig is the Hub it connected to last. */
async function phonePairedWith(rigs: ReadonlyArray<readonly [string, HubRig]>) {
  const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
  const keys = await generateMobileDeviceKeyBundle(LOCAL_ACCOUNT_ID);
  await store.saveDeviceKeys(keys);
  for (const [i, [name, rig]] of rigs.entries()) {
    const dev = rig.devices.register({ pubkey: keys.noisePublicKeyRaw, name: 'Phone', user: 'owner', deviceClass: 'mobile' });
    await store.savePairing({
      accountId: LOCAL_ACCOUNT_ID,
      hubId: rig.identity.hubId,
      hubName: name,
      hubPubkey: rig.offer().key,
      deviceId: dev.id,
      deviceName: 'Phone',
      directEndpoints: [{ kind: 'wss', url: `wss://${name}.test/hublink`, priority: 0 }],
      pushRoutingId: null,
      pushPubkey: null,
      pairedAt: 100 - i,
      revoked: false,
    });
    await store.saveSession({
      accountId: LOCAL_ACCOUNT_ID,
      hubId: rig.identity.hubId,
      leaseId: null,
      leaseToken: null,
      leaseExpiresAt: null,
      lastTransportKind: 'wss',
      lastConnectedAt: 5000 - i,
      uncertainActions: [],
    });
  }
  const connectWss = (url: string) => {
    const rig = rigs.find(([name]) => url.includes(`${name}.test`))?.[1];
    if (!rig) return Promise.reject(new Error(`no Hub at ${url}`));
    return rig.connectTransport(url);
  };
  return { store, keys, connectWss };
}

type ConnectWss = (url: string) => ReturnType<HubRig['connectTransport']>;

async function mount(
  store: MobileNamespaceStore,
  connectWss: ConnectWss,
  extra: {
    readonly cloud?: MobileCloudClient | null;
    readonly connectRtc?: ConnectRtc;
    readonly onOpsClientReady?: (c: MobileOpsClient) => void;
    readonly autoConnect?: boolean;
  } = {},
) {
  resetStore();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <App
        cloud={extra.cloud ?? null}
        store={store}
        connectWss={connectWss}
        connectRtc={extra.connectRtc}
        onOpsClientReady={extra.onOpsClientReady}
        autoConnect={extra.autoConnect}
      />,
    );
  });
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
    const phone = await phonePairedWith([
      ['lab', lab],
      ['home', home],
    ]);
    await mount(phone.store, phone.connectWss);
    await until(() => state().connectionStatus === 'connected');
    expect(state().activeHubId).toBe(lab.identity.hubId);

    // Menu › Hubs › home › Connect.
    act(() => navigate({ page: 'menu', menu: 'hub', hubId: home.identity.hubId }));
    await act(async () => button(container!, t('hubs.connect'))!.click());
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
    const phone = await phonePairedWith([['lab', lab]]);
    await mount(phone.store, phone.connectWss);
    await until(() => state().connectionStatus === 'connected');

    act(() => navigate({ page: 'menu', menu: 'hub', hubId: lab.identity.hubId }));
    await act(async () => button(container!, t('hubs.disconnect'))!.click());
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
    const phone = await phonePairedWith([
      ['lab', lab],
      ['home', home],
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

describe('connecting again with backoff', () => {
  it('retries a first connection the Hub closes in the handshake, 1 s doubling, until it gets in', async () => {
    const lab = hubRig(cleanups, { server: { maxSessions: 1 } });
    const desk = await desktopSession(lab);
    const phone = await phonePairedWith([['lab', lab]]);
    const attempts = () => lab.urls.filter((u) => u.includes('lab.test')).length;
    let dropped = 0;
    await mount(phone.store, async (url) => {
      const transport = await phone.connectWss(url);
      transport.onClose(() => dropped++);
      return transport;
    });

    // Full: the Hub drops the handshake with max_sessions, which WSS carries.
    await until(() => attempts() === 1 && state().statusMessage === t('status.closed.maxSessions'));
    expect(state().connectionStatus).toBe('reconnecting');
    await elapse(1_000);
    await until(() => attempts() === 2);
    await elapse(1_500);
    expect(attempts()).toBe(2);
    await elapse(500);
    await until(() => attempts() === 3 && dropped === 3);

    // A slot frees: the next attempt gets in.
    desk.close('desk gone');
    await elapse(4_000);
    await until(() => state().connectionStatus === 'connected');
    expect(attempts()).toBe(4);
    expect(state().statusMessage).toBeNull();
  });

  it('keeps retrying an unreachable Hub without end, at most 30 s apart', { timeout: 15_000 }, async () => {
    // Pure in-memory store and rejected connectWss: disable wall-clock drift so
    // parallel CPU load cannot shift the exact backoff timer schedule, and flush
    // real macrotasks (setImmediate) for React/IDB/Promise turns without moving
    // the fake clock.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const flushUntil = async (check: () => boolean) => {
      const deadline = performance.now() + 5_000;
      const mine = run;
      while (!check()) {
        stillRunning(mine);
        if (performance.now() > deadline) throw new Error('timed out waiting for condition');
        await act(async () => {
          await new Promise<void>((r) => setImmediate(r));
        });
      }
    };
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
    await flushUntil(() => attempts === 1 && state().connectionStatus === 'reconnecting');
    expect(state().statusMessage).toBe(t('status.hubUnreachable'));
    // 1, 2, 4, 8, 16, then 30 s apart.
    for (const [i, wait] of [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000].entries()) {
      await elapse(wait);
      await flushUntil(() => attempts === i + 2 && state().connectionStatus === 'reconnecting');
    }
    expect(attempts).toBe(9);
    await elapse(29_000);
    await act(async () => {
      await new Promise<void>((r) => setImmediate(r));
    });
    expect(attempts).toBe(9);
    expect(state().connectionStatus).toBe('reconnecting');
  });

  it('says the Hub’s key may have changed when it keeps closing handshakes for no reason', async () => {
    const lab = hubRig(cleanups);
    const phone = await phonePairedWith([['lab', lab]]);
    // The Hub reads the first message under another key: it closes without a word.
    const other = hubRig(cleanups);
    await mount(phone.store, (url) => other.connectTransport(url));
    await until(() => state().statusMessage === t('status.closedByHub'));
    await elapse(1_000);
    await elapse(2_000);
    await until(() => state().statusMessage === t('status.keyMaybeChanged'));
    expect(state().connectionStatus).toBe('reconnecting');
    // Retrying may not fix it: the notice leads to the Hub's page too.
    const notice = container!.querySelector('[data-connection="reconnecting"]')!;
    expect(button(notice, t('connection.retryNow'))).toBeDefined();
    await act(async () => button(notice, t('connection.manage'))!.click());
    expect(state().nav.at(-1)).toEqual({ page: 'menu', menu: 'hub', hubId: lab.identity.hubId });
  });

  it('a notification of a Hub not paired here leads to the Hubs page, saying why, instead of waiting for it', async () => {
    const lab = hubRig(cleanups);
    const phone = await phonePairedWith([['lab', lab]]);
    await mount(phone.store, phone.connectWss);
    await until(() => state().connectionStatus === 'connected');
    await act(async () => {
      window.dispatchEvent(new CustomEvent('mobile:open-target', { detail: { hubId: 'hub_removed', machineId: 'm1', chatId: 'c1' } }));
    });
    expect(state().nav.at(-1)).toEqual({ page: 'menu', menu: 'hubs' });
    expect(container!.querySelector('[data-note="signIn"]')!.textContent).toBe(t('hubs.noteSignIn'));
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

  it('says on its notification switch when the Hub refuses the phone’s target', async () => {
    const lab = hubRig(cleanups);
    const phone = await cloudPhone(lab, { push: true });
    // The Hub kept another push key than the one the phone reports.
    lab.devices.setPushKey(phone.device.id, (await generateScopedPushKey('other', 'acc_1', lab.identity.hubId)).publicKeyB64Url);
    await mount(phone.store, phone.connectWss, { cloud: phone.cloud, connectRtc: phone.connectRtc });
    await until(() => state().connectionStatus === 'connected');
    await until(() => state().pushRefusals[lab.identity.hubId] === 'push_key_mismatch');
    act(() => navigate({ page: 'menu', menu: 'hub', hubId: lab.identity.hubId }));
    expect(container!.textContent).toContain(t('push.hubRefused', { reason: '' }).split('(')[0]!.trim());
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
    await act(async () => (row(container!, 'remove')!.querySelector('.ui-row-main') as HTMLButtonElement).click());
    const dialog = document.querySelector('.modal.dialog') as HTMLElement;
    expect(dialog.textContent).toContain(t('hubs.removeBody'));
    expect(document.activeElement?.textContent).toBe(t('dialog.cancel'));
    await act(async () => (dialog.querySelector('button.danger') as HTMLButtonElement).click());

    await until(() => unsubscribed === 1);
    expect(lab.devices.pushOf(phone.device.id)).toMatchObject({ routingId: null, enabled: false });
    expect(phone.requests).toContain('DELETE /v1/push/subscriptions/rt_phone');
    expect(await phone.store.listAllPairings()).toEqual([]);
    expect(await phone.store.getPendingPushUnregistrations()).toEqual([]);
    // The removal is the phone's own: the Hub still lists it until revoked there.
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
    await until(() => container!.textContent!.includes(t('home.signInTitle')));
    expect(container!.textContent).not.toContain(t('home.pairTitle'));
    await act(async () => button(container!, t('auth.signIn'))!.click());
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
    await until(() => container!.textContent!.includes(t('home.cloudUnreachable')));
    expect(container!.textContent).not.toContain(t('home.pairTitle'));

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
    const phone = await phonePairedWith([['lab', lab]]);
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
    const phone = await phonePairedWith([['lab', lab]]);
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
    const phone = await phonePairedWith([['lab', lab]]);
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
    const phone = await phonePairedWith([['lab', lab]]);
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
    const phone = await phonePairedWith([['lab', lab]]);
    let ops: MobileOpsClient | null = null;
    await mount(phone.store, phone.connectWss, { onOpsClientReady: (c) => (ops = c) });
    await until(() => state().connectionStatus === 'connected');
    await elapse(1_100);
    act(() =>
      useMobileStore.setState({
        machines: [{ id: 'm1', label: 'GPU Box', kind: 'ssh', status: 'ready' }],
        terminalRecords: { m1: { t9: { address: 't9', state: 'live', title: 'refactor', agent: 'claude', agent_status: 'blocked' } } },
      }),
    );
    const reads = vi.spyOn(ops!, 'getLayout');
    const agent = () => state().terminalRecords.m1?.t9?.agent;
    return { lab, reads, agent };
  }

  it('without agent_left (a Hub of an earlier release, which said so also when it stopped observing) stays, and its machine is read again on coming back', async () => {
    const { lab, reads, agent } = await phoneWithAgent();
    /** Hides the page and shows it again a second later, m1 ready (this
     * Hub never connects it, and tells so once a read follows it). */
    const away = async () => {
      await show('hidden');
      await elapse(1_000);
      act(() => useMobileStore.setState({ machines: [{ id: 'm1', label: 'GPU Box', kind: 'ssh', status: 'ready' }] }));
      await show('visible');
      await elapse(500);
    };
    // Back to the front: the machine, never read yet, is read.
    await away();
    await until(() => reads.mock.calls.some(([m]) => m === 'm1'));
    reads.mockClear();
    // Again moments later: read lately, it is not.
    await away();
    expect(reads).not.toHaveBeenCalled();
    act(() =>
      lab.hub.machines.publishAgent({
        m: 'm1',
        data: { agent: null, agent_status: null, display_agent: null, terminal: 't9', title: '' },
      }),
    );
    await elapse(200);
    expect(agent()).toBe('claude');
    expect(reads).not.toHaveBeenCalled();
    // Back to the front moments after the last read: this machine is read again.
    await away();
    await until(() => reads.mock.calls.some(([m]) => m === 'm1'));
  });

  it('with agent_left is gone', async () => {
    const { lab, agent } = await phoneWithAgent();
    act(() =>
      lab.hub.machines.publishAgent({
        m: 'm1',
        data: { agent: null, agent_status: null, display_agent: null, terminal: 't9', title: '', agent_left: true },
      }),
    );
    await until(() => agent() === undefined);
    expect(state().terminalRecords.m1?.t9).toMatchObject({ address: 't9', state: 'live' });
  });
});

describe('attaching again to what the Hub ended', () => {
  it('a chat the Hub detached is attached again with backoff while it is shown', async () => {
    const lab = hubRig(cleanups);
    const phone = await phonePairedWith([['lab', lab]]);
    let subscribes = 0;
    await mount(phone.store, phone.connectWss, {
      onOpsClientReady: (c) => {
        const subscribe = c.subscribeChat.bind(c);
        c.subscribeChat = (...args) => {
          subscribes++;
          return subscribe(...args);
        };
      },
    });
    await until(() => state().connectionStatus === 'connected');

    // A chat of the Hub's machine m1, which is not connected: the Hub detaches it (`offline`).
    await act(async () => {
      window.dispatchEvent(new CustomEvent('mobile:open-target', { detail: { machineId: 'm1', chatId: 'c0123456789abcdef' } }));
    });
    await until(() => subscribes === 1);
    await elapse(1_000);
    await until(() => subscribes === 2);
    await elapse(2_000);
    await until(() => subscribes === 3);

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
    let ops: MobileOpsClient | null = null;
    await mount(new MobileNamespaceStore(new MemoryIndexedDbDriver()), () => Promise.reject(new Error('unused')), {
      autoConnect: false,
      onOpsClientReady: (c) => (ops = c),
    });
    act(() => useMobileStore.setState({ activeHubId: 'hub_away', connectionStatus: 'connected' }));
    const fake = createFakeLink();
    ops!.attachLink(fake.link);

    /** Reads the Hub (the menu's refresh, as a reconnect's resume does), its
     * one machine's terminal t9 running Claude Code at status: read with the
     * machine's layout, never with a list of each machine's terminals. */
    const readHub = async (status: string) => {
      const before = fake.sent.length;
      await act(async () => {
        if (!row(container!, 'refresh')) navigate({ page: 'menu', menu: 'root' });
      });
      await act(async () => {
        (row(container!, 'refresh')!.querySelector('.ui-row-main') as HTMLButtonElement).click();
      });
      await act(async () => {
        for (const req of fake.sent.slice(before)) {
          if (req.op === 'inbox.subscribe') req.resolve({ subscribed: true });
          else if (req.op === 'machines.list') req.resolve([{ id: 'local', label: 'MacBook', kind: 'local', status: 'ready' }]);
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
    expect(container!.querySelector('.m-banner')).toBeNull();

    // Meanwhile the agent stopped for a decision; the event never came.
    await readHub('blocked');
    await until(() => container!.querySelector('.m-banner.blocked') !== null);
    expect(container!.querySelector('.m-banner.blocked')?.textContent).toContain('Claude Code');

    // Read again with nothing new: no second alert.
    act(() => useMobileStore.getState().setLiveBanner(null));
    await readHub('blocked');
    expect(container!.querySelector('.m-banner')).toBeNull();
  });
});
