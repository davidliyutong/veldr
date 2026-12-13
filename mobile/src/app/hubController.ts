// React-free pure-state controller for Mobile PWA Hub connections, Noise IK
// sessions, boot hydration, namespace isolation, reconnect backoff, on-demand
// Hub sync, layout refresh throttling, and notification deep links.
//
// React subscribes to snapshot updates via `useSyncExternalStore` in
// `useMobileHub.ts`; unit tests instantiate and drive this class directly
// without mounting React.
//
// Connection & sync invariants:
//   - a first connection that fails and a session that drops reconnect alike,
//     from 1 s doubling to 30 s, without end, and only while the page is shown
//     and online (else on its return); only the person disconnecting, a
//     revocation or what trying again cannot change (unpaired, keys gone, another
//     protocol, another key) stop it, and a session that another tab took over
//     (`session_replaced`) waits for this page to come back;
//   - each WSS endpoint is tried in turn, a handshake closed on one too, then a
//     cloud pairing's WebRTC;
//   - the page going away (`pagehide`, `freeze`) ends the session with a
//     GOAWAY so the Hub frees its slot at once; `hidden` alone (switching apps)
//     keeps it, and coming back (`visibilitychange`, `pageshow`, `resume`,
//     `online`) PINGs it, connecting anew when it does not answer;
//   - the Hub is told when the page is hidden and shown again, which holds
//     back or releases its lock-screen notifications (../push/presence.ts);
//   - closing a session on purpose (another Hub, a disconnect) forgets it before
//     it closes, so its end schedules nothing;
//   - what the Hub ends while the session goes on (the event channel, the
//     terminals' channel) is subscribed again with backoff;
//   - connecting (and on refresh) reads chat states (`chat/states`), machines
//     and each ready machine's layout passively (`no_core` -> coreless, never
//     starts a core); only the terminal page shown follows its machine
//     (`terminal.watch`), leaving stops it;
//   - a machine's layout is re-read at most once every STALE_LAYOUT_MS when an
//     event reports an unknown session, and every ready machine's layout on
//     foreground return after FOREGROUND_REFRESH_MS (or immediately for
//     unconfirmedMachines).
import { CloudApiError, MobileCloudClient, type CloudDirectoryHub, type CloudServerInfo, type ConnectWss } from '../auth/index.ts';
import { loadMobileRuntimeConfig, type MobileRuntimeConfig } from '../config.ts';
import { t } from '../i18n/index.ts';
import {
  normalizeAgentStatus,
  parseChatState,
  parseChatStatesSnapshot,
  parseHubLayout,
  type AgentStatus,
  type HubChatState,
  type HubMachineState,
} from '../model/workspaces.ts';
import { HubOpsLink, NO_CORE, type MobileOpsClient } from '../ops/index.ts';
import { getNotificationPermission, type LocalNotificationPermission } from '../push/localNotify.ts';
import { followPresence } from '../push/presence.ts';
import { useMobileStore, type MobileAppState } from '../state/mobileStore.ts';
import { LOCAL_ACCOUNT_ID, MobileNamespaceStore, type HubPairingRecord } from '../storage/index.ts';
import { probePeer } from '../../../backend/shared/proto/hublink/liveness.ts';
import {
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
  activeNamespace,
  canAttemptConnect,
  classifyConnectFailure,
  closedAsReplaced,
  closedAsRevoked,
  FOREGROUND_PING_TIMEOUT_MS,
  persistConnectedSession,
  readInitialDeepLink,
  readLastChosenHubId,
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

export class MobileHubController {
  readonly storage: MobileNamespaceStore;
  readonly connectWss: ConnectWss;
  readonly connectRtc: ConnectRtc;
  readonly ops: MobileOpsClient;

  private readonly options: MobileHubControllerOptions;
  private readonly approvalProbe: PendingApprovalProbe;
  private readonly listeners = new Set<() => void>();
  private snapshot: MobileHubSnapshot;

  // Lifecycle & boot state
  private started = false;
  private disposed = false;
  private configGen = 0;
  private cloudBootGen = 0;
  private cloudBootInFlight = false;
  private reconcileQueued = false;

  // Connection & reconnect state
  private session: MobileHublinkSession | null = null;
  /** The Hub a connection is being opened to; null when none is. */
  private connectingHub: string | null = null;
  /** Bumped by every connect and disconnect: an attempt of an earlier one ends. */
  private connectGen = 0;
  /** The connection is not kept: the person disconnected, or trying again cannot help. */
  private userDisconnected = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private connectedAt = 0;
  /** Handshakes in a row the Hub closed giving no reason. */
  private unexplainedCloses = 0;
  private checkingSession = false;
  /** The Hub whose agents' statuses knownAgentStatus holds. */
  private lastSyncedHub: string | null = null;
  private readonly reattach = new Map<string, { attempt: number; lastAt: number; timer?: ReturnType<typeof setTimeout> }>();

  // Auto-connect & namespace hydration state
  private autoConnectKey: string | null = null;
  private autoConnectGen = 0;
  private namespaceInitialized = false;
  private currentNamespace: string | null = null;
  private namespaceGen = 0;
  private stopKeepUiState: (() => void) | null = null;

  // Directory sync tracking
  private directorySyncedOnce = false;
  private lastDirectoryCloud: MobileCloudClient | null = null;
  private lastDirectoryAccountId: string | null = null;
  private lastDirectoryMfaPending = false;
  private directoryGen = 0;
  private lastAdoptedAccountId: string | null = null;
  private lastAdoptedDirHubs: readonly CloudDirectoryHub[] | null = null;

  // On-demand sync, layout refresh & notification state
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

  // External subscriptions & DOM listeners
  private stopStore: (() => void) | null = null;
  private stopPresence: (() => void) | null = null;
  private stopBrowserListeners: (() => void) | null = null;
  private stopDeepLinkListeners: (() => void) | null = null;

  constructor(options: MobileHubControllerOptions) {
    this.options = options;
    this.storage = options.injectedStore ?? new MobileNamespaceStore();
    this.connectWss = options.injectedConnectWss ?? ((url) => connectBrowserWssTransport({ url }));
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
      getOps: () => this.ops,
      approvalProbe: this.approvalProbe,
      layoutReloadTimers: this.layoutReloadTimers,
      isInitialSyncDone: () => this.initialSyncDone,
      knownAgentStatus: this.knownAgentStatus,
      syncMachine: (machineId) => this.syncMachine(machineId, false),
      markLayoutStale: (machineId) => this.markLayoutStale(machineId),
      unconfirmedMachines: this.unconfirmedMachines,
      notifyTransition: (input) => this.notifyTransition(input),
      onSessionNotice: (notice) => this.handleSessionNotice(notice),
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
    if (this.started && !this.disposed) return;
    this.started = true;
    this.disposed = false;

    this.stopStore = useMobileStore.subscribe(() => this.onStoreChange());
    this.watchedMachine = shownTerminal(useMobileStore.getState())?.machineId ?? null;
    this.syncNamespace();
    this.syncWatchedMachine();

    // The Hub holds back this phone's lock-screen notifications while its app
    // is shown: it is told when the page is hidden and shown again, while the
    // active Hub's notifications are on (a Cloud pairing's, switched on).
    this.stopPresence = followPresence(this.ops, {
      wanted: () => {
        const state = useMobileStore.getState();
        const pairing = state.pairings.find((p) => p.hubId === state.activeHubId);
        return !!pairing && pairing.accountId !== LOCAL_ACCOUNT_ID && !!pairing.pushRoutingId;
      },
    });

    this.attachBrowserListeners();
    this.attachDeepLinkListeners();

    if (this.options.injectedCloud !== undefined) {
      this.updateSnapshot({ cloud: this.options.injectedCloud, cloudResolved: true });
      void this.runCloudBoot(true);
    } else {
      const gen = ++this.configGen;
      const loader = this.options.loadConfig ?? loadMobileRuntimeConfig;
      void loader()
        .then((cfg) => {
          if (this.disposed || gen !== this.configGen) return;
          this.updateSnapshot({
            cloud: cfg.cloudUrl !== null ? new MobileCloudClient({ baseUrl: cfg.cloudUrl }) : null,
            cloudResolved: true,
          });
          void this.runCloudBoot(true);
        })
        .catch(() => {
          if (this.disposed || gen !== this.configGen) return;
          this.updateSnapshot({ cloud: null, cloudResolved: true });
          void this.runCloudBoot(true);
        });
    }

    this.scheduleReconcile();
  }

  /** Stops all timers, listeners, store subscriptions, and any active session. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.started = false;
    this.reconcileQueued = false;
    this.configGen++;
    this.cloudBootGen++;
    this.cloudBootInFlight = false;
    this.connectGen++;
    this.connectingHub = null;
    this.checkingSession = false;
    this.autoConnectGen++;
    this.autoConnectKey = null;
    this.namespaceGen++;
    this.namespaceInitialized = false;
    this.currentNamespace = null;
    this.directoryGen++;
    this.directorySyncedOnce = false;
    this.lastDirectoryCloud = null;
    this.lastDirectoryAccountId = null;
    this.lastDirectoryMfaPending = false;
    this.lastAdoptedAccountId = null;
    this.lastAdoptedDirHubs = null;
    this.lastSyncedHub = null;
    this.watchedMachine = null;
    this.initialSyncDone = false;
    this.syncedMachines.clear();
    this.readAt.clear();
    this.knownAgentStatus.clear();
    this.unconfirmedMachines.clear();

    this.clearReconnectTimer();
    this.clearLayoutReloadTimers();
    this.clearStaleTimers();
    this.clearReattach();
    this.clearInitialSyncTimer();
    if (this.bannerTimer.current) {
      clearTimeout(this.bannerTimer.current);
      this.bannerTimer.current = null;
    }

    this.stopStore?.();
    this.stopStore = null;
    this.stopPresence?.();
    this.stopPresence = null;
    this.stopKeepUiState?.();
    this.stopKeepUiState = null;
    this.stopBrowserListeners?.();
    this.stopBrowserListeners = null;
    this.stopDeepLinkListeners?.();
    this.stopDeepLinkListeners = null;

    this.dropSession('disposed');
  }

  readonly setCloudAuthState = (cloudAuthState: CloudAuthState): void => {
    this.updateSnapshot({ cloudAuthState });
  };

  readonly setMfaPending = (mfaPending: boolean): void => {
    this.updateSnapshot({ mfaPending });
  };

  readonly setDirectoryHubs = (directoryHubs: readonly CloudDirectoryHub[]): void => {
    this.updateSnapshot({ directoryHubs });
  };

  readonly setNotifyPerm = (notifyPerm: LocalNotificationPermission): void => {
    this.updateSnapshot({ notifyPerm });
  };

  readonly setQueueError = (queueError: string | null): void => {
    this.updateSnapshot({ queueError });
  };

  /** Resets user-disconnect and auto-connect deduplication before Cloud sign-in completes. */
  readonly prepareCloudSignIn = (): void => {
    this.userDisconnected = false;
    this.autoConnectKey = null;
  };

  /** The pairings this phone shows, newest first: the Hubs paired directly
   * and those of the signed-in cloud account. */
  readonly loadPairings = async (accountId: string | null): Promise<HubPairingRecord[]> => {
    const [direct, viaCloud, all] = await Promise.all([
      this.storage.listPairingsForAccount(LOCAL_ACCOUNT_ID),
      accountId ? this.storage.listPairingsForAccount(accountId) : Promise.resolve([]),
      this.storage.listAllPairings(),
    ]);
    if (!this.disposed) {
      this.updateSnapshot({ hasStoredCloudPairings: all.some((p) => p.accountId !== LOCAL_ACCOUNT_ID) });
    }
    return [...direct, ...viaCloud].sort((a, b) => b.pairedAt - a.pairedAt);
  };

  readonly retryCloudBoot = (): Promise<void> => this.runCloudBoot(false);

  /** Disconnects the active Hub session and cancels pending reconnects. */
  readonly disconnectActiveHub = (userInitiated = false): void => {
    if (userInitiated) {
      this.userDisconnected = true;
    }
    this.connectGen++;
    this.autoConnectGen++;
    this.connectingHub = null;
    this.clearReconnectTimer();
    this.dropSession(userInitiated ? 'user_disconnect' : 'disconnected');
    useMobileStore.getState().setConnection({
      status: 'disconnected',
      transportKind: null,
      noiseVerified: false,
      leaseExpiresAt: null,
    });
  };

  /** Connects to a paired Hub over WSS (in priority order) or Cloud-signaled WebRTC. */
  readonly connectToHub = async (pairing: HubPairingRecord, opts?: { readonly isReconnect?: boolean }): Promise<void> => {
    const store = useMobileStore.getState();
    const direct = pairing.accountId === LOCAL_ACCOUNT_ID;
    const cloud = this.snapshot.cloud;
    if (!direct && (!store.account || !cloud)) return;
    // A reconnect to the Hub a connection is being opened to already waits for it.
    if (opts?.isReconnect && this.connectingHub === pairing.hubId) return;

    if (!opts?.isReconnect) {
      this.userDisconnected = false;
      this.reconnectAttempts = 0;
      this.unexplainedCloses = 0;
      store.setStatusMessage(null);
    }
    this.disconnectActiveHub(false);
    const gen = ++this.connectGen;
    const current = () => !this.disposed && gen === this.connectGen;
    this.connectingHub = pairing.hubId;

    if (pairing.hubId !== useMobileStore.getState().activeHubId) {
      this.ops.dropQueued('hub_changed');
      this.ops.replaceUncertainActions([]);
      useMobileStore.getState().setActiveHub(pairing.hubId);
    }
    useMobileStore.getState().setConnection({
      status: opts?.isReconnect ? 'reconnecting' : 'connecting',
      noiseVerified: false,
    });

    let leaseExpires: number | null = null;
    try {
      const deviceKeys = await this.storage.getDeviceKeys(pairing.accountId);
      if (!current()) return;
      if (!deviceKeys) {
        this.stopReconnecting('disconnected', t('status.deviceKeysMissing'));
        return;
      }
      const keys = {
        staticKeyPair: { privateKey: deviceKeys.noisePrivateKey, publicKey: deviceKeys.noisePublicKeyRaw },
        pinnedHubPubkey: pairing.hubPubkey,
      };
      const wssUrls = pairing.directEndpoints
        .filter((ep) => ep.kind === 'wss' && ep.url?.startsWith('wss://'))
        .sort((a, b) => a.priority - b.priority)
        .map((ep) => ep.url!);

      // Each WSS endpoint in turn, a handshake the Hub closed there too;
      // then, for a cloud pairing, Cloud-signaled WebRTC. A Hub's refusal
      // (revoked, unknown, another version or key) ends the attempt.
      let session: MobileHublinkSession | null = null;
      let last: unknown = null;
      for (const url of wssUrls) {
        let l0: Transport;
        try {
          l0 = await this.connectWss(url);
        } catch (err) {
          last = err;
          continue;
        }
        if (!current()) {
          l0.close('superseded');
          return;
        }
        try {
          session = await openMobileHublinkSession(l0, keys);
          break;
        } catch (err) {
          last = err;
          if (err instanceof MobileNoiseError && err.code !== 'handshake_closed' && err.code !== 'handshake_timeout') throw err;
        }
        if (!current()) return;
      }
      if (!session && !direct && cloud) {
        const rtc = await this.connectRtc({
          cloud,
          hubId: pairing.hubId,
          deviceId: pairing.deviceId,
          onLeaseRenewed: (lease) => {
            if (current() && this.session) {
              useMobileStore.getState().setConnection({ status: 'connected', leaseExpiresAt: lease.expiresAt });
            }
          },
          onRevoked: () => {
            if (current()) this.stopReconnecting('revoked', null);
          },
        });
        if (!current()) {
          rtc.close('superseded');
          return;
        }
        leaseExpires = rtc.leaseExpiresAt;
        session = await openMobileHublinkSession(rtc, keys);
      }
      if (!session) {
        throw last instanceof MobileNoiseError ? last : new MobileTransportError('hub_unreachable', t('status.hubUnreachable'));
      }
      if (!current()) {
        session.close('superseded');
        return;
      }
      if (session.noise.mode !== 'normal') {
        session.close('not_paired');
        this.stopReconnecting('disconnected', t('status.notPaired'));
        return;
      }

      this.session = session;
      this.connectedAt = Date.now();
      this.unexplainedCloses = 0;
      const resolvedTransportKind = session.transportKind === 'wss' ? 'wss' : 'rtc';
      this.ops.attachLink(new HubOpsLink(session, { hubId: pairing.hubId }));

      persistConnectedSession(this.storage, pairing, resolvedTransportKind, leaseExpires, this.ops.getUncertainActions());
      // The Hub's own name, as it tells it now (a pairing may have kept none).
      void learnHubName(this.storage, this.ops, pairing);

      session.onClose((reason) => {
        // A session closed on purpose was forgotten first.
        if (this.session !== session || this.disposed) return;
        this.session = null;
        this.clearReattach();
        const st = useMobileStore.getState();
        if (st.connectionStatus === 'revoked' || closedAsRevoked(reason)) {
          this.stopReconnecting('revoked', null);
          return;
        }
        if (closedAsReplaced(reason)) {
          // Another tab or window of this pairing took over: this one waits
          // to be shown again rather than taking it back and forth.
          this.clearReconnectTimer();
          st.setConnection({ status: 'disconnected', noiseVerified: false });
          st.setStatusMessage(t('status.replaced'));
          return;
        }
        if (Date.now() - this.connectedAt >= STABLE_SESSION_MS) this.reconnectAttempts = 0;
        this.scheduleReconnect(pairing);
      });

      const st = useMobileStore.getState();
      st.setConnection({
        status: 'connected',
        transportKind: resolvedTransportKind,
        noiseVerified: true,
        leaseExpiresAt: leaseExpires,
      });
      st.setStatusMessage(null);

      // The same Hub again: what changed meanwhile is read against what the
      // phone knew, and the transitions it missed are told.
      const resume = this.lastSyncedHub === pairing.hubId;
      this.lastSyncedHub = pairing.hubId;
      // A chat or terminal shown attaches again by itself (its source, its
      // page's stream); a deep link opens its page above the home list.
      void this.syncAllHubData(resume ? 'resume' : false).then(() => {
        if (this.disposed || this.session !== session) return;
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
      const failure = classifyConnectFailure(err, this.unexplainedCloses);
      this.unexplainedCloses = failure.unexplainedClose ? this.unexplainedCloses + 1 : 0;
      if (failure.kind === 'revoked') {
        this.stopReconnecting('revoked', null);
      } else if (failure.kind === 'stop') {
        this.stopReconnecting('disconnected', failure.message);
      } else {
        useMobileStore.getState().setStatusMessage(failure.message);
        this.scheduleReconnect(pairing);
      }
    } finally {
      if (gen === this.connectGen) this.connectingHub = null;
    }
  };

  /** Reads chat states, machines, and each ready machine's layout passively. */
  readonly syncAllHubData = async (mode: HubSyncMode = false): Promise<void> => {
    if (!this.ops.connected || this.disposed) return;
    const store = useMobileStore.getState();
    this.syncedMachines.clear();
    if (mode === false) {
      this.clearInitialSyncTimer();
      this.initialSyncDone = false;
      this.knownAgentStatus.clear();
      this.unconfirmedMachines.clear();
      this.approvalProbe.reset();
    }
    store.setSyncing(true);
    store.setSyncError(null);
    try {
      let machinesErr: unknown = null;
      let inboxErr: unknown = null;
      const [, machinesReply, inboxReply] = await Promise.all([
        this.ops.call('inbox.subscribe', {}).promise.catch(() => null),
        this.ops.call('machines.list', {}).promise.catch((err: unknown) => {
          machinesErr = err;
          return null;
        }),
        this.ops.call('inbox.list', {}).promise.catch((err: unknown) => {
          inboxErr = err;
          return null;
        }),
      ]);
      if (this.disposed) return;

      const cur = useMobileStore.getState();
      if (inboxReply?.ok) {
        const snapshot = parseChatStatesSnapshot(inboxReply.result);
        cur.setAllChatStates(snapshot);
        for (const [mId, byId] of Object.entries(snapshot)) this.noteChats(mId, Object.values(byId));
      } else if (this.ops.connected) {
        cur.setSyncError(errorText(inboxReply ? inboxReply.error : inboxErr));
      }

      if (machinesReply?.ok && Array.isArray(machinesReply.result)) {
        const list = machinesReply.result as HubMachineState[];
        cur.setMachines(list);
        for (const m of list) {
          if (m.status === 'ready') this.syncMachine(m.id, true);
        }
      } else if (this.ops.connected) {
        cur.setSyncError(errorText(machinesReply ? machinesReply.error : machinesErr));
      }
      // The machine the user is among is followed again on a new session.
      const m = this.watchedMachine;
      if (m && this.ops.connected) ignore(() => this.ops.call('terminal.watch', { machineId: m }));
    } finally {
      if (!this.disposed) {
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
    const reply = await this.ops.call('chat.list', { machineId }).promise;
    if (this.disposed) return;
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
    if (this.snapshot.cloud && !useMobileStore.getState().account && this.snapshot.cloudAuthState === 'unreachable') {
      void this.retryCloudBoot();
    }
    if (this.userDisconnected) return;
    const session = this.session;
    if (session) {
      if (this.checkingSession) return;
      this.checkingSession = true;
      void probePeer(session.mux, FOREGROUND_PING_TIMEOUT_MS).then((alive) => {
        this.checkingSession = false;
        if (this.disposed) return;
        // Back to the front on a live session: what the desktop opened or
        // closed meanwhile, unless the layouts were read lately.
        if (alive && this.session === session) this.refreshLayouts();
        if (alive || this.session !== session || this.userDisconnected) return;
        const st = useMobileStore.getState();
        const pairing = st.pairings.find((p) => p.hubId === st.activeHubId);
        this.dropSession('ping_timeout');
        this.reconnectAttempts = 0;
        if (pairing) void this.connectToHub(pairing, { isReconnect: true });
        else st.setConnection({ status: 'disconnected', noiseVerified: false });
      });
      return;
    }
    if (this.connectingHub) return;
    const state = useMobileStore.getState();
    if (state.connectionStatus === 'revoked' || !state.activeHubId) return;
    const pairing = state.pairings.find((p) => p.hubId === state.activeHubId);
    if (!pairing || !canAttemptConnect(pairing, state.account, this.snapshot.cloud, this.snapshot.mfaPending)) return;
    this.clearReconnectTimer();
    this.reconnectAttempts = 0;
    void this.connectToHub(pairing, { isReconnect: true });
  };

  /** The page goes away (frozen, cached or closed): the session ends with a
   * GOAWAY so the Hub frees its slot at once; nothing retries meanwhile. */
  readonly suspendConnection = (): void => {
    this.clearReconnectTimer();
    if (!this.session) return;
    this.connectGen++;
    this.dropSession('client_suspended', true);
    useMobileStore.getState().setConnection({ status: 'disconnected', noiseVerified: false });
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
    if (this.started && !this.disposed) this.scheduleReconcile();
  }

  private scheduleReconcile(): void {
    if (this.reconcileQueued || this.disposed) return;
    this.reconcileQueued = true;
    queueMicrotask(() => {
      this.reconcileQueued = false;
      if (this.disposed || !this.started) return;
      this.syncDirectoryHubs();
      this.syncAdoptedDirectoryNames();
      this.checkUnpairedDeepLink();
      this.maybeAutoConnect();
    });
  }

  private onStoreChange(): void {
    if (this.disposed) return;
    this.syncNamespace();
    this.syncWatchedMachine();
    this.scheduleReconcile();
  }

  private pickInitialHubId(list: readonly HubPairingRecord[]): string | null {
    if (list.length === 0) return null;
    const preferred = readLastChosenHubId();
    if (preferred && list.some((p) => p.hubId === preferred)) return preferred;
    return list[0]!.hubId;
  }

  private async runCloudBoot(isInitial: boolean): Promise<void> {
    if (!isInitial && this.cloudBootInFlight) return;
    const gen = ++this.cloudBootGen;
    const active = () => !this.disposed && gen === this.cloudBootGen;
    this.cloudBootInFlight = true;
    if (isInitial) this.updateSnapshot({ bootHydrated: false });
    try {
      const cloud = this.snapshot.cloud;
      if (isInitial) {
        const shown = await this.loadPairings(useMobileStore.getState().account?.id ?? null);
        if (!active()) return;
        const st = useMobileStore.getState();
        st.setPairings(shown);
        if (!useMobileStore.getState().activeHubId && shown.length > 0) {
          useMobileStore.getState().setActiveHub(this.pickInitialHubId(shown));
        }
      }

      if (!cloud) {
        this.updateSnapshot({
          cloudInfo: null,
          mfaPending: false,
          directoryHubs: [],
          cloudAuthState: 'ok',
          bootHydrated: true,
        });
        return;
      }

      this.updateSnapshot({ cloudAuthState: 'checking' });
      const [info, meResult] = await Promise.all([
        cloud.getInfo().catch(() => null),
        cloud.getMe().then(
          (me) => ({ ok: true as const, me }),
          (err: unknown) => ({ ok: false as const, err }),
        ),
      ]);
      if (!active()) return;
      if (info) this.updateSnapshot({ cloudInfo: info });
      else if (isInitial) this.updateSnapshot({ cloudInfo: null });

      if (!meResult.ok) {
        this.updateSnapshot({
          mfaPending: false,
          cloudAuthState:
            meResult.err instanceof CloudApiError && (meResult.err.status === 401 || meResult.err.status === 403)
              ? 'signed_out'
              : 'unreachable',
          bootHydrated: true,
        });
        return;
      }

      if (!meResult.me) {
        this.updateSnapshot({ mfaPending: false, cloudAuthState: 'signed_out', bootHydrated: true });
        return;
      }

      if (meResult.me.mfa_pending) {
        this.updateSnapshot({ mfaPending: true, cloudAuthState: 'signed_out', bootHydrated: true });
        return;
      }

      this.updateSnapshot({ mfaPending: false, cloudAuthState: 'ok' });
      this.ops.replaceUncertainActions([]);
      useMobileStore.getState().setAccount(meResult.me.user);
      const [saved, hubs] = await Promise.all([this.loadPairings(meResult.me.user.id), cloud.listDirectoryHubs().catch(() => [])]);
      if (!active()) return;
      useMobileStore.getState().setPairings(saved);
      this.updateSnapshot({ directoryHubs: hubs });
      if (saved.length > 0) {
        useMobileStore.getState().setActiveHub(this.pickInitialHubId(saved));
      }
      this.updateSnapshot({ bootHydrated: true });
    } catch {
      if (active()) {
        this.updateSnapshot({
          cloudAuthState: this.snapshot.cloud ? 'unreachable' : 'ok',
          bootHydrated: true,
        });
      }
    } finally {
      if (active()) this.cloudBootInFlight = false;
    }
  }

  /** Hydrates isolated `(accountId, hubId)` session & UI state on namespace change. */
  private syncNamespace(): void {
    const state = useMobileStore.getState();
    const namespaceAccountId = activeNamespace(state)?.accountId ?? null;
    const activeHubId = state.activeHubId;
    const nextNs = namespaceAccountId && activeHubId ? `${namespaceAccountId}:${activeHubId}` : null;
    if (this.namespaceInitialized && nextNs === this.currentNamespace) return;

    // Synchronously drop queued ops whenever switching away from a previous Hub
    // so ops queued while disconnected can NEVER leak across Hub boundaries.
    if (this.currentNamespace !== null && this.currentNamespace !== nextNs) {
      this.ops.dropQueued('hub_changed');
    }
    this.namespaceInitialized = true;
    this.currentNamespace = nextNs;
    const gen = ++this.namespaceGen;

    this.stopKeepUiState?.();
    this.stopKeepUiState = null;

    // Synchronously clear previous namespace's uncertain actions so switching
    // (accountId, hubId) can NEVER leak actions across namespace boundaries.
    this.ops.replaceUncertainActions([]);
    this.setQueueError(null);
    if (!namespaceAccountId || !activeHubId) {
      useMobileStore.getState().setUncertainActions([]);
      return;
    }

    // Where the user is on this Hub is kept for the next start (UI state).
    this.stopKeepUiState = keepUiState(this.storage, namespaceAccountId, activeHubId);
    const accountId = namespaceAccountId;
    const hubId = activeHubId;
    void Promise.all([this.storage.getSession(accountId, hubId), this.storage.getUiState(accountId, hubId)]).then(([sess, ui]) => {
      if (this.disposed || gen !== this.namespaceGen) return;
      const hydrated = sess?.uncertainActions ?? [];
      this.ops.replaceUncertainActions(hydrated);
      useMobileStore.getState().setUncertainActions(hydrated);
      // Where the user was on this Hub: shown again, and attached once connected.
      if (ui && !this.pendingDeepLink) restoreUiState(ui);
    });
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

  /** Keeps published Cloud directory hubs in sync with the signed-in account. */
  private syncDirectoryHubs(): void {
    const { cloud, mfaPending } = this.snapshot;
    const accountId = useMobileStore.getState().account?.id ?? null;
    if (
      this.directorySyncedOnce &&
      cloud === this.lastDirectoryCloud &&
      accountId === this.lastDirectoryAccountId &&
      mfaPending === this.lastDirectoryMfaPending
    ) {
      return;
    }
    this.directorySyncedOnce = true;
    this.lastDirectoryCloud = cloud;
    this.lastDirectoryAccountId = accountId;
    this.lastDirectoryMfaPending = mfaPending;
    const gen = ++this.directoryGen;
    if (!cloud || !accountId || mfaPending) {
      if (this.snapshot.directoryHubs.length > 0) this.setDirectoryHubs([]);
      return;
    }
    void cloud
      .listDirectoryHubs()
      .then((hubs) => {
        if (!this.disposed && gen === this.directoryGen) this.setDirectoryHubs(hubs);
      })
      .catch(() => {});
  }

  /** Names any cloud pairing without a Hub name from its directory entry. */
  private syncAdoptedDirectoryNames(): void {
    const state = useMobileStore.getState();
    const accountId = state.account?.id ?? null;
    const hubs = this.snapshot.directoryHubs;
    if (!accountId || hubs.length === 0) return;
    if (accountId === this.lastAdoptedAccountId && hubs === this.lastAdoptedDirHubs) return;
    this.lastAdoptedAccountId = accountId;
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

  /** Auto-connects the last connected Hub once boot hydration settles. */
  private maybeAutoConnect(): void {
    if (this.disposed || !this.options.autoConnect || !this.snapshot.bootHydrated || this.userDisconnected) return;
    const state = useMobileStore.getState();
    if (state.pairings.length === 0) return;
    if (state.connectionStatus !== 'disconnected' || this.session || this.connectingHub) return;

    const connectable = state.pairings.filter((p) => canAttemptConnect(p, state.account, this.snapshot.cloud, this.snapshot.mfaPending));
    if (connectable.length === 0) return;

    const attemptKey = `${state.account?.id ?? 'local'}:${connectable.map((p) => p.nsKey).join(',')}`;
    if (this.autoConnectKey === attemptKey) return;
    this.autoConnectKey = attemptKey;

    const gen = ++this.autoConnectGen;
    void (async () => {
      const deepHubId = this.pendingDeepLink?.hubId;
      let chosen: HubPairingRecord | undefined = deepHubId ? connectable.find((p) => p.hubId === deepHubId) : undefined;
      if (!chosen) {
        const preferredId = readLastChosenHubId();
        if (preferredId) chosen = connectable.find((p) => p.hubId === preferredId);
      }
      if (!chosen) {
        const sessions = await Promise.all(
          connectable.map(async (p) => ({
            pairing: p,
            lastConnectedAt: (await this.storage.getSession(p.accountId, p.hubId))?.lastConnectedAt ?? 0,
          })),
        );
        sessions.sort((a, b) => b.lastConnectedAt - a.lastConnectedAt || b.pairing.pairedAt - a.pairing.pairedAt);
        chosen = sessions[0]?.pairing;
      }
      if (this.disposed || gen !== this.autoConnectGen || !chosen || this.userDisconnected) return;
      if (useMobileStore.getState().connectionStatus !== 'disconnected' || this.session || this.connectingHub) return;
      void this.connectToHub(chosen);
    })();
  }

  /** Records chat states read from the Hub and probes blocked chats for pending permissions. */
  private noteChats(machineId: string, states: readonly HubChatState[]): void {
    const deps: AgentStatusDeps = {
      isInitialSyncDone: () => this.initialSyncDone,
      knownAgentStatus: this.knownAgentStatus,
      notifyTransition: (input) => this.notifyTransition(input),
    };
    for (const st of states) {
      if (st.state === 'deleted' || st.archived) continue;
      const status = normalizeAgentStatus(st.status, st.state, st.unread);
      noteAgentStatus(deps, `chat:${machineId}:${st.id}`, status, {
        source: 'chat',
        machineId,
        chatId: st.id,
        agent: st.kind,
        title: st.title,
      });
      if (status === 'blocked') this.approvalProbe.probe(machineId, st.id, st.seq);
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
    let read;
    try {
      read = this.ops.call('terminal.layout', { machineId }).promise;
    } catch {
      this.syncedMachines.delete(machineId);
      return;
    }
    void read
      .then((reply) => {
        if (this.disposed) return;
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
        if (!this.disposed && this.ops.connected) useMobileStore.getState().setSyncError(errorText(err));
      })
      .finally(() => {
        if (!this.disposed && this.watchedMachine !== machineId && this.ops.connected) {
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
    if (now - entry.lastAt > REATTACH_QUIET_MS) entry.attempt = 0;
    entry.lastAt = now;
    this.reattach.set(key, entry);
    if (entry.timer !== undefined) return;
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      if (!this.disposed) run();
    }, reconnectDelay(entry.attempt++));
  }

  /** Forgets the session before ending it, so that its end schedules nothing. */
  private dropSession(reason: string, goaway = false): void {
    const session = this.session;
    this.session = null;
    this.clearLayoutReloadTimers();
    this.clearReattach();
    // A GOAWAY first: the Hub frees the session's slot as soon as it reads it.
    if (goaway && session && !session.mux.closed) session.mux.goaway(0, reason);
    this.ops.detachLink(reason);
    session?.close(reason);
  }

  /** Trying again cannot help: the connection is not kept until the person acts. */
  private stopReconnecting(status: 'disconnected' | 'revoked', message: string | null): void {
    this.userDisconnected = true;
    this.clearReconnectTimer();
    const st = useMobileStore.getState();
    st.setConnection({ status, noiseVerified: false, ...(status === 'revoked' ? { leaseExpiresAt: null } : {}) });
    st.setStatusMessage(message);
  }

  /** Connects to pairing again after a backoff, while it is the active Hub and
   * the connection is kept; with the page away or offline, on its return. */
  private scheduleReconnect(pairing: HubPairingRecord): void {
    this.clearReconnectTimer();
    const st = useMobileStore.getState();
    if (!this.options.autoConnect || this.userDisconnected || st.activeHubId !== pairing.hubId) {
      st.setConnection({ status: 'disconnected', noiseVerified: false });
      return;
    }
    st.setConnection({ status: 'reconnecting', noiseVerified: false });
    if (!pageActive()) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.disposed || this.userDisconnected || !pageActive()) return;
      if (useMobileStore.getState().activeHubId !== pairing.hubId) return;
      void this.connectToHub(pairing, { isReconnect: true });
    }, reconnectDelay(this.reconnectAttempts++));
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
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

  private attachBrowserListeners(): void {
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
    this.stopBrowserListeners = () => {
      document.removeEventListener('visibilitychange', onVisibility);
      document.removeEventListener('freeze', onPageHide);
      document.removeEventListener('resume', onBack);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', onBack);
      window.removeEventListener('online', onBack);
    };
  }

  private attachDeepLinkListeners(): void {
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
    this.stopDeepLinkListeners = () => {
      window.removeEventListener('mobile:open-target', onCustom);
      navigator.serviceWorker?.removeEventListener?.('message', onSwMessage);
    };
  }
}
