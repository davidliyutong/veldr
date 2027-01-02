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
import { navigate } from '../app/navigation.ts';
import { UI_STATE_WRITE_MS } from '../app/uiState.ts';
import type { CloudDirectoryHub, CloudUser, MobileCloudClient } from '../auth/index.ts';
import { t } from '../i18n/index.ts';
import { MobileActionUncertainError, type MobileOpEventName } from '../ops/index.ts';
import { useMobileStore } from '../state/mobileStore.ts';
import { LOCAL_ACCOUNT_ID, MemoryIndexedDbDriver, MobileNamespaceStore, type HubPairingRecord } from '../storage/index.ts';
import revisions from '../../../spec/vectors/chat-revisions.json';
import { createFakeLink } from './fakeLink.ts';
import { hubRig, pairedPhone, type Cleanups } from './hubRig.ts';
import { teardown } from './teardown.ts';
import { nextTurn, startAt, until, useFakeClock } from './screens.ts';

const __dir = dirname(fileURLToPath(import.meta.url));
const cleanups: Cleanups = [];
let activeController: MobileHubController | null = null;
const user: CloudUser = {
  id: 'acc',
  username: 'dev',
  email: 'dev@example.com',
  display_name: 'Dev',
  role: 'admin',
  status: 'active',
  totp_enabled: false,
  has_password: true,
  oidc_linked: false,
};

function createController(options: ConstructorParameters<typeof MobileHubController>[0]) {
  activeController = new MobileHubController(options);
  return activeController;
}

function localController(store = new MobileNamespaceStore(new MemoryIndexedDbDriver()), cloud: MobileCloudClient | null = null) {
  return createController({ injectedCloud: cloud, injectedStore: store, autoConnect: false });
}

function linkedController() {
  const controller = localController();
  controller.start();
  const fake = createFakeLink();
  controller.ops.attachLink(fake.link);
  return { controller, fake };
}

function pairedController(phone: Awaited<ReturnType<typeof pairedPhone>>, cloud: MobileCloudClient | null = null) {
  return createController({ injectedCloud: cloud, injectedStore: phone.store, injectedConnectWss: phone.connectWss, autoConnect: true });
}

beforeEach(() => {
  useFakeClock();
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  useMobileStore.setState({ ...useMobileStore.getInitialState(), locale: 'en' });
  startAt();
});

afterEach(() =>
  teardown(
    () => {
      activeController?.dispose();
      activeController = null;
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
    const controller = localController(store);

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

  it('retires Cloud checks on remount and explicit sign-out, even if a check ignores abort', async () => {
    const pending: { signal: AbortSignal; finish: (me: unknown) => void }[] = [];
    const controller = localController(undefined, {
      getInfo: async () => null,
      getMe: (signal: AbortSignal) => new Promise((finish) => pending.push({ signal, finish })),
    } as unknown as MobileCloudClient);
    controller.start();
    await until(() => pending.length === 1);
    controller.dispose();
    expect(pending[0]!.signal.aborted).toBe(true);
    controller.start();
    await until(() => pending.length === 2);
    pending[0]!.finish({ user });
    await nextTurn();
    expect(controller.getSnapshot().bootHydrated).toBe(false);
    expect(useMobileStore.getState().account).toBeNull();
    await controller.retryCloudBoot();
    expect(pending).toHaveLength(2);
    controller.setCloudAuthState('signed_out');
    expect(pending[1]!.signal.aborted).toBe(true);
    pending[1]!.finish({ user });
    await nextTurn();
    expect(controller.getSnapshot()).toMatchObject({ bootHydrated: true, cloudAuthState: 'signed_out' });
    expect(useMobileStore.getState().account).toBeNull();
  });

  it('publishes only the latest directory read in the current sign-in, even if the transport ignores abort', async () => {
    const reads: { signal: AbortSignal; finish: (hubs: CloudDirectoryHub[]) => void }[] = [];
    const cloud = {
      getInfo: async () => null,
      getMe: async () => ({ user, mfa_pending: false }),
      listDirectoryHubs: (signal: AbortSignal) => new Promise<CloudDirectoryHub[]>((finish) => reads.push({ signal, finish })),
    } as unknown as MobileCloudClient;
    const controller = localController(undefined, cloud);
    controller.start();
    await until(() => controller.getSnapshot().bootHydrated);
    expect(reads).toHaveLength(1);
    const refresh = controller.refreshDirectoryHubs();
    expect(reads[0]!.signal.aborted).toBe(true);
    const latest = [{ hubId: 'fresh' } as CloudDirectoryHub];
    reads[1]!.finish(latest);
    await refresh;
    reads[0]!.finish([]);
    await nextTurn();
    expect(controller.getSnapshot().directoryHubs).toEqual(latest);

    const stale = controller.refreshDirectoryHubs();
    const store = useMobileStore.getState();
    store.setAccount(null);
    store.setAccount(user);
    expect(reads[2]!.signal.aborted).toBe(true);
    expect(controller.getSnapshot().directoryHubs).toEqual([]);
    reads[2]!.finish(latest);
    await stale;
    await nextTurn();
    expect(controller.getSnapshot().directoryHubs).toEqual([]);
    expect(reads).toHaveLength(4);
    controller.dispose();
    expect(reads[3]!.signal.aborted).toBe(true);
    reads[3]!.finish([]);
  });

  it('a stale connection action cannot disconnect a replacement with the same id', async () => {
    const lab = hubRig(cleanups);
    const phone = await pairedPhone([['lab', lab]]);
    const stale = phone.pairings[0]!;
    const replacement = await phone.store.savePairing(stale);
    const connect = vi.fn(phone.connectWss);
    const controller = createController({
      injectedCloud: null,
      injectedStore: phone.store,
      injectedConnectWss: connect,
      autoConnect: false,
    });
    controller.start();
    await until(() => controller.getSnapshot().bootHydrated);
    await controller.connectToHub(replacement);
    const link = controller.ops.connectionId;
    expect(controller.ops.connected).toBe(true);
    await controller.connectToHub(stale);
    expect(controller.ops.connectionId).toBe(link);
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it('auto-connects a direct pairing and refreshes its reviews on foreground return without resending', async () => {
    const lab = hubRig(cleanups);
    const phone = await pairedPhone([['lab', lab]]);
    const controller = pairedController(phone);
    controller.start();
    await until(() => controller.getSnapshot().bootHydrated && useMobileStore.getState().connectionStatus === 'connected');
    expect(useMobileStore.getState()).toMatchObject({ activeHubId: lab.identity.hubId, noiseVerified: true, transportKind: 'wss' });
    expect(controller.ops.connected).toBe(true);
    const item = {
      id: 'external',
      kind: 'chat' as const,
      summary: 'check',
      targetId: 'c',
      payload: { chatId: 'c', machineId: 'm' },
      sentAt: 10,
      disconnectedAt: Date.now(),
    };
    const owner = phone.pairings[0]!;
    await phone.store.updateSession(owner, { added: [item], removed: [] });
    controller.resumeConnection();
    await nextTurn();
    expect(controller.ops.getUncertainActions()).toEqual([item]);
    expect(useMobileStore.getState().uncertainActions).toEqual([item]);
    await phone.store.updateSession(owner, { added: [], removed: [item.id] });
    controller.resumeConnection();
    await nextTurn();
    expect(controller.ops.getUncertainActions()).toEqual([]);
    expect(useMobileStore.getState().uncertainActions).toEqual([]);
  });

  it('reconnects with backoff after drop, resets backoff after a stable session, and stops on user disconnect or revocation', async () => {
    const lab = hubRig(cleanups);
    const phone = await pairedPhone([['lab', lab]]);
    const controller = pairedController(phone);
    const connect = vi.spyOn(controller, 'connectToHub');
    const advanceToAttempt = async (delay: number) => {
      const before = connect.mock.calls.length;
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(connect).toHaveBeenCalledTimes(before);
      await vi.advanceTimersByTimeAsync(1);
      expect(connect).toHaveBeenCalledTimes(before + 1);
      // The retry is scheduled only after this async dial fails. A single
      // event-loop turn does not guarantee the storage reads have finished.
      await connect.mock.results[before]!.value;
    };
    controller.start();

    await until(() => useMobileStore.getState().connectionStatus === 'connected');

    // Drop the session and fail the first reconnect attempt -> backs off 1s then 2s.
    const dial = vi.spyOn(controller, 'connectWss').mockRejectedValueOnce(new Error('dial refused'));
    lab.drop();
    await until(() => useMobileStore.getState().connectionStatus === 'reconnecting');

    await advanceToAttempt(1_000);
    expect(dial).toHaveBeenCalledTimes(1);
    expect(useMobileStore.getState().connectionStatus).toBe('reconnecting');

    await advanceToAttempt(2_000);
    await until(() => useMobileStore.getState().connectionStatus === 'connected');

    // Wait for stable session threshold -> next drop restarts backoff at 1s.
    await vi.advanceTimersByTimeAsync(STABLE_SESSION_MS);
    lab.drop();
    await until(() => useMobileStore.getState().connectionStatus === 'reconnecting');
    await advanceToAttempt(1_000);
    await until(() => useMobileStore.getState().connectionStatus === 'connected');

    // User disconnect prevents automatic reconnects.
    const attempts = connect.mock.calls.length;
    controller.disconnectActiveHub(true);
    controller.suspendConnection();
    controller.resumeConnection();
    expect(useMobileStore.getState().connectionStatus).toBe('disconnected');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(useMobileStore.getState().connectionStatus).toBe('disconnected');

    expect(connect).toHaveBeenCalledTimes(attempts);

    // Reconnect manually, then revoke device -> moves to revoked and never retries.
    await controller.connectToHub(phone.pairings[0]!);
    await until(() => useMobileStore.getState().connectionStatus === 'connected');
    lab.devices.revoke(phone.pairings[0]!.deviceId);
    phone.closeLastTransport('device_revoked');
    await until(() => useMobileStore.getState().connectionStatus === 'revoked');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(useMobileStore.getState().connectionStatus).toBe('revoked');
    expect(connect).toHaveBeenCalledTimes(attempts + 1);
  });

  it('stops auto-reconnecting on session_replaced until foreground resumeConnection()', async () => {
    const lab = hubRig(cleanups);
    const phone = await pairedPhone([['lab', lab]]);
    const controller = pairedController(phone);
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
    let dial: AbortSignal | undefined;
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const controller = createController({
      injectedCloud: null,
      injectedStore: phone.store,
      injectedConnectWss: async (url, signal) => {
        if (!dial) {
          dial = signal;
          await waiting;
        }
        return phone.connectWss(url);
      },
      autoConnect: true,
    });
    controller.start();
    await until(() => !!dial);
    document.dispatchEvent(new Event('freeze'));
    expect(dial?.aborted).toBe(true);
    expect(useMobileStore.getState().connectionStatus).toBe('disconnected');
    document.dispatchEvent(new Event('resume'));
    await until(() => useMobileStore.getState().connectionStatus === 'connected');

    // A connector that ignored cancellation cannot displace the new session.
    release();
    await nextTurn();
    expect(controller.ops.connected).toBe(true);

    // A freeze while a foreground probe is pending ends that probe too.
    lab.silence();
    controller.resumeConnection();
    controller.suspendConnection();
    expect(useMobileStore.getState().connectionStatus).toBe('disconnected');
    expect(controller.ops.connected).toBe(false);

    // Resume reconnects immediately.
    controller.resumeConnection();
    await until(() => useMobileStore.getState().connectionStatus === 'connected');
    const resumed = controller.ops.connectionId;
    // Apply the reconnect's machine list before aging the ready layout.
    // A late snapshot would replace the ready machine during the PING.
    await until(() => !useMobileStore.getState().syncing);
    await vi.advanceTimersByTimeAsync(FOREGROUND_REFRESH_MS);
    expect(controller.ops.connectionId).toBe(resumed);

    // Alive session foreground resume triggers PING + refreshLayouts once past FOREGROUND_REFRESH_MS.
    const spy = vi.spyOn(controller.ops, 'invoke');
    useMobileStore.setState({ machines: [{ id: 'm1', label: 'Box', kind: 'ssh', status: 'ready' }] });
    controller.resumeConnection();
    await until(() => spy.mock.calls.some(([op, p]) => op === 'terminal.layout' && (p as { machineId?: string })?.machineId === 'm1'));
  });

  it('retires pending reads and visible state together when a machine id is reused during sync', async () => {
    const { controller, fake } = linkedController();
    const sync = controller.syncAllHubData(false);
    await nextTurn();
    fake.sent.find((r) => r.op === 'inbox.subscribe')!.resolve({ subscribed: true });
    await nextTurn();
    const old = { id: 'm', label: 'Office', kind: 'ssh', target: 'old', status: 'ready' };
    const full = (list: (typeof old)[]) => fake.emit({ v: 1, event: 'machines.update', data: { full: true, list } });
    full([old]);
    const chat = { id: 'c0123456789abcdef', kind: 'claude', title: 'Old', state: 'waiting', status: 'blocked', seq: 4 };
    const menu = controller.loadMachineChats('m');
    await nextTurn();
    const store = useMobileStore.getState();
    store.setMachineLayout('m', []);
    store.setPendingApproval('m', chat.id, { approvalId: 'p', title: 'Old', detail: '' });
    const stale: string[] = [];
    const stop = useMobileStore.subscribe((s) => {
      if (s.layouts.m || s.coreless.m || s.pendingApprovals['m:' + chat.id] || s.chatStates.m) stale.push('obsolete');
    });
    try {
      full([]);
      full([{ ...old, target: 'new' }]);
      fake.sent.find((r) => r.op === 'machines.list')!.resolve([old]);
      fake.sent.find((r) => r.op === 'inbox.list')!.resolve({ machines: { m: { rev: 7, states: [chat] } } });
      fake.sent.find((r) => r.op === 'chat.list')!.resolve({ chats: [chat] });
      fake.sent.find((r) => r.op === 'terminal.layout')!.refuse('no_core');
      await Promise.all([sync, menu]);
      await nextTurn();
      expect(stale).toEqual([]);
      expect(useMobileStore.getState().machines).toEqual([{ ...old, target: 'new' }]);
      expect(fake.sent.filter((r) => r.op === 'terminal.layout')).toHaveLength(2);
      expect(fake.sent.some((r) => r.op === 'chat.read')).toBe(false);
    } finally {
      stop();
    }
    // Explicit retirement clears even a pending numbered deletion.
    fake.emit({ v: 1, event: 'inbox.update', data: { machineId: 'm', rev: 8, states: [{ ...chat, state: 'deleted' }] } });
    full([]);
    full([old]);
    const row = { ...chat, title: 'New', state: 'idle', status: 'idle' };
    fake.emit({ v: 1, event: 'inbox.update', data: { machineId: 'm', rev: 1, full: true, states: [row] } });
    expect(useMobileStore.getState().chatStates.m?.[chat.id]?.title).toBe('New');
  });

  it('keeps untouched list rows and refreshes a returning machine without losing its offline cache', async () => {
    const { controller, fake } = linkedController();
    const sync = controller.syncAllHubData(false);
    await nextTurn();
    fake.sent.find((r) => r.op === 'inbox.subscribe')!.resolve({ subscribed: true });
    await nextTurn();
    const ready = { id: 'm', label: 'Office', kind: 'ssh', status: 'ready', target: 'one' };
    const push = (state: typeof ready) => fake.emit({ v: 1, event: 'machines.update', data: { state } });
    push(ready);
    useMobileStore.getState().setMachineLayout('m', []);
    const offline = { ...ready, status: 'offline', label: 'Renamed' };
    push(offline);
    const other = { ...offline, id: 'other' };
    fake.sent.find((r) => r.op === 'machines.list')!.resolve([ready, other]);
    fake.sent.find((r) => r.op === 'inbox.list')!.resolve({ machines: {} });
    await sync;
    expect(useMobileStore.getState().machines).toEqual([offline, other]);
    expect(useMobileStore.getState().layouts.m).toEqual([]);
    push(ready);
    push({ ...ready, target: 'two' });
    await nextTurn();
    expect(useMobileStore.getState().layouts.m).toBeUndefined();
    expect(fake.sent.filter((r) => r.op === 'terminal.layout')).toHaveLength(3);
  });

  it('subscribes before reading, ignores late state and gap notifications and accepts a lower revision on a new link', async () => {
    const { controller, fake: first } = linkedController();
    const state = { id: 'c0123456789abcdef', kind: 'claude', title: 'First', state: 'idle', seq: 12 };
    const update = (link: typeof first, rev: number, full: boolean, patch: Record<string, unknown> = {}) =>
      link.emit({
        v: 1,
        event: 'inbox.update',
        data: { machineId: 'm', rev, full, states: [{ ...state, ...patch }] },
      });
    const sync = controller.syncAllHubData(false);
    await nextTurn();
    expect(first.sent.some((r) => r.op === 'inbox.list')).toBe(false);
    first.sent.find((r) => r.op === 'inbox.subscribe')!.resolve({ subscribed: true });
    await nextTurn();
    const list = first.sent.find((r) => r.op === 'inbox.list')!;
    update(first, 10, true);
    update(first, 11, false, { state: 'deleted' });
    const published: string[] = [];
    const stop = useMobileStore.subscribe((s) => {
      const chat = s.chatStates.m?.[state.id];
      if (chat) published.push(chat.title);
    });
    try {
      update(first, 10, true);
      update(first, 13, false, { state: 'waiting', status: 'blocked' });
      list.resolve({ machines: { m: { rev: 10, states: [state] }, other: { rev: 1, states: [state] } } });
      first.sent.find((r) => r.op === 'machines.list')!.resolve([]);
      await sync;
      expect(published).toEqual([]);
      expect(first.sent.some((r) => r.op === 'chat.read')).toBe(false);
      expect(useMobileStore.getState().chatStates.other?.[state.id]?.title).toBe('First');
      update(first, 13, true, { title: 'Recovered' });
      expect(useMobileStore.getState().chatStates.m?.[state.id]?.title).toBe('Recovered');
      const next = createFakeLink();
      controller.ops.attachLink(next.link);
      update(next, 1, true, { title: 'New link' });
      update(first, 99, true, { title: 'Late' });
      first.disconnect();
      expect(useMobileStore.getState().chatStates.m?.[state.id]?.title).toBe('New link');
    } finally {
      stop();
    }
  });

  it('recovers a damaged full inbox without a push and bounds failed reads until an explicit refresh', async () => {
    const { controller, fake } = linkedController();
    const chat = { id: 'c0123456789abcdef', kind: 'claude', state: 'idle', seq: 2 };
    const reads = () => fake.sent.filter((r) => r.op === 'inbox.list');
    const sync = async (states: unknown[]) => {
      const done = controller.syncAllHubData(true);
      fake.sent.findLast((r) => r.op === 'inbox.subscribe')!.resolve({ subscribed: true });
      await nextTurn();
      fake.sent.findLast((r) => r.op === 'machines.list')!.resolve([{ id: 'm', label: 'Office', kind: 'ssh', status: 'ready' }]);
      reads()
        .at(-1)!
        .resolve({ machines: { m: { rev: 2, states } } });
      await done;
      fake.sent.findLast((r) => r.op === 'terminal.layout')!.resolve({ version: 2, workspaces: [] });
      await nextTurn();
    };
    await sync([chat, { id: '../bad' }]);
    expect(useMobileStore.getState().chatStates.m).toBeUndefined();
    expect(useMobileStore.getState().inboxPending).toBe(true);
    for (const delay of [1000, 2000, 4000, 8000, 16000]) {
      await vi.advanceTimersByTimeAsync(delay);
      reads().at(-1)!.refuse('offline');
      await nextTurn();
    }
    await vi.advanceTimersByTimeAsync(120_000);
    expect(reads()).toHaveLength(6);
    expect(fake.sent.filter((r) => r.op === 'machines.list')).toHaveLength(1);
    expect(useMobileStore.getState().inboxPending).toBe(true);
    await sync([chat]);
    expect(useMobileStore.getState().chatStates.m?.[chat.id]?.seq).toBe(2);
    expect(useMobileStore.getState().inboxPending).toBe(false);
  });

  it('observes the shared chat revision stream per machine', () => {
    const { fake } = linkedController();
    const id = 'c0123456789abcdef';
    for (const step of revisions) {
      const state = { id, state: step.deleted ? 'deleted' : 'idle', kind: 'claude', title: step.title };
      fake.emit({ v: 1, event: 'inbox.update', data: { machineId: step.machine, rev: step.rev, full: step.full, states: [state] } });
      expect(useMobileStore.getState().chatStates[step.machine]?.[id]?.title ?? null).toBe(step.visible);
    }
  });

  it('uses legacy pushes only to invalidate the inbox and probes no superseded wait', async () => {
    const { fake } = linkedController();
    const chat = { id: 'c0123456789abcdef', kind: 'claude', status: 'blocked', state: 'waiting', seq: 7 };
    const push = () => fake.emit({ v: 1, event: 'inbox.update', data: { machineId: 'm', full: true, states: [chat] } });
    push();
    await vi.advanceTimersByTimeAsync(2000);
    expect(fake.sent.map((r) => r.op)).toEqual(['inbox.list']);
    push();
    fake.sent[0]!.resolve({ machines: { m: { states: [chat] } } });
    await vi.advanceTimersByTimeAsync(4000);
    expect(useMobileStore.getState().chatStates.m?.[chat.id]).toBeUndefined();
    expect(fake.sent.map((r) => r.op)).toEqual(['inbox.list', 'inbox.list']);
    fake.sent[1]!.resolve({ machines: { m: { states: [{ ...chat, state: 'idle', status: 'idle', seq: 8 }] } } });
    await vi.advanceTimersByTimeAsync(10000);
    expect(useMobileStore.getState().chatStates.m?.[chat.id]?.seq).toBe(8);
    expect(fake.sent).toHaveLength(2);
  });

  it('bridges a pending deletion with a snapshot without publishing or probing the older wait', async () => {
    const { fake } = linkedController();
    const chat = { id: 'c0123456789abcdef', kind: 'claude', status: 'blocked', state: 'waiting', seq: 7 };
    const observations: string[] = [];
    const stop = useMobileStore.subscribe((s) => {
      if (s.chatStates.m?.[chat.id]) observations.push(s.chatStates.m[chat.id]!.state);
    });
    try {
      fake.emit({ v: 1, event: 'inbox.update', data: { machineId: 'm', rev: 11, states: [{ ...chat, state: 'deleted' }] } });
      await vi.advanceTimersByTimeAsync(2000);
      expect(useMobileStore.getState().inboxPending).toBe(true);
      // An omitted machine cannot attest to revision 11. Even a full
      // push that stops short of the deletion must wait for the gap.
      fake.sent[0]!.resolve({ machines: {} });
      await vi.advanceTimersByTimeAsync(4000);
      expect(useMobileStore.getState().inboxPending).toBe(true);
      fake.emit({ v: 1, event: 'inbox.update', data: { machineId: 'm', rev: 9, full: true, states: [chat] } });
      fake.sent[1]!.resolve({ machines: { m: { rev: 10, states: [chat] } } });
      await vi.advanceTimersByTimeAsync(10000);
      expect(useMobileStore.getState().inboxPending).toBe(false);
      expect(observations).toEqual([]);
      expect(fake.sent.map((r) => r.op)).toEqual(['inbox.list', 'inbox.list']);
    } finally {
      stop();
    }
  });

  it('coalesces missing revisions into one inbox read without refreshing machines or terminal watches', async () => {
    const { fake } = linkedController();
    const chat = { id: 'c0123456789abcdef', kind: 'claude', status: 'idle', state: 'idle', seq: 1 };
    const update = (rev: number, full: boolean) =>
      fake.emit({ v: 1, event: 'inbox.update', data: { machineId: 'm', rev, full, states: full ? [] : [chat] } });
    const damaged = (machineId: string) =>
      fake.emit({ v: 1, event: 'inbox.update', data: { machineId, rev: 12, full: true, states: [chat, { id: '../x' }] } });
    damaged('unknown');
    await vi.advanceTimersByTimeAsync(2000);
    expect(fake.sent).toHaveLength(0);
    update(10, true);
    damaged('m');
    await vi.advanceTimersByTimeAsync(2000);
    expect(fake.sent.map((r) => r.op)).toEqual(['inbox.list']);
    update(13, false);
    update(14, false);
    expect(useMobileStore.getState().chatStates.m?.[chat.id]).toBeUndefined();
    fake.sent[0]!.resolve({ machines: { m: { rev: 14, states: [chat] } } });
    await vi.advanceTimersByTimeAsync(10000);
    expect(useMobileStore.getState().chatStates.m?.[chat.id]?.seq).toBe(1);
    expect(fake.sent).toHaveLength(1);
  });

  it('a replaced connection cannot release the new layout watch or publish a late failure', async () => {
    const { controller, fake: first } = linkedController();
    const next = createFakeLink();
    controller.markLayoutStale('m1');
    await vi.advanceTimersByTimeAsync(STALE_LAYOUT_MS);
    expect(first.sent.some((r) => r.op === 'terminal.layout')).toBe(true);
    controller.ops.attachLink(next.link);
    await nextTurn();
    expect(next.sent.some((r) => r.op === 'terminal.unwatch')).toBe(false);
    expect(useMobileStore.getState().syncError).toBeNull();
  });

  it('an unsolicited hub switch quarantines the dispatched request only on its originating pairing', async () => {
    const one = hubRig(cleanups),
      two = hubRig(cleanups);
    const phone = await pairedPhone([
      ['one', one],
      ['two', two],
    ]);
    const [a, b] = phone.pairings;
    useMobileStore.setState({ pairings: phone.pairings, activeHubId: a!.hubId });
    const controller = localController(phone.store);
    controller.start();
    await until(() => controller.getSnapshot().bootHydrated);
    const first = createFakeLink();
    controller.ops.attachLink(first.link);
    const request = controller.ops.call('chat.send', { machineId: 'm', chatId: 'c', text: 'original hub only' });
    const lost = request.promise.catch(() => undefined);
    useMobileStore.getState().setActiveHub(b!.hubId);
    first.disconnect('previous');
    await lost;
    await nextTurn();
    const read = async (owner: HubPairingRecord) => (await phone.store.getSession(owner.accountId, owner.hubId))?.uncertainActions ?? [];
    expect(await read(a!)).toMatchObject([{ payload: { text: 'original hub only' } }]);
    expect(await read(b!)).toEqual([]);
    expect(controller.ops.getUncertainActions()).toEqual([]);
  });

  it('handles passive no_core layouts, STALE_LAYOUT_MS throttling, and terminal.watch/unwatch on navigation', async () => {
    const store = new MobileNamespaceStore(new MemoryIndexedDbDriver());
    const controller = localController(store);
    controller.start();

    const fake = createFakeLink();
    controller.ops.attachLink(fake.link);
    useMobileStore.setState({ connectionStatus: 'connected' });

    const syncDone = controller.syncAllHubData(false);
    await nextTurn();
    fake.sent.find((r) => r.op === 'inbox.subscribe')!.resolve({ subscribed: true });
    await nextTurn();
    for (const req of fake.sent) {
      if (req.op === 'machines.list') req.resolve([{ id: 'm1', label: 'One', kind: 'ssh', status: 'ready' }]);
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
    await store.initializeSession({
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
          disconnectedAt: Date.now(),
          payload: { machineId: 'm2', chatId: 'c2', text: 'hello' },
        },
      ],
    });

    useMobileStore.setState({ pairings: [p1, p2], activeHubId: 'hub_1' });
    const controller = localController(store);
    controller.start();
    await until(() => controller.getSnapshot().bootHydrated);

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
      controller.ops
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
    const controller = pairedController(phone);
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

    // A new controller can still load direct pairings with Cloud offline.
    const unreachableCloud = {
      baseUrl: 'https://cloud.example.test',
      getInfo: vi.fn().mockRejectedValue(new Error('offline')),
      getMe: vi.fn().mockRejectedValue(new Error('offline')),
      listDirectoryHubs: vi.fn().mockResolvedValue([]),
    } as unknown as MobileCloudClient;
    const offline = localController(phone.store, unreachableCloud);
    offline.start();
    await until(() => offline.getSnapshot().bootHydrated);
    expect(offline.getSnapshot().cloudAuthState).toBe('unreachable');
  });

  it('survives React StrictMode start() -> dispose() -> start() restart with full hydration, keepUiState, directory sync, and auto-connect', async () => {
    const lab = hubRig(cleanups);
    const phone = await pairedPhone([['lab', lab]]);
    const hubId = lab.identity.hubId;
    await phone.store.initializeSession({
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
          disconnectedAt: Date.now(),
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

    const controller = pairedController(phone, cloud);

    // React <StrictMode> mounts -> unmounts mid-flight -> remounts the same memoized controller.
    controller.start();
    await Promise.resolve();
    controller.dispose();
    controller.start();

    // Auto-connect, directory sync, and namespace session/UI hydration all succeed after restart.
    await until(() => controller.getSnapshot().bootHydrated && useMobileStore.getState().connectionStatus === 'connected');
    await until(() =>
      controller.ops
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
