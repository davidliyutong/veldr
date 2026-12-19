// Pairing, Cloud authentication (password, MFA, OIDC), directory refresh, and push subscription handlers.
import { useCallback, useEffect, useMemo, useRef } from 'react';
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
  type CloudServerInfo,
  type CloudDirectoryHub,
  type CloudUser,
  type ConnectWss,
  type DirectPairingProgress,
  type QrPairingPayload,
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
// Stored data can predate this page. Register its removal independently
// of lazy chat and terminal views, without loading either view.
import '@workspace/conversation/drafts';
import '@workspace/conversation/scrollState';
import '@workspace/session-views/terminalPreview/state';
import { forgetClientScope } from '@workspace/client-core/clientScope';
import { activeNamespace, hubScope, isSelected, samePushTarget } from '../state/pairing.ts';
import { useMobileStore } from '../state/mobileStore.ts';
import { samePairing, type HubPairingRecord, type MobileNamespaceStore } from '../storage/index.ts';
import { directoryPayload, QrPairingError } from '../../../backend/shared/cloud/clientPair.ts';
import { LOCAL_ACCOUNT_ID } from '../storage/index.ts';
import { customHubName, hubKeyFingerprint } from '../model/hubName.ts';
import { canAttemptConnect, preferredPairing, writeLastChosenHubId } from './helpers.ts';
import { useConnectionId } from './context.ts';
import { showPairing } from './hubNames.ts';
import type { CloudAuthState } from './hubController.ts';

export type PairingProgress =
  | { readonly stage: CloudPairingStage }
  | DirectPairingProgress
  | { stage: 'verify'; hubFingerprint: string; fingerprint: string; expiresAt: number; confirm: () => void };
type ReportProgress = (progress: PairingProgress) => void;

export interface UsePairingAndAuthDeps {
  readonly cloud: MobileCloudClient | null;
  readonly cloudInfo: CloudServerInfo | null;
  readonly storage: MobileNamespaceStore;
  readonly connectWss: ConnectWss;
  readonly vapidPublicKey?: string;
  readonly pairingPollIntervalMs?: number;
  readonly navigate?: (url: string) => void;
  readonly ops: MobileOpsClient;
  readonly setMfaPending: (v: boolean) => void;
  readonly setCloudAuthState: (state: CloudAuthState) => void;
  readonly refreshDirectoryHubs: () => Promise<void>;
  readonly setNotifyPerm: (perm: LocalNotificationPermission) => void;
  readonly loadPairings: (accountId: string | null) => Promise<HubPairingRecord[]>;
  readonly disconnectActiveHub: (userInitiated?: boolean) => void;
  readonly revokeCloudPairing: (pairing: HubPairingRecord) => Promise<boolean>;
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
    ops,
    setMfaPending,
    setCloudAuthState,
    refreshDirectoryHubs,
    setNotifyPerm,
    loadPairings,
    disconnectActiveHub,
    connectToHub,
  } = deps;

  const pairingAbortRef = useRef<AbortController | null>(null);
  const handleCancelPair = useCallback(() => {
    const previous = pairingAbortRef.current;
    pairingAbortRef.current = null;
    previous?.abort();
  }, []);
  const authGeneration = useRef(0);
  const beginAuth = () => {
    const generation = ++authGeneration.current;
    handleCancelPair();
    return () => generation === authGeneration.current;
  };
  useEffect(
    () => () => {
      authGeneration.current++;
      handleCancelPair();
    },
    [ops, handleCancelPair],
  );

  const account = useMobileStore((s) => s.account);
  const connection = useConnectionId(ops);
  const activeHubId = useMobileStore((s) => s.activeHubId);
  const connectionStatus = useMobileStore((s) => s.connectionStatus);
  const setAccount = useMobileStore((s) => s.setAccount);
  const setPairings = useMobileStore((s) => s.setPairings);
  const setActiveHub = useMobileStore((s) => s.setActiveHub);

  const installAccount = async (user: CloudUser | null, current: () => boolean) => {
    setMfaPending(false);
    setCloudAuthState(user ? 'ok' : 'signed_out');
    if (user) {
      disconnectActiveHub(false);
      ops.replaceUncertainActions([]);
    }
    setAccount(user);
    const saved = await loadPairings(user?.id ?? null);
    if (!current() || useMobileStore.getState().account !== user) return;
    setPairings(saved);
    const initial = (user && preferredPairing(saved)) || saved[0];
    if (initial) setActiveHub(initial.hubId, initial.nsKey);
  };

  const handleLogin = async (username: string, password: string) => {
    if (!cloud) return;
    const current = beginAuth();
    const res = await cloud.login(username, password);
    if (!current()) return;
    if (res.mfa_required) {
      setMfaPending(true);
      setCloudAuthState('signed_out');
      return;
    }
    await installAccount(res.user, current);
  };

  const handleVerifyMfa = async (code: string) => {
    if (!cloud) return;
    const current = beginAuth();
    try {
      const res = await cloud.verifyMfa(code);
      if (!current()) return;
      await installAccount(res.user, current);
    } catch (err) {
      if (current() && err instanceof CloudApiError && err.status === 401) {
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
    return state.activeHubId === hubId && state.connectionStatus === 'connected' && ops.connected === true;
  };

  /** Signing out ends the account's lock-screen notifications on this
   * phone, while the Cloud still takes its requests: the connected Hub is
   * told, the Cloud's registrations ended (else kept to be ended at the next
   * sign-in), and its pairings show them off when the user signs in again. */
  const handleLogout = async () => {
    const current = beginAuth();
    const state = useMobileStore.getState();
    const signedIn = state.account;
    if (signedIn) {
      const active = activeNamespace(state);
      if (active?.accountId === signedIn.id && active.pushRoutingId && connectedTo(active.hubId)) await clearHubTarget(ops);
      if (!current()) return;
      await forgetAccountPush({ store: storage, cloud, accountId: signedIn.id, release: () => releaseBrowserSubscription() }).catch(
        () => 0,
      );
    }
    if (!current()) return;
    disconnectActiveHub(true);
    ops.replaceUncertainActions([]);
    if (cloud) {
      try {
        await cloud.logout();
      } catch {
        // ignore network error on logout
      }
    }
    if (!current()) return;
    await installAccount(null, current);
  };

  /** The pairing may have been cancelled, removed or replaced while
   * loading the list. Only connect the record still installed for this user. */
  const showPairedHub = async (pairing: HubPairingRecord, signal: AbortSignal) => {
    const updated = await loadPairings(account?.id ?? null);
    const current = updated.find((p) => samePairing(p, pairing));
    if (signal.aborted || useMobileStore.getState().account !== account || !current) throw new DOMException('Aborted', 'AbortError');
    const { hubId } = current;
    writeLastChosenHubId(hubId, current.nsKey);
    setPairings(updated);
    if (!isSelected(useMobileStore.getState(), current)) {
      disconnectActiveHub(false);
      ops.dropQueued('hub_changed');
      ops.replaceUncertainActions([]);
      setActiveHub(hubId, current.nsKey);
    }
    return current;
  };

  const pairWithCloud = async (qr: QrPairingPayload, deviceName: string, onProgress: ReportProgress, signal: AbortSignal) => {
    if (!cloud) {
      throw new DirectPairingError(DirectPairingErrorCode.CloudUnavailable, 'Cloud is not configured on this app');
    }
    if (!account) {
      throw new DirectPairingError(DirectPairingErrorCode.SignInRequired, 'a cloud QR payload needs a signed-in account');
    }
    onProgress({ stage: CloudPairingStage.Claiming });
    const claimed = await claimQrPairing({
      signal,
      cloud,
      store: storage,
      accountId: account.id,
      qr,
      deviceName,
    });
    signal.throwIfAborted();

    if (qr.directoryWindow) {
      await new Promise<void>((resolve, reject) => {
        const abort = () => finish('pairing_aborted');
        const timer = setTimeout(() => finish('pairing_expired'), Math.max(0, qr.expiresAt - Date.now()));
        const finish = (error?: string) => {
          clearTimeout(timer);
          signal.removeEventListener('abort', abort);
          if (error) reject(new QrPairingError(error, error));
          else resolve();
        };
        signal.addEventListener('abort', abort, { once: true });
        onProgress({
          stage: 'verify',
          expiresAt: qr.expiresAt,
          hubFingerprint: hubKeyFingerprint(qr.hubPubkey),
          fingerprint: hubKeyFingerprint(claimed.deviceKeys.noisePublicKeyB64Url),
          confirm: () => finish(),
        });
      });
      signal.throwIfAborted();
    }
    let confirmedSession = claimed.session;
    if (confirmedSession.status !== 'confirmed') {
      onProgress({ stage: CloudPairingStage.WaitingConfirm });
      confirmedSession = await waitForPairingConfirmation({
        cloud,
        sessionId: qr.sessionId,
        expiresAt: qr.expiresAt,
        ...(pairingPollIntervalMs !== undefined ? { pollIntervalMs: pairingPollIntervalMs } : {}),
        signal,
      });
    }
    signal.throwIfAborted();

    // The QR payload names no Hub: the directory does, for a published one.
    const listed = (await cloud.listDirectoryHubs(signal).catch(() => [])).find(
      (h) => h.hubId === qr.hubId && h.hubPubkey === qr.hubPubkey,
    );
    signal.throwIfAborted();
    return finalizeConfirmedPairing({
      store: storage,
      accountId: account.id,
      qr,
      confirmedSession,
      deviceName,
      ...(listed ? { hubName: listed.name } : {}),
      previous: claimed.previous,
      devicePublicKey: claimed.deviceKeys.noisePublicKeyB64Url,
      signal,
      pushPubkey: claimed.pushKey.publicKeyB64Url,
    });
  };

  const handlePair = async (raw: string | CloudDirectoryHub, deviceName: string, onProgress: ReportProgress): Promise<HubPairingRecord> => {
    const previous = pairingAbortRef.current;
    const ac = new AbortController();
    pairingAbortRef.current = ac;
    previous?.abort();
    const { signal } = ac;
    try {
      let pairing: HubPairingRecord;
      if (typeof raw === 'string') {
        const input = readPairingInput(raw, Date.now());
        pairing =
          input.kind === PairingInputKind.Offer
            ? await pairWithOffer({ offer: input.offer, store: storage, deviceName, signal, onProgress, connect: connectWss })
            : await pairWithCloud(input.qr, deviceName, onProgress, signal);
      } else {
        if (!account || !cloud || useMobileStore.getState().account !== account)
          throw new DirectPairingError(DirectPairingErrorCode.SignInRequired, 'Cloud sign-in required');
        onProgress({ stage: CloudPairingStage.Claiming });
        const qr = directoryPayload(raw, account.id, await cloud.beginDirectoryPairing(raw, signal));
        try {
          pairing = await pairWithCloud(qr, deviceName, onProgress, signal);
        } catch (e) {
          void cloud.cancelDirectoryPairing(qr.sessionId).catch(() => {});
          throw e;
        }
      }
      signal.throwIfAborted();
      const current = await showPairedHub(pairing, signal);
      signal.throwIfAborted();
      if (canAttemptConnect(current, account, cloud, false)) void connectToHub(current);
      return current;
    } finally {
      if (pairingAbortRef.current === ac) pairingAbortRef.current = null;
    }
  };

  /** Names a paired Hub on this phone; an empty name shows the Hub's own again. */
  const handleRenameHub = async (pairing: HubPairingRecord, name: string) => {
    const customName = customHubName(name);
    const updated = await storage.renamePairing(pairing.accountId, pairing.hubId, { customName: customName || null }, pairing);
    if (updated) showPairing(updated);
  };

  const effectiveVapidPublicKey = vapidPublicKey ?? cloudInfo?.vapid_public_key ?? null;

  /** Cloud removal must be acknowledged before purging local state, unless
   * the user explicitly elects to forget the device here only. */
  const handleRemovePairing = async (pairing: HubPairingRecord, localOnly = false) => {
    const { hubId } = pairing;
    // The stored record: the Service Worker may have renewed its routing id.
    const stored = await storage.getPairing(pairing.accountId, hubId);
    if (!stored || !samePairing(stored, pairing)) return;
    const listed = () => {
      const state = useMobileStore.getState();
      return state.account === account && state.pairings.some((p) => samePairing(p, pairing));
    };
    const selected = () => listed() && isSelected(useMobileStore.getState(), pairing);
    if (!listed()) return;
    const remote = pairing.accountId !== LOCAL_ACCOUNT_ID && !localOnly;
    if (remote && !(await deps.revokeCloudPairing(stored))) return 'unconfirmed' as const;
    if (!listed()) return;
    const hubTold = remote || (!!stored.pushRoutingId && selected() && connectedTo(hubId) && (await clearHubTarget(ops)));
    const removed = await storage.purgeHubNamespace(pairing);
    if (!removed) return;
    if (selected()) {
      disconnectActiveHub(true);
      ops.replaceUncertainActions([]);
    }
    // The transaction identified exactly which pairing left. Even a later
    // account change cannot transfer its generation to another pairing.
    if (removed.viewScopeVersion === 2) forgetClientScope(hubScope(removed));
    if (listed()) {
      const updated = await loadPairings(account?.id ?? null);
      if (listed()) {
        const active = selected();
        if (!updated.some((p) => p.nsKey === removed.nsKey)) {
          if (preferredPairing(useMobileStore.getState().pairings)?.nsKey === removed.nsKey) writeLastChosenHubId(null);
          if (removed.viewScopeVersion === undefined) forgetClientScope(hubScope(removed));
        }
        setPairings(updated);
        if (active) setActiveHub(updated[0]?.hubId ?? null, updated[0]?.nsKey);
      }
    }
    const vapid = effectiveVapidPublicKey;
    void forgetPairingPush({
      store: storage,
      cloud: cloud && account?.id === pairing.accountId ? cloud : null,
      pairing: removed,
      hubTold,
      ...(vapid ? { rotate: () => rotateBrowserSubscription(vapid) } : {}),
      release: () => releaseBrowserSubscription(),
    })
      .then(async (outcome) => {
        if (outcome !== 'rotated') return;
        // The other Hubs' routing id changed: the connected one is told now.
        const refreshed = await loadPairings(account?.id ?? null);
        if (useMobileStore.getState().account !== account) return;
        setPairings(refreshed);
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
      const link = ops.connectionId;
      if (state.activeHubId !== hubId || state.connectionStatus !== 'connected' || !link) return;
      const listed = activeNamespace(state);
      if (!listed || listed.accountId !== state.account?.id) return;
      const current = () => {
        const now = useMobileStore.getState();
        const active = activeNamespace(now);
        return (
          now.account === state.account &&
          now.connectionStatus === 'connected' &&
          ops.connectionId === link &&
          active &&
          samePushTarget(active, listed)
        );
      };
      // The stored record: the Service Worker may have renewed its routing id.
      const pairing = await storage.getPairing(listed.accountId, hubId);
      if (!pairing || !samePairing(pairing, listed) || !current() || (onlyOn && !pairing.pushRoutingId)) return;
      // A refusal (a Hub of an earlier release, a key it does not know) is
      // said on the Hub's notification switch; a session that ended is not one.
      await reportPushTarget(ops, pairing).then(
        () => {
          if (current()) state.setPushRefusal(listed, null);
        },
        (err: unknown) => {
          if (current() && err instanceof PushTargetError) state.setPushRefusal(listed, err.code);
        },
      );
    },
    [ops, storage],
  );

  // Each session reports it: the routing id may have changed meanwhile (the
  // Service Worker renews a subscription the browser replaced).
  useEffect(() => {
    if (connection && connectionStatus === 'connected' && activeHubId && account) void syncPushTarget(activeHubId, true);
  }, [connection, connectionStatus, activeHubId, account, syncPushTarget]);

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

  const changePush = async (pairing: HubPairingRecord, enabled: boolean) => {
    if (!cloud || !account || pairing.accountId !== account.id || useMobileStore.getState().account !== account) return;
    const route = { pairing, cloud, store: storage, accountId: account.id, hubId: pairing.hubId };
    if (enabled) {
      if (!effectiveVapidPublicKey) return;
      await subscribeWebPush({ ...route, deviceId: pairing.deviceId, vapidPublicKey: effectiveVapidPublicKey });
      setNotifyPerm(getNotificationPermission());
    } else {
      if (!pairing.pushRoutingId) return;
      await unsubscribeWebPush({ ...route, routingId: pairing.pushRoutingId });
    }
    const updated = await loadPairings(account.id);
    if (useMobileStore.getState().account !== account || !updated.some((p) => samePairing(p, pairing))) return;
    setPairings(updated);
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
    handleRefreshDirectoryHubs: refreshDirectoryHubs,
    handlePair,
    handleCancelPair,
    handleRenameHub,
    handleRemovePairing,
    handleEnablePush: (pairing: HubPairingRecord) => changePush(pairing, true),
    handleDisablePush: (pairing: HubPairingRecord) => changePush(pairing, false),
    handleEnableLocalNotifications,
  };
}
