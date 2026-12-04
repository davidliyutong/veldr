// Pure helper functions and constants for the Mobile PWA shell.
import type { CloudUser, MobileCloudClient } from '../auth/index.ts';
import { LOCAL_ACCOUNT_ID, type HubPairingRecord, type MobileNamespaceStore, type UncertainActionRecord } from '../storage/index.ts';

export interface PendingDeepLink {
  readonly hubId?: string;
  readonly machineId?: string;
  readonly chatId?: string;
  readonly terminal?: string;
}

export const MAX_RECONNECT_ATTEMPTS = 5;
export const BASE_RECONNECT_MS = 2_000;
export const MAX_RECONNECT_MS = 15_000;

/** Reads optional notification deep-link query params (`?hub=&m=&chat=&terminal=`). */
export function readInitialDeepLink(): PendingDeepLink | null {
  if (typeof window === 'undefined' || !window.location?.search) return null;
  const params = new URLSearchParams(window.location.search);
  const hubId = params.get('hub')?.trim() || undefined;
  const machineId = params.get('m')?.trim() || undefined;
  const chatId = params.get('chat')?.trim() || undefined;
  const terminal = params.get('terminal')?.trim() || undefined;
  if (!hubId && !machineId && !chatId && !terminal) return null;
  return { hubId, machineId, chatId, terminal };
}

/** The isolated `(accountId, hubId)` namespace of the active Hub: the account
 * of its pairing (a cloud account, or LOCAL_ACCOUNT_ID for a Hub paired
 * directly), else the signed-in account. */
export function activeNamespace(s: {
  readonly pairings: readonly HubPairingRecord[];
  readonly activeHubId: string | null;
  readonly account: CloudUser | null;
}): { readonly accountId: string; readonly hubId: string } | null {
  if (!s.activeHubId) return null;
  const accountId = s.pairings.find((p) => p.hubId === s.activeHubId)?.accountId ?? s.account?.id;
  return accountId ? { accountId, hubId: s.activeHubId } : null;
}

export function canAttemptConnect(
  pairing: HubPairingRecord,
  account: CloudUser | null,
  cloud: MobileCloudClient | null,
  mfaPending: boolean,
): boolean {
  const wssUrls = pairing.directEndpoints.filter((ep) => ep.kind === 'wss' && ep.url?.startsWith('wss://'));
  if (pairing.accountId === LOCAL_ACCOUNT_ID) {
    return wssUrls.length > 0;
  }
  if (!cloud || !account || mfaPending || pairing.accountId !== account.id) return false;
  return wssUrls.length > 0 || typeof RTCPeerConnection !== 'undefined';
}

/** Persists updated uncertain actions into the active `(accountId, hubId)` session record. */
export function persistUncertainActions(
  storage: MobileNamespaceStore,
  accountId: string,
  hubId: string,
  items: readonly UncertainActionRecord[],
): void {
  void storage
    .getSession(accountId, hubId)
    .then((existing) =>
      storage.saveSession({
        accountId,
        hubId,
        leaseId: existing?.leaseId ?? null,
        leaseToken: existing?.leaseToken ?? null,
        leaseExpiresAt: existing?.leaseExpiresAt ?? null,
        lastTransportKind: existing?.lastTransportKind ?? null,
        lastConnectedAt: existing?.lastConnectedAt ?? null,
        uncertainActions: items,
      }),
    )
    .catch(() => {});
}

/** Persists `lastConnectedAt`, transport kind, and lease metadata for auto-reconnect on next open. */
export function persistConnectedSession(
  storage: MobileNamespaceStore,
  pairing: HubPairingRecord,
  transportKind: 'wss' | 'rtc',
  leaseExpiresAt: number | null,
  fallbackUncertain: readonly UncertainActionRecord[],
): void {
  void storage
    .getSession(pairing.accountId, pairing.hubId)
    .then((existing) =>
      storage.saveSession({
        accountId: pairing.accountId,
        hubId: pairing.hubId,
        leaseId: existing?.leaseId ?? null,
        leaseToken: existing?.leaseToken ?? null,
        leaseExpiresAt: leaseExpiresAt ?? existing?.leaseExpiresAt ?? null,
        lastTransportKind: transportKind,
        lastConnectedAt: Date.now(),
        uncertainActions: existing?.uncertainActions ?? fallbackUncertain,
      }),
    )
    .catch(() => {});
}
