// Core hook managing Mobile PWA Hub connections, Noise IK sessions, boot hydration,
// namespace isolation, reconnect backoff, and notification deep links.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MobileCloudClient, type CloudDirectoryHub, type CloudServerInfo, type ConnectWss } from '../auth/index.ts';
import { loadMobileRuntimeConfig, type MobileRuntimeConfig } from '../config.ts';
import { t } from '../i18n/index.ts';
import type { AgentStatus } from '../model/workspaces.ts';
import { HubOpsLink, type MobileOpsClient } from '../ops/index.ts';
import { getNotificationPermission, type LocalNotificationPermission } from '../push/localNotify.ts';
import { useMobileStore } from '../state/mobileStore.ts';
import { LOCAL_ACCOUNT_ID, MobileNamespaceStore, type HubPairingRecord } from '../storage/index.ts';
import type { VtScreen } from '../terminal/vtScreen.ts';
import {
  connectBrowserWebRtcTransport,
  connectBrowserWssTransport,
  openMobileHublinkSession,
  type MobileHublinkSession,
  type Transport,
} from '../transport/index.ts';
import {
  activeNamespace,
  BASE_RECONNECT_MS,
  canAttemptConnect,
  MAX_RECONNECT_ATTEMPTS,
  MAX_RECONNECT_MS,
  persistConnectedSession,
  readInitialDeepLink,
  type PendingDeepLink,
} from './helpers.ts';
import { createMobileOpsClient, dispatchAgentTransitionNotification, type AgentTransitionInput } from './opsEvents.ts';
import { useHubSync } from './useHubSync.ts';

export interface UseMobileHubOptions {
  readonly injectedCloud?: MobileCloudClient | null;
  readonly injectedStore?: MobileNamespaceStore;
  readonly onOpsClientReady?: (client: MobileOpsClient) => void;
  readonly injectedConnectWss?: ConnectWss;
  readonly loadConfig?: () => Promise<MobileRuntimeConfig>;
  readonly autoConnect: boolean;
}

export function useMobileHub({
  injectedCloud,
  injectedStore,
  onOpsClientReady,
  injectedConnectWss,
  loadConfig,
  autoConnect,
}: UseMobileHubOptions) {
  const [runtimeCloud, setRuntimeCloud] = useState<MobileCloudClient | null>(null);
  const [cloudResolved, setCloudResolved] = useState(injectedCloud !== undefined);
  const cloud = injectedCloud !== undefined ? injectedCloud : runtimeCloud;

  const storage = useMemo(() => injectedStore ?? new MobileNamespaceStore(), [injectedStore]);
  const connectWss = useMemo<ConnectWss>(() => injectedConnectWss ?? ((url) => connectBrowserWssTransport({ url })), [injectedConnectWss]);

  const [cloudInfo, setCloudInfo] = useState<CloudServerInfo | null>(null);
  const [mfaPending, setMfaPending] = useState(false);
  const [directoryHubs, setDirectoryHubs] = useState<readonly CloudDirectoryHub[]>([]);
  const [bootHydrated, setBootHydrated] = useState(false);
  const [notifyPerm, setNotifyPerm] = useState<LocalNotificationPermission>(() => getNotificationPermission());
  const [queueError, setQueueError] = useState<string | null>(null);

  const account = useMobileStore((s) => s.account);
  const pairings = useMobileStore((s) => s.pairings);
  const activeHubId = useMobileStore((s) => s.activeHubId);
  const setAccount = useMobileStore((s) => s.setAccount);
  const setPairings = useMobileStore((s) => s.setPairings);
  const setActiveHub = useMobileStore((s) => s.setActiveHub);
  const setConnection = useMobileStore((s) => s.setConnection);
  const selectChat = useMobileStore((s) => s.selectChat);
  const selectTerminal = useMobileStore((s) => s.selectTerminal);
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
      const [direct, viaCloud] = await Promise.all([
        storage.listPairingsForAccount(LOCAL_ACCOUNT_ID),
        accountId ? storage.listPairingsForAccount(accountId) : Promise.resolve([]),
      ]);
      return [...direct, ...viaCloud].sort((a, b) => b.pairedAt - a.pairedAt);
    },
    [storage],
  );

  const sessionRef = useRef<MobileHublinkSession | null>(null);
  const pairingAbortRef = useRef<AbortController | null>(null);
  const connectingRef = useRef(false);
  const userDisconnectedRef = useRef(false);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconnectAttemptsRef = useRef(0);
  const autoConnectKeyRef = useRef<string | null>(null);
  const syncedMachinesRef = useRef<Set<string>>(new Set());
  const layoutReloadTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const initialSyncDoneRef = useRef(false);
  const knownAgentStatusRef = useRef<Map<string, AgentStatus>>(new Map());
  const bannerTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSeenSentRef = useRef<Map<string, number>>(new Map());
  const vtScreensRef = useRef<Map<string, VtScreen>>(new Map());
  const pendingDeepLinkRef = useRef<PendingDeepLink | null>(readInitialDeepLink());
  const activeSubChatRef = useRef<{ machineId: string; chatId: string } | null>(null);
  const activeSubTermRef = useRef<{ machineId: string; terminal: string } | null>(null);
  const syncMachineRef = useRef<(machineId: string) => void>(() => {});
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

  const opsRef = useRef<MobileOpsClient | null>(null);
  if (!opsRef.current) {
    opsRef.current = createMobileOpsClient({
      storage,
      opsRef,
      vtScreensRef,
      layoutReloadTimersRef,
      initialSyncDoneRef,
      knownAgentStatusRef,
      lastSeenSentRef,
      syncMachineRef,
      notifyTransitionRef,
    });
  }

  useEffect(() => {
    if (opsRef.current) onOpsClientReady?.(opsRef.current);
  }, [onOpsClientReady]);

  useEffect(() => {
    return () => {
      pairingAbortRef.current?.abort();
      pairingAbortRef.current = null;
      clearReconnectTimer();
      clearLayoutReloadTimers();
      if (bannerTimerRef.current) clearTimeout(bannerTimerRef.current);
    };
  }, [clearReconnectTimer, clearLayoutReloadTimers]);

  notifyTransitionRef.current = (input) => {
    dispatchAgentTransitionNotification(input, bannerTimerRef);
  };

  const { syncAllHubData, openChatSession, openTerminalSession } = useHubSync({
    opsRef,
    syncedMachinesRef,
    initialSyncDoneRef,
    knownAgentStatusRef,
    lastSeenSentRef,
    vtScreensRef,
    activeSubChatRef,
    activeSubTermRef,
    syncMachineRef,
    setQueueError,
  });

  // On mount / cloud change: load direct pairings first, then query Cloud `/api/info` and `/api/auth/me`.
  useEffect(() => {
    if (!cloudResolved) return;
    let active = true;
    setBootHydrated(false);
    void (async () => {
      const shown = await loadPairings(useMobileStore.getState().account?.id ?? null);
      if (!active) return;
      setPairings(shown);
      if (!useMobileStore.getState().activeHubId && shown.length > 0) setActiveHub(shown[0]!.hubId);

      if (!cloud) {
        setCloudInfo(null);
        setMfaPending(false);
        setDirectoryHubs([]);
        setBootHydrated(true);
        return;
      }

      const [info, me] = await Promise.all([cloud.getInfo().catch(() => null), cloud.getMe().catch(() => null)]);
      if (!active) return;
      setCloudInfo(info);

      if (!me) {
        setMfaPending(false);
        setBootHydrated(true);
        return;
      }

      if (me.mfa_pending) {
        setMfaPending(true);
        setBootHydrated(true);
        return;
      }

      setMfaPending(false);
      opsRef.current?.replaceUncertainActions([]);
      setAccount(me.user);
      const [saved, hubs] = await Promise.all([loadPairings(me.user.id), cloud.listDirectoryHubs().catch(() => [])]);
      if (!active) return;
      setPairings(saved);
      setDirectoryHubs(hubs);
      if (saved.length > 0) {
        setActiveHub(saved[0]!.hubId);
      }
      setBootHydrated(true);
    })().catch(() => {
      if (active) setBootHydrated(true);
    });
    return () => {
      active = false;
    };
  }, [cloudResolved, cloud, loadPairings, setAccount, setPairings, setActiveHub]);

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

  // Hydrate isolated `(accountId, hubId)` session & UI state whenever active account/Hub changes.
  useEffect(() => {
    // Synchronously clear previous namespace's uncertain actions so switching
    // (accountId, hubId) can NEVER leak actions across namespace boundaries.
    opsRef.current?.replaceUncertainActions([]);
    vtScreensRef.current.clear();
    activeSubChatRef.current = null;
    activeSubTermRef.current = null;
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
      if (ui) {
        if (ui.selectedChatId) selectChat(ui.selectedChatId);
        if (ui.selectedTerminalId) selectTerminal(ui.selectedTerminalId);
      }
    });
    return () => {
      active = false;
    };
  }, [namespaceAccountId, activeHubId, storage, setUncertainActions, selectChat, selectTerminal]);

  const disconnectActiveHub = useCallback(
    (userInitiated = false) => {
      if (userInitiated) {
        userDisconnectedRef.current = true;
      }
      clearReconnectTimer();
      clearLayoutReloadTimers();
      activeSubChatRef.current = null;
      activeSubTermRef.current = null;
      opsRef.current?.detachLink(userInitiated ? 'user_disconnect' : 'disconnected');
      sessionRef.current?.close(userInitiated ? 'user_disconnect' : 'disconnected');
      sessionRef.current = null;
      setConnection({ status: 'disconnected', transportKind: null, noiseVerified: false, leaseExpiresAt: null });
    },
    [clearReconnectTimer, clearLayoutReloadTimers, setConnection],
  );

  const connectToHubRef = useRef<(pairing: HubPairingRecord, opts?: { readonly isReconnect?: boolean }) => Promise<void>>(async () => {});

  const connectToHub = useCallback(
    async (pairing: HubPairingRecord, opts?: { readonly isReconnect?: boolean }) => {
      const direct = pairing.accountId === LOCAL_ACCOUNT_ID;
      if (!direct && (!account || !cloud)) return;
      if (connectingRef.current) return;
      connectingRef.current = true;

      if (!opts?.isReconnect) {
        userDisconnectedRef.current = false;
        reconnectAttemptsRef.current = 0;
      }
      clearReconnectTimer();
      disconnectActiveHub(false);

      if (pairing.hubId !== useMobileStore.getState().activeHubId) {
        opsRef.current?.replaceUncertainActions([]);
        setActiveHub(pairing.hubId);
      }
      setConnection({ status: opts?.isReconnect ? 'reconnecting' : 'connecting', noiseVerified: false });
      setStatusMessage(null);

      try {
        const deviceKeys = await storage.getDeviceKeys(pairing.accountId);
        if (!deviceKeys) {
          userDisconnectedRef.current = true;
          setConnection({ status: 'disconnected', noiseVerified: false });
          setStatusMessage(t('status.deviceKeysMissing'));
          return;
        }
        const wssUrls = pairing.directEndpoints
          .filter((ep) => ep.kind === 'wss' && ep.url?.startsWith('wss://'))
          .sort((a, b) => a.priority - b.priority)
          .map((ep) => ep.url!);

        let l0: Transport | undefined;
        let leaseExpires: number | null = null;
        for (const url of wssUrls) {
          try {
            l0 = await connectWss(url);
            break;
          } catch {
            // The next endpoint; then, for a cloud pairing, Cloud-signaled WebRTC.
          }
        }
        if (!l0 && (direct || !cloud)) throw new Error(t('status.hubUnreachable'));
        if (!l0 && cloud) {
          const rtc = await connectBrowserWebRtcTransport({
            cloud,
            hubId: pairing.hubId,
            deviceId: pairing.deviceId,
            onLeaseRenewed(lease) {
              setConnection({ status: 'connected', leaseExpiresAt: lease.expiresAt });
            },
            onRevoked() {
              userDisconnectedRef.current = true;
              clearReconnectTimer();
              setConnection({ status: 'revoked', noiseVerified: false, leaseExpiresAt: null });
            },
          });
          leaseExpires = rtc.leaseExpiresAt;
          l0 = rtc;
        }

        const session = await openMobileHublinkSession(l0!, {
          staticKeyPair: {
            privateKey: deviceKeys.noisePrivateKey,
            publicKey: deviceKeys.noisePublicKeyRaw,
          },
          pinnedHubPubkey: pairing.hubPubkey,
        });
        if (session.noise.mode !== 'normal') {
          userDisconnectedRef.current = true;
          session.close('not_paired');
          setConnection({ status: 'disconnected', noiseVerified: false });
          setStatusMessage(t('status.notPaired'));
          return;
        }

        sessionRef.current = session;
        reconnectAttemptsRef.current = 0;
        const resolvedTransportKind = session.transportKind === 'wss' ? 'wss' : 'rtc';
        opsRef.current!.attachLink(new HubOpsLink(session, { hubId: pairing.hubId }));

        persistConnectedSession(storage, pairing, resolvedTransportKind, leaseExpires, opsRef.current?.getUncertainActions() ?? []);

        session.onClose((reason) => {
          if (sessionRef.current !== session) return;
          sessionRef.current = null;
          activeSubChatRef.current = null;
          activeSubTermRef.current = null;
          const isRevoked = useMobileStore.getState().connectionStatus === 'revoked' || reason === 'device_revoked';
          if (userDisconnectedRef.current || isRevoked) {
            setConnection({ status: isRevoked ? 'revoked' : 'disconnected', noiseVerified: false });
            return;
          }
          // Unexpected drop: schedule bounded exponential backoff reconnect without
          // resending any quarantined uncertain actions.
          if (autoConnect && reconnectAttemptsRef.current < MAX_RECONNECT_ATTEMPTS) {
            const attempt = reconnectAttemptsRef.current++;
            const delayMs = Math.min(BASE_RECONNECT_MS * 2 ** attempt, MAX_RECONNECT_MS);
            setConnection({ status: 'reconnecting', noiseVerified: false });
            clearReconnectTimer();
            reconnectTimerRef.current = setTimeout(() => {
              reconnectTimerRef.current = null;
              if (userDisconnectedRef.current) return;
              void connectToHubRef.current(pairing, { isReconnect: true });
            }, delayMs);
          } else {
            setConnection({ status: 'disconnected', noiseVerified: false });
          }
        });

        setConnection({
          status: 'connected',
          transportKind: resolvedTransportKind,
          noiseVerified: true,
          leaseExpiresAt: leaseExpires,
        });

        void syncAllHubData(false).then(() => {
          const deep = pendingDeepLinkRef.current;
          if (deep && (!deep.hubId || deep.hubId === pairing.hubId)) {
            pendingDeepLinkRef.current = null;
            if (deep.machineId && deep.chatId) {
              openChatSession(deep.machineId, deep.chatId, { forceResubscribe: true });
            } else if (deep.machineId && deep.terminal) {
              openTerminalSession(deep.machineId, deep.terminal, { forceResubscribe: true });
            }
            return;
          }
          const cur = useMobileStore.getState();
          if (cur.tab === 'chat' && cur.selectedChatMachineId && cur.selectedChatId) {
            openChatSession(cur.selectedChatMachineId, cur.selectedChatId, { forceResubscribe: true });
          } else if (cur.tab === 'terminal' && cur.selectedTerminalMachineId && cur.selectedTerminalId) {
            openTerminalSession(cur.selectedTerminalMachineId, cur.selectedTerminalId, { forceResubscribe: true });
          }
        });
      } catch (err) {
        setConnection({ status: 'disconnected', noiseVerified: false });
        setStatusMessage(err instanceof Error ? err.message : String(err));
      } finally {
        connectingRef.current = false;
      }
    },
    [
      account,
      cloud,
      storage,
      connectWss,
      autoConnect,
      clearReconnectTimer,
      disconnectActiveHub,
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
    if (state.connectionStatus !== 'disconnected' || sessionRef.current || connectingRef.current) return;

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

  // Reconnect automatically when returning to foreground or regaining network.
  useEffect(() => {
    if (!autoConnect || typeof window === 'undefined' || typeof document === 'undefined') return;
    const maybeReconnect = () => {
      if (document.visibilityState !== 'visible') return;
      if (userDisconnectedRef.current || sessionRef.current || connectingRef.current) return;
      const state = useMobileStore.getState();
      if (state.connectionStatus !== 'disconnected' || !state.activeHubId) return;
      const pairing = state.pairings.find((p) => p.hubId === state.activeHubId);
      if (!pairing || !canAttemptConnect(pairing, state.account, cloud, mfaPending)) return;
      reconnectAttemptsRef.current = 0;
      void connectToHub(pairing, { isReconnect: true });
    };
    document.addEventListener('visibilitychange', maybeReconnect);
    window.addEventListener('online', maybeReconnect);
    return () => {
      document.removeEventListener('visibilitychange', maybeReconnect);
      window.removeEventListener('online', maybeReconnect);
    };
  }, [autoConnect, cloud, mfaPending, connectToHub]);

  // Handle Service Worker & local notification click deep links without tearing down WebRTC.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleTarget = (detail: PendingDeepLink) => {
      const state = useMobileStore.getState();
      if (detail.hubId && detail.hubId !== state.activeHubId) {
        pendingDeepLinkRef.current = detail;
        const targetPairing = state.pairings.find((p) => p.hubId === detail.hubId);
        if (targetPairing) void connectToHub(targetPairing);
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
    vtScreensRef,
    pairingAbortRef,
    userDisconnectedRef,
    autoConnectKeyRef,
    loadPairings,
    syncAllHubData,
    openChatSession,
    openTerminalSession,
    disconnectActiveHub,
    connectToHub,
  };
}
