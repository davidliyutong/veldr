// Core hook managing Mobile PWA Hub connections, Noise IK sessions, boot hydration,
// namespace isolation, reconnect backoff, and notification deep links.
//
// The connection to the active Hub is kept as long as the person wants it:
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
//     terminals' channel) is subscribed again with backoff; a chat's source
//     attaches its chat again itself (ChatPage, ../chat/source.ts), and a
//     terminal's view its terminal (TerminalScreen, ../terminal/link.ts).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CloudApiError, MobileCloudClient, type CloudDirectoryHub, type CloudServerInfo, type ConnectWss } from '../auth/index.ts';
import { loadMobileRuntimeConfig, type MobileRuntimeConfig } from '../config.ts';
import { t } from '../i18n/index.ts';
import type { AgentStatus } from '../model/workspaces.ts';
import { HubOpsLink, type MobileOpsClient } from '../ops/index.ts';
import { getNotificationPermission, type LocalNotificationPermission } from '../push/localNotify.ts';
import { followPresence } from '../push/presence.ts';
import { useMobileStore } from '../state/mobileStore.ts';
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
import { PendingApprovalProbe } from './approvalProbe.ts';
import { adoptDirectoryNames, learnHubName } from './hubNames.ts';
import { keepUiState, restoreUiState } from './uiState.ts';
import { navigate } from './navigation.ts';
import { createMobileOpsClient, dispatchAgentTransitionNotification, type AgentTransitionInput } from './opsEvents.ts';
import { useHubSync } from './useHubSync.ts';

/** Opens the WebRTC transport to a cloud pairing's Hub. */
export type ConnectRtc = (opts: BrowserWebRtcConnectOptions) => Promise<BrowserWebRtcTransport>;

/** Outcome of checking Cloud sign-in (`/api/auth/me`) at boot or retry. */
export type CloudAuthState = 'checking' | 'ok' | 'signed_out' | 'unreachable';

export interface UseMobileHubOptions {
  readonly injectedCloud?: MobileCloudClient | null;
  readonly injectedStore?: MobileNamespaceStore;
  readonly onOpsClientReady?: (client: MobileOpsClient) => void;
  readonly injectedConnectWss?: ConnectWss;
  readonly injectedConnectRtc?: ConnectRtc;
  readonly loadConfig?: () => Promise<MobileRuntimeConfig>;
  readonly autoConnect: boolean;
}

/** Attaching again backs off afresh once nothing was ended for this long. */
const REATTACH_QUIET_MS = 60_000;

/** Whether the page is shown and the browser online: the time to connect. */
const pageActive = (): boolean =>
  (typeof document === 'undefined' || document.visibilityState === 'visible') &&
  (typeof navigator === 'undefined' || navigator.onLine !== false);

export function useMobileHub({
  injectedCloud,
  injectedStore,
  onOpsClientReady,
  injectedConnectWss,
  injectedConnectRtc,
  loadConfig,
  autoConnect,
}: UseMobileHubOptions) {
  const [runtimeCloud, setRuntimeCloud] = useState<MobileCloudClient | null>(null);
  const [cloudResolved, setCloudResolved] = useState(injectedCloud !== undefined);
  const cloud = injectedCloud !== undefined ? injectedCloud : runtimeCloud;

  const storage = useMemo(() => injectedStore ?? new MobileNamespaceStore(), [injectedStore]);
  const connectWss = useMemo<ConnectWss>(() => injectedConnectWss ?? ((url) => connectBrowserWssTransport({ url })), [injectedConnectWss]);
  const connectRtc = useMemo<ConnectRtc>(() => injectedConnectRtc ?? connectBrowserWebRtcTransport, [injectedConnectRtc]);

  const [cloudInfo, setCloudInfo] = useState<CloudServerInfo | null>(null);
  const [mfaPending, setMfaPending] = useState(false);
  const [directoryHubs, setDirectoryHubs] = useState<readonly CloudDirectoryHub[]>([]);
  const [bootHydrated, setBootHydrated] = useState(false);
  const [hasStoredCloudPairings, setHasStoredCloudPairings] = useState(false);
  const [cloudAuthState, setCloudAuthState] = useState<CloudAuthState>('checking');
  const cloudAuthStateRef = useRef<CloudAuthState>(cloudAuthState);
  cloudAuthStateRef.current = cloudAuthState;
  const cloudBootGenRef = useRef(0);
  const cloudBootInFlightRef = useRef(false);
  const [notifyPerm, setNotifyPerm] = useState<LocalNotificationPermission>(() => getNotificationPermission());
  const [queueError, setQueueError] = useState<string | null>(null);

  const account = useMobileStore((s) => s.account);
  const pairings = useMobileStore((s) => s.pairings);
  const activeHubId = useMobileStore((s) => s.activeHubId);
  const setAccount = useMobileStore((s) => s.setAccount);
  const setPairings = useMobileStore((s) => s.setPairings);
  const setActiveHub = useMobileStore((s) => s.setActiveHub);
  const setConnection = useMobileStore((s) => s.setConnection);
  const setUncertainActions = useMobileStore((s) => s.setUncertainActions);
  const setStatusMessage = useMobileStore((s) => s.setStatusMessage);

  // Resolve runtime config when no `cloud` prop was injected explicitly.
  useEffect(() => {
    if (injectedCloud !== undefined) {
      setCloudResolved(true);
      return;
    }
    let active = true;
    const loader = loadConfig ?? loadMobileRuntimeConfig;
    void loader()
      .then((cfg) => {
        if (!active) return;
        setRuntimeCloud(cfg.cloudUrl !== null ? new MobileCloudClient({ baseUrl: cfg.cloudUrl }) : null);
        setCloudResolved(true);
      })
      .catch(() => {
        if (active) {
          setRuntimeCloud(null);
          setCloudResolved(true);
        }
      });
    return () => {
      active = false;
    };
  }, [injectedCloud, loadConfig]);

  /** The pairings this phone shows, newest first: the Hubs paired directly
   * and those of the signed-in cloud account. */
  const loadPairings = useCallback(
    async (accountId: string | null): Promise<HubPairingRecord[]> => {
      const [direct, viaCloud, all] = await Promise.all([
        storage.listPairingsForAccount(LOCAL_ACCOUNT_ID),
        accountId ? storage.listPairingsForAccount(accountId) : Promise.resolve([]),
        storage.listAllPairings(),
      ]);
      setHasStoredCloudPairings(all.some((p) => p.accountId !== LOCAL_ACCOUNT_ID));
      return [...direct, ...viaCloud].sort((a, b) => b.pairedAt - a.pairedAt);
    },
    [storage],
  );

  const sessionRef = useRef<MobileHublinkSession | null>(null);
  const pairingAbortRef = useRef<AbortController | null>(null);
  /** The Hub a connection is being opened to; null when none is. */
  const connectingHubRef = useRef<string | null>(null);
  /** Bumped by every connect and disconnect: an attempt of an earlier one ends. */
  const connectGenRef = useRef(0);
  /** The connection is not kept: the person disconnected, or trying again cannot help. */
  const userDisconnectedRef = useRef(false);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconnectAttemptsRef = useRef(0);
  const connectedAtRef = useRef(0);
  /** Handshakes in a row the Hub closed giving no reason. */
  const unexplainedClosesRef = useRef(0);
  const checkingSessionRef = useRef(false);
  /** The Hub whose agents' statuses knownAgentStatusRef holds. */
  const lastSyncedHubRef = useRef<string | null>(null);
  const reattachRef = useRef(new Map<string, { attempt: number; lastAt: number; timer?: ReturnType<typeof setTimeout> }>());
  const noticeRef = useRef<(notice: Record<string, unknown>) => void>(() => {});
  const autoConnectKeyRef = useRef<string | null>(null);
  const syncedMachinesRef = useRef<Set<string>>(new Set());
  const layoutReloadTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const initialSyncDoneRef = useRef(false);
  const knownAgentStatusRef = useRef<Map<string, AgentStatus>>(new Map());
  const bannerTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingDeepLinkRef = useRef<PendingDeepLink | null>(readInitialDeepLink());
  const watchedMachineRef = useRef<string | null>(null);
  const syncMachineRef = useRef<(machineId: string) => void>(() => {});
  const layoutStaleRef = useRef<(machineId: string) => void>(() => {});
  const refreshLayoutsRef = useRef<() => void>(() => {});
  const unconfirmedMachinesRef = useRef<Set<string>>(new Set());
  const notifyTransitionRef = useRef<(input: AgentTransitionInput) => void>(() => {});

  const clearReconnectTimer = useCallback(() => {
    if (reconnectTimerRef.current !== null) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }, []);

  const clearLayoutReloadTimers = useCallback(() => {
    for (const timer of layoutReloadTimersRef.current.values()) clearTimeout(timer);
    layoutReloadTimersRef.current.clear();
  }, []);

  const clearReattach = useCallback(() => {
    for (const entry of reattachRef.current.values()) if (entry.timer !== undefined) clearTimeout(entry.timer);
    reattachRef.current.clear();
  }, []);

  /** Runs run after a backoff that grows while key keeps being ended. */
  const scheduleReattach = useCallback((key: string, run: () => void) => {
    const now = Date.now();
    const entry = reattachRef.current.get(key) ?? { attempt: 0, lastAt: now };
    if (now - entry.lastAt > REATTACH_QUIET_MS) entry.attempt = 0;
    entry.lastAt = now;
    reattachRef.current.set(key, entry);
    if (entry.timer !== undefined) return;
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      run();
    }, reconnectDelay(entry.attempt++));
  }, []);

  const opsRef = useRef<MobileOpsClient | null>(null);
  const approvalProbe = useMemo(() => new PendingApprovalProbe(() => opsRef.current), []);
  if (!opsRef.current) {
    opsRef.current = createMobileOpsClient({
      storage,
      opsRef,
      approvalProbe,
      layoutReloadTimersRef,
      initialSyncDoneRef,
      knownAgentStatusRef,
      syncMachineRef,
      layoutStaleRef,
      unconfirmedMachinesRef,
      notifyTransitionRef,
      noticeRef,
    });
  }

  useEffect(() => {
    if (opsRef.current) onOpsClientReady?.(opsRef.current);
  }, [onOpsClientReady]);

  // The Hub holds back this phone's lock-screen notifications while its app
  // is shown: it is told when the page is hidden and shown again, while the
  // active Hub's notifications are on (a Cloud pairing's, switched on).
  useEffect(() => {
    const ops = opsRef.current;
    if (!ops) return;
    return followPresence(ops, {
      wanted: () => {
        const state = useMobileStore.getState();
        const pairing = state.pairings.find((p) => p.hubId === state.activeHubId);
        return !!pairing && pairing.accountId !== LOCAL_ACCOUNT_ID && !!pairing.pushRoutingId;
      },
    });
  }, []);

  useEffect(() => {
    return () => {
      pairingAbortRef.current?.abort();
      pairingAbortRef.current = null;
      clearReconnectTimer();
      clearLayoutReloadTimers();
      clearReattach();
      if (bannerTimerRef.current) clearTimeout(bannerTimerRef.current);
    };
  }, [clearReconnectTimer, clearLayoutReloadTimers, clearReattach]);

  notifyTransitionRef.current = (input) => {
    dispatchAgentTransitionNotification(input, bannerTimerRef);
  };

  const { syncAllHubData, openChatSession, openTerminalSession, loadMachineChats } = useHubSync({
    opsRef,
    syncedMachinesRef,
    initialSyncDoneRef,
    knownAgentStatusRef,
    approvalProbe,
    watchedMachineRef,
    syncMachineRef,
    layoutStaleRef,
    refreshLayoutsRef,
    unconfirmedMachinesRef,
    notifyTransitionRef,
    setQueueError,
  });

  const pickInitialHubId = useCallback((list: readonly HubPairingRecord[]): string | null => {
    if (list.length === 0) return null;
    const preferred = readLastChosenHubId();
    if (preferred && list.some((p) => p.hubId === preferred)) return preferred;
    return list[0]!.hubId;
  }, []);

  const runCloudBoot = useCallback(
    async (isInitial: boolean) => {
      if (!isInitial && cloudBootInFlightRef.current) return;
      const gen = ++cloudBootGenRef.current;
      const active = () => gen === cloudBootGenRef.current;
      cloudBootInFlightRef.current = true;
      if (isInitial) setBootHydrated(false);
      try {
        if (isInitial) {
          const shown = await loadPairings(useMobileStore.getState().account?.id ?? null);
          if (!active()) return;
          setPairings(shown);
          if (!useMobileStore.getState().activeHubId && shown.length > 0) setActiveHub(pickInitialHubId(shown));
        }

        if (!cloud) {
          setCloudInfo(null);
          setMfaPending(false);
          setDirectoryHubs([]);
          setCloudAuthState('ok');
          setBootHydrated(true);
          return;
        }

        setCloudAuthState('checking');
        const [info, meResult] = await Promise.all([
          cloud.getInfo().catch(() => null),
          cloud.getMe().then(
            (me) => ({ ok: true as const, me }),
            (err: unknown) => ({ ok: false as const, err }),
          ),
        ]);
        if (!active()) return;
        if (info) setCloudInfo(info);
        else if (isInitial) setCloudInfo(null);

        if (!meResult.ok) {
          setMfaPending(false);
          setCloudAuthState(
            meResult.err instanceof CloudApiError && (meResult.err.status === 401 || meResult.err.status === 403)
              ? 'signed_out'
              : 'unreachable',
          );
          setBootHydrated(true);
          return;
        }

        if (!meResult.me) {
          setMfaPending(false);
          setCloudAuthState('signed_out');
          setBootHydrated(true);
          return;
        }

        if (meResult.me.mfa_pending) {
          setMfaPending(true);
          setCloudAuthState('signed_out');
          setBootHydrated(true);
          return;
        }

        setMfaPending(false);
        setCloudAuthState('ok');
        opsRef.current?.replaceUncertainActions([]);
        setAccount(meResult.me.user);
        const [saved, hubs] = await Promise.all([loadPairings(meResult.me.user.id), cloud.listDirectoryHubs().catch(() => [])]);
        if (!active()) return;
        setPairings(saved);
        setDirectoryHubs(hubs);
        if (saved.length > 0) {
          setActiveHub(pickInitialHubId(saved));
        }
        setBootHydrated(true);
      } catch {
        if (active()) {
          setCloudAuthState(cloud ? 'unreachable' : 'ok');
          setBootHydrated(true);
        }
      } finally {
        if (active()) cloudBootInFlightRef.current = false;
      }
    },
    [cloud, loadPairings, pickInitialHubId, setAccount, setPairings, setActiveHub],
  );

  const retryCloudBoot = useCallback(() => runCloudBoot(false), [runCloudBoot]);

  // On mount / cloud change: load direct pairings first, then query Cloud `/api/info` and `/api/auth/me`.
  useEffect(() => {
    if (!cloudResolved) return;
    void runCloudBoot(true);
    return () => {
      cloudBootGenRef.current++;
      cloudBootInFlightRef.current = false;
    };
  }, [cloudResolved, runCloudBoot]);

  // A cloud pairing without a name of its Hub's own is named by the
  // directory's entry of its Hub, until the Hub tells its name itself.
  useEffect(() => {
    if (account && directoryHubs.length > 0)
      void adoptDirectoryNames(storage, account.id, useMobileStore.getState().pairings, directoryHubs);
  }, [storage, account, directoryHubs]);

  // Keep published Cloud directory hubs in sync with the signed-in account.
  useEffect(() => {
    if (!cloud || !account || mfaPending) {
      setDirectoryHubs([]);
      return;
    }
    let active = true;
    void cloud
      .listDirectoryHubs()
      .then((hubs) => {
        if (active) setDirectoryHubs(hubs);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [cloud, account?.id, mfaPending]);

  const namespaceAccountId = activeNamespace({ pairings, activeHubId, account })?.accountId ?? null;
  const prevNamespaceRef = useRef<string | null>(null);

  // Hydrate isolated `(accountId, hubId)` session & UI state whenever active account/Hub changes.
  useEffect(() => {
    const nextNs = namespaceAccountId && activeHubId ? `${namespaceAccountId}:${activeHubId}` : null;
    // Synchronously drop queued ops whenever switching away from a previous Hub
    // so ops queued while disconnected can NEVER leak across Hub boundaries.
    if (prevNamespaceRef.current !== null && prevNamespaceRef.current !== nextNs) {
      opsRef.current?.dropQueued('hub_changed');
    }
    prevNamespaceRef.current = nextNs;
    // Synchronously clear previous namespace's uncertain actions so switching
    // (accountId, hubId) can NEVER leak actions across namespace boundaries.
    opsRef.current?.replaceUncertainActions([]);
    setQueueError(null);
    if (!namespaceAccountId || !activeHubId) {
      setUncertainActions([]);
      return;
    }
    const accountId = namespaceAccountId;
    const hubId = activeHubId;
    let active = true;
    void Promise.all([storage.getSession(accountId, hubId), storage.getUiState(accountId, hubId)]).then(([sess, ui]) => {
      if (!active) return;
      const hydrated = sess?.uncertainActions ?? [];
      opsRef.current?.replaceUncertainActions(hydrated);
      setUncertainActions(hydrated);
      // Where the user was on this Hub: shown again, and attached once connected.
      if (ui && !pendingDeepLinkRef.current) restoreUiState(ui);
    });
    return () => {
      active = false;
    };
  }, [namespaceAccountId, activeHubId, storage, setUncertainActions]);

  // Where the user is on this Hub is kept for the next start (UI state).
  useEffect(() => {
    if (!namespaceAccountId || !activeHubId) return;
    return keepUiState(storage, namespaceAccountId, activeHubId);
  }, [namespaceAccountId, activeHubId, storage]);

  /** Forgets the session before ending it, so that its end schedules nothing. */
  const dropSession = useCallback(
    (reason: string, goaway = false) => {
      const session = sessionRef.current;
      sessionRef.current = null;
      clearLayoutReloadTimers();
      clearReattach();
      // A GOAWAY first: the Hub frees the session's slot as soon as it reads it.
      if (goaway && session && !session.mux.closed) session.mux.goaway(0, reason);
      opsRef.current?.detachLink(reason);
      session?.close(reason);
    },
    [clearLayoutReloadTimers, clearReattach],
  );

  const disconnectActiveHub = useCallback(
    (userInitiated = false) => {
      if (userInitiated) {
        userDisconnectedRef.current = true;
      }
      connectGenRef.current++;
      connectingHubRef.current = null;
      clearReconnectTimer();
      dropSession(userInitiated ? 'user_disconnect' : 'disconnected');
      setConnection({ status: 'disconnected', transportKind: null, noiseVerified: false, leaseExpiresAt: null });
    },
    [clearReconnectTimer, dropSession, setConnection],
  );

  const connectToHubRef = useRef<(pairing: HubPairingRecord, opts?: { readonly isReconnect?: boolean }) => Promise<void>>(async () => {});

  /** Trying again cannot help: the connection is not kept until the person acts. */
  const stopReconnecting = useCallback(
    (status: 'disconnected' | 'revoked', message: string | null) => {
      userDisconnectedRef.current = true;
      clearReconnectTimer();
      setConnection({ status, noiseVerified: false, ...(status === 'revoked' ? { leaseExpiresAt: null } : {}) });
      setStatusMessage(message);
    },
    [clearReconnectTimer, setConnection, setStatusMessage],
  );

  /** Connects to pairing again after a backoff, while it is the active Hub and
   * the connection is kept; with the page away or offline, on its return. */
  const scheduleReconnect = useCallback(
    (pairing: HubPairingRecord) => {
      clearReconnectTimer();
      if (!autoConnect || userDisconnectedRef.current || useMobileStore.getState().activeHubId !== pairing.hubId) {
        setConnection({ status: 'disconnected', noiseVerified: false });
        return;
      }
      setConnection({ status: 'reconnecting', noiseVerified: false });
      if (!pageActive()) return;
      reconnectTimerRef.current = setTimeout(() => {
        reconnectTimerRef.current = null;
        if (userDisconnectedRef.current || !pageActive()) return;
        if (useMobileStore.getState().activeHubId !== pairing.hubId) return;
        void connectToHubRef.current(pairing, { isReconnect: true });
      }, reconnectDelay(reconnectAttemptsRef.current++));
    },
    [autoConnect, clearReconnectTimer, setConnection],
  );

  const connectToHub = useCallback(
    async (pairing: HubPairingRecord, opts?: { readonly isReconnect?: boolean }) => {
      const direct = pairing.accountId === LOCAL_ACCOUNT_ID;
      if (!direct && (!account || !cloud)) return;
      // A reconnect to the Hub a connection is being opened to already waits for it.
      if (opts?.isReconnect && connectingHubRef.current === pairing.hubId) return;

      if (!opts?.isReconnect) {
        userDisconnectedRef.current = false;
        reconnectAttemptsRef.current = 0;
        unexplainedClosesRef.current = 0;
        setStatusMessage(null);
      }
      disconnectActiveHub(false);
      const gen = ++connectGenRef.current;
      const current = () => gen === connectGenRef.current;
      connectingHubRef.current = pairing.hubId;

      if (pairing.hubId !== useMobileStore.getState().activeHubId) {
        opsRef.current?.dropQueued('hub_changed');
        opsRef.current?.replaceUncertainActions([]);
        setActiveHub(pairing.hubId);
      }
      setConnection({ status: opts?.isReconnect ? 'reconnecting' : 'connecting', noiseVerified: false });

      let leaseExpires: number | null = null;
      try {
        const deviceKeys = await storage.getDeviceKeys(pairing.accountId);
        if (!current()) return;
        if (!deviceKeys) {
          stopReconnecting('disconnected', t('status.deviceKeysMissing'));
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
            l0 = await connectWss(url);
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
          const rtc = await connectRtc({
            cloud,
            hubId: pairing.hubId,
            deviceId: pairing.deviceId,
            onLeaseRenewed(lease) {
              if (current() && sessionRef.current) setConnection({ status: 'connected', leaseExpiresAt: lease.expiresAt });
            },
            onRevoked() {
              if (current()) stopReconnecting('revoked', null);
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
          stopReconnecting('disconnected', t('status.notPaired'));
          return;
        }

        sessionRef.current = session;
        connectedAtRef.current = Date.now();
        unexplainedClosesRef.current = 0;
        const resolvedTransportKind = session.transportKind === 'wss' ? 'wss' : 'rtc';
        opsRef.current!.attachLink(new HubOpsLink(session, { hubId: pairing.hubId }));

        persistConnectedSession(storage, pairing, resolvedTransportKind, leaseExpires, opsRef.current?.getUncertainActions() ?? []);
        // The Hub's own name, as it tells it now (a pairing may have kept none).
        void learnHubName(storage, opsRef.current!, pairing);

        session.onClose((reason) => {
          // A session closed on purpose was forgotten first.
          if (sessionRef.current !== session) return;
          sessionRef.current = null;
          clearReattach();
          if (useMobileStore.getState().connectionStatus === 'revoked' || closedAsRevoked(reason)) {
            stopReconnecting('revoked', null);
            return;
          }
          if (closedAsReplaced(reason)) {
            // Another tab or window of this pairing took over: this one waits
            // to be shown again rather than taking it back and forth.
            clearReconnectTimer();
            setConnection({ status: 'disconnected', noiseVerified: false });
            setStatusMessage(t('status.replaced'));
            return;
          }
          if (Date.now() - connectedAtRef.current >= STABLE_SESSION_MS) reconnectAttemptsRef.current = 0;
          scheduleReconnect(pairing);
        });

        setConnection({
          status: 'connected',
          transportKind: resolvedTransportKind,
          noiseVerified: true,
          leaseExpiresAt: leaseExpires,
        });
        setStatusMessage(null);

        // The same Hub again: what changed meanwhile is read against what the
        // phone knew, and the transitions it missed are told.
        const resume = lastSyncedHubRef.current === pairing.hubId;
        lastSyncedHubRef.current = pairing.hubId;
        // A chat or terminal shown attaches again by itself (its source, its
        // page's stream); a deep link opens its page above the home list.
        void syncAllHubData(resume ? 'resume' : false).then(() => {
          const deep = pendingDeepLinkRef.current;
          if (deep && (!deep.hubId || deep.hubId === pairing.hubId)) {
            pendingDeepLinkRef.current = null;
            if (deep.machineId && deep.chatId) {
              openChatSession(deep.machineId, deep.chatId);
            } else if (deep.machineId && deep.terminal) {
              openTerminalSession(deep.machineId, deep.terminal);
            }
          }
        });
      } catch (err) {
        if (!current()) return;
        const failure = classifyConnectFailure(err, unexplainedClosesRef.current);
        unexplainedClosesRef.current = failure.unexplainedClose ? unexplainedClosesRef.current + 1 : 0;
        if (failure.kind === 'revoked') {
          stopReconnecting('revoked', null);
        } else if (failure.kind === 'stop') {
          stopReconnecting('disconnected', failure.message);
        } else {
          setStatusMessage(failure.message);
          scheduleReconnect(pairing);
        }
      } finally {
        if (current()) connectingHubRef.current = null;
      }
    },
    [
      account,
      cloud,
      storage,
      connectWss,
      connectRtc,
      clearReconnectTimer,
      clearReattach,
      disconnectActiveHub,
      stopReconnecting,
      scheduleReconnect,
      setActiveHub,
      setConnection,
      setStatusMessage,
      syncAllHubData,
      openChatSession,
      openTerminalSession,
    ],
  );

  useEffect(() => {
    connectToHubRef.current = connectToHub;
  }, [connectToHub]);

  // Auto-connect the last connected Hub once boot hydration settles.
  useEffect(() => {
    if (!autoConnect || !bootHydrated || userDisconnectedRef.current) return;
    if (pairings.length === 0) return;
    const state = useMobileStore.getState();
    if (state.connectionStatus !== 'disconnected' || sessionRef.current || connectingHubRef.current) return;

    const connectable = pairings.filter((p) => canAttemptConnect(p, account, cloud, mfaPending));
    if (connectable.length === 0) return;

    const attemptKey = `${account?.id ?? 'local'}:${connectable.map((p) => p.nsKey).join(',')}`;
    if (autoConnectKeyRef.current === attemptKey) return;
    autoConnectKeyRef.current = attemptKey;

    let cancelled = false;
    void (async () => {
      const deepHubId = pendingDeepLinkRef.current?.hubId;
      let chosen: HubPairingRecord | undefined = deepHubId ? connectable.find((p) => p.hubId === deepHubId) : undefined;
      if (!chosen) {
        const preferredId = readLastChosenHubId();
        if (preferredId) chosen = connectable.find((p) => p.hubId === preferredId);
      }
      if (!chosen) {
        const sessions = await Promise.all(
          connectable.map(async (p) => ({
            pairing: p,
            lastConnectedAt: (await storage.getSession(p.accountId, p.hubId))?.lastConnectedAt ?? 0,
          })),
        );
        sessions.sort((a, b) => b.lastConnectedAt - a.lastConnectedAt || b.pairing.pairedAt - a.pairing.pairedAt);
        chosen = sessions[0]?.pairing;
      }
      if (cancelled || !chosen || userDisconnectedRef.current) return;
      if (useMobileStore.getState().connectionStatus !== 'disconnected' || sessionRef.current) return;
      void connectToHub(chosen);
    })();

    return () => {
      cancelled = true;
    };
  }, [autoConnect, bootHydrated, pairings, account, cloud, mfaPending, storage, connectToHub]);

  // A notification or link of a Hub that no pairing shown here has (removed,
  // or of a Cloud account not signed in) would wait for it for ever: the
  // Hubs page says why instead.
  useEffect(() => {
    if (!bootHydrated) return;
    const deep = pendingDeepLinkRef.current;
    if (!deep?.hubId || pairings.some((p) => p.hubId === deep.hubId)) return;
    pendingDeepLinkRef.current = null;
    useMobileStore.getState().setHubsNote(account ? 'notPaired' : 'signIn');
    navigate({ page: 'menu', menu: 'hubs' });
  }, [bootHydrated, pairings, account]);

  /** The page is back (shown, online, restored): a session that may have
   * died meanwhile must answer a PING in short order, else it is dropped
   * and the active Hub connected anew; without a session, connect now. */
  const resumeConnection = useCallback(() => {
    if (!autoConnect || !pageActive()) return;
    if (cloud && !useMobileStore.getState().account && cloudAuthStateRef.current === 'unreachable') {
      void retryCloudBoot();
    }
    if (userDisconnectedRef.current) return;
    const session = sessionRef.current;
    if (session) {
      if (checkingSessionRef.current) return;
      checkingSessionRef.current = true;
      void probePeer(session.mux, FOREGROUND_PING_TIMEOUT_MS).then((alive) => {
        checkingSessionRef.current = false;
        // Back to the front on a live session: what the desktop opened or
        // closed meanwhile, unless the layouts were read lately.
        if (alive && sessionRef.current === session) refreshLayoutsRef.current();
        if (alive || sessionRef.current !== session || userDisconnectedRef.current) return;
        const pairing = useMobileStore.getState().pairings.find((p) => p.hubId === useMobileStore.getState().activeHubId);
        dropSession('ping_timeout');
        reconnectAttemptsRef.current = 0;
        if (pairing) void connectToHubRef.current(pairing, { isReconnect: true });
        else setConnection({ status: 'disconnected', noiseVerified: false });
      });
      return;
    }
    if (connectingHubRef.current) return;
    const state = useMobileStore.getState();
    if (state.connectionStatus === 'revoked' || !state.activeHubId) return;
    const pairing = state.pairings.find((p) => p.hubId === state.activeHubId);
    if (!pairing || !canAttemptConnect(pairing, state.account, cloud, mfaPending)) return;
    clearReconnectTimer();
    reconnectAttemptsRef.current = 0;
    void connectToHubRef.current(pairing, { isReconnect: true });
  }, [autoConnect, cloud, mfaPending, clearReconnectTimer, dropSession, setConnection, retryCloudBoot]);

  /** The page goes away (frozen, cached or closed): the session ends with a
   * GOAWAY so the Hub frees its slot at once; nothing retries meanwhile. */
  const suspendConnection = useCallback(() => {
    clearReconnectTimer();
    if (!sessionRef.current) return;
    connectGenRef.current++;
    dropSession('client_suspended', true);
    setConnection({ status: 'disconnected', noiseVerified: false });
  }, [clearReconnectTimer, dropSession, setConnection]);

  // Leaving and coming back. `hidden` alone (another app in front for a
  // while) keeps the session, which coming back checks.
  useEffect(() => {
    if (!autoConnect || typeof window === 'undefined' || typeof document === 'undefined') return;
    const onVisibility = () => {
      if (document.visibilityState === 'visible') resumeConnection();
    };
    const onPageHide = () => suspendConnection();
    const onBack = () => resumeConnection();
    document.addEventListener('visibilitychange', onVisibility);
    document.addEventListener('freeze', onPageHide);
    document.addEventListener('resume', onBack);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onBack);
    window.addEventListener('online', onBack);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      document.removeEventListener('freeze', onPageHide);
      document.removeEventListener('resume', onBack);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', onBack);
      window.removeEventListener('online', onBack);
    };
  }, [autoConnect, resumeConnection, suspendConnection]);

  // What the Hub ended while the session goes on is attached again.
  noticeRef.current = (notice) => {
    if (!sessionRef.current) return;
    const kind = notice.kind;
    if (kind === 'inbox.closed' || kind === 'terminal.channelClosed') {
      // The event channel (or the terminals' one, which follows the
      // machines): subscribe and read the Hub again.
      scheduleReattach('refresh', () => {
        if (sessionRef.current) void syncAllHubData(true);
      });
      return;
    }
    // A terminal's stream the Hub ended is its view's to attach again
    // (TerminalScreen: when the machine's terminal core is back).
  };

  // Handle Service Worker & local notification click deep links without tearing down WebRTC.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleTarget = (detail: PendingDeepLink) => {
      const state = useMobileStore.getState();
      if (detail.hubId && detail.hubId !== state.activeHubId) {
        const targetPairing = state.pairings.find((p) => p.hubId === detail.hubId);
        if (!targetPairing) {
          // A Hub this phone no longer shows: say why, where it is fixed.
          state.setHubsNote(state.account ? 'notPaired' : 'signIn');
          navigate({ page: 'menu', menu: 'hubs' });
          return;
        }
        pendingDeepLinkRef.current = detail;
        void connectToHub(targetPairing);
        return;
      }
      if (detail.machineId && detail.chatId) {
        openChatSession(detail.machineId, detail.chatId);
      } else if (detail.machineId && detail.terminal) {
        openTerminalSession(detail.machineId, detail.terminal);
      }
    };

    const onCustom = (ev: Event) => {
      const detail = (ev as CustomEvent<PendingDeepLink>).detail;
      if (detail) handleTarget(detail);
    };
    const onSwMessage = (ev: MessageEvent) => {
      const data = ev.data as (PendingDeepLink & { type?: string }) | null;
      if (data?.type === 'open_target') handleTarget(data);
    };

    window.addEventListener('mobile:open-target', onCustom);
    navigator.serviceWorker?.addEventListener?.('message', onSwMessage);
    return () => {
      window.removeEventListener('mobile:open-target', onCustom);
      navigator.serviceWorker?.removeEventListener?.('message', onSwMessage);
    };
  }, [connectToHub, openChatSession, openTerminalSession]);

  return {
    cloud,
    storage,
    connectWss,
    cloudInfo,
    bootHydrated,
    hasStoredCloudPairings,
    cloudAuthState,
    setCloudAuthState,
    retryCloudBoot,
    mfaPending,
    setMfaPending,
    directoryHubs,
    setDirectoryHubs,
    notifyPerm,
    setNotifyPerm,
    queueError,
    setQueueError,
    namespaceAccountId,
    opsRef,
    pairingAbortRef,
    userDisconnectedRef,
    autoConnectKeyRef,
    loadPairings,
    syncAllHubData,
    loadMachineChats,
    openChatSession,
    openTerminalSession,
    disconnectActiveHub,
    connectToHub,
  };
}
