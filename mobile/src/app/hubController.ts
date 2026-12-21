// @state mobile-sync | Active pairing, connection and machine | reconnect, layout gap or account change | reload the current snapshot and renew visible subscriptions | release superseded watches and ignore stale replies | Authenticated hub and visible terminal
// @state-input mobile-actions | Connection replacement retires outstanding watches
// @state-input mobile-sessions | A new pairing invalidates pending session and navigation reads
// React subscribes to this controller via useMobileHub. A mount, a visit to
// a pairing and a live transport can each end independently (see feature 53).
import { APP_SLUG } from '../brand.ts';
import { authenticatedDevice, connectByPriority } from '../../../backend/shared/cloud/routes.ts';
import { onForgetClientScope } from '@workspace/client-core/clientScope';
import { activeNamespace, hubScope, isSelected, pairingIdentity } from '../state/pairing.ts';
import { ChatGaps } from '@workspace/conversation/chatRevisions';
import { readChatBatch, readChatSnapshot } from '@workspace/conversation/wire';
import {
  CloudApiError,
  MobileCloudClient,
  type CloudDirectoryHub,
  type CloudUser,
  type CloudServerInfo,
  type ConnectWss,
} from '../auth/index.ts';
import { loadMobileRuntimeConfig, type MobileRuntimeConfig } from '../config.ts';
import { t } from '../i18n/index.ts';
import {
  chatStatus,
  parseChatState,
  parseHubLayout,
  type AgentStatus,
  type HubChatState,
  type HubMachineState,
} from '../model/workspaces.ts';
import { HubOpsLink, NO_CORE, type MobileOpsClient } from '../ops/index.ts';
import { getNotificationPermission, type LocalNotificationPermission } from '../push/localNotify.ts';
import { followPresence } from '../push/presence.ts';
import { useMobileStore, type MobileAppState } from '../state/mobileStore.ts';
import { LOCAL_ACCOUNT_ID, samePairing, MobileNamespaceStore, type HubPairingRecord } from '../storage/index.ts';
import { probePeer } from '../../../backend/shared/proto/hublink/liveness.ts';
import {
  hubHost,
  hublinkRequest,
  connectBrowserWebRtcTransport,
  connectBrowserWssTransport,
  MobileNoiseError,
  MobileTransportError,
  openMobileHublinkSession,
  type BrowserWebRtcConnectOptions,
  type BrowserWebRtcTransport,
  type MobileHublinkSession,
  type Transport,
} from '../transport/index.ts';
import { errorText } from '../ui/errorText.ts';
import { PendingApprovalProbe } from './approvalProbe.ts';
import {
  canAttemptConnect,
  classifyConnectFailure,
  closedAsReplaced,
  closedAsRevoked,
  FOREGROUND_PING_TIMEOUT_MS,
  persistConnectedSession,
  readInitialDeepLink,
  preferredPairing,
  reconnectDelay,
  STABLE_SESSION_MS,
  type PendingDeepLink,
} from './helpers.ts';
import { adoptDirectoryNames, learnHubName } from './hubNames.ts';
import { basePage } from './nav.ts';
import { navigate } from './navigation.ts';
import {
  createMobileOpsClient,
  dispatchAgentTransitionNotification,
  noteAgentStatus,
  type AgentStatusDeps,
  type AgentTransitionInput,
} from './opsEvents.ts';
import { keepUiState, restoreUiState } from './uiState.ts';

/** Opens the WebRTC transport to a cloud pairing's Hub. */
export type ConnectRtc = (opts: BrowserWebRtcConnectOptions) => Promise<BrowserWebRtcTransport>;

/** Outcome of checking Cloud sign-in (`/api/auth/me`) at boot or retry. */
export type CloudAuthState = 'checking' | 'ok' | 'signed_out' | 'unreachable';

/** How syncAllHubData reads a Hub: `false` from scratch (another Hub, or the
 * first time), `true` again (a refresh), `'resume'` again after the session
 * dropped. Read again, a status that changed from the one the phone knew to
 * blocked or done is told as the live events tell theirs: the phone missed it. */
export type HubSyncMode = boolean | 'resume';

/** A machine's layout is read again at most this often for the events that
 * tell of a session it may hold. */
export const STALE_LAYOUT_MS = 3000;

/** Coming back to the front reads the layouts again when they were read
 * this long ago or longer. */
export const FOREGROUND_REFRESH_MS = 15_000;

/** Attaching again backs off afresh once nothing was ended for this long. */
const REATTACH_QUIET_MS = 60_000;

export interface MobileHubControllerOptions {
  readonly injectedCloud?: MobileCloudClient | null;
  readonly injectedStore?: MobileNamespaceStore;
  readonly injectedConnectWss?: ConnectWss;
  readonly injectedConnectRtc?: ConnectRtc;
  readonly loadConfig?: () => Promise<MobileRuntimeConfig>;
  readonly autoConnect: boolean;
}

export interface MobileHubSnapshot {
  readonly cloud: MobileCloudClient | null;
  readonly cloudResolved: boolean;
  readonly cloudInfo: CloudServerInfo | null;
  readonly mfaPending: boolean;
  readonly directoryHubs: readonly CloudDirectoryHub[];
  readonly bootHydrated: boolean;
  readonly hasStoredCloudPairings: boolean;
  readonly cloudAuthState: CloudAuthState;
  readonly notifyPerm: LocalNotificationPermission;
  readonly queueError: string | null;
}

/** Whether the page is shown and the browser online: the time to connect. */
const pageActive = (): boolean =>
  (typeof document === 'undefined' || document.visibilityState === 'visible') &&
  (typeof navigator === 'undefined' || navigator.onLine !== false);

/** The terminal page shown, under whatever layer is over it. */
function shownTerminal(s: Pick<MobileAppState, 'nav'>): { readonly machineId: string; readonly terminal: string } | null {
  const p = basePage(s.nav);
  return p.page === 'terminal' ? p : null;
}

const ignore = (run: () => { readonly promise: Promise<unknown> }): void => {
  try {
    void run().promise.catch(() => {});
  } catch {
    // a full queue: what it asked is asked again with the next read
  }
};

type Mount =
  | { kind: 'new' | 'disposed' }
  | {
      kind: 'running';
      boot: { kind: 'ready' } | { kind: 'initial' | 'direct' | 'retry'; request: AbortController };
      reconcileQueued: boolean;
      cleanup: (() => void)[];
      removal?: AbortController;
    };

type PairingVisit = { pairing: HubPairingRecord | null; stop?: () => void };
type Retry = { attempts: number; unexplainedCloses: number };
const firstAttempt: Retry = { attempts: 0, unexplainedCloses: 0 };

type RestingLink = { kind: 'idle' | 'stopped' } | { kind: 'waiting'; retry: Retry; timer?: ReturnType<typeof setTimeout> };
type HubLinkState =
  | RestingLink
  | { kind: 'selecting'; candidates: string }
  | { kind: 'suspended'; resume: RestingLink }
  | { kind: 'opening'; attempt: AbortController; retry: Retry }
  | { kind: 'connected' | 'probing'; attempt: AbortController; session: MobileHublinkSession };

// Only an explicit connect or a fresh sign-in can undo a stop. An intervening
// freeze must preserve that choice, even if the user acts while suspended.
function disconnected(link: HubLinkState, cause: 'suspend' | 'stop' | 'reset'): HubLinkState {
  if (cause === 'suspend') {
    switch (link.kind) {
      case 'suspended':
        return link;
      case 'idle':
      case 'stopped':
        return { kind: 'suspended', resume: link };
      case 'selecting':
        return { kind: 'suspended', resume: { kind: 'idle' } };
      default:
        return { kind: 'suspended', resume: { kind: 'waiting', retry: 'retry' in link ? link.retry : firstAttempt } };
    }
  }
  const next: RestingLink = { kind: cause === 'stop' ? 'stopped' : 'idle' };
  return link.kind === 'suspended' ? { kind: 'suspended', resume: next } : next;
}

export class MobileHubController {
  readonly storage: MobileNamespaceStore;
  readonly connectWss: ConnectWss;
  readonly connectRtc: ConnectRtc;
  readonly ops: MobileOpsClient;

  private readonly options: MobileHubControllerOptions;
  private readonly approvalProbe: PendingApprovalProbe;
  private readonly listeners = new Set<() => void>();
  private snapshot: MobileHubSnapshot;

  private mount: Mount = { kind: 'new' };
  private get disposed() {
    return this.mount.kind === 'disposed';
  }

  // Connection & reconnect state
  // Only the current opening may publish a session. A suspended page
  // neither opens another connection nor retains a probe on the old one.
  private link: HubLinkState = { kind: 'idle' };
  private get session() {
    return 'session' in this.link ? this.link.session : null;
  }
  private syncGen = 0;
  // An inbox read spans machines. Retiring one invalidates only its portion.
  private inboxRead?: Set<string>;
  // A missing full snapshot cannot be repaired by a push for one machine.
  private inboxIncomplete = false;
  private machineRead?: Map<string, HubMachineState>;
  private readonly menuReads = new Map<string, symbol>();
  private readonly inboxGaps = new ChatGaps<HubChatState>();
  private readonly inboxVersions = new Map<string, { rev: number; gap?: boolean }>();
  /** The Hub whose agents' statuses knownAgentStatus holds. */
  private lastSyncedHub: string | null = null;
  private readonly reattach = new Map<string, { attempt: number; lastAt: number; timer?: ReturnType<typeof setTimeout> }>();

  // A visit ends on a pairing change, even when returning to the same Hub.
  private visit?: PairingVisit;
  private reviewOwner: HubPairingRecord | null = null;

  // Directory sync tracking
  private directoryOwner?: { cloud: MobileCloudClient; account: CloudUser; request?: AbortController };
  private lastAdoptedPairings: readonly HubPairingRecord[] | null = null;
  private lastAdoptedDirHubs: readonly CloudDirectoryHub[] | null = null;

  // On-demand sync, layout refresh & notification state
  private readonly layoutReads = new Map<string, symbol>();
  private readonly syncedMachines = new Set<string>();
  private readonly readAt = new Map<string, number>();
  private readonly staleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly layoutReloadTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private initialSyncDone = false;
  private initialSyncTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly knownAgentStatus = new Map<string, AgentStatus>();
  private readonly unconfirmedMachines = new Set<string>();
  private readonly bannerTimer: { current: ReturnType<typeof setTimeout> | null } = { current: null };
  private pendingDeepLink: PendingDeepLink | null = readInitialDeepLink();
  private watchedMachine: string | null = null;

  constructor(options: MobileHubControllerOptions) {
    this.options = options;
    this.storage = options.injectedStore ?? new MobileNamespaceStore();
    this.connectWss = options.injectedConnectWss ?? ((url, signal) => connectBrowserWssTransport({ url, signal }));
    this.connectRtc = options.injectedConnectRtc ?? connectBrowserWebRtcTransport;
    this.snapshot = {
      cloud: options.injectedCloud !== undefined ? options.injectedCloud : null,
      cloudResolved: options.injectedCloud !== undefined,
      cloudInfo: null,
      mfaPending: false,
      directoryHubs: [],
      bootHydrated: false,
      hasStoredCloudPairings: false,
      cloudAuthState: 'checking',
      notifyPerm: getNotificationPermission(),
      queueError: null,
    };

    this.approvalProbe = new PendingApprovalProbe(() => this.ops);
    this.ops = createMobileOpsClient({
      storage: this.storage,
      updateMachines: (update) => {
        if (Array.isArray(update)) {
          this.machineRead = undefined;
          this.publishMachines(update);
        } else {
          this.machineRead?.set(update.id, update);
          const rows = new Map(useMobileStore.getState().machines.map((m) => [m.id, m]));
          rows.set(update.id, update);
          this.publishMachines([...rows.values()], update.id);
        }
      },
      reviewOwner: () => this.reviewOwner,
      approvalProbe: this.approvalProbe,
      acceptInbox: (machine, batch) => {
        const prev = this.inboxVersions.get(machine);
        const accepted =
          'states' in batch
            ? this.inboxGaps.push(machine, prev?.rev, batch)
            : this.inboxGaps.miss(
                machine,
                prev?.rev,
                batch.rev,
                useMobileStore.getState().machines.some((m) => m.id === machine),
              );
        if (accepted === 'ignore') return;
        if (accepted === 'refresh') {
          // Change the identity for a legacy read in flight, but never
          // promote an uncommitted revision to the accepted baseline.
          this.inboxVersions.set(machine, { rev: prev?.rev ?? 0, gap: true });
          this.scheduleInboxRead();
          return;
        }
        this.inboxVersions.set(machine, { rev: accepted.rev });
        if (prev?.gap) queueMicrotask(() => this.settleInboxGaps());
        return accepted;
      },
      layoutReloadTimers: this.layoutReloadTimers,
      isInitialSyncDone: () => this.initialSyncDone,
      knownAgentStatus: this.knownAgentStatus,
      reloadLayout: (machineId) => this.syncMachine(machineId, true),
      markLayoutStale: (machineId) => this.markLayoutStale(machineId),
      unconfirmedMachines: this.unconfirmedMachines,
      notifyTransition: (input) => this.notifyTransition(input),
      onReviewStorageError: () => this.setQueueError(t('error.review_storage')),
      onSessionNotice: (notice) => this.handleSessionNotice(notice),
    });
    // The controller and its operations client share a lifetime. A replacement
    // link can be attached before the preceding link's close callback runs.
    this.ops.onConnection((up) => {
      if (up) return;
      this.layoutReads.clear();
      this.menuReads.clear();
      this.machineRead = undefined;
      this.clearLayoutReloadTimers();
      this.clearStaleTimers();
      this.clearInitialSyncTimer();
      this.readAt.clear();
      this.syncedMachines.clear();
      this.syncGen++;
      this.resetInbox();
      this.approvalProbe.reset();
      // A chat can finish one wait and enter another while the link is down.
      // Even a blocked snapshot on both sides cannot vouch for the old request.
      useMobileStore.setState({ pendingApprovals: {}, syncing: false });
      this.clearReattach();
    });
  }

  /** Subscribes to snapshot changes (for `useSyncExternalStore`). */
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** Returns the current immutable snapshot (referentially stable when unchanged). */
  readonly getSnapshot = (): MobileHubSnapshot => this.snapshot;

  /** Starts store/browser subscriptions, presence reporting, and boot hydration. */
  start(): void {
    if (this.mount.kind === 'running') return;
    const cleanup: (() => void)[] = [];
    this.mount = { kind: 'running', cleanup, reconcileQueued: false, boot: { kind: 'ready' } };
    cleanup.push(
      useMobileStore.subscribe((next, previous) => {
        // A sign-out followed by sign-in may settle in one microtask.
        if (next.account !== previous.account) {
          if (this.mount.kind === 'running') this.mount.removal?.abort();
          this.retireDirectory();
        }
        this.syncNamespace();
        this.syncWatchedMachine();
        this.scheduleReconcile();
      }),
    );
    this.watchedMachine = shownTerminal(useMobileStore.getState())?.machineId ?? null;
    this.syncNamespace();
    this.syncWatchedMachine();

    // The Hub holds back this phone's lock-screen notifications while its app
    // is shown: it is told when the page is hidden and shown again, while the
    // active Hub's notifications are on (a Cloud pairing's, switched on).
    cleanup.push(
      followPresence(this.ops, {
        wanted: () => {
          const state = useMobileStore.getState();
          const pairing = activeNamespace(state);
          return !!pairing && pairing.accountId !== LOCAL_ACCOUNT_ID && !!pairing.pushRoutingId;
        },
      }),
    );
    cleanup.push(
      onForgetClientScope((scope, origin) => {
        if (origin === 'remote') this.dropRemovedPairing(scope);
      }),
    );
    this.attachBrowserListeners(cleanup);
    this.attachDeepLinkListeners(cleanup);
    void this.runCloudBoot('initial');
    this.scheduleReconcile();
  }

  /** Retire the mount before running any of its callbacks. */
  dispose(): void {
    const mount = this.mount;
    if (mount.kind === 'disposed') return;
    this.mount = { kind: 'disposed' };
    if (mount.kind === 'running') {
      mount.removal?.abort();
      if (mount.boot.kind !== 'ready') mount.boot.request.abort();
      for (const stop of mount.cleanup) stop();
    }
    this.visit?.stop?.();
    this.visit = undefined;
    this.retireDirectory();
    this.lastAdoptedPairings = null;
    this.lastAdoptedDirHubs = null;
    this.lastSyncedHub = null;
    this.watchedMachine = null;
    this.initialSyncDone = false;
    this.syncedMachines.clear();
    this.readAt.clear();
    this.knownAgentStatus.clear();
    this.unconfirmedMachines.clear();

    this.clearLayoutReloadTimers();
    this.clearStaleTimers();
    this.clearReattach();
    this.clearInitialSyncTimer();
    if (this.bannerTimer.current) {
      clearTimeout(this.bannerTimer.current);
      this.bannerTimer.current = null;
    }

    this.retireLink({ kind: 'idle' }, 'disposed');
    this.reviewOwner = null;
  }

  readonly setCloudAuthState = (cloudAuthState: CloudAuthState): void => {
    // An explicit authentication decision supersedes a boot/retry response.
    const mount = this.mount;
    if (mount.kind !== 'running') return;
    const { boot } = mount;
    mount.boot = { kind: 'ready' };
    if (boot.kind !== 'ready') boot.request.abort();
    this.updateSnapshot({ cloudAuthState, bootHydrated: true });
  };

  readonly setMfaPending = (mfaPending: boolean): void => {
    if (mfaPending) this.retireDirectory();
    this.updateSnapshot({ mfaPending });
  };

  readonly refreshDirectoryHubs = (): Promise<void> => this.syncDirectoryHubs(true);

  readonly setNotifyPerm = (notifyPerm: LocalNotificationPermission): void => {
    this.updateSnapshot({ notifyPerm });
  };

  readonly setQueueError = (queueError: string | null): void => {
    this.updateSnapshot({ queueError });
  };

  /** The pairings this phone shows, newest first: the Hubs paired directly
   * and those of the signed-in cloud account. */
  readonly loadPairings = async (accountId: string | null, signal?: AbortSignal): Promise<HubPairingRecord[]> => {
    // Build the list and the sign-in hint from the same IndexedDB snapshot.
    const mount = this.mount;
    const account = useMobileStore.getState().account;
    const all = await this.storage.listAllPairings();
    if (
      !signal?.aborted &&
      mount === this.mount &&
      !this.disposed &&
      account === useMobileStore.getState().account &&
      (account?.id ?? null) === accountId
    ) {
      this.updateSnapshot({ hasStoredCloudPairings: all.some((p) => p.accountId !== LOCAL_ACCOUNT_ID) });
    }
    return all.filter((p) => p.accountId === LOCAL_ACCOUNT_ID || p.accountId === accountId).sort((a, b) => b.pairedAt - a.pairedAt);
  };

  readonly retryCloudBoot = (): Promise<void> => this.runCloudBoot('retry');

  /** Disconnects the active Hub session and cancels pending reconnects. */
  readonly disconnectActiveHub = (userInitiated = false): void => {
    if (this.disposed) return;
    const next = disconnected(this.link, userInitiated ? 'stop' : 'reset');
    if (!this.retireLink(next, userInitiated ? 'user_disconnect' : 'disconnected')) return;
    useMobileStore.getState().setConnection({
      status: 'disconnected',
      transportKind: null,
      noiseVerified: false,
      leaseExpiresAt: null,
    });
  };

  /** Another window of this client removed a pairing: leave it here too, now,
   * before any page can reopen a source outside every hub's scope. */
  private dropRemovedPairing(scope: string): void {
    const store = useMobileStore.getState();
    const removed = store.pairings.find((p) => hubScope(p) === scope);
    if (!removed) return;
    const selected = isSelected(store, removed);
    if (selected) {
      this.disconnectActiveHub(true);
      this.ops.replaceUncertainActions([]);
    }
    const rest = store.pairings.filter((p) => !samePairing(p, removed));
    useMobileStore.getState().setPairings(rest);
    if (selected) {
      const next = preferredPairing(rest) ?? rest[0];
      useMobileStore.getState().setActiveHub(next?.hubId ?? null, next?.nsKey);
    }
  }

  private async dialPairing(
    pairing: HubPairingRecord,
    signal: AbortSignal,
    events: Pick<BrowserWebRtcConnectOptions, 'onLeaseRenewed' | 'onRevoked'> = {},
  ) {
    const deviceKeys = await this.storage.getDeviceKeys(pairing.accountId);
    signal.throwIfAborted();
    if (!deviceKeys) return;
    const direct = pairing.accountId === LOCAL_ACCOUNT_ID;
    const cloud = this.snapshot.cloud;
    const keys = {
      staticKeyPair: { privateKey: deviceKeys.noisePrivateKey, publicKey: deviceKeys.noisePublicKeyRaw },
      pinnedHubPubkey: pairing.hubPubkey,
    };
    const handshake = async (transport: Transport) => {
      const cancel = () => transport.close('superseded');
      signal.addEventListener('abort', cancel, { once: true });
      try {
        return await openMobileHublinkSession(transport, keys);
      } finally {
        signal.removeEventListener('abort', cancel);
      }
    };
    let leaseExpires: number | null = null;
    const session = await connectByPriority({
      signal,
      endpoints: pairing.directEndpoints,
      wss: (url) => this.connectWss(url, signal),
      handshake,
      transportLost: (err) => err instanceof MobileNoiseError && (err.code === 'handshake_closed' || err.code === 'handshake_timeout'),
      unreachable: () => new MobileTransportError('hub_unreachable', t('status.hubUnreachable')),
      rtc:
        direct || !cloud
          ? undefined
          : async () => {
              const rtc = await this.connectRtc({
                signal,
                cloud,
                hubId: pairing.hubId,
                deviceId: pairing.deviceId,
                requirePairing: true,
                ...events,
              });
              leaseExpires = rtc.leaseExpiresAt;
              return rtc;
            },
    });
    try {
      signal.throwIfAborted();
      if (session.noise.mode !== 'normal') throw new MobileNoiseError('device_unknown', 'Device not paired');
      if (!direct) {
        const res = await hublinkRequest(session.mux, hubHost(pairing.hubId, APP_SLUG), {
          method: 'GET',
          path: '/api/devices',
          signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
        });
        if (res.status !== 200 || !authenticatedDevice(res.json(), pairing.hubId, deviceKeys.noisePublicKeyRaw))
          throw new MobileNoiseError('hub_pubkey_mismatch', 'Hub identity changed');
      }
      signal.throwIfAborted();
      return { session, leaseExpires };
    } catch (e) {
      session.close('verification_failed');
      throw e;
    }
  }

  /** Asks the Hub to revoke this phone; whether it confirmed. A pairing
   * through the Cloud goes by its Cloud route, a direct one deletes the
   * device the Hub lists under this phone's key: a Hub that no longer knows
   * the key has nothing left to revoke. Reuse the selected link or briefly
   * open a second one. Removing a background Hub must not change the
   * workspace or its queued operations. */
  readonly revokePairing = async (pairing: HubPairingRecord): Promise<boolean> => {
    const mount = this.mount;
    const { account } = useMobileStore.getState();
    const direct = pairing.accountId === LOCAL_ACCOUNT_ID;
    const pairingId = pairing.cloudPairingId;
    if (mount.kind !== 'running') return false;
    if (!direct && (!pairingId || !account || account.id !== pairing.accountId || !this.snapshot.cloud)) return false;
    const current = () =>
      this.mount === mount &&
      useMobileStore.getState().account === account &&
      useMobileStore.getState().pairings.some((p) => samePairing(pairing, p));
    if (!current()) return false;
    const attached = isSelected(useMobileStore.getState(), pairing) ? this.session : null;
    let session = attached;
    if (mount.removal) return false;
    const removal = (mount.removal = new AbortController());
    const signal = AbortSignal.any([removal.signal, AbortSignal.timeout(45000)]);
    const host = hubHost(pairing.hubId, APP_SLUG);
    try {
      if (!session) session = (await this.dialPairing(pairing, signal))?.session ?? null;
      if (!session || !current()) return false;
      if (!direct) {
        const result = await hublinkRequest(session.mux, host, {
          method: 'DELETE',
          path: '/api/remote/cloud/pairing',
          body: { deviceId: pairing.deviceId, pairingId },
          signal,
        });
        return result.status === 200 || session.mux.peerGoaway === 'device_revoked';
      }
      const keys = await this.storage.getDeviceKeys(pairing.accountId);
      const listed = await hublinkRequest(session.mux, host, { method: 'GET', path: '/api/devices', signal });
      const id = keys && listed.status === 200 ? authenticatedDevice(listed.json(), pairing.hubId, keys.noisePublicKeyRaw) : undefined;
      if (!id || !current()) return false;
      const result = await hublinkRequest(session.mux, host, { method: 'DELETE', path: `/api/devices/${encodeURIComponent(id)}`, signal });
      return result.status === 200 || session.mux.peerGoaway === 'device_revoked';
    } catch (err) {
      if (direct && err instanceof MobileNoiseError && (err.code === 'device_unknown' || err.code === 'device_revoked')) return true;
      return session?.mux.peerGoaway === 'device_revoked';
    } finally {
      mount.removal = undefined;
      if (!attached) session?.close('removal_complete');
    }
  };

  /** Connects to a paired Hub over WSS (in priority order) or Cloud-signaled WebRTC. */
  readonly connectToHub = async (pairing: HubPairingRecord, opts?: { readonly isReconnect?: boolean }): Promise<void> => {
    const store = useMobileStore.getState();
    // Reject stale menu actions before disconnecting a newer session.
    const installed = store.pairings.find((p) => samePairing(p, pairing));
    if (this.disposed || this.link.kind === 'suspended' || !installed || installed.revoked) return;
    pairing = installed;
    if (opts?.isReconnect && !isSelected(store, pairing)) return;
    const direct = pairing.accountId === LOCAL_ACCOUNT_ID;
    const cloud = this.snapshot.cloud;
    if (!direct && (store.account?.id !== pairing.accountId || !cloud)) return;
    const previous = this.link;
    if (opts?.isReconnect && previous.kind !== 'idle' && previous.kind !== 'waiting') return;
    const retry = opts?.isReconnect && previous.kind === 'waiting' ? previous.retry : firstAttempt;

    // Detach can synchronously start another connection. Establish ownership
    // before changing selection, which itself notifies store subscribers.
    const idle: HubLinkState = { kind: 'idle' };
    if (!this.retireLink(idle, 'disconnected')) return;
    if (!isSelected(useMobileStore.getState(), pairing)) {
      this.ops.dropQueued('hub_changed');
      this.ops.replaceUncertainActions([]);
      useMobileStore.getState().setActiveHub(pairing.hubId, pairing.nsKey);
    }
    if (this.link !== idle || !isSelected(useMobileStore.getState(), pairing)) return;
    const attempt = new AbortController();
    this.link = { kind: 'opening', attempt, retry };
    const current = () => 'attempt' in this.link && this.link.attempt === attempt && isSelected(useMobileStore.getState(), pairing);
    store.setConnection({
      statusMessage: opts?.isReconnect ? undefined : null,
      status: opts?.isReconnect ? 'reconnecting' : 'connecting',
      noiseVerified: false,
      transportKind: null,
      leaseExpiresAt: null,
    });

    try {
      const opened = await this.dialPairing(pairing, attempt.signal, {
        onLeaseRenewed: (lease) => {
          if (current() && this.session) useMobileStore.getState().setConnection({ status: 'connected', leaseExpiresAt: lease.expiresAt });
        },
        onRevoked: () => {
          if (current()) this.stopReconnecting('revoked', null);
        },
      });
      if (!current()) return opened?.session.close('superseded');
      if (!opened) return this.stopReconnecting('disconnected', t('status.deviceKeysMissing'));
      const { session, leaseExpires } = opened;
      const since = Date.now();
      this.link = { kind: 'connected', attempt, session };
      const resolvedTransportKind = session.transportKind === 'wss' ? 'wss' : 'rtc';
      this.resetInbox();
      this.approvalProbe.reset();
      useMobileStore.setState({ plugins: undefined });
      if (!current()) return;
      this.ops.attachLink(new HubOpsLink(session, { hubId: pairing.hubId }));
      if (!current()) return;

      persistConnectedSession(this.storage, pairing, resolvedTransportKind, leaseExpires);
      // The Hub's own name and plugin switches, as it tells them now.
      void learnHubName(this.storage, this.ops, pairing, current);
      void this.ops
        .call('hub.plugins', {})
        .promise.then((reply) => {
          if (current() && reply.ok) {
            useMobileStore.getState().applyPlugins(reply.result);
          }
        })
        .catch(() => {});

      session.onClose((reason) => {
        if (!current()) return;
        const st = useMobileStore.getState();
        if (st.connectionStatus === 'revoked' || closedAsRevoked(reason)) {
          this.stopReconnecting('revoked', null);
        } else if (closedAsReplaced(reason)) {
          // Wait for foreground return so two tabs cannot displace each other.
          this.link = { kind: 'waiting', retry: firstAttempt };
          st.setConnection({ status: 'disconnected', noiseVerified: false, statusMessage: t('status.replaced') });
        } else {
          const attempts = Date.now() - since >= STABLE_SESSION_MS ? 0 : retry.attempts;
          this.scheduleReconnect(pairing, { attempts, unexplainedCloses: 0 });
        }
      });

      const st = useMobileStore.getState();
      st.setConnection({
        status: 'connected',
        statusMessage: null,
        transportKind: resolvedTransportKind,
        noiseVerified: true,
        leaseExpiresAt: leaseExpires,
      });
      if (!current()) return;

      // The same Hub again: what changed meanwhile is read against what the
      // phone knew, and the transitions it missed are told.
      const identity = pairingIdentity(pairing);
      const resume = this.lastSyncedHub === identity;
      this.lastSyncedHub = identity;
      // A chat or terminal shown attaches again by itself (its source, its
      // page's stream); a deep link opens its page above the home list.
      void this.syncAllHubData(resume ? 'resume' : false).then(() => {
        if (!current()) return;
        const deep = this.pendingDeepLink;
        if (deep && (!deep.hubId || deep.hubId === pairing.hubId)) {
          this.pendingDeepLink = null;
          if (deep.machineId && deep.chatId) {
            this.openChatSession(deep.machineId, deep.chatId);
          } else if (deep.machineId && deep.terminal) {
            this.openTerminalSession(deep.machineId, deep.terminal);
          }
        }
      });
    } catch (err) {
      if (!current()) return;
      const failure = classifyConnectFailure(err, retry.unexplainedCloses);
      if (failure.kind === 'revoked') this.stopReconnecting('revoked', null);
      else if (failure.kind === 'stop') this.stopReconnecting('disconnected', failure.message);
      else {
        this.scheduleReconnect(
          pairing,
          {
            attempts: retry.attempts,
            unexplainedCloses: failure.unexplainedClose ? retry.unexplainedCloses + 1 : 0,
          },
          failure.message,
        );
      }
    }
  };

  private resetInbox() {
    this.inboxRead = undefined;
    this.inboxIncomplete = false;
    this.inboxVersions.clear();
    this.inboxGaps.clear();
    this.settleInboxGaps();
  }

  private get needsInboxRead() {
    return this.inboxIncomplete || this.inboxGaps.size > 0;
  }

  private clearInboxRetry() {
    const timer = this.reattach.get('inbox-gap')?.timer;
    if (timer !== undefined) clearTimeout(timer);
    this.reattach.delete('inbox-gap');
  }

  private settleInboxGaps() {
    if (this.needsInboxRead) return;
    this.clearInboxRetry();
    if (useMobileStore.getState().inboxPending) useMobileStore.setState({ inboxPending: false });
  }

  private scheduleInboxRead(): void {
    if (this.inboxRead || !this.needsInboxRead || (this.reattach.get('inbox-gap')?.attempt ?? 0) >= 5) return;
    const gen = this.syncGen;
    const current = () => !this.disposed && this.ops.connected && this.syncGen === gen;
    this.scheduleReattach('inbox-gap', () => {
      if (!current() || this.inboxRead || !this.needsInboxRead) return;
      useMobileStore.setState({ inboxPending: true });
      if (current()) void this.readInbox(current);
    });
  }

  /** A gap owes only a states read. Layouts and terminal watches are independent. */
  private async readInbox(current: () => boolean): Promise<void> {
    const request = new Set<string>();
    this.inboxRead = request;
    const before = new Map(this.inboxVersions);
    try {
      const reply = await this.ops.call('inbox.list', {}).promise;
      if (!current() || this.inboxRead !== request) return;
      if (!reply.ok) throw reply.error;
      const snapshot = readChatSnapshot(reply.result, readChatBatch);
      if (!snapshot) throw new Error('invalid_response');
      this.inboxIncomplete = false;
      const cur = useMobileStore.getState();
      for (const mId of new Set([...Object.keys(cur.chatStates), ...snapshot.keys(), ...before.keys()])) {
        if (!current() || this.inboxRead !== request) return;
        if (request.has(mId)) continue;
        const have = this.inboxVersions.get(mId);
        const row = snapshot.get(mId);
        const changed = before.get(mId) !== have;
        let states: HubChatState[] = [];
        if (row) {
          const accepted = this.inboxGaps.snapshot(mId, have?.rev, row, changed);
          if (!accepted) continue;
          states = accepted.states;
          this.inboxVersions.set(mId, { rev: accepted.rev });
        } else {
          if (!this.inboxGaps.acceptsOmission(mId, have?.rev, changed)) continue;
          this.inboxVersions.delete(mId);
          this.inboxGaps.delete(mId);
        }
        if (
          have?.gap &&
          cur.machines.some((machine) => machine.id === mId && machine.status === 'ready') &&
          states.some((st) => !cur.chatStates[mId]?.[st.id] && st.state !== 'deleted' && !st.archived)
        )
          this.markLayoutStale(mId);
        cur.applyMachineChatStates(mId, states, true);
        const currentChats = useMobileStore.getState().chatStates[mId];
        for (const id of Object.keys(cur.chatStates[mId] ?? {})) {
          if (currentChats?.[id]) continue;
          this.approvalProbe.settled(mId, id);
          this.knownAgentStatus.delete(`chat:${mId}:${id}`);
        }
        this.noteChats(mId, states);
      }
    } catch {
      if (current() && this.inboxRead === request && this.needsInboxRead) useMobileStore.setState({ inboxPending: true });
    } finally {
      if (this.inboxRead === request) {
        this.inboxRead = undefined;
        this.settleInboxGaps();
        if (current()) this.scheduleInboxRead();
      }
    }
  }

  private publishMachines(list: HubMachineState[], changed?: string): void {
    const store = useMobileStore.getState();
    const rows = new Map(list.map((m) => [m.id, m]));
    const retired = new Set<string>();
    for (const previous of store.machines) {
      const id = previous.id;
      const next = rows.get(id);
      const same = next && next.kind === previous.kind && next.target === previous.target;
      if (same && next.status === 'ready') continue;
      this.syncedMachines.delete(id);
      this.readAt.delete(id);
      for (const timers of [this.staleTimers, this.layoutReloadTimers]) {
        clearTimeout(timers.get(id));
        timers.delete(id);
      }
      if (this.layoutReads.delete(id) && this.watchedMachine !== id) ignore(() => this.ops.call('terminal.unwatch', { machineId: id }));
      if (same) continue;
      retired.add(id);
      this.menuReads.delete(id);
      this.inboxRead?.add(id);
      this.inboxVersions.delete(id);
      this.inboxGaps.delete(id);
      this.unconfirmedMachines.delete(id);
      this.approvalProbe.forgetMachine(id);
      for (const key of this.knownAgentStatus.keys()) if (key.split(':', 2)[1] === id) this.knownAgentStatus.delete(key);
    }
    store.setMachines(list, retired);
    if (retired.size) this.settleInboxGaps();
    for (const m of list) {
      if ((changed && m.id !== changed) || m.status !== 'ready') continue;
      const synced = this.syncedMachines.has(m.id);
      this.syncMachine(m.id);
      if (synced && m.hc?.state === 'ready' && store.coreless[m.id]) this.markLayoutStale(m.id);
    }
  }

  /** Reads chat states, machines, and each ready machine's layout passively. */
  readonly syncAllHubData = async (mode: HubSyncMode = false): Promise<void> => {
    if (!this.ops.connected || this.disposed) return;
    const gen = ++this.syncGen;
    this.clearInboxRetry();
    const current = () => !this.disposed && this.ops.connected && gen === this.syncGen;
    this.syncedMachines.clear();
    if (mode === false) {
      this.clearInitialSyncTimer();
      this.initialSyncDone = false;
      this.knownAgentStatus.clear();
      this.unconfirmedMachines.clear();
      this.approvalProbe.reset();
    }
    const store = useMobileStore.getState();
    store.setSyncing(true);
    store.setSyncError(null);
    try {
      let machinesErr: unknown = null;
      let inboxErr: unknown = null;
      const subscription = await this.ops.call('inbox.subscribe', {}).promise.catch((err: unknown) => {
        inboxErr = err;
        return null;
      });
      if (!current()) return;
      if (!subscription?.ok) {
        store.setSyncError(errorText(subscription ? subscription.error : inboxErr));
        return;
      }
      // A full push supersedes the outstanding list. Individual pushes
      // replace only their own rows, including additions since the read.
      const updates = new Map<string, HubMachineState>();
      this.machineRead = updates;
      this.inboxIncomplete = true;
      const [machinesReply] = await Promise.all([
        this.ops.call('machines.list', {}).promise.catch((err: unknown) => {
          machinesErr = err;
          return null;
        }),
        this.readInbox(current),
      ]);
      if (!current()) return;
      if (this.machineRead === updates) {
        this.machineRead = undefined;
        if (machinesReply?.ok && Array.isArray(machinesReply.result)) {
          const rows = new Map((machinesReply.result as HubMachineState[]).map((m) => [m.id, m]));
          for (const [id, machine] of updates) rows.set(id, machine);
          this.publishMachines([...rows.values()]);
        } else {
          store.setSyncError(errorText(machinesReply ? machinesReply.error : machinesErr));
        }
      }
      // The machine the user is among is followed again on a new session.
      const m = this.watchedMachine;
      if (m && this.ops.connected) ignore(() => this.ops.call('terminal.watch', { machineId: m }));
    } finally {
      if (current()) {
        useMobileStore.getState().setSyncing(false);
        // A first read: let its snapshot messages settle before the live
        // transition alerts go on. Read again, they stay on.
        if (!this.initialSyncDone && this.initialSyncTimer === null) {
          this.initialSyncTimer = setTimeout(() => {
            this.initialSyncTimer = null;
            this.initialSyncDone = true;
          }, 1_000);
        }
      }
    }
  };

  /** Reads a machine's chats (all of them, those of no pane too): the
   * menu's chats not open. Resolves once they are in the store. */
  readonly loadMachineChats = async (machineId: string): Promise<void> => {
    if (!this.ops.connected || this.disposed) return;
    const before = this.inboxVersions.get(machineId);
    const request = Symbol();
    this.menuReads.set(machineId, request);
    let reply;
    try {
      reply = await this.ops.call('chat.list', { machineId }).promise;
      if (this.menuReads.get(machineId) !== request) return;
    } catch (error) {
      if (this.menuReads.get(machineId) !== request) return;
      throw error;
    } finally {
      if (this.menuReads.get(machineId) === request) this.menuReads.delete(machineId);
    }
    if (this.disposed || !this.ops.connected || before?.gap || this.inboxVersions.get(machineId) !== before) return;
    const res = reply.ok ? (reply.result as { chats?: unknown } | undefined) : undefined;
    if (!reply.ok) throw new Error(reply.error ?? 'chat_list_failed');
    if (!Array.isArray(res?.chats)) return;
    const parsed = (res.chats as unknown[]).map(parseChatState).filter((st): st is HubChatState => st !== null);
    useMobileStore.getState().applyMachineChatStates(machineId, parsed, false);
    this.noteChats(machineId, parsed);
  };

  /** Shows a chat: its page attaches it (ChatPage). */
  readonly openChatSession = (machineId: string, chatId: string): void => {
    navigate({ page: 'chat', machineId, chatId });
    useMobileStore.getState().setLiveBanner(null);
    this.setQueueError(null);
  };

  /** Shows a terminal: its page attaches it. */
  readonly openTerminalSession = (machineId: string, terminal: string): void => {
    navigate({ page: 'terminal', machineId, terminal });
    useMobileStore.getState().setLiveBanner(null);
    this.setQueueError(null);
  };

  /** The page is back (shown, online, restored): a session that may have
   * died meanwhile must answer a PING in short order, else it is dropped
   * and the active Hub connected anew; without a session, connect now. */
  readonly resumeConnection = (): void => {
    if (this.disposed || !this.options.autoConnect || !pageActive()) return;
    if (this.link.kind === 'suspended') {
      this.link = this.link.resume;
      this.scheduleReconcile();
    }
    const owner = activeNamespace(useMobileStore.getState());
    if (owner)
      void this.ops.refreshReviews(
        async () => (await this.storage.getSession(owner.accountId, owner.hubId, owner))?.uncertainActions ?? [],
      );
    if (this.snapshot.cloud && !useMobileStore.getState().account && this.snapshot.cloudAuthState === 'unreachable') {
      void this.retryCloudBoot();
    }
    const link = this.link;
    if (link.kind !== 'connected' && link.kind !== 'idle' && link.kind !== 'waiting') return;
    if (link.kind === 'connected') {
      const probing: HubLinkState = { ...link, kind: 'probing' };
      this.link = probing;
      void probePeer(link.session.mux, FOREGROUND_PING_TIMEOUT_MS).then((alive) => {
        if (this.link !== probing) return;
        this.link = link;
        if (alive) {
          this.refreshLayouts();
          return;
        }
        const pairing = activeNamespace(useMobileStore.getState());
        const idle: HubLinkState = { kind: 'idle' };
        if (!this.retireLink(idle, 'ping_timeout')) return;
        if (pairing) void this.connectToHub(pairing, { isReconnect: true });
        else useMobileStore.getState().setConnection({ status: 'disconnected', noiseVerified: false });
      });
      return;
    }
    const state = useMobileStore.getState();
    if (state.connectionStatus === 'revoked') return;
    if (!state.activeHubId || (link.kind === 'idle' && !this.snapshot.bootHydrated)) {
      void this.maybeAutoConnect();
      return;
    }
    const pairing = activeNamespace(state);
    if (!pairing || !canAttemptConnect(pairing, state.account, this.snapshot.cloud, this.snapshot.mfaPending)) return;
    if (link.kind === 'waiting') link.retry = { ...link.retry, attempts: 0 };
    void this.connectToHub(pairing, { isReconnect: true });
  };

  /** The page goes away (frozen, cached or closed): the session ends with a
   * GOAWAY so the Hub frees its slot at once; nothing retries meanwhile. */
  readonly suspendConnection = (): void => {
    if (this.disposed || this.link.kind === 'suspended') return;
    const next = disconnected(this.link, 'suspend');
    if (!this.retireLink(next, 'client_suspended')) return;
    const store = useMobileStore.getState();
    if (store.connectionStatus !== 'revoked')
      store.setConnection({ status: 'disconnected', noiseVerified: false, transportKind: null, leaseExpiresAt: null });
  };

  /** Schedules a throttled layout re-read for `machineId` (at most once per STALE_LAYOUT_MS). */
  readonly markLayoutStale = (machineId: string): void => {
    if (this.disposed || this.staleTimers.has(machineId)) return;
    const wait = Math.max(0, (this.readAt.get(machineId) ?? 0) + STALE_LAYOUT_MS - Date.now());
    this.staleTimers.set(
      machineId,
      setTimeout(() => {
        this.staleTimers.delete(machineId);
        if (!this.disposed && this.ops.connected) this.syncMachine(machineId, true);
      }, wait),
    );
  };

  /** Re-reads layouts for ready machines that are unconfirmed or stale past FOREGROUND_REFRESH_MS. */
  readonly refreshLayouts = (): void => {
    if (this.disposed || !this.ops.connected) return;
    for (const machine of useMobileStore.getState().machines) {
      if (machine.status !== 'ready') continue;
      const unconfirmed = this.unconfirmedMachines.has(machine.id);
      if (unconfirmed || Date.now() - (this.readAt.get(machine.id) ?? 0) >= FOREGROUND_REFRESH_MS) {
        this.syncMachine(machine.id, true);
      }
    }
  };

  /** Routes a notification or Service Worker deep link target. */
  readonly handleOpenTarget = (detail: PendingDeepLink): void => {
    const state = useMobileStore.getState();
    if (detail.hubId && detail.hubId !== state.activeHubId) {
      const targetPairing = state.pairings.find((p) => p.hubId === detail.hubId);
      if (!targetPairing) {
        // A Hub this phone no longer shows: say why, where it is fixed.
        state.setHubsNote(state.account ? 'notPaired' : 'signIn');
        navigate({ page: 'menu', menu: 'hubs' });
        return;
      }
      this.pendingDeepLink = detail;
      void this.connectToHub(targetPairing);
      return;
    }
    if (detail.machineId && detail.chatId) {
      this.openChatSession(detail.machineId, detail.chatId);
    } else if (detail.machineId && detail.terminal) {
      this.openTerminalSession(detail.machineId, detail.terminal);
    }
  };

  // --- Internal helpers ---

  private updateSnapshot(patch: Partial<MobileHubSnapshot>): void {
    let changed = false;
    for (const key of Object.keys(patch) as (keyof MobileHubSnapshot)[]) {
      if (!Object.is(this.snapshot[key], patch[key])) {
        changed = true;
        break;
      }
    }
    if (!changed) return;
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of this.listeners) listener();
    this.scheduleReconcile();
  }

  private scheduleReconcile(): void {
    const mount = this.mount;
    if (mount.kind !== 'running' || mount.reconcileQueued) return;
    mount.reconcileQueued = true;
    queueMicrotask(() => {
      if (this.mount !== mount) return;
      mount.reconcileQueued = false;
      void this.syncDirectoryHubs().catch(() => {});
      this.syncAdoptedDirectoryNames();
      this.checkUnpairedDeepLink();
      void this.maybeAutoConnect();
    });
  }

  private pickInitialHub(list: readonly HubPairingRecord[]) {
    const pairing = preferredPairing(list) ?? list[0];
    if (pairing) useMobileStore.getState().setActiveHub(pairing.hubId, pairing.nsKey);
  }

  private async runCloudBoot(kind: 'initial' | 'retry'): Promise<void> {
    const mount = this.mount;
    if (mount.kind !== 'running' || mount.boot.kind !== 'ready') return;
    const request = new AbortController();
    const { signal } = request;
    mount.boot = { kind, request };
    try {
      let cloud = this.snapshot.cloud;
      if (kind === 'initial') {
        this.updateSnapshot({ bootHydrated: false });
        const loader = this.options.loadConfig ?? loadMobileRuntimeConfig;
        const config = this.options.injectedCloud === undefined ? loader().catch(() => ({ cloudUrl: null })) : null;
        const st = useMobileStore.getState();
        const shown = await this.loadPairings(st.account?.id ?? null, signal);
        if (signal.aborted || useMobileStore.getState().account !== st.account) return;

        // A Cloud route may win by deep link, saved selection or last use.
        // Only a fully qualified direct preference can settle a mixed list early.
        const direct = shown.filter((p) => p.accountId === LOCAL_ACCOUNT_ID);
        const preferred = preferredPairing(direct, true);
        if (
          !this.snapshot.hasStoredCloudPairings ||
          (!this.pendingDeepLink?.hubId && preferred && canAttemptConnect(preferred, null, null, false))
        ) {
          mount.boot = { kind: 'direct', request };
        }
        st.setPairings(shown);
        if (mount.boot.kind === 'direct' && !useMobileStore.getState().activeHubId) this.pickInitialHub(direct);
        if (config) {
          const { cloudUrl } = await config;
          if (signal.aborted) return;
          cloud = cloudUrl === null ? null : new MobileCloudClient({ baseUrl: cloudUrl });
          this.updateSnapshot({ cloud, cloudResolved: true });
        }
      }

      if (!cloud) {
        this.updateSnapshot({ cloudInfo: null, mfaPending: false, directoryHubs: [], cloudAuthState: 'ok' });
        return;
      }

      this.updateSnapshot({ cloudAuthState: 'checking' });
      const account = useMobileStore.getState().account;
      const [info, auth] = await Promise.allSettled([cloud.getInfo(signal), cloud.getMe(signal)]);
      if (signal.aborted || useMobileStore.getState().account !== account) return;
      if (info.status === 'fulfilled') this.updateSnapshot({ cloudInfo: info.value });
      else if (kind === 'initial') this.updateSnapshot({ cloudInfo: null });
      if (signal.aborted) return;
      if (auth.status === 'rejected') {
        const err = auth.reason;
        const signedOut = err instanceof CloudApiError && (err.status === 401 || err.status === 403);
        this.updateSnapshot({ mfaPending: false, cloudAuthState: signedOut ? 'signed_out' : 'unreachable' });
        return;
      }
      const me = auth.value;
      if (!me || me.mfa_pending) {
        this.updateSnapshot({ mfaPending: !!me?.mfa_pending, cloudAuthState: 'signed_out' });
        return;
      }

      this.updateSnapshot({ mfaPending: false, cloudAuthState: 'ok' });
      if (signal.aborted) return;
      useMobileStore.getState().setAccount(me.user, 'restore');
      const saved = await this.loadPairings(me.user.id, signal);
      if (signal.aborted || useMobileStore.getState().account !== me.user) return;
      useMobileStore.getState().setPairings(saved);
    } catch {
      if (!signal.aborted) this.updateSnapshot({ cloudAuthState: this.snapshot.cloud ? 'unreachable' : 'ok' });
    } finally {
      if (!signal.aborted) {
        mount.boot = { kind: 'ready' };
        const state = useMobileStore.getState();
        if (!state.activeHubId) this.pickInitialHub(state.pairings);
        this.updateSnapshot({ bootHydrated: true });
      }
    }
  }

  /** Hydrates isolated `(accountId, hubId)` session & UI state on namespace change. */
  private syncNamespace(): void {
    const state = useMobileStore.getState();
    const pairing = activeNamespace(state);
    const previous = this.visit;
    if (previous && (previous.pairing === pairing || (previous.pairing && pairing && samePairing(previous.pairing, pairing)))) return;

    // Closing a link notifies the store. Change the visit first, but keep
    // outstanding operations with the departing owner until detach returns.
    const visit: PairingVisit = { pairing };
    this.visit = visit;
    previous?.stop?.();
    if (previous?.pairing) {
      this.ops.dropQueued('hub_changed');
      if (
        this.ops.connected ||
        this.session ||
        this.link.kind === 'opening' ||
        this.link.kind === 'waiting' ||
        this.link.kind === 'selecting'
      )
        this.disconnectActiveHub();
      if (this.visit !== visit) return;
    }
    this.reviewOwner = pairing;

    // Synchronously clear previous namespace's uncertain actions so switching
    // (accountId, hubId) can NEVER leak actions across namespace boundaries.
    this.ops.replaceUncertainActions([]);
    this.setQueueError(null);
    useMobileStore.getState().setUncertainActions([]);
    if (!pairing) return;
    const finishReviewLoad = this.ops.beginReviewLoad();

    // Where the user is on this Hub is kept for the next start (UI state).
    visit.stop = keepUiState(this.storage, pairing);
    const { accountId, hubId } = pairing;
    const current = () => this.visit === visit;
    void this.storage.getSession(accountId, hubId, pairing).then(
      (session) => {
        if (!current()) return;
        const hydrated = finishReviewLoad(session?.uncertainActions ?? []);
        if (hydrated) useMobileStore.getState().setUncertainActions(hydrated);
      },
      () => {
        if (!current()) return;
        finishReviewLoad([]);
        this.setQueueError(t('error.review_storage'));
      },
    );
    // A failed UI read must not prevent the independent review load.
    void this.storage
      .getUiState(accountId, hubId, pairing)
      .then((ui) => {
        if (current() && ui && !this.pendingDeepLink) restoreUiState(ui);
      })
      .catch(() => {});
  }

  /** Follows the machine of the currently shown terminal page, and no other. */
  private syncWatchedMachine(): void {
    const state = useMobileStore.getState();
    const next = shownTerminal(state)?.machineId ?? null;
    const prev = this.watchedMachine;
    this.watchedMachine = next;
    if (!this.ops.connected || state.connectionStatus !== 'connected' || prev === next) return;
    if (prev) ignore(() => this.ops.call('terminal.unwatch', { machineId: prev }));
    if (next) ignore(() => this.ops.call('terminal.watch', { machineId: next }));
  }

  private retireDirectory() {
    const owner = this.directoryOwner;
    this.directoryOwner = undefined;
    owner?.request?.abort();
    if (!this.disposed && this.snapshot.directoryHubs.length) this.updateSnapshot({ directoryHubs: [] });
  }

  /** Boot, account changes and manual refresh all publish through this owner. */
  private async syncDirectoryHubs(refresh = false): Promise<void> {
    if (this.mount.kind !== 'running') return;
    const { cloud, mfaPending } = this.snapshot;
    const { account } = useMobileStore.getState();
    if (!cloud || !account || mfaPending) {
      this.retireDirectory();
      return;
    }
    let owner = this.directoryOwner;
    if (owner?.cloud !== cloud || owner.account !== account) {
      this.retireDirectory();
      owner = { cloud, account };
      this.directoryOwner = owner;
    } else if (!refresh) return;

    const previous = owner.request;
    const request = new AbortController();
    owner.request = request;
    previous?.abort();
    const current = () =>
      this.directoryOwner === owner &&
      owner.request === request &&
      !this.snapshot.mfaPending &&
      useMobileStore.getState().account === account;
    try {
      const hubs = await cloud.listDirectoryHubs(request.signal);
      if (current()) this.updateSnapshot({ directoryHubs: hubs });
    } catch (error) {
      if (current()) throw error;
    } finally {
      if (owner.request === request) owner.request = undefined;
    }
  }

  /** Names any cloud pairing without a Hub name from its directory entry. */
  private syncAdoptedDirectoryNames(): void {
    const state = useMobileStore.getState();
    const accountId = state.account?.id ?? null;
    const hubs = this.snapshot.directoryHubs;
    if (!accountId || hubs.length === 0) return;
    if (state.pairings === this.lastAdoptedPairings && hubs === this.lastAdoptedDirHubs) return;
    this.lastAdoptedPairings = state.pairings;
    this.lastAdoptedDirHubs = hubs;
    void adoptDirectoryNames(this.storage, accountId, state.pairings, hubs);
  }

  /** Routes a deep link for a Hub not in pairings to the Hubs page with explanation. */
  private checkUnpairedDeepLink(): void {
    if (!this.snapshot.bootHydrated) return;
    const deep = this.pendingDeepLink;
    const state = useMobileStore.getState();
    if (!deep?.hubId || state.pairings.some((p) => p.hubId === deep.hubId)) return;
    this.pendingDeepLink = null;
    state.setHubsNote(state.account ? 'notPaired' : 'signIn');
    navigate({ page: 'menu', menu: 'hubs' });
  }

  /** Auto-connect once the available routes can determine the choice. */
  private async maybeAutoConnect(): Promise<void> {
    if (!this.options.autoConnect || !pageActive() || this.mount.kind !== 'running') return;
    const { boot } = this.mount;
    if (boot.kind === 'initial') return;
    if (this.link.kind !== 'idle' && this.link.kind !== 'selecting') return;
    const state = useMobileStore.getState();
    if (state.connectionStatus !== 'disconnected') return;
    const connectable = state.pairings.filter(
      (p) =>
        (boot.kind !== 'direct' || p.accountId === LOCAL_ACCOUNT_ID) &&
        canAttemptConnect(p, state.account, this.snapshot.cloud, this.snapshot.mfaPending),
    );
    if (!connectable.length) {
      this.link = { kind: 'idle' };
      return;
    }

    const candidates = JSON.stringify(connectable.map(pairingIdentity));
    if (this.link.kind === 'selecting' && this.link.candidates === candidates) return;
    const selecting: HubLinkState = { kind: 'selecting', candidates };
    this.link = selecting;
    const deep = this.pendingDeepLink?.hubId;
    let chosen = connectable.find((p) => p.hubId === deep) ?? preferredPairing(connectable);
    if (!chosen) {
      const sessions = await Promise.all(
        connectable.map(async (pairing) => ({
          pairing,
          lastConnectedAt:
            (await this.storage.getSession(pairing.accountId, pairing.hubId, pairing).catch(() => null))?.lastConnectedAt ?? 0,
        })),
      );
      sessions.sort((a, b) => b.lastConnectedAt - a.lastConnectedAt || b.pairing.pairedAt - a.pairing.pairedAt);
      chosen = sessions[0]?.pairing;
    }
    if (this.link !== selecting) return;
    this.link = { kind: 'idle' };
    if (chosen && pageActive() && useMobileStore.getState().connectionStatus === 'disconnected') void this.connectToHub(chosen);
  }

  /** Records chat states read from the Hub and probes blocked chats for pending permissions. */
  private noteChats(machineId: string, states: readonly HubChatState[]): void {
    const deps: AgentStatusDeps = {
      isInitialSyncDone: () => this.initialSyncDone,
      knownAgentStatus: this.knownAgentStatus,
      notifyTransition: (input) => this.notifyTransition(input),
    };
    for (const st of states) {
      if (st.state === 'deleted' || st.archived) {
        this.approvalProbe.settled(machineId, st.id);
        this.knownAgentStatus.delete(`chat:${machineId}:${st.id}`);
        continue;
      }
      const status = chatStatus(st);
      noteAgentStatus(deps, `chat:${machineId}:${st.id}`, status, {
        source: 'chat',
        machineId,
        chatId: st.id,
        agent: st.kind,
        title: st.title,
      });
      if (status === 'blocked') this.approvalProbe.probe(machineId, st.id, st.seq);
      else this.approvalProbe.settled(machineId, st.id);
    }
  }

  /** Reads a ready machine's layout passively and unwatches unless its terminal page is shown. */
  private syncMachine(machineId: string, force = false): void {
    if (!this.ops.connected || this.disposed) return;
    if (!force && this.syncedMachines.has(machineId)) return;
    this.syncedMachines.add(machineId);
    this.readAt.set(machineId, Date.now());
    // Its terminals' records come anew with the read.
    this.unconfirmedMachines.delete(machineId);
    const link = this.ops.connectionId;
    const request = Symbol();
    this.layoutReads.set(machineId, request);
    const current = () => !this.disposed && this.ops.connectionId === link && this.layoutReads.get(machineId) === request;
    let read;
    try {
      read = this.ops.call('terminal.layout', { machineId }).promise;
    } catch {
      if (current()) {
        this.layoutReads.delete(machineId);
        this.syncedMachines.delete(machineId);
      }
      return;
    }
    void read
      .then((reply) => {
        if (!current()) return;
        const st = useMobileStore.getState();
        if (reply.ok) {
          st.setMachineCore(machineId, true);
          st.setMachineLayout(machineId, parseHubLayout(reply.result));
          st.setSyncError(null);
        } else if (reply.error === NO_CORE) {
          // No terminal core runs there, and the read started none: no
          // session is open on the machine.
          st.setMachineCore(machineId, false);
          st.setMachineLayout(machineId, []);
        } else if (this.ops.connected) {
          st.setSyncError(errorText(reply.error));
        }
      })
      .catch((err: unknown) => {
        if (current()) useMobileStore.getState().setSyncError(errorText(err));
      })
      .finally(() => {
        if (!current()) return;
        this.layoutReads.delete(machineId);
        if (this.watchedMachine !== machineId) {
          ignore(() => this.ops.call('terminal.unwatch', { machineId }));
        }
      });
  }

  private notifyTransition(input: AgentTransitionInput): void {
    dispatchAgentTransitionNotification(input, this.bannerTimer);
  }

  /** Handles `session.notice` events for Hub-ended channels, reattaching with backoff. */
  private handleSessionNotice(notice: Record<string, unknown>): void {
    if (!this.session || this.disposed) return;
    const kind = notice.kind;
    if (kind === 'inbox.closed' || kind === 'terminal.channelClosed') {
      // The event channel (or the terminals' one, which follows the
      // machines): subscribe and read the Hub again.
      this.scheduleReattach('refresh', () => {
        if (this.session && !this.disposed) void this.syncAllHubData(true);
      });
    }
  }

  /** Runs `run` after a backoff that grows while `key` keeps being ended. */
  private scheduleReattach(key: string, run: () => void): void {
    const now = Date.now();
    const entry = this.reattach.get(key) ?? { attempt: 0, lastAt: now };
    if (key === 'refresh' && now - entry.lastAt > REATTACH_QUIET_MS) entry.attempt = 0;
    entry.lastAt = now;
    this.reattach.set(key, entry);
    if (entry.timer !== undefined) return;
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      if (!this.disposed) run();
    }, reconnectDelay(entry.attempt++));
  }

  /** Retire the owner first. Closing a session can synchronously notify listeners. */
  private retireLink(next: HubLinkState, reason: string): boolean {
    const previous = this.link;
    this.link = next;
    if (previous.kind === 'waiting') clearTimeout(previous.timer);
    if (previous.kind === 'opening') previous.attempt.abort();
    const session = 'session' in previous ? previous.session : null;
    // GOAWAY releases the Hub's slot before the page freezes.
    if (next.kind === 'suspended' && session && !session.mux.closed) session.mux.goaway(0, reason);
    this.ops.detachLink(reason);
    session?.close(reason);
    return this.link === next;
  }

  private stopReconnecting(status: 'disconnected' | 'revoked', message: string | null): void {
    const stopped: HubLinkState = { kind: 'stopped' };
    if (!this.retireLink(stopped, status)) return;
    const st = useMobileStore.getState();
    st.setConnection({ status, statusMessage: message, noiseVerified: false, leaseExpiresAt: null });
  }

  private scheduleReconnect(pairing: HubPairingRecord, retry: Retry, statusMessage?: string): void {
    const st = useMobileStore.getState();
    if (!this.options.autoConnect) {
      this.link = { kind: 'idle' };
      st.setConnection({ status: 'disconnected', noiseVerified: false, statusMessage });
      return;
    }
    const waiting: HubLinkState = { kind: 'waiting', retry: { ...retry, attempts: retry.attempts + 1 } };
    this.link = waiting;
    if (pageActive()) {
      waiting.timer = setTimeout(() => {
        if (this.link === waiting && pageActive()) void this.connectToHub(pairing, { isReconnect: true });
      }, reconnectDelay(retry.attempts));
    }
    st.setConnection({ status: 'reconnecting', noiseVerified: false, statusMessage });
  }

  private clearLayoutReloadTimers(): void {
    for (const timer of this.layoutReloadTimers.values()) clearTimeout(timer);
    this.layoutReloadTimers.clear();
  }

  private clearStaleTimers(): void {
    for (const timer of this.staleTimers.values()) clearTimeout(timer);
    this.staleTimers.clear();
  }

  private clearReattach(): void {
    for (const entry of this.reattach.values()) {
      if (entry.timer !== undefined) clearTimeout(entry.timer);
    }
    this.reattach.clear();
  }

  private clearInitialSyncTimer(): void {
    if (this.initialSyncTimer !== null) {
      clearTimeout(this.initialSyncTimer);
      this.initialSyncTimer = null;
    }
  }

  private attachBrowserListeners(cleanup: (() => void)[]): void {
    if (!this.options.autoConnect || typeof window === 'undefined' || typeof document === 'undefined') return;
    const onVisibility = () => {
      if (document.visibilityState === 'visible') this.resumeConnection();
    };
    const onPageHide = () => this.suspendConnection();
    const onBack = () => this.resumeConnection();
    document.addEventListener('visibilitychange', onVisibility);
    document.addEventListener('freeze', onPageHide);
    document.addEventListener('resume', onBack);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onBack);
    window.addEventListener('online', onBack);
    cleanup.push(() => {
      document.removeEventListener('visibilitychange', onVisibility);
      document.removeEventListener('freeze', onPageHide);
      document.removeEventListener('resume', onBack);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', onBack);
      window.removeEventListener('online', onBack);
    });
  }

  private attachDeepLinkListeners(cleanup: (() => void)[]): void {
    if (typeof window === 'undefined') return;
    const onCustom = (ev: Event) => {
      const detail = (ev as CustomEvent<PendingDeepLink>).detail;
      if (detail) this.handleOpenTarget(detail);
    };
    const onSwMessage = (ev: MessageEvent) => {
      const data = ev.data as (PendingDeepLink & { type?: string }) | null;
      if (data?.type === 'open_target') this.handleOpenTarget(data);
    };
    window.addEventListener('mobile:open-target', onCustom);
    navigator.serviceWorker?.addEventListener?.('message', onSwMessage);
    cleanup.push(() => {
      window.removeEventListener('mobile:open-target', onCustom);
      navigator.serviceWorker?.removeEventListener?.('message', onSwMessage);
    });
  }
}
