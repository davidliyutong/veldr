// Pairing, Cloud authentication (password, MFA, OIDC), directory refresh, and push subscription handlers.
import { useCallback, useEffect, useMemo, type MutableRefObject } from 'react';
import {
  CloudApiError,
  CloudPairingStage,
  DirectPairingError,
  DirectPairingErrorCode,
  PairingInputKind,
  claimQrPairing,
  finalizeConfirmedPairing,
  pairWithOffer,
  readPairingInput,
  waitForPairingConfirmation,
  type CloudDirectoryHub,
  type CloudServerInfo,
  type CloudUser,
  type ConnectWss,
  type MobileCloudClient,
} from '../auth/index.ts';
import { validateCloudUrl } from '../config.ts';
import type { MobileOpsClient } from '../ops/index.ts';
import {
  clearHubTarget,
  forgetAccountPush,
  forgetPairingPush,
  PushTargetError,
  releaseBrowserSubscription,
  reportPushTarget,
  retryPendingUnregistrations,
  rotateBrowserSubscription,
  subscribeWebPush,
  unsubscribeWebPush,
} from '../push/index.ts';
import { getNotificationPermission, requestLocalNotificationPermission, type LocalNotificationPermission } from '../push/localNotify.ts';
import { forgetClientScope } from '../../../web/src/lib/clientScope.ts';
import { hubScope, useMobileStore } from '../state/mobileStore.ts';
import type { HubPairingRecord, MobileNamespaceStore } from '../storage/index.ts';
import type { PairingProgress } from '../ui/menu/PairPage.tsx';
import { customHubName } from '../model/hubName.ts';
import { canAttemptConnect, readLastChosenHubId, writeLastChosenHubId } from './helpers.ts';
import { showPairing } from './hubNames.ts';
import type { CloudAuthState } from './useMobileHub.ts';

export interface UsePairingAndAuthDeps {
  readonly cloud: MobileCloudClient | null;
  readonly cloudInfo: CloudServerInfo | null;
  readonly storage: MobileNamespaceStore;
  readonly connectWss: ConnectWss;
  readonly vapidPublicKey?: string;
  readonly pairingPollIntervalMs?: number;
  readonly navigate?: (url: string) => void;
  readonly opsRef: MutableRefObject<MobileOpsClient | null>;
  readonly pairingAbortRef: MutableRefObject<AbortController | null>;
  readonly userDisconnectedRef: MutableRefObject<boolean>;
  readonly autoConnectKeyRef: MutableRefObject<string | null>;
  readonly setMfaPending: (v: boolean) => void;
  readonly setCloudAuthState: (state: CloudAuthState) => void;
  readonly setDirectoryHubs: (hubs: readonly CloudDirectoryHub[]) => void;
  readonly setNotifyPerm: (perm: LocalNotificationPermission) => void;
  readonly loadPairings: (accountId: string | null) => Promise<HubPairingRecord[]>;
  readonly disconnectActiveHub: (userInitiated?: boolean) => void;
  readonly connectToHub: (pairing: HubPairingRecord, opts?: { readonly isReconnect?: boolean }) => Promise<void>;
}

export function usePairingAndAuth(deps: UsePairingAndAuthDeps) {
  const {
    cloud,
    cloudInfo,
    storage,
    connectWss,
    vapidPublicKey,
    pairingPollIntervalMs,
    navigate,
    opsRef,
    pairingAbortRef,
    userDisconnectedRef,
    autoConnectKeyRef,
    setMfaPending,
    setCloudAuthState,
    setDirectoryHubs,
    setNotifyPerm,
    loadPairings,
    disconnectActiveHub,
    connectToHub,
  } = deps;

  const account = useMobileStore((s) => s.account);
  const activeHubId = useMobileStore((s) => s.activeHubId);
  const connectionStatus = useMobileStore((s) => s.connectionStatus);
  const setAccount = useMobileStore((s) => s.setAccount);
  const setPairings = useMobileStore((s) => s.setPairings);
  const setActiveHub = useMobileStore((s) => s.setActiveHub);

  const finishCloudSignIn = useCallback(
    async (user: CloudUser) => {
      if (!cloud) return;
      setMfaPending(false);
      setCloudAuthState('ok');
      userDisconnectedRef.current = false;
      autoConnectKeyRef.current = null;
      disconnectActiveHub(false);
      opsRef.current?.replaceUncertainActions([]);
      setAccount(user);
      const [saved, hubs] = await Promise.all([loadPairings(user.id), cloud.listDirectoryHubs().catch(() => [])]);
      setPairings(saved);
      setDirectoryHubs(hubs);
      if (saved.length > 0) {
        const preferred = readLastChosenHubId();
        const initial = preferred && saved.some((p) => p.hubId === preferred) ? preferred : saved[0]!.hubId;
        setActiveHub(initial);
      }
    },
    [
      cloud,
      setMfaPending,
      setCloudAuthState,
      userDisconnectedRef,
      autoConnectKeyRef,
      disconnectActiveHub,
      opsRef,
      loadPairings,
      setAccount,
      setPairings,
      setDirectoryHubs,
      setActiveHub,
    ],
  );

  const handleLogin = async (username: string, password: string) => {
    if (!cloud) return;
    const res = await cloud.login(username, password);
    if (res.mfa_required) {
      setMfaPending(true);
      return;
    }
    await finishCloudSignIn(res.user);
  };

  const handleVerifyMfa = async (code: string) => {
    if (!cloud) return;
    try {
      const res = await cloud.verifyMfa(code);
      await finishCloudSignIn(res.user);
    } catch (err) {
      if (err instanceof CloudApiError && err.status === 401) {
        setMfaPending(false);
      }
      throw err;
    }
  };

  const handleOidcLogin = useCallback(() => {
    if (!cloud) return;
    const origin =
      typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null' ? window.location.origin : '';
    const target = cloud.oidcStartUrl(`${origin}/`);
    if (navigate) {
      navigate(target);
    } else if (typeof window !== 'undefined' && window.location) {
      window.location.assign(target);
    }
  }, [cloud, navigate]);

  /** Whether the phone is connected to hubId now. */
  const connectedTo = (hubId: string): boolean => {
    const state = useMobileStore.getState();
    return state.activeHubId === hubId && state.connectionStatus === 'connected' && opsRef.current?.connected === true;
  };

  /** Signing out ends the account's lock-screen notifications on this
   * phone, while the Cloud still takes its requests: the connected Hub is
   * told, the Cloud's registrations ended (else kept to be ended at the next
   * sign-in), and its pairings show them off when the user signs in again. */
  const handleLogout = async () => {
    pairingAbortRef.current?.abort();
    pairingAbortRef.current = null;
    const state = useMobileStore.getState();
    const signedIn = state.account;
    if (signedIn) {
      const active = state.pairings.find((p) => p.hubId === state.activeHubId && p.accountId === signedIn.id);
      if (active?.pushRoutingId && connectedTo(active.hubId)) await clearHubTarget(opsRef.current);
      await forgetAccountPush({ store: storage, cloud, accountId: signedIn.id, release: () => releaseBrowserSubscription() }).catch(
        () => 0,
      );
    }
    disconnectActiveHub(true);
    opsRef.current?.replaceUncertainActions([]);
    if (cloud) {
      try {
        await cloud.logout();
      } catch {
        // ignore network error on logout
      }
    }
    setMfaPending(false);
    setCloudAuthState('signed_out');
    setDirectoryHubs([]);
    setAccount(null);
    const direct = await loadPairings(null);
    setPairings(direct);
    if (direct.length > 0) setActiveHub(direct[0]!.hubId);
  };

  const handleRefreshDirectoryHubs = useCallback(async () => {
    if (!cloud || !useMobileStore.getState().account) return;
    const hubs = await cloud.listDirectoryHubs();
    setDirectoryHubs(hubs);
  }, [cloud, setDirectoryHubs]);

  /** Shows a Hub just paired as the active one. */
  const showPairedHub = async (hubId: string) => {
    writeLastChosenHubId(hubId);
    setPairings(await loadPairings(useMobileStore.getState().account?.id ?? null));
    if (hubId !== useMobileStore.getState().activeHubId) {
      disconnectActiveHub(false);
      opsRef.current?.dropQueued('hub_changed');
      opsRef.current?.replaceUncertainActions([]);
      setActiveHub(hubId);
    }
  };

  const handlePair = async (raw: string, deviceName: string, onProgress: (progress: PairingProgress) => void) => {
    pairingAbortRef.current?.abort();
    const ac = new AbortController();
    pairingAbortRef.current = ac;

    try {
      const input = readPairingInput(raw, Date.now());
      if (input.kind === PairingInputKind.Offer) {
        const pairing = await pairWithOffer({
          offer: input.offer,
          store: storage,
          deviceName,
          signal: ac.signal,
          onProgress,
          connect: connectWss,
        });
        if (ac.signal.aborted) throw new DOMException('Aborted', 'AbortError');
        await showPairedHub(pairing.hubId);
        void connectToHub(pairing);
        return;
      }

      if (!cloud) {
        throw new DirectPairingError(DirectPairingErrorCode.CloudUnavailable, 'Cloud is not configured on this app');
      }
      if (!account) {
        throw new DirectPairingError(DirectPairingErrorCode.SignInRequired, 'a cloud QR payload needs a signed-in account');
      }
      const qr = input.qr;
      onProgress({ stage: CloudPairingStage.Claiming });
      const claimed = await claimQrPairing({
        cloud,
        store: storage,
        accountId: account.id,
        qr,
        deviceName,
      });
      if (ac.signal.aborted) throw new DOMException('Aborted', 'AbortError');

      let confirmedSession = claimed.session;
      if (confirmedSession.status !== 'confirmed') {
        onProgress({ stage: CloudPairingStage.WaitingConfirm });
        confirmedSession = await waitForPairingConfirmation({
          cloud,
          sessionId: qr.sessionId,
          expiresAt: qr.expiresAt,
          ...(pairingPollIntervalMs !== undefined ? { pollIntervalMs: pairingPollIntervalMs } : {}),
          signal: ac.signal,
        });
      }
      if (ac.signal.aborted) throw new DOMException('Aborted', 'AbortError');

      // The QR payload names no Hub: the directory does, for a published one.
      const listed = (await cloud.listDirectoryHubs().catch(() => [])).find((h) => h.hubId === qr.hubId && h.hubPubkey === qr.hubPubkey);
      if (ac.signal.aborted) throw new DOMException('Aborted', 'AbortError');
      const finalized = await finalizeConfirmedPairing({
        store: storage,
        accountId: account.id,
        qr,
        confirmedSession,
        deviceName,
        ...(listed ? { hubName: listed.name } : {}),
        pushPubkey: claimed.pushKey.publicKeyB64Url,
      });
      if (ac.signal.aborted) throw new DOMException('Aborted', 'AbortError');
      await showPairedHub(qr.hubId);
      onProgress({ stage: CloudPairingStage.Confirmed });
      if (canAttemptConnect(finalized, account, cloud, false)) {
        void connectToHub(finalized);
      }
    } finally {
      if (pairingAbortRef.current === ac) {
        pairingAbortRef.current = null;
      }
    }
  };

  const handleCancelPair = useCallback(() => {
    pairingAbortRef.current?.abort();
  }, [pairingAbortRef]);

  /** Names a paired Hub on this phone; an empty name shows the Hub's own again. */
  const handleRenameHub = async (pairing: HubPairingRecord, name: string) => {
    const customName = customHubName(name);
    const updated = await storage.renamePairing(pairing.accountId, pairing.hubId, { customName: customName || null });
    if (updated) showPairing(updated);
  };

  const effectiveVapidPublicKey = vapidPublicKey ?? cloudInfo?.vapid_public_key ?? null;

  /** Forgets a pairing on this phone: the Hub, its keys, its places and its
   * lock-screen notifications (push/forget.ts). The Hub still lists the
   * phone among its devices until it is revoked there. Resolves once the
   * pairing is gone from the lists; its notifications are ended after. */
  const handleRemovePairing = async (pairing: HubPairingRecord) => {
    const { hubId } = pairing;
    // The stored record: the Service Worker may have renewed its routing id.
    const stored = (await storage.getPairing(pairing.accountId, hubId)) ?? pairing;
    let hubTold = false;
    if (activeHubId === hubId) {
      if (stored.pushRoutingId && connectedTo(hubId)) hubTold = await clearHubTarget(opsRef.current);
      disconnectActiveHub(true);
      opsRef.current?.replaceUncertainActions([]);
    }
    await storage.purgeHubNamespace(pairing.accountId, hubId);
    if (readLastChosenHubId() === hubId) writeLastChosenHubId(null);
    // What the web UI's modules keep of its terminals and chats (the preview's
    // forms, drafts, inputs, reading positions) goes with it.
    forgetClientScope(hubScope(pairing.accountId, hubId));
    const updated = await loadPairings(account?.id ?? null);
    setPairings(updated);
    if (activeHubId === hubId) setActiveHub(updated[0]?.hubId ?? null);
    const vapid = effectiveVapidPublicKey;
    void forgetPairingPush({
      store: storage,
      cloud: cloud && account?.id === pairing.accountId ? cloud : null,
      pairing: stored,
      hubTold,
      ...(vapid ? { rotate: () => rotateBrowserSubscription(vapid) } : {}),
      release: () => releaseBrowserSubscription(),
    })
      .then(async (outcome) => {
        if (outcome !== 'rotated') return;
        // The other Hubs' routing id changed: the connected one is told now.
        setPairings(await loadPairings(useMobileStore.getState().account?.id ?? null));
        const now = useMobileStore.getState().activeHubId;
        if (now) await syncPushTarget(now, true);
      })
      .catch(() => {});
  };

  const cloudPublicUrl = useMemo(() => {
    if (!cloud) return null;
    const fromInfo = cloudInfo?.public_url ? validateCloudUrl(cloudInfo.public_url) : null;
    if (fromInfo) return fromInfo;
    const fromBase = cloud.baseUrl ? validateCloudUrl(cloud.baseUrl) : null;
    return fromBase || null;
  }, [cloud, cloudInfo]);

  /** Tells the connected Hub hubId where its notifications reach this phone
   * (or, unless onlyOn, that they reach it no more), from the pairing as
   * stored now. A Hub not connected is told of a routing id when it next is
   * (one it keeps after notifications went off meanwhile is refused by the
   * Cloud, and the Hub disables it); one of an earlier release has no such
   * route, and sends no notifications. */
  const syncPushTarget = useCallback(
    async (hubId: string, onlyOn: boolean) => {
      const state = useMobileStore.getState();
      const ops = opsRef.current;
      if (state.activeHubId !== hubId || state.connectionStatus !== 'connected' || !ops?.connected) return;
      const listed = state.pairings.find((p) => p.hubId === hubId);
      // The stored record: the Service Worker may have renewed its routing id.
      const pairing = listed && (await storage.getPairing(listed.accountId, hubId));
      if (!pairing || (onlyOn && !pairing.pushRoutingId)) return;
      // A refusal (a Hub of an earlier release, a key it does not know) is
      // said on the Hub's notification switch; a session that ended is not one.
      await reportPushTarget(ops, pairing).then(
        () => state.setPushRefusal(hubId, null),
        (err: unknown) => {
          if (err instanceof PushTargetError) state.setPushRefusal(hubId, err.code);
        },
      );
    },
    [opsRef, storage],
  );

  // Each session reports it: the routing id may have changed meanwhile (the
  // Service Worker renews a subscription the browser replaced).
  useEffect(() => {
    if (connectionStatus === 'connected' && activeHubId && account) void syncPushTarget(activeHubId, true);
  }, [connectionStatus, activeHubId, account, syncPushTarget]);

  // Registrations a removal could not end (the Cloud unreachable, or signed
  // out) are ended once the account is signed in and the phone online.
  const accountId = account?.id ?? null;
  useEffect(() => {
    if (!cloud || !accountId) return;
    const retry = () => void retryPendingUnregistrations({ store: storage, cloud, accountId }).catch(() => {});
    retry();
    window.addEventListener('online', retry);
    return () => window.removeEventListener('online', retry);
  }, [cloud, accountId, storage]);

  const handleEnablePush = async (pairing: HubPairingRecord) => {
    if (!cloud || !account || !effectiveVapidPublicKey || pairing.accountId !== account.id) return;
    await subscribeWebPush({
      cloud,
      store: storage,
      accountId: account.id,
      hubId: pairing.hubId,
      deviceId: pairing.deviceId,
      vapidPublicKey: effectiveVapidPublicKey,
    });
    setNotifyPerm(getNotificationPermission());
    setPairings(await loadPairings(account.id));
    await syncPushTarget(pairing.hubId, false);
  };

  const handleDisablePush = async (pairing: HubPairingRecord) => {
    if (!cloud || !account || !pairing.pushRoutingId || pairing.accountId !== account.id) return;
    await unsubscribeWebPush({
      cloud,
      store: storage,
      accountId: account.id,
      hubId: pairing.hubId,
      routingId: pairing.pushRoutingId,
    });
    setPairings(await loadPairings(account.id));
    await syncPushTarget(pairing.hubId, false);
  };

  const handleEnableLocalNotifications = async () => {
    const perm = await requestLocalNotificationPermission();
    setNotifyPerm(perm);
  };

  return {
    effectiveVapidPublicKey,
    cloudPublicUrl,
    handleLogin,
    handleVerifyMfa,
    handleOidcLogin,
    handleLogout,
    handleRefreshDirectoryHubs,
    handlePair,
    handleCancelPair,
    handleRenameHub,
    handleRemovePairing,
    handleEnablePush,
    handleDisablePush,
    handleEnableLocalNotifications,
  };
}
