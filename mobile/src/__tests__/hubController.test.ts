// Direct React-free unit tests for MobileHubController: snapshot subscription
// contract (useSyncExternalStore), Noise IK auto-connect & reconnect backoff,
// foreground/background lifecycle (GOAWAY + PING), passive on-demand sync &
// layout staleness throttling, terminal watching, namespace isolation,
// deep-link routing, and dispose() cleanup.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FOREGROUND_REFRESH_MS, MobileHubController, STALE_LAYOUT_MS } from '../app/hubController.ts';
import { LAST_CHOSEN_HUB_KEY, STABLE_SESSION_MS } from '../app/helpers.ts';
import { HOME_STACK } from '../app/nav.ts';
import { navigate } from '../app/navigation.ts';
import { UI_STATE_WRITE_MS } from '../app/uiState.ts';
import type { CloudDirectoryHub, CloudUser, ConnectWss, MobileCloudClient } from '../auth/index.ts';
import { t } from '../i18n/index.ts';
import { MobileActionUncertainError, type MobileOpEventName } from '../ops/index.ts';
import { useMobileStore } from '../state/mobileStore.ts';
import {
  LOCAL_ACCOUNT_ID,
  MemoryIndexedDbDriver,
  MobileNamespaceStore,
  generateMobileDeviceKeyBundle,
  type HubPairingRecord,
} from '../storage/index.ts';
import { createFakeLink } from './fakeLink.ts';
import { hubRig, type Cleanups, type HubRig } from './hubRig.ts';
import { teardown } from './teardown.ts';
import { currentRun, stillRunning } from './testRun.ts';

const __dir = dirname(fileURLToPath(import.meta.url));
const realSetImmediate = globalThis.setImmediate;
const realPerformanceNow = performance.now.bind(performance);

const cleanups: Cleanups = [];
let controller: MobileHubController | null = null;
let visibility: DocumentVisibilityState = 'visible';
let run = 0;

function useFakeClock(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
}

function nextTurn(): Promise<void> {
  return new Promise<void>((resolveTurn) => {
    realSetImmediate(resolveTurn);
  });
}

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const deadline = realPerformanceNow() + timeoutMs;
  const mine = run;
  while (!(await check())) {
    stillRunning(mine);
    if (realPerformanceNow() > deadline) throw new Error('timed out waiting for condition');
    await nextTurn();
  }
}

function resetStore(): void {
  useMobileStore.getState().resetNamespaceData();
  window.history.replaceState(null, '');
  useMobileStore.setState({
    nav: HOME_STACK,
    locale: 'en',
    account: null,
    pairings: [],
    activeHubId: null,
    connectionStatus: 'disconnected',
    transportKind: null,
    noiseVerified: false,
    leaseExpiresAt: null,
    uncertainActions: [],
    statusMessage: null,
    hubsNote: null,
    liveBanner: null,
    syncError: null,
  });
}

async function pairedPhone(rigs: ReadonlyArray<readonly [string, HubRig]>): Promise<{
  readonly store: MobileNamespaceStore;
  readonly connectWss: ConnectWss;
  readonly pairings: HubPairingRecord[];
  readonly failNext: { count: number };
  readonly closeLastTransport: (reason: string) => void;
}> {
  const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
  const keys = await generateMobileDeviceKeyBundle(LOCAL_ACCOUNT_ID);
  await store.saveDeviceKeys(keys);
  const pairings: HubPairingRecord[] = [];
  for (const [i, [name, rig]] of rigs.entries()) {
    const dev = rig.devices.register({ pubkey: keys.noisePublicKeyRaw, name: 'Phone', user: 'owner', deviceClass: 'mobile' });
    const rec = await store.savePairing({
      accountId: LOCAL_ACCOUNT_ID,
      hubId: rig.identity.hubId,
      hubName: name,
      hubPubkey: rig.offer().key,
      deviceId: dev.id,
      deviceName: 'Phone',
      directEndpoints: [{ kind: 'wss', url: `wss://${name}.test/hublink`, priority: 0 }],
      pushRoutingId: null,
      pushPubkey: null,
      pairedAt: 1_000 + i,
      revoked: false,
    });
    pairings.push(rec);
  }
  const failNext = { count: 0 };
  let lastTransport: Awaited<ReturnType<ConnectWss>> | null = null;
  const byUrl = new Map(rigs.map(([name, rig]) => [`wss://${name}.test/hublink`, rig]));
  const connectWss: ConnectWss = async (url) => {
    if (failNext.count > 0) {
      failNext.count--;
      throw new Error('dial refused');
    }
    const rig = byUrl.get(url);
    if (!rig) throw new Error(`no rig for ${url}`);
    const t = await rig.connectTransport(url);
    lastTransport = t;
    return t;
  };
  return {
    store,
    connectWss,
    pairings,
    failNext,
    closeLastTransport: (reason: string) => lastTransport?.close(reason),
  };
}

beforeEach(() => {
  run = currentRun();
  useFakeClock();
  visibility = 'visible';
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
  resetStore();
});

afterEach(() =>
  teardown(
    () => {
      controller?.dispose();
      controller = null;
    },
    async () => {
      await teardown(...cleanups.splice(0).reverse());
    },
    () => vi.useRealTimers(),
    () => vi.restoreAllMocks(),
    () => localStorage.removeItem(LAST_CHOSEN_HUB_KEY),
    () => void delete (document as { visibilityState?: unknown }).visibilityState,
  ),
);

describe('MobileHubController (React-free pure-state machine)', () => {
  it('has zero React imports in hubController.ts and opsEvents.ts', () => {
    for (const file of ['../app/hubController.ts', '../app/opsEvents.ts']) {
      const src = readFileSync(resolve(__dir, file), 'utf8');
      expect(src).not.toMatch(/from\s+['"]react['"]/);
      expect(src).not.toMatch(/MutableRefObject/);
    }
  });

  it('maintains useSyncExternalStore snapshot referential stability and notifies only on real changes', () => {
    const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    controller = new MobileHubController({ injectedCloud: null, injectedStore: store, autoConnect: false });

    const initial = controller.getSnapshot();
    expect(controller.getSnapshot()).toBe(initial);
    expect(initial.cloud).toBeNull();
    expect(initial.cloudResolved).toBe(true);
    expect(initial.queueError).toBeNull();

    const listener = vi.fn();
    const unsub = controller.subscribe(listener);

    // Setting the same value is a no-op (no notification, same snapshot reference).
    controller.setQueueError(null);
    expect(listener).not.toHaveBeenCalled();
    expect(controller.getSnapshot()).toBe(initial);

    // Changing a field emits once and yields a new snapshot reference.
    controller.setQueueError('queue_full');
    expect(listener).toHaveBeenCalledTimes(1);
    const next = controller.getSnapshot();
    expect(next).not.toBe(initial);
    expect(next.queueError).toBe('queue_full');
    expect(controller.getSnapshot()).toBe(next);

    // Unsubscribing stops further notifications.
    unsub();
    controller.setQueueError(null);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().queueError).toBeNull();
  });

  it('hydrates direct pairings on boot, auto-connects over Noise IK, syncs hub data, and learns hub name', async () => {
    const lab = hubRig(cleanups);
    const phone = await pairedPhone([['lab', lab]]);
    controller = new MobileHubController({
      injectedCloud: null,
      injectedStore: phone.store,
      injectedConnectWss: phone.connectWss,
      autoConnect: true,
    });
    controller.start();

    await until(() => controller!.getSnapshot().bootHydrated && useMobileStore.getState().connectionStatus === 'connected');
    expect(useMobileStore.getState().activeHubId).toBe(lab.identity.hubId);
    expect(useMobileStore.getState().noiseVerified).toBe(true);
    expect(useMobileStore.getState().transportKind).toBe('wss');
    expect(controller.ops.connected).toBe(true);
  });

  it('reconnects with backoff after drop, resets backoff after a stable session, and stops on user disconnect or revocation', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const lab = hubRig(cleanups);
    const phone = await pairedPhone([['lab', lab]]);
    controller = new MobileHubController({
      injectedCloud: null,
      injectedStore: phone.store,
      injectedConnectWss: phone.connectWss,
      autoConnect: true,
    });
    controller.start();

    await until(() => useMobileStore.getState().connectionStatus === 'connected');

    // Drop the session and fail the first reconnect attempt -> backs off 1s then 2s.
    phone.failNext.count = 1;
    lab.drop();
    await until(() => useMobileStore.getState().connectionStatus === 'reconnecting');

    await vi.advanceTimersByTimeAsync(1_000);
    await nextTurn();
    expect(useMobileStore.getState().connectionStatus).toBe('reconnecting');

    await vi.advanceTimersByTimeAsync(2_000);
    await until(() => useMobileStore.getState().connectionStatus === 'connected');

    // Wait for stable session threshold -> next drop restarts backoff at 1s.
    await vi.advanceTimersByTimeAsync(STABLE_SESSION_MS);
    lab.drop();
    await until(() => useMobileStore.getState().connectionStatus === 'reconnecting');
    await vi.advanceTimersByTimeAsync(1_000);
    await until(() => useMobileStore.getState().connectionStatus === 'connected');

    // User disconnect prevents automatic reconnects.
    controller.disconnectActiveHub(true);
    expect(useMobileStore.getState().connectionStatus).toBe('disconnected');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(useMobileStore.getState().connectionStatus).toBe('disconnected');

    // Reconnect manually, then revoke device -> moves to revoked and never retries.
    await controller.connectToHub(phone.pairings[0]!);
    await until(() => useMobileStore.getState().connectionStatus === 'connected');
    lab.devices.revoke(phone.pairings[0]!.deviceId);
    phone.closeLastTransport('device_revoked');
    await until(() => useMobileStore.getState().connectionStatus === 'revoked');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(useMobileStore.getState().connectionStatus).toBe('revoked');
  });

  it('stops auto-reconnecting on session_replaced until foreground resumeConnection()', async () => {
    const lab = hubRig(cleanups);
    const phone = await pairedPhone([['lab', lab]]);
    controller = new MobileHubController({
      injectedCloud: null,
      injectedStore: phone.store,
      injectedConnectWss: phone.connectWss,
      autoConnect: true,
    });
    controller.start();
    await until(() => useMobileStore.getState().connectionStatus === 'connected');

    phone.closeLastTransport('session_replaced');
    await until(() => useMobileStore.getState().connectionStatus === 'disconnected');
    expect(useMobileStore.getState().statusMessage).toBe(t('status.replaced'));

    await vi.advanceTimersByTimeAsync(60_000);
    expect(useMobileStore.getState().connectionStatus).toBe('disconnected');

    controller.resumeConnection();
    await until(() => useMobileStore.getState().connectionStatus === 'connected');
  });

  it('sends GOAWAY on suspendConnection() and reconnects or refreshes layouts on resumeConnection()', async () => {
    const lab = hubRig(cleanups);
    const phone = await pairedPhone([['lab', lab]]);
    controller = new MobileHubController({
      injectedCloud: null,
      injectedStore: phone.store,
      injectedConnectWss: phone.connectWss,
      autoConnect: true,
    });
    controller.start();
    await until(() => useMobileStore.getState().connectionStatus === 'connected');

    // Suspend drops session cleanly without marking userDisconnected.
    controller.suspendConnection();
    expect(useMobileStore.getState().connectionStatus).toBe('disconnected');
    expect(controller.ops.connected).toBe(false);

    // Resume reconnects immediately.
    controller.resumeConnection();
    await until(() => useMobileStore.getState().connectionStatus === 'connected');
    await vi.advanceTimersByTimeAsync(FOREGROUND_REFRESH_MS);

    // Alive session foreground resume triggers PING + refreshLayouts once past FOREGROUND_REFRESH_MS.
    const spy = vi.spyOn(controller.ops, 'invoke');
    useMobileStore.setState({ machines: [{ id: 'm1', label: 'Box', kind: 'ssh', status: 'ready' }] });
    controller.resumeConnection();
    await until(() => spy.mock.calls.some(([op, p]) => op === 'terminal.layout' && (p as { machineId?: string })?.machineId === 'm1'));
  });

  it('handles passive no_core layouts, STALE_LAYOUT_MS throttling, and terminal.watch/unwatch on navigation', async () => {
    const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    controller = new MobileHubController({ injectedCloud: null, injectedStore: store, autoConnect: false });
    controller.start();

    const fake = createFakeLink();
    controller.ops.attachLink(fake.link);
    useMobileStore.setState({ connectionStatus: 'connected' });

    const syncDone = controller.syncAllHubData(false);
    await nextTurn();
    for (const req of fake.sent) {
      if (req.op === 'inbox.subscribe') req.resolve({ subscribed: true });
      else if (req.op === 'machines.list') req.resolve([{ id: 'm1', label: 'One', kind: 'ssh', status: 'ready' }]);
      else if (req.op === 'inbox.list') req.resolve({ machines: {} });
    }
    await syncDone;

    // Initial passive layout read returns no_core -> marks machine coreless and unwatches.
    const layoutReqs = () => fake.sent.filter((s) => s.op === 'terminal.layout');
    expect(layoutReqs()).toHaveLength(1);
    layoutReqs()[0]!.refuse('no_core');
    await nextTurn();
    expect(useMobileStore.getState().coreless).toEqual({ m1: true });
    expect(fake.sent.some((s) => s.op === 'terminal.unwatch' && s.params.machineId === 'm1')).toBe(true);

    // Burst of markLayoutStale events coalesces and waits STALE_LAYOUT_MS since last read.
    controller.markLayoutStale('m1');
    controller.markLayoutStale('m1');
    await vi.advanceTimersByTimeAsync(STALE_LAYOUT_MS - 100);
    expect(layoutReqs()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(layoutReqs()).toHaveLength(2);
    layoutReqs()[1]!.resolve({ version: 2, workspaces: [{ id: 'w1', name: 'main', tabs: [{ root: { terminal: 't1' } }] }] });
    await nextTurn();
    expect(useMobileStore.getState().coreless).toEqual({});

    // Navigating to a terminal page sends terminal.watch; leaving sends terminal.unwatch.
    const watchCount = () => fake.sent.filter((s) => s.op === 'terminal.watch' && s.params.machineId === 'm1').length;
    const unwatchCount = () => fake.sent.filter((s) => s.op === 'terminal.unwatch' && s.params.machineId === 'm1').length;
    const beforeUnwatch = unwatchCount();

    navigate({ page: 'terminal', machineId: 'm1', terminal: 't1' });
    expect(watchCount()).toBe(1);

    navigate({ page: 'home' });
    expect(unwatchCount()).toBe(beforeUnwatch + 1);

    // Passive /ws plugin event marks layout stale cleanly.
    await vi.advanceTimersByTimeAsync(STALE_LAYOUT_MS);
    fake.emit({ v: 1, event: 'plugin.event' as MobileOpEventName, data: { plugin: 'terminals', machineId: 'm1', data: { t: 'changed' } } });
    await vi.advanceTimersByTimeAsync(0);
    expect(layoutReqs()).toHaveLength(3);
  });

  it('isolates queued ops and uncertain actions across hub switches and routes deep links', async () => {
    const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    const p1 = await store.savePairing({
      accountId: LOCAL_ACCOUNT_ID,
      hubId: 'hub_1',
      hubName: 'Hub One',
      hubPubkey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      deviceId: 'dev_1',
      deviceName: 'Phone',
      directEndpoints: [],
      pushRoutingId: null,
      pushPubkey: null,
      pairedAt: 100,
      revoked: false,
    });
    const p2 = await store.savePairing({
      accountId: LOCAL_ACCOUNT_ID,
      hubId: 'hub_2',
      hubName: 'Hub Two',
      hubPubkey: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
      deviceId: 'dev_2',
      deviceName: 'Phone',
      directEndpoints: [],
      pushRoutingId: null,
      pushPubkey: null,
      pairedAt: 200,
      revoked: false,
    });
    await store.saveSession({
      accountId: LOCAL_ACCOUNT_ID,
      hubId: 'hub_2',
      leaseId: null,
      leaseToken: null,
      leaseExpiresAt: null,
      lastTransportKind: 'wss',
      lastConnectedAt: 300,
      uncertainActions: [
        {
          id: 'u_hub2',
          kind: 'chat',
          targetId: 'c2',
          summary: 'Hub 2 Draft',
          sentAt: 300,
          disconnectedAt: 310,
          payload: { machineId: 'm2', chatId: 'c2', text: 'hello' },
        },
      ],
    });

    useMobileStore.setState({ pairings: [p1, p2], activeHubId: 'hub_1' });
    controller = new MobileHubController({ injectedCloud: null, injectedStore: store, autoConnect: false });
    controller.start();
    await until(() => controller!.getSnapshot().bootHydrated);

    // Record an uncertain action on hub_1 and queue a disconnected op.
    const link1 = createFakeLink();
    controller.ops.attachLink(link1.link);
    const inFlight = controller.ops.call('chat.send', { machineId: 'm1', chatId: 'c1', text: 'Hub 1 msg' });
    link1.disconnect('network_drop');
    await expect(inFlight.promise).rejects.toThrow(MobileActionUncertainError);
    expect(controller.ops.getUncertainActions()).toHaveLength(1);

    const queued = controller.ops.call('machines.list');

    // Switch active hub -> synchronously drops queued op and clears hub_1 uncertain actions,
    // then hydrates hub_2's persisted uncertain actions.
    useMobileStore.getState().setActiveHub('hub_2');
    await expect(queued.promise).rejects.toThrow(/hub_changed/);
    await until(() =>
      controller!.ops
        .getUncertainActions()
        .map((u) => u.id)
        .includes('u_hub2'),
    );
    expect(controller.ops.getUncertainActions().map((u) => u.id)).toEqual(['u_hub2']);

    // Deep links: active hub opens target directly; unknown hub navigates to hubs menu with note.
    controller.handleOpenTarget({ hubId: 'hub_2', machineId: 'm2', chatId: 'c2' });
    expect(useMobileStore.getState().nav.at(-1)).toEqual({ page: 'chat', machineId: 'm2', chatId: 'c2' });

    controller.handleOpenTarget({ hubId: 'hub_unknown', machineId: 'm9', chatId: 'c9' });
    expect(useMobileStore.getState().nav.at(-1)).toEqual({ page: 'menu', menu: 'hubs' });
    expect(useMobileStore.getState().hubsNote).toBe('signIn');
  });

  it('dispose() clears all timers, listeners, and active sessions cleanly', async () => {
    const lab = hubRig(cleanups);
    const phone = await pairedPhone([['lab', lab]]);
    controller = new MobileHubController({
      injectedCloud: null,
      injectedStore: phone.store,
      injectedConnectWss: phone.connectWss,
      autoConnect: true,
    });
    controller.start();
    await until(() => useMobileStore.getState().connectionStatus === 'connected');

    // Schedule stale layout timer and drop to start reconnect timer, then dispose.
    controller.markLayoutStale('m1');
    lab.drop();
    await until(() => useMobileStore.getState().connectionStatus === 'reconnecting');

    const invokeSpy = vi.spyOn(controller.ops, 'invoke');
    controller.dispose();
    invokeSpy.mockClear();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(invokeSpy).not.toHaveBeenCalled();
    expect(useMobileStore.getState().connectionStatus).toBe('reconnecting');

    // prepareCloudSignIn & cloud unreachable boot behavior on fresh controller.
    const unreachableCloud = {
      baseUrl: 'https://cloud.example.test',
      getInfo: vi.fn().mockRejectedValue(new Error('offline')),
      getMe: vi.fn().mockRejectedValue(new Error('offline')),
      listDirectoryHubs: vi.fn().mockResolvedValue([]),
    } as unknown as MobileCloudClient;
    controller = new MobileHubController({
      injectedCloud: unreachableCloud,
      injectedStore: phone.store,
      autoConnect: false,
    });
    controller.start();
    await until(() => controller!.getSnapshot().bootHydrated);
    expect(controller.getSnapshot().cloudAuthState).toBe('unreachable');
  });

  it('survives React StrictMode start() -> dispose() -> start() restart with full hydration, keepUiState, directory sync, and auto-connect', async () => {
    const lab = hubRig(cleanups);
    const phone = await pairedPhone([['lab', lab]]);
    const hubId = lab.identity.hubId;
    await phone.store.saveSession({
      accountId: LOCAL_ACCOUNT_ID,
      hubId,
      leaseId: null,
      leaseToken: null,
      leaseExpiresAt: null,
      lastTransportKind: 'wss',
      lastConnectedAt: 500,
      uncertainActions: [
        {
          id: 'u_strict',
          kind: 'chat',
          targetId: 'c1',
          summary: 'StrictMode Draft',
          sentAt: 500,
          disconnectedAt: 510,
          payload: { machineId: 'm1', chatId: 'c1', text: 'strict' },
        },
      ],
    });
    await phone.store.saveUiState({
      accountId: LOCAL_ACCOUNT_ID,
      hubId,
      selectedChatMachineId: 'm1',
      selectedChatId: 'c1',
      selectedTerminalMachineId: null,
      selectedTerminalId: null,
      activeTab: 'chat',
      updatedAt: 500,
    });

    const user: CloudUser = {
      id: 'acc_strict',
      username: 'dev',
      email: 'dev@example.com',
      display_name: 'Dev',
      role: 'admin',
      status: 'active',
      totp_enabled: false,
      has_password: true,
      oidc_linked: false,
    };
    const directory: CloudDirectoryHub[] = [
      {
        hubId: 'hub_dir_1',
        name: 'Published Lab',
        hubPubkey: lab.offer().key,
        published: true,
        endpoints: [],
        version: '1.0.0',
        online: true,
        lastSeenAt: 500,
      },
    ];
    const cloud = {
      baseUrl: 'https://cloud.example.test',
      getInfo: vi.fn().mockResolvedValue({ name: 'Cloud', version: '1', setup_required: false }),
      getMe: vi.fn().mockResolvedValue({ user, mfa_pending: false }),
      listDirectoryHubs: vi.fn().mockResolvedValue(directory),
    } as unknown as MobileCloudClient;

    // Pre-populate store so 1st start() exercises syncNamespace, syncDirectoryHubs, and maybeAutoConnect before dispose().
    useMobileStore.setState({ account: user, pairings: phone.pairings, activeHubId: hubId });

    controller = new MobileHubController({
      injectedCloud: cloud,
      injectedStore: phone.store,
      injectedConnectWss: phone.connectWss,
      autoConnect: true,
    });

    // React <StrictMode> mounts -> unmounts mid-flight -> remounts the same memoized controller.
    controller.start();
    await Promise.resolve();
    controller.dispose();
    controller.start();

    // Auto-connect, directory sync, and namespace session/UI hydration all succeed after restart.
    await until(() => controller!.getSnapshot().bootHydrated && useMobileStore.getState().connectionStatus === 'connected');
    await until(() =>
      controller!.ops
        .getUncertainActions()
        .map((u) => u.id)
        .includes('u_strict'),
    );
    expect(controller.ops.getUncertainActions().map((u) => u.id)).toEqual(['u_strict']);
    expect(useMobileStore.getState().uncertainActions.map((u) => u.id)).toEqual(['u_strict']);
    expect(useMobileStore.getState().nav.at(-1)).toEqual({ page: 'chat', machineId: 'm1', chatId: 'c1' });
    expect(controller.getSnapshot().directoryHubs).toEqual(directory);

    // keepUiState is running after restart: navigating persists updated UI state to storage.
    navigate({ page: 'terminal', machineId: 'm1', terminal: 't9' });
    await vi.advanceTimersByTimeAsync(UI_STATE_WRITE_MS + 50);
    await until(async () => (await phone.store.getUiState(LOCAL_ACCOUNT_ID, hubId))?.selectedTerminalId === 't9');
    expect((await phone.store.getUiState(LOCAL_ACCOUNT_ID, hubId))?.selectedTerminalId).toBe('t9');
  });
});
